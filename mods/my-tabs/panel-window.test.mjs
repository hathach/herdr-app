// node --no-warnings --test mods/my-tabs/panel-window.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, existsSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDetached, withEntry, companionLayout, companionShared, focusFile } from "./panel-window.js";

const SCRIPT = fileURLToPath(new URL("./companion.sh", import.meta.url));

test("my-panel-window keeps an identical copy", () => {
  const read = (mod) => readFileSync(new URL(`../${mod}/panel-window.js`, import.meta.url), "utf8");
  assert.equal(read("my-panel-window"), read("my-tabs"));
});

test("isDetached and withEntry", () => {
  assert.equal(isDetached(undefined, "files"), false);
  assert.equal(isDetached({ files: { detached: false } }, "files"), false);
  assert.equal(isDetached({ files: { detached: true } }, "files"), true);
  const before = { files: { detached: true, open: true } };
  assert.deepEqual(withEntry(before, "files", { open: false }), { files: { detached: true, open: false } });
  assert.deepEqual(withEntry(null, "git", { detached: true }), { git: { detached: true } });
  assert.equal(before.files.open, true);
});

test("companionLayout keeps the side panel's ids around the panel's subtree", () => {
  const node = { id: "git", type: "column", gap: 8, hidden: true, size: { weight: 2 }, children: [
    { id: "git-log", type: "block", content: { mod: "my-git" } }] };
  const l = companionLayout(node, "git", "/main");
  assert.deepEqual(l.children.map((c) => c.id), ["panel-title", "panel"]);
  assert.equal(l.titlebar, "none");
  assert.equal(l.children[0].window_drag, true);
  assert.deepEqual(l.children[0].content, { mod: "my-panel-window", props: { panel: "git", main: "/main" } });
  const body = l.children[1].children[0];
  assert.equal(body.id, "panel-body");
  assert.equal(body.active, "git");
  assert.deepEqual(body.children, [{ id: "git", type: "column", gap: 8, children: node.children }]);
});

test("companionShared starts on the panel layout, past the welcome, with the panel's text size", () => {
  const spaces = { s1: { added: ["a/b"], selected: "a/b" } };
  const main = { "workspace.panels": ["files"], "panel.text_size.git": 15, "panel.text_size.files": 11, "my-github.spaces": spaces };
  assert.deepEqual(companionShared((k) => main[k], "git"),
    { layout: "my-panel", "frame.welcomed": "finished", "workspace.panels": ["files"], "my-github.spaces": spaces, "panel.text_size.git": 15 });
});

test("focusFile", () => assert.equal(focusFile("/m"), "/m/companion/focus/focus.json"));

