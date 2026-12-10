// Modified from Herdr's shipped `files` mod (Apache-2.0): tree and preview together, tree on any side.
// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, TextView } from "gpui-base";
import { languageOf, editorLanguage, editorSyntax } from "./syntax.js";
import { markdownDoc, overBytes } from "./doc.js";
import { grepArgs, parseGrep, fileLines, findInText, hitRange } from "./search.js";
import { sizedPart, panelSize, partPx, scaler, codeMetrics } from "./part-size.js";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, window, run, layout, shared, setShared } from "herdr";

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const PER_FOLDER = 500, TOTAL = 5000, FOUND = 200, SHOWN = 400000;
// reST goes to pandoc as one argument, which Linux caps at 128 KiB.
const RST_BYTES = 120 * 1024;
// Forms pandoc follows (spacing, case); the sandbox would drop the file, leaving the document incomplete.
const INCLUDE = /^[ \t]*\.\.[ \t]+include[ \t]*::/im;
// A splitter's share lands on the nearest twelfth when its drag ends, like the side panel's.
const twelfth = (share) => Math.min(11, Math.max(1, Math.round(share * 12))) / 12;
// far: the tree sits at the end of the body, so its share counts back from that edge.
const SIDES = { left: { direction: "flex_row", axis: "across" }, top: { direction: "flex_col", axis: "down" },
  right: { direction: "flex_row_reverse", axis: "across", far: true }, bottom: { direction: "flex_col_reverse", axis: "down", far: true } };

// This panel's text size (my-tabs' A−/A+ while it shows, px at zoom 1) sizes its header and find row; the list and the
// preview add their own offsets (part-size.js). Text, the heights around it and text columns scale from 13; icons,
// indents and truncation limits stay.
let z = scaler(13);

const previewMetrics = () => codeMetrics(partPx("files", "preview"));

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

// reST as GitHub Markdown, converted here from the loaded text, so a file on another machine needs no pandoc there.
async function rstToMarkdown(text) {
  try {
    const r = await exec("sh", ["-c", 'printf "%s" "$1" | pandoc --sandbox -f rst -t gfm', "rst", text], { timeout: 10000 });
    // For includes INCLUDE misses: the sandbox drops them with only a warning; its other warnings (translations) leave
    // the output whole.
    const missing = r.stderr.match(/Could not load include[^\n]*/)?.[0];
    if (r.code !== 0 || missing) return { note: missing ?? (r.stderr.trim().split("\n")[0] || `pandoc exited ${r.code}`) };
    const doc = markdownDoc(r.stdout);
    return doc.note ? { note: `${doc.note} as Markdown` } : doc;
  } catch (e) { return { note: `Cannot run pandoc (${e?.message ?? e})` }; }
}

