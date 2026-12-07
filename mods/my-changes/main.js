// Modified from Herdr's shipped `changes` mod (Apache-2.0): side-by-side view, open in a pane, branch scope.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, Editor, EditorState } from "gpui-base";
import { diffRows, splitRows, wholeSides, colourSides, paint, diffView, revealFor, fullRows, hunkEnd, cutLine, parseNumstat, parseNameStatus } from "./diff.js";
import { languageOf, COLORS, editorLanguage, editorSyntax } from "./syntax.js";
import { sizedPart, panelSize, partPx, scaler, codeMetrics, PILL_SLOT } from "./part-size.js";
import { fileTree, treeRows } from "./tree.js";
import { lineOn, selects, pickLine, nextSelection, hiddenCount, reference, selectedText, textReason, sidesMatch, lineCount, diffText } from "./selection.js";
import { SIDES, nextSide, sideOf, shareKey, twelfth, shareOf, shareAt } from "./part-split.js";
import { failure, commitBase, treeDiff, prBase, prFetch } from "./commit.js";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, run, layout, shared, setShared, props } from "herdr";

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
// The Git panel's commit reads also never fetch a partial clone's missing objects.
const HISTORY = [...READ, "--no-lazy-fetch", "--no-pager", "--literal-pathspecs"];
// What a copy with props.source shows, read-only: my-git's picked commit or my-github's open pull request. The PRs panel
// already has a `list` part, so this copy's list is `files` there.
const SOURCES = {
  git: { selection: "git.selection", title: "Commit", list: "list", none: "No commit picked", empty: "No changes in this commit" },
  pr: { selection: "pr.selection", title: "Files changed", list: "files", none: "No pull request open", empty: "No changes in this pull request" },
};
// Changed files with their counts, the first 1,000; a fresh (untracked) file's lines are counted when it loads.
const statFiles = (changed, stats) => changed.slice(0, 1000).map((f) => ({ ...f, ...((!f.fresh && stats[f.path]) || { add: 0, del: 0 }) }));
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

// The repo's default branch: what a PR from this checkout targets unless told otherwise.
async function findBase(git) {
  const head = await git(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim();
  for (const ref of ["origin/main", "origin/master"]) {
    if ((await git(["rev-parse", "--verify", "-q", `refs/remotes/${ref}`])).code === 0) return ref;
  }
  throw new Error("No base branch: origin/HEAD, origin/main and origin/master are all missing");
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function panelShown(panel) {
  const root = layout();
  return find(root, "panel")?.hidden !== true && find(root, "panel-body")?.active === panel;
}

const here = () => `${focused()?.space}|${focused()?.tab ?? null}`;

// The tab bar's find key (`panel.find`): a request for this panel, made for the space and tab shown now.
function findRequest(panel) {
  const r = shared("panel.find");
  return r?.panel === panel && Date.now() - r.at < 2000 && `${r.space}|${r.tab}` === here() && panelShown(panel) ? r : null;
}

// Every whitespace-separated term in the path, case-insensitive; the last term inside the file name ranks first,
// then shorter paths.
function findPaths(list, query, path = (x) => x) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean), last = terms.at(-1);
  if (!terms.length) return list;
  return list.map((x) => [path(x).toLowerCase(), x]).filter(([p]) => terms.every((t) => p.includes(t)))
    .map(([p, x], i) => [p.slice(p.lastIndexOf("/") + 1).includes(last) ? 0 : 1, p.length, i, x])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).map((r) => r[3]);
}

// This panel's text size (my-tabs' A−/A+ while it shows, px at zoom 1) sizes its header, scope bar and find row; the
// file list, the diff and the commit box add their own offsets (part-size.js). Text, the heights around it and text
// columns scale from 13; icons, indents and truncation limits stay.
let z = scaler(13);