// A herdr-app stub that answers `status` and `do` only for homes listed in $ANSWERS and logs every call.
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "companion-")), bin = join(root, "bin"), main = join(root, "main");
  mkdirSync(bin); mkdirSync(join(main, "mods", "my-files"), { recursive: true }); mkdirSync(join(main, "themes"));
  for (const f of ["settings.json", "keys.json", "seen.json"]) writeFileSync(join(main, f), "{}");
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  // window.close makes an answering home stop answering.
  stub("herdr-app", `echo "$HERDR_APP_HOME $*" >>"$LOG"
[ "$1" != status ] && [ "$1" != do ] && exit 0
grep -qxF "$HERDR_APP_HOME" "$ANSWERS" 2>/dev/null || exit 1
if [ "$2" = window.close ]; then grep -vxF "$HERDR_APP_HOME" "$ANSWERS" >"$ANSWERS.new"; mv "$ANSWERS.new" "$ANSWERS"; fi`);
  stub("setsid", '[ "$1" = -f ] && shift; "$@"');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: join(root, "log"), ANSWERS: join(root, "answers") };
  const run = (...args) => execFileSync("sh", [SCRIPT, ...args], { env, encoding: "utf8" });
  const log = () => (existsSync(env.LOG) ? readFileSync(env.LOG, "utf8") : "");
  return { root, main, env, run, log, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("companion.sh open sets up the home once and starts the window unless it answers", () => {
  const s = sandbox();
  try {
    const home = join(s.main, "companion", "files");
    s.run("open", s.main, "files", '{"id":"root"}', '{"layout":"my-panel"}');
    assert.equal(readFileSync(join(home, "layouts", "my-panel.json"), "utf8"), '{"id":"root"}\n');
    assert.equal(readFileSync(join(home, "shared.json"), "utf8"), '{"layout":"my-panel"}\n');
    assert.equal(readlinkSync(join(home, "settings.json")), join(s.main, "settings.json"));
    assert.equal(readlinkSync(join(home, "mods", "my-files")), join(s.main, "mods", "my-files"));
    assert.equal(existsSync(join(home, "programs.json")), false);
    assert.equal(readFileSync(join(home, "seen.json"), "utf8"), "{}");
    assert.ok(existsSync(join(s.main, "companion", "focus")));
    assert.deepEqual(s.log().split("\n").filter(Boolean), [`${home} status`, `${home} `]);
    // A second open rewrites the layout but keeps the window's own shared state, and doesn't start an answering window.
    writeFileSync(join(home, "shared.json"), "mine");
    writeFileSync(s.env.ANSWERS, home + "\n");
    s.run("open", s.main, "files", '{"id":"new"}', '{"layout":"my-panel"}');
    assert.equal(readFileSync(join(home, "layouts", "my-panel.json"), "utf8"), '{"id":"new"}\n');
    assert.equal(readFileSync(join(home, "shared.json"), "utf8"), "mine");
    assert.deepEqual(s.log().split("\n").filter(Boolean).slice(2), [`${home} status`]);
  } finally { s.done(); }
});

test("companion.sh open refuses a socket path too long and a missing herdr-app", () => {
  const s = sandbox();
  try {
    const deep = join(s.main, "x".repeat(120));
    assert.throws(() => s.run("open", deep, "files", "{}", "{}"), /longer than a socket path/s);
    assert.throws(() => execFileSync("sh", [SCRIPT, "open", s.main, "files", "{}", "{}"], { env: { ...s.env, PATH: "/usr/bin:/bin" }, encoding: "utf8", stdio: "pipe" }),
      /herdr-app is not on PATH/s);
    assert.equal(existsSync(join(s.main, "companion")), false);
  } finally { s.done(); }
});

test("companion.sh close retries until the window answers, and open clears the request", () => {
  const s = sandbox();
  try {
    const home = join(s.main, "companion", "files");
    s.run("close", s.main, "files");
    assert.equal(s.log(), "", "no home, nothing to close");
    s.run("open", s.main, "files", "{}", "{}");
    writeFileSync(s.env.ANSWERS, home + "\n");
    s.run("close", s.main, "files");
    assert.match(s.log(), new RegExp(`${home} do window.close\n${home} status\n$`), "waits until the window stops answering");
    assert.equal(existsSync(join(home, "closing")), false);
    writeFileSync(join(home, "closing"), "");
    s.run("open", s.main, "files", "{}", "{}");
    assert.equal(existsSync(join(home, "closing")), false);
  } finally { s.done(); }
});

test("companion.sh open waits for the panel's lock and doesn't hand it to the window", async () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.main, "companion"));
    const lock = join(s.main, "companion", "files.lock");
    const holder = spawn("flock", [lock, "sleep", "1"]);
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    s.run("open", s.main, "files", "{}", "{}");
    assert.ok(Date.now() - t0 >= 600, "open ran while a close held the lock");
    await new Promise((r) => holder.on("exit", r));
    execFileSync("flock", ["-n", lock, "true"]);
  } finally { s.done(); }
});

test("companion.sh running, do and dock", () => {
  const s = sandbox();
  try {
    writeFileSync(s.env.ANSWERS, [join(s.main, "companion", "git"), s.main].join("\n") + "\n");
    assert.equal(s.run("running", s.main, "files", "git", "prs"), "git\n");
    s.run("do", s.main, "git", "window.close");
    assert.match(s.log(), new RegExp(`${join(s.main, "companion", "git")} do window.close`));
    s.run("dock", s.main, "git");
    assert.match(s.log(), new RegExp(`${s.main} do my-tabs.dock=git`));
    assert.throws(() => s.run("do", s.main, "files", "window.close"));
    assert.throws(() => s.run("open", s.main, "files"), /usage/s);
    assert.throws(() => s.run("bogus", s.main), /unknown command/s);
  } finally { s.done(); }
});
