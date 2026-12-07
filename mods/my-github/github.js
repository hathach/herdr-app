// Pure helpers for the Issues and PRs panels: no herdr imports, so `node --test` can load them.

const NAME = /^[\w.-]+\/[\w.-]+$/;

// "git@github.com:o/r.git", "ssh://git@github.com/o/r", "https://github.com/o/r.git" -> { host, repo: "o/r" }.
export function parseRemote(url) {
  const m = /^(?:[\w+]+:\/\/)?(?:[^@/]+@)?([^:/]+)(?::\d+)?[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m && NAME.test(m[2]) ? { host: m[1].toLowerCase(), repo: m[2] } : null;
}

// `git config --get-regexp '^remote\..*\.(url|gh-resolved)$'` lines -> [{ remote, url, host, repo, resolved? }].
// `gh repo set-default` stores its choice as `remote.<name>.gh-resolved`: "base" (that remote) or "owner/repo" on
// that remote's host (gh 2.103.3 context/context.go BaseRepo).
export function parseRemotes(text) {
  const remotes = new Map(), resolved = new Map();
  for (const line of text.split("\n")) {
    const m = /^remote\.(.+)\.(url|gh-resolved)\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    if (m[2] === "gh-resolved") { resolved.set(m[1], m[3]); continue; }
    const parsed = parseRemote(m[3]);
    if (parsed) remotes.set(m[1], { remote: m[1], url: m[3], ...parsed });
  }
  for (const [name, value] of resolved) if (remotes.has(name)) remotes.get(name).resolved = value;
  return [...remotes.values()];
}

// The repo `gh repo set-default` chose -> { host, repo } or null.
export function ghDefault(remotes) {
  const r = remotes.find((r) => r.resolved);
  if (!r) return null;
  const repo = r.resolved === "base" ? r.repo : r.resolved.split("/").slice(-2).join("/");
  return NAME.test(repo) ? { host: r.host, repo } : null;
}

// Only the `upstream` and `origin` remotes count on their own; other remotes are forks the panels never show unless
// added. GitHub names are case-insensitive.
const UNSUPPORTED = "Only github.com is supported in v1";
const counted = (remotes) => ["upstream", "origin"].map((name) => remotes.find((r) => r.remote === name)).filter(Boolean);
export const sameRepo = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const unique = (repos) => repos.filter((r, i) => repos.findIndex((o) => sameRepo(o, r)) === i);

// -> { repo, choices } or { error }. `choices`: the clone's upstream and origin github.com repos (upstream first), then
// the space's `added` ones. Precedence: the space's `selected` > gh default > upstream > origin > first added.
export function pickRepo({ selected = null, remotes = [], added = [] }) {
  const named = counted(remotes), choices = unique([...named.filter((r) => r.host === "github.com").map((r) => r.repo), ...added]);
  if (!choices.length) return { error: named.length ? UNSUPPORTED : "No origin or upstream remote" };
  const def = ghDefault(remotes);
  const want = [selected, def?.host === "github.com" && def.repo].find((c) => choices.some((o) => sameRepo(o, c)));
  return { repo: choices.find((o) => sameRepo(o, want)) ?? choices[0], choices };
}

// The github.com remote that is `repo` (upstream, then origin, then any other), or null.
export function remoteFor(remotes, repo) {
  const ordered = [...counted(remotes), ...remotes];
  return ordered.find((r) => r.host === "github.com" && sameRepo(r.repo, repo)) ?? null;
}

// What a person typed to add a repo -> "owner/repo", or null. A plain name stays as typed; a github.com URL (scheme
// and www optional, no user info) gives its first two path parts, without a trailing `.git`.
export function parseRepoInput(text) {
  const s = text.trim(), url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+?)(?:\.git)?\/?(?:[/?#].*)?$/i.exec(s);
  const repo = NAME.test(s) ? s : url ? `${url[1]}/${url[2]}` : null;
  return repo && NAME.test(repo) && repo.split("/").every((part) => part !== "." && part !== "..") ? repo : null;
}

// A space's added repos and pick, kept in shared `my-github.spaces` by space id.
export const spaceRecord = (map, space) => ({ added: [], selected: null, ...(map?.[space] ?? {}) });
const withRecord = (map, space, change) => ({ ...(map ?? {}), [space]: { ...spaceRecord(map, space), ...change } });
export const withSelected = (map, space, repo) => withRecord(map, space, { selected: repo });
// Adding a repo already there picks it under its stored name.
export function withAdded(map, space, repo) {
  const { added } = spaceRecord(map, space), known = added.find((r) => sameRepo(r, repo));
  return withRecord(map, space, { added: known ? added : [...added, repo], selected: known ?? repo });
}
// The pick stays: pickRepo passes over it while it isn't a choice.
export const withRemoved = (map, space, repo) => withRecord(map, space, { added: spaceRecord(map, space).added.filter((r) => !sameRepo(r, repo)) });

// The pull request the PRs panel's changes block shows (shared `pr.selection`), from a detail view read in `where`.
// `prev` comes back when nothing changed; it keeps its gen when only the labels changed; anything else, or a refresh,
// takes `gen`.
// `sha` is the head, named as my-git's `git.selection` names its commit.
const LABELS = ["title", "baseRef"];
// No clone remote is `repo` (an added repo): `root` is null, so nothing is diffed or fetched in an unrelated clone.
export function prSelection(prev, view, where, { gen, refresh = false }) {
  const pick = { space: where.space ?? null, on: where.on ?? null, root: where.remote ? where.root : null, repo: where.repo,
    fetchUrl: where.remote?.url ?? null, number: view.number, sha: view.headRefOid, base: view.baseRefOid };
  const same = Boolean(prev) && !refresh && Object.keys(pick).every((k) => prev[k] === pick[k]);
  const next = { gen: same ? prev.gen : gen, ...pick, title: view.title, baseRef: view.baseRefName };
  return same && LABELS.every((k) => prev[k] === next[k]) ? prev : next;
}

// A failed `gh` run -> { kind, message }. Kinds: auth, rate, access, other. Exit code 4 is gh's "authentication
// required"; a bare 403 is access, not rate.
export function classifyError(output, code) {
  const text = output.trim(), message = text.split("\n").find(Boolean) ?? "gh failed";
  if (code === 4 || /gh auth login|not logged in|authentication required|HTTP 401|bad credentials/i.test(text)) return { kind: "auth", message };
  if (/rate limit|HTTP 429/i.test(text)) return { kind: "rate", message };
  if (/HTTP 40[34]|Could not resolve to a Repository|not found/i.test(text)) return { kind: "access", message };
  return { kind: "other", message };
}

export const ghFailure = (r) => classifyError(r.stderr || r.stdout || `exit ${r.code}`, r.code);

// `exec` rejects when the program can't start, the machine is unreachable or the 30 s limit passes.
export function classifyRejection(error, on) {
  const message = error?.message ?? String(error);
  if (/cannot start gh/i.test(message)) return { kind: "missing", message: `gh is not installed${on ? ` on ${on}` : ""}` };
  return { kind: /timed? ?out/i.test(message) ? "timeout" : "other", message };
}

// Check buckets in display order, with their summary word and theme colour.
export const BUCKETS = [["fail", "failing", "ansi1"], ["pending", "pending", "ansi3"], ["cancel", "cancelled", "dim"], ["pass", "passed", "ansi2"], ["skipping", "skipped", "dim"]];
const order = (bucket) => BUCKETS.findIndex(([b]) => b === bucket);

// `gh pr checks --json name,state,bucket,link,workflow` -> checks, failing first. JSON is the answer whatever the exit
// code; zero checks is an error whose text says so.
export function parseChecks(r) {
  if (r.stdout.trim().startsWith("[")) return JSON.parse(r.stdout).sort((a, b) => order(a.bucket) - order(b.bucket));
  if (/no checks reported/i.test(r.stderr)) return [];
  throw Object.assign(new Error("gh pr checks failed"), ghFailure(r));
}

// A write's exec result (or `{ error }` when exec rejected) -> { outcome, kind, message }. "failed": GitHub refused it
// or gh never started, so nothing changed; "unknown": it may have landed (timeout, lost machine, other gh failure).
export function writeOutcome(result, on) {
  if (result.error) {
    const error = classifyRejection(result.error, on);
    return { outcome: error.kind === "missing" ? "failed" : "unknown", ...error };
  }
  if (result.code === 0) return { outcome: "done" };
  const error = ghFailure(result);
  return { outcome: ["auth", "access", "rate"].includes(error.kind) ? "failed" : "unknown", ...error };
}

// The viewer's comments with this body; taken before posting, a later id not among them is the posted one.
export const matchingIds = (comments, body) => comments.filter((c) => c.viewerDidAuthor && c.body.trim() === body.trim()).map((c) => c.id);
export const commentLanded = (baseline, comments, body) => matchingIds(comments, body).some((id) => !baseline.includes(id));

export function ago(iso, now = Date.now()) {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  for (const [unit, size] of [["y", 31536000], ["mo", 2592000], ["d", 86400], ["h", 3600], ["m", 60]]) {
    if (s >= size) return `${Math.floor(s / size)}${unit}`;
  }
  return "now";
}

// An ago() result as a phrase: ("opened", "3d") -> "opened 3d ago", ("opened", "now") -> "opened just now".
export const since = (verb, age) => age === "now" ? `${verb} just now` : `${verb} ${age} ago`;

// "123" or "#123" -> 123; anything else -> null.
export function exactNumber(query) {
  const m = /^#?(\d+)$/.exec(query.trim()), n = m && Number(m[1]);
  return n && Number.isSafeInteger(n) ? n : null;
}

// Local find in the loaded list: every whitespace-separated term in `#<number> <title>`, case-insensitive. A numeric
// query ranks its exact number first, then numbers starting with it; otherwise list order.
export function findItems(items, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean), n = exactNumber(query);
  if (!terms.length) return items;
  const rank = (it) => n === null || it.number === n ? 0 : String(it.number).startsWith(String(n)) ? 1 : 2;
  return items.filter((it) => terms.every((term) => `#${it.number} ${it.title}`.toLowerCase().includes(term)))
    .map((it, i) => [rank(it), i, it]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , it]) => it);
}
