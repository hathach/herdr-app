// node --no-warnings --test mods/my-agents/prs.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeOf, machineOf, sessionPath, cachePath, sessionOf, openPrs, refreshArgs } from "./prs.js";

test("claudeOf gives the foreground claude's config dir and pid, and nothing for another program", () => {
  assert.deepEqual(claudeOf({ foreground: { name: "claude", argv: ["claude"], pid: 7 } }), { dir: ".claude", pid: 7 });
  assert.deepEqual(claudeOf({ foreground: { name: "claude", argv: ["claude-ada", "--resume"], pid: 8 } }), { dir: ".claude-ada", pid: 8 });
  assert.equal(claudeOf({ foreground: { name: "bash", argv: ["bash"], pid: 9 } }), null);
  assert.equal(claudeOf({ foreground: { name: "claude", argv: ["claude"] } }), null);
  assert.equal(claudeOf(undefined), null);
});

test("paths and machines", () => {
  const claude = { dir: ".claude-ada", pid: 8 };
  assert.equal(sessionPath(claude), ".claude-ada/sessions/8.json");
  assert.equal(cachePath(claude, "a-1"), ".claude-ada/statusline-prs/a-1.json");
  assert.equal(machineOf("ci/t7"), "ci");
  assert.equal(machineOf("t7"), null);
});

test("sessionOf reads the id and refuses anything that isn't one", () => {
  assert.equal(sessionOf('{"pid":1,"sessionId":"aa1981df-bfa4"}'), "aa1981df-bfa4");
  for (const text of [null, "", "{", "null", "[]", "{}", '{"sessionId":7}', '{"sessionId":"../x"}']) assert.equal(sessionOf(text), null);
});

test("openPrs keeps only PRs last seen open, newest link first", () => {
  const status = { "o/a#1": { state: "OPEN" }, "o/a#2": { state: "MERGED" }, "o/b#3": { state: "CLOSED" }, "o/b#5": { state: "OPEN" } };
  const text = JSON.stringify({ attempt_at: 12.5, prs: ["o/a#1", "o/a#2", "o/b#3", "o/c#4", "o/b#5"], status });
  assert.deepEqual(openPrs(text), { asked: 12500, list: [
    { id: "o/b#5", number: 5, url: "https://github.com/o/b/pull/5" }, { id: "o/a#1", number: 1, url: "https://github.com/o/a/pull/1" }] });
});

test("openPrs is empty for a missing or malformed cache", () => {
  for (const text of [null, "{", "null", "[]", '{"prs":"o/a#1"}', '{"prs":["o/a#1"]}', '{"prs":["o/a#1"],"status":null}',
    '{"prs":[7,"a#1","o/a#0","o/a/b#1"],"status":{"7":{"state":"OPEN"},"a#1":{"state":"OPEN"},"o/a#0":{"state":"OPEN"},"o/a/b#1":{"state":"OPEN"}}}']) {
    assert.deepEqual(openPrs(text), { list: [], asked: 0 });
  }
});

test("refreshArgs finds the transcript in whichever project folder has it, and runs without one", (t) => {
  const home = mkdtempSync(join(tmpdir(), "my-agents-"));
  t.after(() => rmSync(home, { recursive: true }));
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".claude-ada/projects/-a b"), { recursive: true });
  writeFileSync(join(home, ".claude-ada/projects/-a b/s1.jsonl"), "");
  writeFileSync(join(home, ".claude/statusline-prs.py"), "import sys; open('out', 'w').write('|'.join(sys.argv[1:]))");
  const run = (session) => {
    execFileSync("sh", refreshArgs({ dir: ".claude-ada" }, session), { env: { ...process.env, HOME: home } });
    return readFileSync(join(home, "out"), "utf8");
  };
  assert.equal(run("s1"), "refresh|.claude-ada/statusline-prs|s1|.claude-ada/projects/-a b/s1.jsonl");
  assert.equal(run("s2"), "refresh|.claude-ada/statusline-prs|s2|.claude-ada/projects/*/s2.jsonl");
});