async function directory(path, on) {
  if (!on && window()?.platform === "windows") {
    const r = await exec("powershell", ["-NoProfile", "-Command", "& { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) } }) | ConvertTo-Json -Compress } '" + path.replaceAll("'", "''") + "'"]);
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  }
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ] && [ ! -L "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map(); this.parts = {}; this.loads = 0; this.raw = localStorage.getItem("raw") === "1"; this.side = localStorage.getItem("tree"); if (!Object.keys(SIDES).includes(this.side)) this.side = "left";
    this.share = { across: twelfth(Number(localStorage.getItem("tree:across")) || 5 / 12), down: twelfth(Number(localStorage.getItem("tree:down")) || 5 / 12) };
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.query = ""; this.findHandle = cx.focus_handle(); this.findInput = InputState.new({ placeholder: "Find" });
    this.mode = localStorage.getItem("find"); if (!["text", "file"].includes(this.mode)) this.mode = "paths"; this.searchGen = 0;
    this.findInput.on("change", (_e, cx) => { this.query = this.findQuery(); if (this.mode === "text") this.searchSoon(cx); cx.notify(); });
    this.findInput.on("submit", (_e, cx) => {
      if (this.mode !== "paths") return this.openFirstHit(cx);
      const first = this.found()?.list[0]; if (first) this.show(first.path, cx, first.base);
    });
    this.findInput.on("focus", (_e, cx) => { this.findFocused = this.findLanded = true; cx.notify(); });
    this.findInput.on("blur", (_e, cx) => { this.findFocused = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file, base: this.fileBase });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.loading = false; this.closeFind(); this.index = null;
      if (saved?.file) this.show(saved.file, cx, saved.base);
    }
    if (this.finding) this.loadIndex(cx);
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // base: the folder `path` is relative to, the repo root for find results, else the tree's root. hit: a text find
  // result ({ line, text, query }) to select; its file shows as source, whatever the Rendered/Raw choice.
  show(path, cx, base = this.root, hit = null) {
    this.code?.release(); this.code = null; this.source = null; this.doc = null; this.truncated = false; this.file = path; this.fileBase = base; this.fileError = null;
    this.hit = hit; this.fileMemo = null;
    const load = ++this.loads;
    if (!path || !cx) return;
    const context = this.context, on = this.on;
    const current = () => this.loads === load && this.current(context);
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${base}/${path}`, { on });
        if (!current()) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const lang = languageOf(path);
        const shown = text.slice(0, SHOWN);
        this.truncated = text.length > SHOWN;
        this.source = { text: shown, language: editorLanguage(path, shown) };
        if (lang === "markdown") this.doc = markdownDoc(shown);
        if (lang === "rst") this.doc = overBytes(shown, RST_BYTES) ? { note: `Over ${RST_BYTES / 1024} KiB` } : INCLUDE.test(shown) ? { note: "Includes another file" } : { pending: true };
        const converted = this.doc?.pending ? rstToMarkdown(shown) : null;
        this.syncEditor();
        if (hit && this.code) this.selectHit(cx);
        if (converted) {
          cx.notify();
          const doc = await converted;
          if (current()) { this.doc = doc; this.syncEditor(); }
        }
      } catch { if (current()) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // A document's editor is made only when shown (Raw, or it can't render): a large one takes a while.
  editorShown() {
    return Boolean(this.source) && (this.sourceShown() || !this.doc || Boolean(this.doc.note));
  }

  // Raw, or a text find hit's file, until Rendered is picked.
  sourceShown() {
    return this.raw || Boolean(this.hit);
  }

  syncEditor() {
    if (this.editorShown() && (!this.code || this.fontStale())) this.openEditor();
  }

  // The editor takes its font when made; a font change makes it again from the loaded text (its scroll goes back to the top).
  openEditor() {
    const t = theme(), mono = previewMetrics(), { text, language } = this.source;
    const code = EditorState.new({ language, readonly: true, value: text, font_family: mono.family, font_size: mono.size,
      syntax: editorSyntax(t) });
    this.code?.release();
    this.code = code; this.editorFont = { family: mono.family, size: mono.size };
  }

  // The editor scrolls a selection into view only as far as needed, and only the frame's last one: selecting a line
  // further down first leaves the hit with context below it. The selection shows while the editor has the keyboard.
  selectHit(cx) {
    const range = hitRange(this.source.text, this.hit, this.hit.query);
    if (!range || range.changed) {
      this.hit.note = this.truncated && (!range || range.last) ? `Line ${this.hit.line} is past the preview` : `Line ${this.hit.line} changed since the search`;
      return;
    }
    const code = this.code, load = this.loads, still = () => this.code === code && this.loads === load;
    cx.timer.after(30, cx => {
      if (!still()) return;
      code.set_selected_range({ start: range.below, end: range.below });
      cx.timer.after(60, cx => { if (still()) { code.set_selected_range({ start: range.start, end: range.end }); code.focus(); cx.notify(); } });
    });
  }

  fontStale() {
    const mono = previewMetrics(), font = this.editorFont;
    return Boolean(this.code) && (font.family !== mono.family || font.size !== mono.size);
  }

  // A state can't be made during render, so the check that finds a stale font hands it to a timer; steps that land
  // while it waits share its rebuild.
  refont(cx) {
    if (this.refonting || !this.editorShown() || !this.fontStale()) return;
    this.refonting = true;
    cx.timer.after(150, cx => {
      this.refonting = false;
      if (this.editorShown() && this.fontStale()) { this.openEditor(); cx.notify(); }
    });
  }

  // The repo's files, tracked and untracked but not ignored, from its root; outside a repo, find covers the tree's
  // loaded folders. One build at a time; a result for another place is dropped.
  loadIndex(cx) {
    const context = this.context, { cwd, on } = context;
    if (!cwd || this.indexing) return;
    this.indexing = true;
    cx.spawn(async cx => {
      let index;
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (top.code !== 0 && /not a git repository/i.test(top.stderr)) index = { key: context.key, tree: true };
        else if (top.code !== 0) throw new Error(top.stderr.trim() || "git rev-parse failed");
        else if (this.current(context)) {
          const root = top.stdout.trim(), r = await exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, on });
          if (r.code !== 0) throw new Error(r.stderr.trim() || "git ls-files failed");
          // An unchanged listing keeps its index object, so the matches computed from it stay cached.
          const old = this.index;
          index = old?.key === context.key && old.root === root && old.listing === r.stdout ? old
            : { key: context.key, root, listing: r.stdout, paths: [...new Set(r.stdout.split("\0").filter(Boolean))] };
        }
      } catch (e) { index = { key: context.key, error: String(e) }; }
      this.indexing = false;
      if (!this.finding) return;
      // A build for a place left meanwhile gives way to one for the place shown now.
      if (this.current(context)) { if (index !== this.index) { this.index = index; cx.notify(); } }
      else this.loadIndex(cx);
    });
  }

  // Matches as { path, base }, ranked, before the display cap.
  found() {
    const index = this.index?.key === this.context?.key ? this.index : null;
    if (!this.query || !index || index.error) return null;
    if (index.tree) {
      const files = [...this.entries].flatMap(([prefix, list]) => list.filter(e => !e.dir).map(e => ({ path: prefix ? `${prefix}/${e.name}` : e.name, base: this.root })));
      return { list: findPaths(files, this.query, f => f.path) };
    }
    if (this.memo?.index !== index || this.memo.query !== this.query)
      this.memo = { index, query: this.query, list: findPaths(index.paths, this.query).map(path => ({ path, base: index.root })) };
    return this.memo;
  }

  // Focused again a moment later unless it landed, as Herdr's own dialogs do: a row mounted by this render may not
  // take it at once.
  openFind(cx) {
    this.finding = true; this.findLanded = false; this.findInput.focus(); this.loadIndex(cx);
    const at = here();
    cx.timer.after(600, () => { if (this.finding && !this.findLanded && here() === at && panelShown("files")) this.findInput.focus(); });
  }

  // Escape gives the keyboard back to the pane it came from.
  closeFind(back = false) {
    this.finding = false; this.query = ""; this.findInput?.set_value(""); this.memo = null; this.text = null; this.fileMemo = null; this.searchGen++;
    const f = focused();
    if (back && (f?.pane || f?.terminal)) run("pane.focus", f.pane ? { pane: f.pane } : { terminal: f.terminal });
  }

  // Text and In file keep the query's spaces: they're part of what they find.
  findQuery() {
    const value = this.findInput.value();
    return this.mode === "paths" ? value.trim() : value;
  }

  setMode(mode, cx) {
    this.mode = mode; localStorage.setItem("find", mode); this.query = this.findQuery(); this.searchGen++; this.text = null;
    if (mode === "text") this.searchSoon(cx);
    this.findInput.focus(); cx.notify();
  }

  // Typing waits for a pause; one search runs at a time and the latest query follows it. A result counts only for
  // the query, mode and place it was asked for.
  searchSoon(cx, ms = 250) {
    const gen = ++this.searchGen;
    cx.timer.after(ms, cx => { if (gen === this.searchGen) this.search(cx); });
  }

  search(cx) {
    if (this.searching) { this.again = true; return; }
    const gen = this.searchGen, query = this.query, context = this.context, { cwd, on } = context ?? {};
    this.again = false;
    if (!query || !cwd || this.mode !== "text") { this.text = null; return cx.notify(); }
    this.searching = true; cx.notify();
    cx.spawn(async cx => {
      let result;
      try {
        if (!context.grep) {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
          if (top.code !== 0 && !/not a git repository/i.test(top.stderr)) throw new Error(top.stderr.trim() || "git rev-parse failed");
          context.grep = top.code === 0 ? { repo: true, root: top.stdout.trim() } : { repo: false, root: cwd };
        }
        const { repo, root } = context.grep;
        const r = await exec("git", grepArgs(query, repo), { cwd: root, on, timeout: 5000 });
        if (r.code > 1) throw new Error(r.stderr.trim().split("\n")[0] || `git grep exited ${r.code}`);
        result = { root, repo, ...parseGrep(r.stdout, query) };
      } catch (e) { result = { error: /took longer than/.test(String(e)) ? "Search took over 5 s: refine it" : String(e?.message ?? e) }; }
      this.searching = false;
      if (gen === this.searchGen && this.current(context)) {
        this.text = { query, ...result };
        if (this.openOn === gen) this.openFirstHit(cx);
      }
      if (this.again) this.search(cx);
      cx.notify();
    });
  }

  // The open file's lines holding the query, kept while the file and query stay; its line index while the file stays.
  inFile() {
    if (!this.source || !this.query) return null;
    if (this.fileMemo?.source !== this.source || this.fileMemo.query !== this.query) {
      const lines = this.fileMemo?.source === this.source ? this.fileMemo.lines : fileLines(this.source.text);
      this.fileMemo = { source: this.source, lines, query: this.query, root: this.fileBase, ...findInText(lines, this.file, this.query) };
    }
    return this.fileMemo;
  }

  // The line results shown: the open file's (In file) or the repo search's (Text).
  lines() {
    return this.mode === "file" ? this.inFile() : this.text;
  }

  // Enter before the pause ends searches at once and opens the first hit when it comes, unless typing goes on.
  openFirstHit(cx) {
    const lines = this.lines(), hit = lines?.query === this.query ? lines.groups?.[0]?.hits[0] : null;
    if (hit) return this.openHit(hit, cx);
    if (this.mode === "text" && this.query && this.text?.query !== this.query) { this.openOn = ++this.searchGen; this.search(cx); }
  }

  // A hit in the file already shown is selected there, checked against the loaded text; another file opens first.
  openHit(hit, cx) {
    const lines = this.lines(), target = { line: hit.line, text: hit.text, query: lines.query };
    if (!this.source || !this.isOpen(hit.path, lines.root)) return this.show(hit.path, cx, lines.root, target);
    this.hit = target; this.syncEditor();
    if (this.code) this.selectHit(cx);
    cx.notify();
  }

  isOpen(path, base) {
    return this.file === path && this.fileBase === base;
  }

  findRow(t, found) {
    const index = this.index?.key === this.context?.key ? this.index : null, paths = this.mode === "paths";
    const note = !paths ? this.textNote() : index?.error ?? (!index ? "Indexing…" : !this.query ? (index.tree ? "Loaded folders only" : "Tracked and untracked, not ignored")
      : `${found.list.length} found${index.tree ? " in loaded folders" : ""}`);
    const error = paths ? index?.error : this.mode === "text" && this.text?.query === this.query ? this.text.error : null;
    const chip = (mode, label) => this.chip(`find-${mode}`, label, this.mode === mode, cx => { if (this.mode !== mode) this.setMode(mode, cx); }, t);
    return v_flex().id("find").flex_none().px(10).py(5).gap(3).border_b(1).border_color(t.border).text_size(z(11)).text_color(error ? t.ansi1 : t.dim)
      .track_focus(this.findHandle).on_key_down((e, cx) => { if (e.key === "escape") { this.closeFind(true); cx.stop_propagation(); cx.notify(); } })
      .child(h_flex().gap(6).items_center()
        .child(div().id("find-box").flex_1().min_w(0).h(z(24)).px(8).flex().items_center().rounded(6).border_1().border_color(this.findFocused ? t.accent : t.border).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.findInput).h_full().text_size(z(11)).text_color(t.foreground)))
        .child(h_flex().flex_none().gap(2).text_color(t.muted).child(chip("paths", "Paths")).child(chip("text", "Text")).child(chip("file", "In file")))
        .child(this.button("find-close", "mods/my-files/x.svg", "Close find (Esc)", cx => { this.closeFind(); cx.notify(); }, t)))
      .child(div().min_w(0).truncate().child(note));
  }

  results(t, found, z) {
    const list = found.list;
    return v_flex().id("files-found").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(list.slice(0, FOUND).map(({ path, base }) =>
      this.pathLabel(h_flex().id(`found-${base}/${path}`).h(z(28)).flex_none().px(8).gap(7).items_center().rounded(7).cursor_pointer()
        .when(this.isOpen(path, base), el => el.bg(t.selected)).hover(s => s.bg(t.hover)).on_click((_e, cx) => this.show(path, cx, base)), path, t))).when(list.length > FOUND, el => el.child(div().p(8).text_size(z(11)).text_color(t.dim).child(`Showing the first ${FOUND} of ${list.length}: refine the search`)))
      .when(!list.length, el => el.child(div().p(8).text_size(z(12)).text_color(t.dim).child("No matching files")));
  }

  // A file's icon, then its folder dimmed and its name.
  pathLabel(row, path, t) {
    const parts = path.split("/"), name = parts.pop();
    return row.child(svg("mods/my-files/file.svg").size(14).flex_none().text_color(t.muted))
      .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().max_w(260).min_w(0).truncate().child(name)));
  }

  textNote() {
    const count = (r, where) => `${r.count} line${r.count === 1 ? "" : "s"} in ${where}${r.more ? " · results limited: refine" : ""}`;
    if (this.mode === "file") {
      const lines = this.inFile();
      return !this.file ? "Open a file to find in it" : !this.query ? "Lines in the open file · uppercase matches case"
        : !lines ? this.fileError ?? "Loading file…" : count(lines, "this file");
    }
    const text = this.text?.query === this.query ? this.text : null, files = text?.groups?.length;
    if (text?.error) return text.error;
    if (!this.query) return "Text in tracked and untracked files, not ignored · uppercase matches case";
    if (!text) return "Searching…";
    return count(text, `${files} file${files === 1 ? "" : "s"}${text.repo ? "" : " in this folder"}`);
  }

  // The last results stay while the next query runs; the note above says how this one is going.
  textResults(t, z) {
    const text = this.lines(), rows = [];
    for (const { path, hits } of text?.groups ?? []) {
      rows.push(this.pathLabel(h_flex().id(`text-file-${path}`).h(z(26)).flex_none().px(8).gap(7).items_center().mt(rows.length ? 4 : 0), path, t)
        .child(div().flex_none().text_size(z(11)).text_color(t.dim).child(String(hits.length))));
      for (const hit of hits) {
        const [before, found, after] = hit.snippet;
        const picked = this.hit && this.isOpen(path, text.root) && this.hit.line === hit.line;
        rows.push(h_flex().id(`text-hit-${path}:${hit.line}`).h(z(24)).flex_none().pl(29).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
          .when(picked, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.openHit(hit, cx))
          .child(div().flex_none().min_w(z(28)).text_right().text_size(z(11)).text_color(t.dim).child(String(hit.line)))
          .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().text_color(t.muted)
            .child(div().flex_none().child(before))
            .when(Boolean(found), el => el.child(div().flex_none().rounded(3).bg(t.selection).text_color(t.foreground).child(found)))
            .child(div().min_w(0).truncate().child(after))));
      }
    }
    return v_flex().id("files-text").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(rows)
      .when(Boolean(text?.groups) && !rows.length, el => el.child(div().p(8).text_size(z(12)).text_color(t.dim).child("No matching text")));
  }

  moveTree(cx) {
    const sides = Object.keys(SIDES);
    this.side = sides[(sides.indexOf(this.side) + 1) % sides.length];
    localStorage.setItem("tree", this.side);
    cx.notify();
  }

  startDrag(cx) {
    this.drag = true;
    cx.stop_propagation(); cx.notify();
  }

  // The drag cover spans the body, so the pointer's place in it is the tree's share.
  dragTo(event, cx) {
    if (!this.drag || !event.bounds) return;
    const { axis, far } = SIDES[this.side], at = axis === "across" ? event.local_position.x / event.bounds.width : event.local_position.y / event.bounds.height;
    this.share[axis] = Math.min(11 / 12, Math.max(1 / 12, far ? 1 - at : at));
    cx.notify();
  }

  endDrag(cx) {
    if (!this.drag) return;
    const { axis } = SIDES[this.side];
    this.share[axis] = twelfth(this.share[axis]);
    localStorage.setItem(`tree:${axis}`, String(this.share[axis]));
    this.drag = false; cx.notify();
  }

  rows(prefix, depth, out, t, z) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      out.push(h_flex().id(`file-${path}`).h(z(28)).flex_none().pl(6 + depth * 12).pr(6).gap(4).items_center().rounded(7).cursor_pointer().when(this.file === path && this.fileBase === this.root, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
        .child(entry.dir ? svg(`mods/my-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/my-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(z(11)).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t, z);
    }
    return out;
  }

  tree(t, z) {
    return v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t, z))
      .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(z(12)).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
      .when(this.limited, el => el.child(div().p(8).text_size(z(11)).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")));
  }

  body(t, found) {
    const lz = scaler(partPx("files", "list")), part = (box, content, opts) => sizedPart(box, content, { ui: this.parts, panel: "files", t, hide: this.drag, ...opts });
    const texts = this.finding && Boolean(this.query) && (this.mode === "text" || (this.mode === "file" && Boolean(this.file)));
    const list = part(v_flex().flex_1().min_w(0).min_h(0), texts ? this.textResults(t, lz) : found ? this.results(t, found, lz) : this.tree(t, lz),
      { part: "list", label: texts || found ? "Results" : "File list" });
    if (!this.file) return list;
    const { direction, axis } = SIDES[this.side], share = `${this.share[axis] * 100}%`;
    const tree = axis === "across" ? v_flex().flex_none().min_h(0).h_full().w(share) : v_flex().flex_none().min_h(0).w_full().h(share);
    const handle = axis === "across" ? div().w(5).h_full().cursor_col_resize().child(div().w(1).h_full().bg(t.border)).flex().justify_center()
      : div().h(5).w_full().cursor_row_resize().child(div().h(1).w_full().bg(t.border)).flex().flex_col().justify_center();
    const mono = previewMetrics();
    const doc = this.sourceShown() ? null : this.doc, rendered = doc?.md !== undefined;
    const notes = [this.truncated && `Showing the first ${SHOWN / 1000}k characters`, doc?.note && `${doc.note}: showing the source`, this.hit?.note];
    const content = rendered ? div().id(`files-doc-${this.loads}`).flex_1().min_w(0).min_h(0).overflow_y_scrollbar().px(16).py(12)
      .child(TextView.markdown(`files-md-${this.loads}`, doc.md).selectable().w_full().on_link_click((url, cx) => { if (/^(https?|mailto):/i.test(url)) cx.open_url(url); }))
      : this.code && !doc?.pending ? Editor.new(this.code).flex_1().min_w(0).min_h(0) : null;
    const view = content ? v_flex().flex_1().min_w(0).min_h(0)
      .children(notes.filter(Boolean).map(note => div().flex_none().px(12).py(4).border_b(1).border_color(t.border).text_size(z(11)).text_color(t.dim).child(note)))
      .child(content)
      : div().flex_1().p(12).text_color(t.dim).child(this.fileError || (doc?.pending ? "Rendering…" : "Loading file…"));
    const preview = part(v_flex().flex_1().min_w(0).min_h(0), view, { part: "preview", label: "Preview", code: this.code && !rendered ? mono.size : null });
    return div().id("files-body").flex().flex_1().min_h(0).relative()[direction]()
      .on_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .child(tree.child(list))
      .child(handle.id("files-split").flex_none().on_mouse_down("left", (_e, cx) => this.startDrag(cx)))
      .child(preview)
      // While dragging, a cover keeps the pointer's moves and release even over the editor.
      .when(Boolean(this.drag), el => el.child(div().id("files-drag").absolute().inset_0()[axis === "across" ? "cursor_col_resize" : "cursor_row_resize"]()
        .on_mouse_move((e, cx) => this.dragTo(e, cx)).on_mouse_up("left", (_e, cx) => this.endDrag(cx)).on_hover((inside, cx) => { if (!inside) this.endDrag(cx); })));
  }

  chip(id, label, on, onClick, t) {
    return div().id(id).h(z(22)).px(8).flex().flex_none().items_center().rounded(6).cursor_pointer()
      .when(on, e => e.bg(t.selected).text_color(t.foreground)).hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => onClick(cx)).child(label);
  }

  modes(t) {
    const chip = (raw, label) => this.chip(`files-${label.toLowerCase()}`, label, this.sourceShown() === raw,
      cx => { this.raw = raw; this.hit = null; localStorage.setItem("raw", raw ? "1" : "0"); this.syncEditor(); cx.notify(); }, t);
    return h_flex().flex_none().gap(2).text_size(z(11)).text_color(t.muted).child(chip(false, "Rendered")).child(chip(true, "Raw"));
  }

  button(id, icon, tip, onClick, t) {
    return div().id(id).size(24).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover))
      .tooltip(tip).on_click((_e, cx) => onClick(cx)).child(svg(icon).size(14));
  }

  render(cx) {
    z = scaler(panelSize("files"));
    if (key() !== this.context?.key) this.refresh(cx);
    this.refont(cx);
    const request = findRequest("files");
    if (request && request.id !== this.findId) {
      this.findId = request.id; this.openFind(cx);
      setShared("panel.find", null);
    }
    const t = theme(), found = this.finding && this.mode === "paths" ? this.found() : null;
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(z(13))
      .child(h_flex().h(z(42)).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(z(12)).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(this.doc), el => el.child(this.modes(t)))
        .when(Boolean(this.file), el => el
          .child(this.button("files-side", `mods/my-files/panel-${this.side}.svg`, `Tree on the ${this.side} · move it`, cx => this.moveTree(cx), t))
          .child(this.button("files-close", "mods/my-files/x.svg", "Close the preview", cx => { this.show(null); cx.notify(); }, t))))
      .when(Boolean(this.finding), el => el.child(this.findRow(t, found)))
      .child(this.body(t, found));
  }
}
