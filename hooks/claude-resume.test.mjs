// node --no-warnings --test hooks/claude-resume.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encode, reportFor } from "./claude-resume.mjs";

const HOOK = fileURLToPath(new URL("./claude-resume.mjs", import.meta.url));
const START = { hook_event_name: "SessionStart", session_id: "4e7d", cwd: "/home/me/a b" };

test("reportFor: any start reports the session by the program that ran it and never its cwd, only a person's quit clears", () => {
  for (const source of ["startup", "resume", "clear", "compact"])
    assert.deepEqual(reportFor({ ...START, source }, "claude-ada"), { argv: ["claude-ada", "--resume", "4e7d"] });
  for (const reason of ["prompt_input_exit", "logout"]) assert.deepEqual(reportFor({ hook_event_name: "SessionEnd", reason }, "claude"), { clear: true });
  for (const reason of ["other", "clear", "resume", undefined]) assert.equal(reportFor({ hook_event_name: "SessionEnd", reason }, "claude"), null);
  for (const event of [null, { hook_event_name: "Stop" }, { hook_event_name: "SessionStart" }]) assert.equal(reportFor(event, "claude"), null);
});

test("encode: the spec's published example, byte for byte, and a clear without argv", () => {
  assert.equal(encode({ argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"] }, 74877, 1795543200, "dummy-token-replace-me"),
    "\x1b]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt" +
    ":mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\x1b\\");
  assert.match(encode({ clear: true }, 7, 9, "t"), /^\x1b\]7577;pid=7:time=9:clear=1:mac=[0-9a-f]{64}\x1b\\$/);
});

const ON = { PATH: "/usr/bin:/bin", OSC7577_TOKEN: "dummy-token-replace-me", CLAUDE_CODE_ENTRYPOINT: "cli" };

// Runs the hook under a stand-in for Claude Code, a shell named `name` on a pty of its own; what reaches the pty. Like
// Claude Code it captures the hook's output, shown here after the exit code.
function run(name, env, event = START) {
  const command = `exec -a ${name} bash -c 'out=$("$NODE" "$HOOK" <<< "$EVENT" 2>&1); echo "exit $?$out"'`;
  const r = spawnSync("script", ["-qec", command, "/dev/null"],
    { env: { ...ON, SHELL: "/bin/bash", NODE: process.execPath, HOOK, EVENT: JSON.stringify(event), ...env }, encoding: "utf8" });
  return r.stdout.trim();
}

test("the hook reports to the terminal of the Claude Code that ran it, by its name, and clears on a quit", () => {
  const argv = ["claude-ada", "--resume", "4e7d"].map((s) => Buffer.from(s).toString("base64")).join(",");
  assert.match(run("claude-ada", {}), new RegExp(`^\\x1b\\]7577;pid=\\d+:time=\\d+:argv=${argv}:mac=[0-9a-f]{64}\\x1b\\\\exit 0$`));
  assert.match(run("claude", {}, { hook_event_name: "SessionEnd", reason: "logout" }), /:clear=1:mac=[0-9a-f]{64}\x1b\\exit 0$/);
});

test("the hook exits 0 quietly without a token, headless, in the background and outside Claude Code", () => {
  for (const env of [{ OSC7577_TOKEN: "" }, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, { CLAUDE_CODE_SESSION_KIND: "bg" }])
    assert.equal(run("claude", env), "exit 0");
  // A new PID namespace: no Claude Code above it, even when an agent runs these tests.
  const r = spawnSync("unshare", ["-rpf", process.execPath, HOOK], { input: JSON.stringify(START), env: ON, encoding: "utf8" });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
});
