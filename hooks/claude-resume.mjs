#!/usr/bin/env node
// Claude Code hook (SessionStart, SessionEnd): tells herdr-core how to bring this session back after a reboot, with an
// OSC 7577 report (https://www.superlogical.com/rex/docs/build/program-resume). Claude Code does not report it itself:
// anthropics/claude-code#112408. It never stops a session: every failure exits 0 quietly.
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

// The quits a person makes; any other end (a signal at shutdown) must leave the session to be resumed. /clear and
// /resume need no clear: the SessionStart that follows replaces the record.
const QUITS = ["prompt_input_exit", "logout"];

// A hook event -> the report's keys, or null for one that changes nothing. It sends no cwd: the event's follows the
// session into worktrees, and a cwd that is gone cancels the resume. Without one the core uses the directory Claude was
// launched in, or its own default when that is gone.
export function reportFor(event, program) {
  if (event?.hook_event_name === "SessionEnd") return QUITS.includes(event.reason) ? { clear: true } : null;
  if (event?.hook_event_name !== "SessionStart" || !event.session_id) return null;
  return { argv: [program, "--resume", event.session_id] };
}

export function encode({ argv, clear }, pid, time, token) {
  const b64 = (s) => Buffer.from(s).toString("base64");
  const body = `pid=${pid}:time=${time}:${clear ? "clear=1" : `argv=${argv.map(b64).join(",")}`}`;
  return `\x1b]7577;${body}:mac=${createHash("sha256").update(`${body}:${token}`).digest("hex")}\x1b\\`;
}

// The Claude Code process that ran this hook, maybe through a shell. Its name is `claude` or, for the other account's
// wrapper, `claude-ada`: resuming by it keeps the account.
function owner() {
  for (let pid = process.ppid; pid > 1; ) {
    const name = basename(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0]);
    if (/^claude(-\w+)?$/.test(name)) return { pid, name };
    pid = Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ")[1]);
  }
  return null;
}

function main() {
  const token = process.env.OSC7577_TOKEN;
  // Only an interactive session: a `claude -p` typed in a terminal is `sdk-cli`, not a chat to reopen.
  if (!token || process.env.CLAUDE_CODE_ENTRYPOINT !== "cli" || process.env.CLAUDE_CODE_SESSION_KIND === "bg") return;
  try {
    const claude = owner();
    // Hook output is captured, so write to Claude's own terminal.
    const tty = claude && readlinkSync(`/proc/${claude.pid}/fd/0`);
    if (!tty?.startsWith("/dev/pts/")) return;
    const report = reportFor(JSON.parse(readFileSync(0, "utf8")), claude.name);
    if (report) writeFileSync(tty, encode(report, claude.pid, Math.floor(Date.now() / 1000), token));
  } catch {}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
