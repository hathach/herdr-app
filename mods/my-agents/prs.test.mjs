// node --no-warnings --test mods/my-agents/prs.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeOf, machineOf, sessionPath, cachePath, sessionOf, openPrs, refreshArgs, PrCollector } from "./prs.js";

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

const settle = () => new Promise((resolve) => setImmediate(resolve));
const opened = (n) => JSON.stringify({ attempt_at: 1000, prs: [`o/a#${n}`], status: { [`o/a#${n}`]: { state: "OPEN" } } });
const numbers = (prs, address) => prs.list(address).map((pr) => pr.number);

// A collector over `files` ("path" here, "ci:path" on ci), at 1000 s: a missing file is null, an Error rejects, a
// function gives a promise the test settles.
function collector(files, claudes, options = {}) {
  const read = async (path, on) => {
    const file = files[on ? `${on}:${path}` : path];
    if (file instanceof Error) throw file;
    return typeof file === "function" ? file() : file ?? null;
  };
  const prs = new PrCollector({ read, refresh: async () => {}, now: () => 1000000, ...options });
  prs.track(new Map(claudes));
  return prs;
}
const session = (id) => JSON.stringify({ sessionId: id });
const C1 = { dir: ".claude", pid: 1 }, C2 = { dir: ".claude", pid: 2 };

test("a list shows for the claude it was read for, on its own machine, and reports only changes", async () => {
  const prs = collector({ ".claude/sessions/1.json": session("a"), ".claude/statusline-prs/a.json": opened(5),
    "ci:.claude/sessions/2.json": session("b"), "ci:.claude/statusline-prs/b.json": opened(6) }, [["t1", C1], ["ci/t2", C2]]);
  let changes = 0;
  await prs.collect(() => changes++);
  await prs.collect(() => changes++);
  assert.deepEqual([numbers(prs, "t1"), numbers(prs, "ci/t2"), changes], [[5], [6], 2]);
  assert.equal(prs.track(new Map([["t1", C1], ["ci/t2", C2]])), false);
  assert.equal(prs.track(new Map([["t1", C2]])), true);
  assert.deepEqual([numbers(prs, "t1"), numbers(prs, "ci/t2")], [[], []]);
});

test("a failed read keeps the session's PRs; another session drops them even when its own can't be read", async () => {
  const files = { ".claude/sessions/1.json": session("a"), ".claude/statusline-prs/a.json": opened(5) };
  const prs = collector(files, [["t1", C1]]);
  await prs.collect(() => {});
  files[".claude/statusline-prs/a.json"] = new Error("away");
  await prs.collect(() => {});
  assert.deepEqual(numbers(prs, "t1"), [5]);
  files[".claude/sessions/1.json"] = new Error("away");
  await prs.collect(() => {});
  assert.deepEqual(numbers(prs, "t1"), [5]);
  files[".claude/sessions/1.json"] = session("b"); files[".claude/statusline-prs/b.json"] = new Error("away");
  await prs.collect(() => {});
  assert.deepEqual(numbers(prs, "t1"), []);
});

test("a pending read outlives another agent's failure without a second one for the same claude, and holds up no other", async () => {
  let answer, reads = 0;
  const files = { ".claude/sessions/1.json": session("a"), ".claude/sessions/2.json": new Error("bad"),
    ".claude/statusline-prs/a.json": () => { reads++; return new Promise((resolve) => { answer = resolve; }); } };
  const prs = collector(files, [["t1", C1], ["t2", C2]]);
  const first = prs.collect(() => {});
  await settle();
  // /clear while the old session's cache is still being read: the next collection must not overtake it.
  files[".claude/sessions/1.json"] = session("b"); files[".claude/statusline-prs/b.json"] = opened(2);
  files[".claude/sessions/2.json"] = session("c"); files[".claude/statusline-prs/c.json"] = opened(3);
  await prs.collect(() => {});
  assert.deepEqual([numbers(prs, "t1"), numbers(prs, "t2"), reads], [[], [3], 1]);
  answer(opened(1));
  await first;
  await prs.collect(() => {});
  assert.deepEqual(numbers(prs, "t1"), [2]);
});

test("a late read of an ended claude doesn't replace the new one's PRs", async () => {
  let answer;
  const prs = collector({ ".claude/sessions/1.json": () => new Promise((resolve) => { answer = resolve; }), ".claude/statusline-prs/a.json": opened(5),
    ".claude/sessions/2.json": session("b"), ".claude/statusline-prs/b.json": opened(6) }, [["t1", C1]]);
  const late = prs.collect(() => {});
  await settle();
  prs.track(new Map([["t1", C2]]));
  await prs.collect(() => {});
  answer(session("a"));
  await late;
  assert.deepEqual(numbers(prs, "t1"), [6]);
});

test("old caches refresh one at a time per config dir, at most every 5 minutes, while reads go on", async () => {
  let time = 1000000 + 300001;
  const ran = [], done = [];
  const files = {}, claudes = [["t1", C1], ["t2", C2], ["t3", { dir: ".claude-ada", pid: 3 }], ["t4", { dir: ".claude", pid: 4 }]];
  for (const [i, [, { dir, pid }]] of claudes.entries()) { files[`${dir}/sessions/${pid}.json`] = session(`s${i + 1}`); files[`${dir}/statusline-prs/s${i + 1}.json`] = opened(i + 1); }
  delete files[".claude/statusline-prs/s4.json"];
  const prs = collector(files, claudes, { now: () => time, refresh: (_c, id) => { ran.push(id); return new Promise((resolve, reject) => done.push({ resolve, reject })); } });
  const first = prs.collect(() => {});
  await settle();
  assert.deepEqual(ran, ["s1", "s3"]);
  files[".claude/statusline-prs/s1.json"] = opened(9);
  prs.collect(() => {});
  await settle();
  assert.deepEqual([numbers(prs, "t1"), ran.length], [[9], 2]);
  // s2 still waits behind s1 more than 5 minutes later: it isn't queued again.
  time += 300001;
  prs.collect(() => {});
  await settle();
  done[0].reject(new Error("timeout")); done[1].resolve();
  await settle();
  assert.deepEqual(ran, ["s1", "s3", "s2"]);
  done[2].resolve();
  await first;
  prs.collect(() => {});
  await settle();
  assert.equal(ran.length, 3);
  time += 300001;
  prs.collect(() => {});
  await settle();
  assert.equal(ran.length, 5);
});