const INDEX_ONLY = "These lines exist only in the index";
// Changed-line [background, line number] colours: opaque and saturated, as Claude Code's diff draws them; the set
// follows the drawn theme's background, whatever the appearance setting says.
const CHANGED = { dark: { "-": ["#3d0100", "#dc5a5a"], "+": ["#022800", "#50c850"] }, light: { "-": ["#ffd7d5", "#b42318"], "+": ["#d3f5d1", "#1a7f37"] } };
const darkColour = (hex) => { const n = parseInt(hex.slice(1, 7), 16); return (n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114 < 128000; };

export default class Changes extends View {
  init(given, cx) {
    // As a pane (opened from the panel) it stays on the repo it was opened for instead of following focus.
    this.pinned = given?.root ? { cwd: given.root, on: given.on ?? null } : null;
    // In the Git or PRs panel it shows that panel's pick as the side panel `panel`.
    this.source = SOURCES[props()?.source] ? props().source : null; this.src = SOURCES[this.source];
    this.selection = this.src?.selection; this.panel = props()?.panel ?? "changes"; this.listPart = this.src?.list ?? "list";
    const mode = this.source ?? (this.pinned ? "pane" : "panel");
    this.roots = new Map(); this.parts = {};
    this.splitKey = `split:${mode}`; this.scopeKey = `scope:${mode}`;
    this.split = localStorage.getItem(this.splitKey) !== "false";
    this.scope = given?.scope ?? localStorage.getItem(this.scopeKey) ?? "work";
    // The list's height share (null: fits its files) and width share are kept apart, so moving it keeps both.
    this.listKey = `list:${mode}`; this.side = sideOf(localStorage.getItem(`${this.listKey}:side`));
    this.share = { down: shareOf(localStorage.getItem(this.listKey), null), across: shareOf(localStorage.getItem(shareKey(this.listKey, "across")), 5 / 12) };
    this.place = this.placeKey(); this.context = this.key(); this.open = given?.open ?? null;
    this.picked = null; this.files = []; this.rows = []; this.pairs = []; this.diffChars = 0; this.message = ""; this.handle = cx.focus_handle();
    // A line range picked in the diff, what copying it reads (`copy`, the shown content), the rows' generation (list
    // keys carry it) and short commit ids by repo and id.
    this.diffFocus = cx.focus_handle(); this.textMode = false; this.sel = null; this.copy = null; this.rowsGen = 0; this.shorts = new Map();
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.collapsed = new Map();
    this.query = ""; this.findInput = InputState.new({ placeholder: "Find changed file" });
    this.findInput.on("change", (_e, cx) => { this.query = this.findInput.value().trim(); cx.notify(); });
    this.findInput.on("submit", (_e, cx) => { const first = this.shown()[0]; if (first && this.open !== first.path) this.pick(first.path, cx); });
    this.findInput.on("focus", (_e, cx) => { this.findFocused = this.findLanded = true; cx.notify(); });
    this.findInput.on("blur", (_e, cx) => { this.findFocused = false; cx.notify(); });
    this.refresh(cx);
    // A commit never changes: its copy refreshes only when the pick or the repo does, or to retry a failed read while
    // shown.
    cx.timer.every(10000, (cx) => { if (!this.source || (this.retry && panelShown(this.panel))) this.refresh(cx); });
  }

  where() { return this.pinned ?? location(); }
  // The pick this copy follows; my-github's pull request only while its space is the one shown.
  following() {
    const pick = this.source && shared(this.selection);
    return pick && this.source === "pr" && pick.space && pick.space !== spaces().find((s) => s.active)?.id ? null : pick;
  }
  // The Git copy keys by the repo a folder resolved to, so focus moving inside one repo keeps the view.
  repoOf(where) { return (this.source && this.roots.get(JSON.stringify(where))) || where; }
  placeKey() { return JSON.stringify(this.repoOf(this.where())); }
  key() {
    const pick = this.following();
    // The pick's identity as well as its gen: a reloaded publisher counts gens from the start again.
    const scope = this.source ? `${this.source}:${JSON.stringify(pick && [pick.on, pick.root, pick.repo, pick.number, pick.sha, pick.base, pick.gen])}` : this.scope;
    return JSON.stringify({ ...this.repoOf(this.where()), scope });
  }

  setScope(scope, cx) {
    // A commit or fetch reports into the scope it started in.
    if (scope === this.scope || this.busy || this.fetching) return;
    this.scope = scope;
    localStorage.setItem(this.scopeKey, scope);
    cx.notify();
  }

  fetchBase(cx) {
    if (this.source || !this.base || !this.root || this.fetching || this.context !== this.key()) return;
    const root = this.root, on = this.on, context = this.context, branch = this.base.slice("origin/".length);
    this.fetching = true; this.note = null; this.baseCache = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["fetch", "--quiet", "origin", branch], { cwd: root, on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) { if (this.key() === context) this.note = { text: `Fetch failed: ${e}` }; }
      finally { this.fetching = false; this.again = true; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  // The pull request's missing tips, by id from the repo's GitHub remote: objects only (prFetch).
  fetchPr(cx) {
    const c = this.picked;
    if (!c?.missing?.length || !c.fetchUrl || this.fetching || this.context !== this.key()) return;
    const root = this.root, on = this.on, context = this.context;
    this.fetching = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", prFetch(c.fetchUrl, c.missing), { cwd: root, on });
        if (r.code !== 0) throw failure(r);
      } catch (e) { if (this.key() === context) this.note = { text: `Fetch failed (git): ${e.message ?? e}` }; }
      finally { this.fetching = false; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  // Text view: the shown diff in a readonly editor, for selecting any text. Its state is made by syncText.
  toggleText(cx) {
    this.textMode = !this.textMode;
    if (!this.textMode) { this.textState?.release(); this.textState = this.textKey = this.textValue = null; this.diffFocus.focus(); }
    cx.notify();
  }

  // A state can't be made during render, so render hands new rows or a look change to a timer. A refresh that finds the
  // same text keeps the editor, with its selection and scroll.
  syncText(mono, t, cx) {
    if (!this.textMode) return;
    const syntax = editorSyntax(t), look = `${this.open}|${mono.family}|${mono.size}|${JSON.stringify(syntax)}`, key = `${this.rowsGen}|${look}`;
    if (key === this.textKey) return;
    this.textKey = key;
    cx.timer.after(0, (cx) => {
      if (!this.textMode) return;
      const value = diffText(this.rows, this.copy?.sides);
      if (value === this.textValue && look === this.textLook) return;
      this.textState?.release();
      this.textState = EditorState.new({ language: editorLanguage(this.open ?? "", value), readonly: true, value, font_family: mono.family, font_size: mono.size, line_numbers: false, folding: false, syntax });
      this.textValue = value; this.textLook = look;
      cx.notify();
    });
  }

  toggleSplit(cx) {
    this.split = !this.split;
    localStorage.setItem(this.splitKey, String(this.split));
    cx.notify();
  }

  openPane() {
    if (!this.root || this.context !== this.key()) return;
    run("pane.split", { direction: "right", mod: "my-changes", props: { root: this.root, on: this.on, open: this.open, scope: this.scope, code_font_size: props()?.code_font_size } });
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          // A fetch refreshes once when it ends; its own .git writes would only refresh against stale refs.
          if (this.watched === root && !this.fetching) this.refresh(cx);
        }
      } catch { this.watched = null; }
    });
  }

  refresh(cx) {
    if (this.loading || this.busy) return;
    this.again = false;
    const { cwd, on } = this.where(), context = this.key();
    if (context !== this.context) {
      this.context = context; this.base = null; this.from = null; this.revs = null; this.files = []; this.picked = null;
      this.setLines([]); this.error = null; this.retry = false; this.note = null; this.closed = false; this.limited = false;
      // A scope switch keeps the repo, its watch, the commit message and the selected file.
      const place = this.placeKey();
      if (place !== this.place) {
        this.place = place; this.root = null; this.open = null; this.baseCache = null;
        this.message = ""; this.input.set_value(""); this.watched = null;
      }
    }
    // An added repo's pull request that no remote of this clone has: nothing to diff or fetch here.
    const pick = this.source === "pr" && this.following();
    if (pick && !pick.root) { this.root = null; this.open = null; this.files = []; this.setLines([]); this.error = `Local diff unavailable: ${pick.repo} has no clone here`; return; }
    if (!cwd) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        // A cached root is trusted while the pick agrees with it; a pick for another repo asks again (a folder can
        // become a repo of its own).
        const folder = JSON.stringify({ cwd, on }), known = this.source && this.roots.get(folder), pick = known && this.following();
        const trusted = known && (!pick || (pick.root === known.root && pick.on === known.on));
        const top = trusted ? { code: 0, stdout: known.root } : await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (this.source) { if (top.code === 0) this.roots.set(folder, { root: top.stdout.trim(), on }); else this.roots.delete(folder); }
        if (this.key() !== context) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.setLines([]); this.open = null; this.error = "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        if (this.source) return await this.loadCommit(root, on, context, cx);
        const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
        if (status.code !== 0) throw new Error(status.stderr);
        const head = await git(["rev-parse", "--verify", "HEAD"]);
        // Branch scope diffs the working tree against where the branch left the base, as a PR's "Files changed" does.
        // HEAD as its id, so the diff and a copied reference name the same commit while HEAD moves.
        let from = head.code === 0 ? head.stdout.trim() : null, base = null;
        if (this.scope === "branch") {
          if (!from) throw new Error("No commits yet");
          base = this.baseCache ??= await findBase(git);
          const mb = await git(["merge-base", base, "HEAD"]);
          if (mb.code !== 0) throw new Error(`No common history with ${base}`);
          from = mb.stdout.trim();
        }
        const results = from ? [await git(["diff", from, "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) if (result.code !== 0) throw new Error(result.stderr);
        const stats = parseNumstat(results.map((r) => r.stdout));
        let changed = status.stdout.split("\0").filter(Boolean).map((entry) => {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          return { path, status: conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M", fresh };
        });
        if (base) {
          const names = await git(["diff", from, "--name-status", "-z", "--no-renames"]);
          if (names.code !== 0) throw new Error(names.stderr);
          const tracked = parseNameStatus(names.stdout);
          // Status knows conflicts and untracked files; an untracked file recreated over a deleted one shows once, as new.
          const rows = new Map(tracked.map((f) => [f.path, f]));
          for (const f of changed) if (f.fresh || f.status === "U") rows.set(f.path, f);
          changed = [...rows.values()];
        }
        const files = statFiles(changed, stats);
        // An unborn repo diffs the index: its old lines are in no commit (false).
        const revs = { old: from ? await this.shortSha(git, root, from) : false, new: null };
        if (this.key() !== context) return;
        this.root = root; this.on = on; this.from = from; this.revs = revs; this.base = base; this.files = files; this.limited = changed.length > 1000; this.error = null;
        this.watch(root, cx);
        await this.showFiles(context, cx, () => "Cannot preview this diff (too large or unreadable)");
      } catch (e) { if (this.key() === context) { this.error = String(e); this.retry = true; } }
      finally {
        this.loading = false;
        // A fetch that ended mid-refresh needs one more pass against its new refs.
        if (this.again) this.refresh(cx);
        cx.notify();
      }
    });
  }

  // The first file's diff shows until you pick another; one no longer changed closes.
  async showFiles(context, cx, failText) {
    const files = this.files;
    if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; this.setLines([]); }
    if (!this.open && !this.closed && files.length) this.open = files[0].path;
    if (this.open) {
      try { await this.load(this.open, context, cx); }
      catch (e) { if (this.key() === context) this.setLines([failText(e)]); }
    }
  }

  // The pick, when it is for this repo: my-git's commit against its first parent (nothing, for a root commit), or
  // my-github's pull request head against where it left its base.
  async loadCommit(root, on, context, cx) {
    const pick = this.following(), commit = pick?.on === on && pick?.root === root ? pick : null, pr = this.source === "pr";
    const git = (args) => exec("git", [...HISTORY, ...args], { cwd: root, on });
    let files = [], changed = [], base = null, revs = null;
    try {
      if (commit) base = pr ? await prBase(git, commit.sha, commit.base) : await commitBase(git, commit.sha, commit.parents);
      if (base && !base.unavailable) {
        const tree = (...options) => git([...treeDiff(base, commit.sha, ...options), "--"]);
        const [names, numbers] = await Promise.all([tree("--name-status", "-z"), tree("--numstat", "-z")]);
        for (const r of [names, numbers]) if (r.code !== 0) throw failure(r);
        changed = parseNameStatus(names.stdout); files = statFiles(changed, parseNumstat([numbers.stdout]));
      }
      if (files.length) {
        const [old, now] = await Promise.all([base.parent && this.shortSha(git, root, base.parent), this.shortSha(git, root, commit.sha)]);
        revs = { old, new: now };
      }
    } catch (e) { throw new Error(`Preview unavailable: ${e.message ?? e}`); }
    if (this.key() !== context) return;
    // A pull request's missing tips can arrive from a fetch elsewhere; its other reasons last until it changes.
    const tips = base?.missing?.map((s) => `${s === commit.sha ? "head" : "base"} ${s.slice(0, 7)}`).join(" and ");
    this.retry = Boolean(tips);
    this.root = root; this.on = on; this.picked = commit && { ...commit, ...base, tips }; this.revs = revs; this.files = files; this.limited = changed.length > 1000;
    this.error = !base?.unavailable ? null : !pr ? `Parent object unavailable: ${base.parent.slice(0, 7)} is not in this clone`
      : tips ? `Pull request ${tips} ${base.unavailable}${commit.fetchUrl ? ": Fetch it above" : ""}` : `Comparison unavailable: ${base.unavailable}`;
    await this.showFiles(context, cx, (e) => `Preview unavailable: ${e.message ?? e}`);
  }

  async load(path, context, cx) {
    // Only the newest load publishes: a refresh can start another load of the same file before this one ends.
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on, lang = languageOf(path), gen = this.loads = (this.loads ?? 0) + 1;
    if (!file) return;
    // source: what the lexer reads for both sides, a fresh file's text or the whole-file diff; full: that diff's rows,
    // for revealing unchanged lines around the changes.
    // sides: each side's whole original lines, for copying; snapshot: the content a selection belongs to.
    let lines, source = null, full = null, sides = null, snapshot;
    if (!this.picked && (file.fresh || (!this.from && file.status === "A"))) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        snapshot = text; sides = { old: null, new: text.replace(/\n$/, "").split("\n") };
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
        source = { kind: "fresh", text };
      }
    } else {
      const c = this.picked, diff = c ? [...HISTORY, ...treeDiff(c, c.sha, "-p")]
        : [...READ, "diff", ...(this.from ? [this.from] : []), "--no-ext-diff", "--no-textconv", "--no-color"];
      // The same diff as one whole-file hunk gives each side's lexical state from line 1, so a hunk that starts inside
      // a comment or string colours right, and holds the unchanged lines to reveal. Failing that, the diff draws
      // uncoloured and without them. A file without a language fetches it only when it may be short enough to reveal.
      const fetchWhole = () => exec("git", [...diff, "--unified=100000000", "--", path], { cwd: root, on }).catch(() => null);
      const whole = lang ? fetchWhole() : null;
      const r = await exec("git", [...diff, "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [c ? "No text diff (binary, mode-only or submodule change)" : file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
      const w = first >= 0 && await (whole ?? (hunkEnd(lines) <= 20000 ? fetchWhole() : null));
      if (w?.code === 0) {
        if (lang) source = { kind: "diff", text: w.stdout };
        // A refresh mostly finds the same diff: its rows, painted, are kept.
        if (this.fullMemo?.text !== w.stdout) this.fullMemo = { text: w.stdout, ...fullRows(w.stdout) };
        full = this.fullMemo.rows; sides = this.fullMemo.sides ?? null;
      }
      // The compact diff shows when the whole one has no rows: both reads then make the content, and the whole one's
      // sides count only where every shown line agrees with them.
      snapshot = full ? this.fullMemo.text : `${r.stdout}\0${w?.code === 0 ? w.stdout : ""}`;
      if (!full && sides && !sidesMatch(diffRows(lines.slice(0, 1500)), sides)) sides = null;
    }
    const current = () => this.key() === context && this.open === path && gen === this.loads;
    if (!current()) return;
    const cached = lang && source && this.cached(source, lang);
    if (this.revealOf !== `${context}|${path}`) { this.revealOf = `${context}|${path}`; this.reveal = new Map(); this.revealTag = (this.revealTag ?? 0) + 1; }
    const shown = lines.slice(0, 1500).map(cutLine);
    if (lines.length > 1500) shown.push("… showing the first 1,500 diff lines");
    const prev = this.copy;
    if (full) this.showFull(full, cached); else this.setLines(shown, cached);
    this.setCopy(prev, path, snapshot ?? lines.join("\n"), sides);
    // New colours are lexed in a task of their own, once this one has ended: Herdr interrupts a task after 500 ms, and
    // an interrupted refresh would never clear `loading`. The whole diff's rows are the ones on screen, whatever was
    // revealed since, so painting them is enough.
    if (lang && source && !cached) cx.timer.after(0, (cx) => {
      if (!current()) return;
      const colours = this.colour(source, lang);
      paint(full ?? this.rows, colours);
      cx.notify();
    });
  }

  // Lexing is the slow part of a load, and a refresh mostly reloads the same file unchanged.
  cached({ kind, text }, lang) {
    const c = this.coloured;
    return c?.lang === lang && c.kind === kind && c.text === text ? c.sides : null;
  }

  colour({ kind, text }, lang) {
    const c = this.cached({ kind, text }, lang);
    if (c) return c;
    const memo = this.fullMemo?.text === text && this.fullMemo.sides;
    const sides = kind === "fresh" ? { old: [], new: text.replace(/\n$/, "").split("\n") } : memo || wholeSides(text);
    this.coloured = { lang, kind, text, sides: colourSides(sides, lang) };
    return this.coloured.sides;
  }

  setLines(lines, coloured) {
    this.full = null; this.copy = null;
    this.setRows(diffRows(lines), coloured);
  }

  // The whole-file diff's rows, shown as the reveals open them; `rows` are kept painted for the reveals to come.
  showFull(rows, coloured) {
    this.full = rows;
    if (coloured) paint(rows, coloured);
    this.setRows(diffView(rows, this.reveal, `${this.revealTag}:`).rows);
  }

  setRows(rows, coloured) {
    if (coloured) paint(rows, coloured);
    this.rows = rows; this.pairs = splitRows(rows); this.rowsGen++;
    this.diffChars = rows.reduce((n, row) => Math.max(n, row.text.length), 0);
  }

  expand(key, cx) {
    const row = this.full && this.rows.find((r) => r.key === key), next = revealFor(row, this.reveal);
    if (!next) return;
    this.reveal.set(row.gap, next);
    this.showFull(this.full);
    cx.notify();
  }

  // A commit's short id, unique in its repo; its full id if Git cannot say.
  async shortSha(git, root, sha) {
    const key = `${root}\0${sha}`;
    if (!this.shorts.has(key)) {
      const r = await git(["rev-parse", "--short", sha]);
      this.shorts.set(key, r.code === 0 ? r.stdout.trim() : sha);
    }
    return this.shorts.get(key);
  }

  // What copying reads for the shown file. The selection survives a refresh to the same content and revisions; anything
  // else drops it. `prev`: the copy before setLines cleared it.
  setCopy(prev, path, snapshot, sides) {
    const revs = this.revs, same = prev?.path === path && prev.snapshot === snapshot && prev.revs?.old === revs?.old && prev.revs?.new === revs?.new;
    if (!same) { this.sel = null; this.status = null; }
    this.copy = { path, snapshot, sides, revs };
  }

  // No revisions known: the lines may be a commit's, so no reference rather than a working-tree one.
  referenceOf(sel) {
    const copy = this.copy;
    return reference(copy.path, sel, sel && (copy.revs ? copy.revs[sel.side] : false));
  }

  selectedLines() { return this.copy ? this.sel : null; }

  // A press says what the click on a row that follows it can't: shift, and the column.
  pressDiff(event) {
    const { local_position: at, bounds } = event;
    this.press = { shift: event.modifiers.shift, half: at && bounds && at.x < bounds.width / 2 ? "left" : "right" };
    this.diffFocus.focus();
  }

  // A row's list key carries the rows' generation, so a click on a row drawn before they were replaced does nothing.
  clickRow(listKey, cx) {
    const at = listKey.indexOf("|"), key = listKey.slice(at + 1), press = this.press;
    this.press = null;
    if (listKey.slice(0, at) !== String(this.rowsGen)) return;
    const item = (this.split ? this.pairs : this.rows).find((r) => r.key === key);
    if (item?.dir) return this.expand(key, cx);
    if (!press || !this.copy) return;
    const sel = this.selectedLines(), picked = pickLine(item, { split: this.split, half: press.half, extendOld: press.shift && sel?.side === "old" });
    const next = nextSelection(sel, picked, press.shift);
    if (!next || next === sel) return;
    if (!this.copy.sides?.[next.side] && hiddenCount(this.rows, next)) {
      this.status = { text: "Cannot select across unavailable lines; select within one displayed range", error: true };
    } else { this.sel = next; this.status = null; }
    cx.notify();
  }

  copyOut(kind, cx) {
    const sel = this.selectedLines(), copy = this.copy;
    if (!copy || (kind === "text" && !sel)) return;
    let text, done;
    if (kind === "reference") {
      text = this.referenceOf(sel);
      done = text ? "Copied reference" : INDEX_ONLY;
    } else {
      const out = selectedText(copy.sides?.[sel.side], this.rows, sel);
      text = out.text; done = out.reason ?? `Copied ${lineCount(sel)}`;
    }
    if (text != null) cx.write_to_clipboard(text);
    this.status = { text: done, error: text == null };
    cx.notify();
  }

  clearSelection(cx) {
    this.sel = null; this.status = null;
    cx.notify();
  }

  pick(path, cx) {
    this.open = this.open === path ? null : path; this.setLines([]); this.note = null; this.revealOf = null;
    // Picked from find results: its folders open, so it shows in the tree once find closes.
    const collapsed = this.collapsedHere();
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) collapsed.delete(path.slice(0, at));
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(path, context, cx); }
      catch (e) { if (this.key() === context && this.open === path) this.note = { text: `Cannot preview this diff (too large or unreadable): ${e}`, part: "diff" }; }
      cx.notify();
    });
    cx.notify();
  }

  // Folders closed in this place and scope; all open at first.
  collapsedHere() {
    if (!this.collapsed.has(this.context)) this.collapsed.set(this.context, new Set());
    return this.collapsed.get(this.context);
  }

  toggleFolder(path, cx) {
    const collapsed = this.collapsedHere();
    if (!collapsed.delete(path)) collapsed.add(path);
    cx.notify();
  }

  // The list's rows: the folder tree, or while finding, the ranked matches with their folders.
  listRows() {
    if (this.query) return this.shown().map((file) => ({ file, depth: 0 }));
    if (this.treeOf !== this.files) { this.treeOf = this.files; this.tree = fileTree(this.files); }
    return treeRows(this.tree, this.collapsedHere());
  }

  treeRow(id, depth, t, z) {
    return h_flex().id(id).h(z(28)).flex_none().pl(6 + depth * 12).pr(6).gap(4).items_center().rounded(7).cursor_pointer().hover((s) => s.bg(t.hover));
  }

  fileRow(f, depth, t, z) {
    const parts = f.path.split("/"), name = parts.pop(), folder = this.query && parts.length ? parts.join("/") + "/" : "";
    return this.treeRow(`change-file-${f.path}`, depth, t, z).when(this.open === f.path, (e) => e.bg(t.selected)).on_click((_e, cx) => this.pick(f.path, cx))
      .child(div().w(12).flex_none())
      .child(svg("mods/my-changes/file.svg").size(14).flex_none().text_color(t.muted))
      // The counts wrap below the clipped row when the name needs their room, and come back once it is wide enough.
      .child(h_flex().flex_1().min_w(0).h_full().flex_wrap().content_start().overflow_hidden().gap(4)
        .child(h_flex().flex_auto().min_w(0).max_w_full().h_full().child(div().text_color(t.dim).truncate().child(folder)).child(div().min_w(0).truncate().child(name)))
        .child(h_flex().flex_none().h_full().gap(4).text_size(z(11))
          .when(f.add > 0, (e) => e.child(div().text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_color(t.ansi1).child(`−${f.del}`)))))
      .child(div().w(z(10)).flex_none().text_size(z(11)).text_color(f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked).child(f.status));
  }

  folderRow(row, t, z) {
    const open = !this.collapsedHere().has(row.dir);
    return this.treeRow(`change-dir-${row.dir}`, row.depth, t, z).on_click((_e, cx) => this.toggleFolder(row.dir, cx))
      .child(svg(`mods/my-changes/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(svg("mods/my-changes/folder.svg").size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(row.name));
  }

  shown() {
    if (this.found?.files !== this.files || this.found.query !== this.query) this.found = { files: this.files, query: this.query, list: findPaths(this.files, this.query, (f) => f.path) };
    return this.found.list;
  }

  // Focused again a moment later unless it landed, as Herdr's own dialogs do: a row mounted by this render may not
  // take it at once.
  openFind(cx) {
    this.finding = true; this.findLanded = false; this.findPlace = this.placeKey(); this.findInput.focus();
    const at = here();
    cx.timer.after(600, () => { if (this.finding && !this.findLanded && here() === at && panelShown(this.panel)) this.findInput.focus(); });
  }

  // Escape gives the keyboard back to the pane it came from.
  closeFind(back = false) {
    this.finding = false; this.query = ""; this.findInput.set_value("");
    const f = focused();
    if (back && (f?.pane || f?.terminal)) run("pane.focus", f.pane ? { pane: f.pane } : { terminal: f.terminal });
  }

  findRow(t, count) {
    return h_flex().id("find").flex_none().px(10).py(5).gap(6).items_center().border_b(1).border_color(t.border).text_size(z(11)).text_color(t.dim)
      .child(div().id("find-box").flex_1().min_w(0).h(z(24)).px(8).flex().items_center().rounded(6).border_1().border_color(this.findFocused ? t.accent : t.border).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.findInput).h_full().text_size(z(11)).text_color(t.foreground)))
      .child(div().flex_none().child(count))
      .child(this.headerButton("find-close", "mods/my-changes/x.svg", false, "Close find (Esc)", (cx) => { this.closeFind(); cx.notify(); }, t));
  }

  commit(cx) {
    if (this.source || !this.message.trim() || !this.root || this.busy || this.loading || this.context !== this.key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.key() === context) { this.message = ""; this.input.set_value(""); }
      } catch (e) { if (this.key() === context) this.note = { text: `Commit failed: ${e}`, part: "commit" }; }
      finally { this.busy = false; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  // An absent line (the empty side of a split row) is shaded.
  lineCell(line, number, t, runs, mono, selected = false) {
    const [band, numbers] = selected ? [t.selected, t.foreground] : this.changed[line?.tint ?? line?.kind] ?? [line ? null : t.raised + "60", t.dim];
    return h_flex().gap(10).when(Boolean(band), (e) => e.bg(band))
      .child(div().w(mono.numbers).flex_none().text_right().text_color(numbers).child(number === undefined ? "" : String(number)))
      .child(runs ? h_flex().flex_1().min_w(0).overflow_hidden().children(runs.map(([text, category]) =>
        div().flex_none().whitespace_nowrap().when(Boolean(COLORS[category]), (e) => e.text_color(t[COLORS[category]])).child(text)))
        : div().flex_1().min_w(0).truncate().child(line?.text ?? ""));
  }

  diffRow(row, t, mono, sel) {
    // A header above hidden lines, and the row after a change above them, reveal them when clicked (`expand`).
    if (row.kind === "@" || row.kind === "more") {
      const action = Boolean(row.dir);
      return div().w_full().px(12).h(mono.row).flex_none().truncate().bg(t.raised).text_color(action ? t.accent : t.dim).when(action, (e) => e.cursor_pointer()).child(row.text);
    }
    // A context line in an old-side selection shows its old number: the one copied.
    const old = row.kind === "-" || (row.kind === " " && selects(sel, "old", row.old)), side = old ? "old" : "new", number = lineOn(row, side);
    return this.lineCell(row, number, t, old ? row.oldRuns : row.newRuns, mono, selects(sel, side, number)).w_full().h(mono.row).flex_none();
  }

  splitRow(pair, t, mono, sel) {
    if (!("left" in pair)) return this.diffRow(pair, t, mono, sel);
    return h_flex().w_full().h(mono.row).flex_none()
      .child(this.lineCell(pair.left, pair.left?.old, t, pair.left?.oldRuns, mono, selects(sel, "old", pair.left?.old)).flex_1().min_w(0).h_full())
      .child(div().w(1).h_full().flex_none().bg(t.border))
      .child(this.lineCell(pair.right, pair.right?.new, t, pair.right?.newRuns, mono, selects(sel, "new", pair.right?.new)).flex_1().min_w(0).h_full());
  }

  // The shown file's reference, with the selection's side and size, and the copy buttons, below the diff. A button whose
  // copy can't happen is off, its reason in its tooltip.
  copyBar(sel, t, dz) {
    const copy = this.copy, ref = this.referenceOf(sel), why = sel ? textReason(copy.sides?.[sel.side], this.rows, sel) : "Select lines to copy their text";
    let size = "Click a line to select it, shift-click to extend";
    if (sel) {
      const hidden = hiddenCount(this.rows, sel);
      size = `${lineCount(sel)}${hidden ? `, including ${hidden} hidden` : ""}`;
    }
    const button = (id, label, tip, off, onClick) => div().id(id).flex_none().h(dz(22)).px(8).flex().items_center().rounded(6).border_1().border_color(t.border)
      .tooltip(off ?? tip).when(Boolean(off), (e) => e.text_color(t.dim)).when(!off, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(cx))).child(label);
    return h_flex().id("copy-bar").flex_none().px(10).py(4).gap(6).items_center().border_t(1).border_color(t.border).text_size(dz(11)).text_color(t.muted)
      .when(Boolean(sel), (e) => e.child(div().flex_none().text_color(t.dim).child(sel.side === "old" ? "Old" : "New")))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(ref ?? `${copy.path}, in the index`))
      .child(div().flex_none().max_w(260).truncate().when(Boolean(this.status?.error), (e) => e.text_color(t.ansi1)).child(this.status?.text ?? size))
      .child(button("copy-reference", "Copy reference", "Copy the file and lines (ctrl-shift-c)", ref ? null : INDEX_ONLY, (cx) => this.copyOut("reference", cx)))
      .child(button("copy-text", "Copy text", "Copy the lines' text (ctrl-c)", why, (cx) => this.copyOut("text", cx)))
      .when(Boolean(sel), (e) => e.child(button("copy-clear", "×", "Clear the selection (escape)", null, (cx) => this.clearSelection(cx))));
  }

  startDrag(cx) {
    this.drag = true;
    cx.stop_propagation(); cx.notify();
  }

  moveList(cx) {
    this.side = nextSide(this.side);
    localStorage.setItem(`${this.listKey}:side`, this.side);
    cx.notify();
  }

  // The drag cover spans the list and the diff, so the pointer's place in it is the list's share.
  dragTo(event, cx) {
    const share = this.drag && shareAt(this.side, event.local_position, event.bounds), { axis } = SIDES[this.side];
    if (!share || share === this.share[axis]) return;
    this.share[axis] = share; cx.notify();
  }

  endDrag(cx) {
    if (!this.drag) return;
    this.drag = false;
    const { axis } = SIDES[this.side];
    // A press with no move leaves a list that still fits its files as it is.
    if (this.share[axis]) { this.share[axis] = twelfth(this.share[axis]); localStorage.setItem(shareKey(this.listKey, axis), String(this.share[axis])); }
    cx.notify();
  }

  headerButton(id, icon, active, tip, onClick, t, spinning = false) {
    return div().id(id).size(24).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .bg(active ? t.selected : t.background).text_color(active ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
      .tooltip(tip).on_click((_e, cx) => onClick(cx)).child(spinning ? svg("mods/my-changes/spinner.svg").size(14).spin(900) : svg(icon).size(14));
  }

  scopeBar(t) {
    const chip = (scope, label) => div().id(`scope-${scope}`).h(z(22)).px(8).flex().items_center().rounded(6).cursor_pointer()
      .when(this.scope === scope, (e) => e.bg(t.selected).text_color(t.foreground)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.setScope(scope, cx)).child(label);
    return h_flex().h(z(34)).flex_none().px(10).gap(4).items_center().border_b(1).border_color(t.border).text_size(z(11)).text_color(t.muted)
      .child(chip("work", "Uncommitted")).child(chip("branch", "Branch"))
      .child(div().flex_1())
      .when(this.scope === "branch" && Boolean(this.base), (e) => e
        .child(div().min_w(0).truncate().text_color(t.dim).child(`vs ${this.base}`))
        .child(this.headerButton("changes-fetch", "mods/my-changes/fetch.svg", false, this.fetching ? "Fetching…" : "Fetch origin", (cx) => this.fetchBase(cx), t, this.fetching)));
  }

  // The picked commit, in the scope bar's place: what the diff below compares.
  commitLine(t) {
    const c = this.picked, against = !c ? "" : !c.parent ? "root commit" : c.merge ? "vs first parent" : "";
    return h_flex().id("commit-line").h(z(34)).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).text_size(z(11)).text_color(t.muted)
      .when(Boolean(c), (e) => e.tooltip(`${c.sha}\n${c.subject}\n${c.author} · ${c.date}`)
        .child(div().flex_none().text_color(t.dim).child(c.sha.slice(0, 7)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(c.subject))
        .when(Boolean(against), (e) => e.child(div().flex_none().px(5).rounded(4).border_1().border_color(t.border).text_color(t.dim).child(against)))
        .child(div().flex_none().max_w(100).truncate().child(c.author)))
      .when(!c, (e) => e.child(div().text_color(t.dim).child("Pick a commit above")));
  }

  // The open pull request, in the scope bar's place. Its title and base name come from the current pick: a same-gen
  // pick changed only those, without a new diff.
  prLine(t) {
    // A pick with no clone (an added repo's) shows its number and title only.
    const c = this.picked, pick = this.following(), p = c ? (pick?.gen === c.gen ? pick : c) : pick && !pick.root ? pick : null;
    return h_flex().id("pr-line").h(z(34)).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).text_size(z(11)).text_color(t.muted)
      .when(Boolean(p), (e) => e.child(div().flex_none().text_color(t.dim).child(`#${p.number}`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(p.title)))
      .when(Boolean(c), (e) => e.tooltip(`#${p.number} ${p.title}\nhead ${c.sha}\nbase ${p.baseRef} ${c.base}${c.parent ? `\nmerge base ${c.parent}` : ""}`)
        .when(Boolean(c.parent), (e) => e.child(div().flex_none().max_w(160).truncate().px(5).rounded(4).border_1().border_color(t.border).text_color(t.dim)
          .child(`vs ${p.baseRef} @ ${c.parent.slice(0, 7)}`)))
        .when(Boolean(c.tips && c.fetchUrl), (e) => e.child(this.headerButton("pr-fetch", "mods/my-changes/fetch.svg", false,
          this.fetching ? "Fetching…" : `Fetch ${c.tips} from GitHub`,
          (cx) => this.fetchPr(cx), t, this.fetching))))
      .when(!p, (e) => e.child(div().text_color(t.dim).child(pick ? "Loading…" : "Pick a pull request above")));
  }

  render(cx) {
    z = scaler(panelSize(this.panel));
    if (this.key() !== this.context) this.refresh(cx);
    // A row belongs to the place it opened for; a scope switch keeps it.
    if (this.finding && this.findPlace !== this.placeKey()) this.closeFind();
    // In the PRs panel the find key finds pull requests; this list's find has its own button.
    const request = !this.pinned && this.source !== "pr" && findRequest(this.panel);
    if (request && request.id !== this.findId) {
      this.findId = request.id; this.openFind(cx);
      setShared("panel.find", null);
    }
    const shown = this.shown(), rows = this.listRows();
    const t = theme(), add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const diffPx = partPx(this.panel, "diff"), mono = codeMetrics(diffPx), dz = scaler(diffPx), lz = scaler(partPx(this.panel, this.listPart)), cz = scaler(partPx(this.panel, "commit"));
    const part = (box, content, opts) => sizedPart(box, content, { ui: this.parts, panel: this.panel, t, hide: this.drag, ...opts });
    const { direction, axis, cursor } = SIDES[this.side], across = axis === "across", share = this.share[axis];
    const listBox = across ? v_flex().flex_none().min_h(0).h_full().w(`${share * 100}%`)
      : v_flex().flex_none().h(share ? `${share * 100}%` : Math.min(lz(200), Math.max(44, rows.length * lz(28) + 12)));
    const divider = across ? div().w(5).h_full().flex().justify_center().child(div().w(1).h_full().bg(t.border))
      : div().h(5).w_full().flex().flex_col().justify_center().child(div().h(1).w_full().bg(t.border));
    // A note shows in the part it is about; one about the whole panel (a failed fetch) at the panel's size.
    const noted = (owner) => Boolean(this.note) && (this.note.part ?? null) === owner;
    const note = (size) => div().px(10).pb(8).text_size(size).text_color(t.ansi1).child(this.note.text);
    this.changed = CHANGED[darkColour(t.background) ? "dark" : "light"];
    const enabled = Boolean(this.message.trim() && this.root && !this.busy && !this.loading);
    const nothing = this.src ? (this.picked ? this.src.empty : this.src.none) : this.base ? `No changes vs ${this.base}` : "No uncommitted changes";
    const sel = this.selectedLines();
    this.syncText(mono, t, cx);
    const text = Boolean(this.open && this.textState);
    const [items, draw] = this.split ? [this.pairs, (p, t) => this.splitRow(p, t, mono, sel)] : [this.rows, (r, t) => this.diffRow(r, t, mono, sel)];
    const list = !text && v_virtual_list("changes-diff", items.length, mono.row, (i) => `${this.rowsGen}|${items[i].key}`, (range) => items.slice(range.start, range.end).map((item) => draw(item, t))).size_full()
      .on_item_click((key, cx) => this.clickRow(key, cx));
    return v_flex().id("changes").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(z(13)).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.findFocused) { this.closeFind(true); cx.stop_propagation(); cx.notify(); return; }
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(z(42)).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(this.src?.title ?? "Changes"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(z(10)).text_color(t.muted).child(this.query ? `${shown.length} of ${this.files.length} files` : `${this.files.length} files`))
        .child(div().flex_1()).child(div().text_size(z(11)).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(z(11)).text_color(t.ansi1).child(`−${del}`))
        .child(this.headerButton("changes-side", `mods/my-changes/panel-${this.side}.svg`, false, `List on the ${this.side} · move it`, (cx) => this.moveList(cx), t))
        .child(this.headerButton("changes-text", "mods/my-changes/text.svg", this.textMode, this.textMode ? "Diff view (escape)" : "Text view: select and copy any text", (cx) => this.toggleText(cx), t))
        .child(this.headerButton("changes-split", "mods/my-changes/columns.svg", this.split, this.split ? "Unified view" : "Side-by-side view", (cx) => this.toggleSplit(cx), t))
        .when(!this.pinned && !this.source, (e) => e.child(this.headerButton("changes-pane", "mods/my-changes/open-pane.svg", false, "Open in a pane", () => this.openPane(), t)))
        .when(this.source === "pr", (e) => e.child(this.headerButton("changes-find", "mods/workspace-chrome/search.svg", this.finding, this.finding ? "Close find" : "Find changed file",
          (cx) => { if (this.finding) this.closeFind(); else this.openFind(cx); cx.notify(); }, t))))
      .child(this.source === "pr" ? this.prLine(t) : this.source ? this.commitLine(t) : this.scopeBar(t))
      .when(Boolean(this.finding), (e) => e.child(this.findRow(t, this.query ? `${shown.length} found` : "")))
      .child(div().id("changes-body").flex()[direction]().flex_1().min_h(0).relative()
      .on_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .child(part(listBox,
        v_flex().id("changes-list").size_full().overflow_y_scrollbar().p(6)
          .children(rows.map((row) => row.file ? this.fileRow(row.file, row.depth, t, lz) : this.folderRow(row, t, lz)))
          .when(!shown.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : !this.root ? "No folder" : this.files.length ? "No matching changed files" : nothing))))
          .when(this.limited, el => el.child(div().px(6).py(4).text_size(lz(11)).text_color(t.dim).child("Showing the first 1,000 changed files"))),
        { part: this.listPart, label: this.query ? "Matches" : "Changed files" }))
      .child(divider.id("changes-divider").flex_none()[cursor]().on_mouse_down("left", (_e, cx) => this.startDrag(cx)))
      .child(part(v_flex().flex_1().min_w(0).min_h(0), v_flex().flex_1().min_h(0)
        .child(div().id("changes-diff-box").flex_1().min_h(0).relative().font_family(mono.family).text_size(mono.size).track_focus(this.diffFocus)
          .on_mouse_down("left", (e) => this.pressDiff(e))
          .on_key_down((e, cx) => {
            // The editor copies its own selection; escape goes back to the diff.
            if (text) { if (e.key === "escape") { this.toggleText(cx); cx.stop_propagation(); } return; }
            const { control, shift, alt } = e.modifiers;
            if (control && !alt && e.key.toLowerCase() === "c") { this.copyOut(shift ? "reference" : "text", cx); cx.stop_propagation(); }
            else if (e.key === "escape" && sel) { this.clearSelection(cx); cx.stop_propagation(); }
          })
          // In a horizontal scroller the list keeps its last measured width, leaving the side-by-side divider off centre.
          .child(text ? div().id("changes-text").size_full().pl(8).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Editor.new(this.textState).size_full()) : this.split ? list : div().id("changes-diff-x").size_full().overflow_x_scrollbar().child(div().w_full().min_w(Math.max(300, this.diffChars * mono.char + mono.numbers + 30)).h_full().child(list)))
          .when(!text, (e) => e.child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0()))
          .when(!this.open && this.files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_color(t.dim).child("Select a file to view its changes"))))
        .when(Boolean(this.open && this.copy && !text), (e) => e.child(this.copyBar(sel, t, dz)))
        .when(noted("diff"), (e) => e.child(note(dz(11)).pt(6))),
        { part: "diff", label: "Diff", code: mono.size }))
      // While dragging, a cover keeps the pointer's moves and release even over the diff.
      .when(Boolean(this.drag), (e) => e.child(div().id("changes-drag").absolute().inset_0()[cursor]()
        .on_mouse_move((ev, cx) => this.dragTo(ev, cx)).on_mouse_up("left", (_ev, cx) => this.endDrag(cx)).on_hover((inside, cx) => { if (!inside) this.endDrag(cx); }))))
      .when(noted(null), (e) => e.child(note(z(11)).pt(6)))
      .when(!this.source, (e) => e.child(part(v_flex().flex_none().border_t(1).border_color(t.border), v_flex()
        .when(noted("commit"), (e) => e.child(note(cz(11)).pt(8).pr(PILL_SLOT)))
        .child(h_flex().p(10).pr(PILL_SLOT).gap(8)
          .child(div().id("commit-message").flex_1().min_w(0).h(cz(32)).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(cz(12)).text_color(t.foreground)))
          .child(div().id("commit").h(cz(32)).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(cz(12)).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit"))),
        { part: "commit", label: "Commit box" })));
  }
}
