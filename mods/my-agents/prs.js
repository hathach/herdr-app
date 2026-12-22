// The open pull requests of an agent's Claude Code session, from the cache its status line keeps
// (~/.claude/statusline-prs.py). Pure (no herdr imports) so `node --test` loads it. Paths are relative to the home folder.
import { isAlt, isClaude } from "./background.js";

// The config dir and pid of the claude in the terminal's foreground, or null.
export function claudeOf(term) {
  const pid = term?.foreground?.pid;
  return isClaude(term) && Number.isInteger(pid) ? { dir: isAlt(term) ? ".claude-ada" : ".claude", pid } : null;
}

export const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : null);
export const sessionPath = ({ dir, pid }) => `${dir}/sessions/${pid}.json`;
export const cachePath = ({ dir }, session) => `${dir}/statusline-prs/${session}.json`;

function parse(text) {
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
}

// The session a claude process runs now (it changes with /clear and resume), or null.
export function sessionOf(text) {
  const id = parse(text).sessionId;
  return typeof id === "string" && /^[A-Za-z0-9-]+$/.test(id) ? id : null;
}

// The cache's PRs last seen open, newest link first, and when it last asked GitHub (epoch ms).
export function openPrs(text) {
  const { prs, status, attempt_at } = parse(text);
  const list = (Array.isArray(prs) ? prs : []).flatMap((id) => {
    const m = typeof id === "string" && status?.[id]?.state === "OPEN" && /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(id);
    return m ? [{ id, number: Number(m[2]), url: `https://github.com/${m[1]}/pull/${m[2]}` }] : [];
  });
  return { list: list.reverse(), asked: Number.isFinite(attempt_at) ? attempt_at * 1000 : 0 };
}

// `sh` arguments that run the status line's own refresh for a session. It rereads the transcript for new links, asks
// GitHub once, and leaves at once when a refresh is running or not due.
export const refreshArgs = ({ dir }, session) => ["-c",
  'cd && set -- "$1" "$2" "$1"/projects/*/"$2".jsonl && exec python3 .claude/statusline-prs.py refresh "$1/statusline-prs" "$2" "$3"',
  "sh", dir, session];
