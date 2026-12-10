// Text find in file contents: git grep's arguments and output, and where a hit sits in the loaded text. No Herdr
// imports, so node runs the tests.
export const HITS = 200, PER_FILE = 20;
// exec's stdout limit: longer output is cut there, even between records.
const EXEC_LIMIT = 8 * 1024 * 1024;

// Smart case: a query with an uppercase letter matches case exactly.
export const exactCase = (query) => query !== query.toLowerCase();

// Inside a repo: tracked and untracked files, not ignored, as path find lists them. The format flags override any
// grep.* config that would change the -z records.
export function grepArgs(query, repo) {
  return ["grep", "--no-color", "-z", "-n", "-H", "--no-column", "--no-heading", "--no-break", "-I", "-F",
    ...(repo ? ["--untracked"] : ["--no-index", "--exclude-standard"]), `--max-count=${PER_FILE}`,
    ...(exactCase(query) ? [] : ["-i"]), "-e", query];
}

// `path\0line\0text\n` records, read in order (a name may hold a newline), up to `HITS`, grouped per file in output
// order, each with its snippet. `more`: hits may be missing: beyond those, past a file's `PER_FILE`, or cut off by
// exec's output limit.
export function parseGrep(out, query) {
  const files = new Map();
  let at = 0, count = 0, more = out.length >= EXEC_LIMIT;
  while (at < out.length) {
    const a = out.indexOf("\0", at), b = a < 0 ? -1 : out.indexOf("\0", a + 1), end = b < 0 ? -1 : out.indexOf("\n", b + 1);
    if (end < 0 || count === HITS) { more = true; break; }
    const path = out.slice(at, a), hits = files.get(path) ?? [];
    files.set(path, hits);
    const text = out.slice(b + 1, end).replace(/\r$/, "");
    hits.push({ path, line: Number(out.slice(a + 1, b)), text, snippet: snippet(text, query) });
    if (hits.length === PER_FILE) more = true;
    count++; at = end + 1;
  }
  return { groups: [...files].map(([path, hits]) => ({ path, hits })), count, more };
}

// A loaded file's lines, and their lowercase forms for case-insensitive finds, made once per file.
export function fileLines(source) {
  const lines = source.split("\n").map((line) => line.replace(/\r$/, ""));
  return { lines, lower: lines.map((line) => line.toLowerCase()) };
}

// The open file's lines holding the query, as parseGrep gives git's. A line counts even when its highlight can't be
// placed (matchIn).
export function findInText(file, path, query) {
  const exact = exactCase(query), q = exact ? query : query.toLowerCase(), within = exact ? file.lines : file.lower, hits = [];
  let more = false;
  for (let i = 0; i < within.length; i++) {
    if (!within[i].includes(q)) continue;
    if (hits.length === HITS) { more = true; break; }
    hits.push({ path, line: i + 1, text: file.lines[i], snippet: snippet(file.lines[i], query) });
  }
  return { groups: hits.length ? [{ path, hits }] : [], count: hits.length, more };
}

// The query's place in a line as [start, end) UTF-16 indexes, or null when JavaScript's case folding can't map it
// (a length change) or doesn't find it where git's locale did.
export function matchIn(text, query) {
  const exact = exactCase(query), line = exact ? text : text.toLowerCase(), q = exact ? query : query.toLowerCase();
  if (!query || line.length !== text.length || q.length !== query.length) return null;
  const i = line.indexOf(q);
  return i < 0 ? null : [i, i + q.length];
}

// The line as [before, match, after] for display: its indent dropped unless the match starts in it, cut to start at
// most `lead` characters before the match and to `max` characters; no match part when it can't be placed.
export function snippet(text, query, max = 160, lead = 20) {
  const m = matchIn(text, query), indent = text.length - text.trimStart().length, tabs = (s) => s.replace(/\t/g, "  ");
  let from = Math.min(indent, m ? m[0] : indent);
  if (m && m[0] - from > lead + 10) from = m[0] - lead;
  const mark = from > indent ? "…" : "", end = from + max;
  if (!m || m[1] > end) return [mark + tabs(text.slice(from, end)), "", ""];
  return [mark + tabs(text.slice(from, m[0])), tabs(text.slice(m[0], m[1])), tabs(text.slice(m[1], end))];
}

// Where a hit sits in the loaded text: { start, end } of its match (else its whole line), and `below`, the offset of
// a line `context` lines further down, for the editor to scroll there first. `{ changed: true, last }` when the line is
// no longer the one git found (`last`: it ends the text, so a cut text may have clipped it); null when the text has no
// such line.
export function hitRange(source, hit, query, context = 12) {
  const starts = [0];
  for (let i = source.indexOf("\n"); i >= 0 && starts.length <= hit.line + context; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  if (hit.line < 1 || hit.line > starts.length) return null;
  const from = starts[hit.line - 1], next = source.indexOf("\n", from), line = source.slice(from, next < 0 ? source.length : next).replace(/\r$/, "");
  if (line !== hit.text) return { changed: true, last: next < 0 };
  const m = matchIn(line, query), below = starts[Math.min(hit.line - 1 + context, starts.length - 1)];
  return { start: from + (m ? m[0] : 0), end: from + (m ? m[1] : line.length), below };
}
