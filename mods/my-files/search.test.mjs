// node --no-warnings --test mods/my-files/search.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HITS, PER_FILE, exactCase, grepArgs, parseGrep, fileLines, findInText, matchIn, snippet, hitRange } from "./search.js";

test("smart case: an uppercase letter makes the search exact", () => {
  assert.equal(exactCase("foo bar"), false);
  assert.equal(exactCase("Foo"), true);
  assert.ok(grepArgs("foo", true).includes("-i"));
  assert.ok(!grepArgs("Foo", true).includes("-i"));
});

test("the query always follows -e, so a leading dash is text", () => {
  const args = grepArgs("-n", true);
  assert.deepEqual(args.slice(-2), ["-e", "-n"]);
});

const flat = (r) => r.groups.flatMap(g => g.hits).map(({ snippet, ...hit }) => hit);

test("records are read in order; names may hold ':' and newlines", () => {
  const out = "a:b.c\x0012\x00x: y\r\nline\nbreak.txt\x003\x00z\n";
  const r = parseGrep(out, "t");
  assert.deepEqual(flat(r), [{ path: "a:b.c", line: 12, text: "x: y" }, { path: "line\nbreak.txt", line: 3, text: "z" }]);
  assert.deepEqual([r.count, r.more], [2, false]);
});

test("a record cut off by the output limit is dropped and reported", () => {
  const r = parseGrep("a\x001\x00x\nb\x002\x00ha", "x");
  assert.deepEqual([flat(r), r.more], [[{ path: "a", line: 1, text: "x" }], true]);
  assert.deepEqual(parseGrep("a\x001", "x"), { groups: [], count: 0, more: true });
  assert.deepEqual(parseGrep("a\x001\x00 x\n", "x").groups[0].hits[0].snippet, ["", "x", ""]);
});

test("hits stop at HITS, with more reported", () => {
  const out = Array.from({ length: HITS + 1 }, (_, i) => `f${i % 50}\x00${i + 1}\x00t\n`).join("");
  const r = parseGrep(out, "t");
  assert.equal(r.count, HITS);
  assert.equal(r.more, true);
  assert.equal(parseGrep(out.slice(0, out.lastIndexOf("f")), "t").more, false);
  assert.equal(parseGrep(`f\x001\x00t\n`.repeat(PER_FILE), "t").more, true, "a file reached PER_FILE");
  const full = "p\x001\x00" + "x".repeat(8 * 1024 * 1024) + "\n";
  assert.equal(parseGrep(full, "x").more, true, "output at exec's limit may have been cut between records");
});

test("hits group per file in output order", () => {
  const r = parseGrep("a\x001\x00x\nb\x002\x00x\na\x005\x00x\n", "x");
  assert.deepEqual(r.groups.map(g => [g.path, g.hits.map(h => h.line)]), [["a", [1, 5]], ["b", [2]]]);
});

test("finding in the open file lists its lines like git's records, smart case and capped", () => {
  const find = (text, query) => findInText(fileLines(text), "f.c", query);
  const r = find("int a;\r\nInt b;\nnone\n  int c;", "int");
  assert.deepEqual(r.groups[0].hits.map(h => [h.line, h.text]), [[1, "int a;"], [2, "Int b;"], [4, "  int c;"]]);
  assert.deepEqual(r.groups[0].hits[2].snippet, ["", "int", " c;"]);
  assert.equal(find("int a;\nInt b;", "Int").count, 1);
  assert.deepEqual(find("x", "y"), { groups: [], count: 0, more: false });
  assert.deepEqual(find("İ needle\nplain needle", "needle").groups[0].hits.map(h => [h.line, h.snippet]),
    [[1, ["İ needle", "", ""]], [2, ["plain ", "needle", ""]]], "a line whose case folding changes length still counts");
  const many = find("x\n".repeat(HITS + 1), "x");
  assert.deepEqual([many.count, many.more], [HITS, true]);
});

test("a match maps by case-folded index only when folding keeps the length", () => {
  assert.deepEqual(matchIn("Hello World", "world"), [6, 11]);
  assert.equal(matchIn("Hello World", "World!"), null);
  assert.deepEqual(matchIn("a World", "World"), [2, 7]);
  assert.equal(matchIn("a world", "World"), null);
  assert.equal(matchIn("İx", "x"), null); // İ lowercases to two UTF-16 units
  assert.deepEqual(matchIn("😀 ab", "ab"), [3, 5]);
});

test("a snippet drops the indent and starts shortly before a far match", () => {
  const [before, match, after] = snippet("x".repeat(300) + "needle" + "y".repeat(300), "needle", 100);
  assert.equal(before, "…" + "x".repeat(20));
  assert.equal(match, "needle");
  assert.equal(after.length, 100 - 20 - 6);
  assert.deepEqual(snippet("\t  a\tneedle", "needle"), ["a  ", "needle", ""]);
  assert.deepEqual(snippet("  needle", " needle"), ["", " needle", ""], "a match in the indent keeps it");
  assert.deepEqual(snippet("\tab", "zz"), ["ab", "", ""]);
});

test("a hit's range is its match, with a line below to scroll to first", () => {
  const src = "one\r\ntwo needle\nthree\nfour\n";
  const r = hitRange(src, { line: 2, text: "two needle" }, "needle", 2);
  assert.equal(src.slice(r.start, r.end), "needle");
  assert.equal(src.slice(r.below).split("\n")[0], "four");
  const end = hitRange(src, { line: 4, text: "four" }, "four", 12);
  assert.equal(src.slice(end.below), "");
});

test("a changed or missing line gives no range; unmappable case selects the line", () => {
  const src = "a\nb\n";
  assert.deepEqual(hitRange(src, { line: 2, text: "c" }, "c"), { changed: true, last: false });
  assert.deepEqual(hitRange("a\nb cut", { line: 2, text: "b cut off" }, "b"), { changed: true, last: true });
  assert.equal(hitRange(src, { line: 9, text: "b" }, "b"), null);
  assert.equal(hitRange(src, { line: 0, text: "a" }, "a"), null);
  const r = hitRange("İx\n", { line: 1, text: "İx" }, "x");
  assert.deepEqual([r.start, r.end], [0, 2]);
});

test("git grep with these arguments gives the records parseGrep reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "files-grep-"));
  try {
    const git = (...a) => execFileSync("git", ["-c", "grep.column=true", "-c", "grep.lineNumber=false", "-c", "color.grep=always", ...a], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(dir, "tracked.c"), "int needle;\nint other;\n");
    writeFileSync(join(dir, "ignored.txt"), "needle\n");
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, ...Buffer.from("needle")]));
    mkdirSync(join(dir, "sub dir"));
    writeFileSync(join(dir, "sub dir", "a:b ü.txt"), "NEEDLE [x]\n");
    writeFileSync(join(dir, "many.txt"), "needle\n".repeat(PER_FILE + 5));
    git("add", "tracked.c", "many.txt");
    const run = (query, repo = true) => {
      const r = spawnSync("git", ["-c", "grep.column=true", "-c", "color.grep=always", ...grepArgs(query, repo)], { cwd: dir, encoding: "utf8" });
      return { code: r.status, ...parseGrep(r.stdout, query) };
    };
    const r = run("needle");
    assert.equal(r.code, 0);
    assert.equal(r.more, true, "a file reached PER_FILE");
    assert.equal(run("int").more, false);
    const files = r.groups.map(g => [g.path, g.hits.length]).sort();
    assert.deepEqual(files, [["many.txt", PER_FILE], ["sub dir/a:b ü.txt", 1], ["tracked.c", 1]]);
    assert.deepEqual(flat(r).find(h => h.path === "tracked.c"), { path: "tracked.c", line: 1, text: "int needle;" });
    assert.equal(run("NEEDLE").count, 1);
    assert.equal(run("[x]").count, 1);
    assert.equal(run("nothing here").code, 1);
    assert.equal(run("needle", false).count, PER_FILE + 2);
    assert.equal(run(" [x]").count, 1, "a query's spaces are text");
    assert.equal(run("  [x]").code, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
