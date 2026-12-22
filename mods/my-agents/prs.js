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

// An active session's status line refreshes its cache every 2 minutes; an older cache is refreshed from here.
const STALE = 300000;

// The open PRs of the claudes in the agents' terminals. `read(path, machine)` resolves with a file's text or null;
// `refresh(claude, session, machine)` runs refreshArgs there. A read that rejects keeps what its session showed.
export class PrCollector {
  constructor({ read, refresh, now = Date.now }) {
    Object.assign(this, { read, refresh, now });
    this.claudes = new Map(); // address -> claudeOf()
    this.found = new Map(); // address -> { pid, session, list }
    this.reading = new Set();
    this.refreshed = new Map(); // session -> when its last refresh ended; Infinity while one waits or runs
    this.queues = new Map(); // config dir on a machine -> its last refresh
  }

  // Takes the claudes running now; true when one started or ended.
  track(claudes) {
    const before = JSON.stringify([...this.claudes]);
    this.claudes = claudes;
    return JSON.stringify([...claudes]) !== before;
  }

  list(address) {
    const found = this.found.get(address);
    return found && found.pid === this.claudes.get(address)?.pid ? found.list : [];
  }

  // Reads every agent's PRs on its own, so a slow machine holds up only its agents; `changed` runs when a list changes.
  collect(changed) {
    return Promise.all([...this.claudes].map(async ([address, claude]) => {
      const key = `${address}|${claude.pid}`;
      if (this.reading.has(key)) return;
      this.reading.add(key);
      let stale = null;
      try { stale = await this.update(address, claude, changed); } catch {} finally { this.reading.delete(key); }
      if (stale) await this.enqueue(claude, stale, machineOf(address));
    }));
  }

  // Reads one agent's PRs; resolves with its session when the cache needs a refresh, whose result the next read shows.
  async update(address, claude, changed) {
    const on = machineOf(address), session = sessionOf(await this.read(sessionPath(claude), on));
    const show = (list) => {
      if (this.claudes.get(address)?.pid !== claude.pid) return;
      const before = JSON.stringify(this.list(address));
      this.found.set(address, { pid: claude.pid, session, list });
      if (JSON.stringify(list) !== before) changed();
    };
    // Another session's PRs go even if this one's can't be read.
    if (this.found.get(address)?.session !== session) show([]);
    if (!session) return null;
    const text = await this.read(cachePath(claude, session), on), { list, asked } = openPrs(text);
    show(list);
    return text !== null && this.now() - Math.max(asked, this.refreshed.get(session) ?? 0) > STALE ? session : null;
  }

  // One at a time in a config dir: a refresh leaves when another one runs there.
  enqueue(claude, session, on) {
    const dir = `${on ?? ""}|${claude.dir}`;
    this.refreshed.set(session, Infinity);
    const run = (this.queues.get(dir) ?? Promise.resolve()).then(() => this.refresh(claude, session, on)).catch(() => {})
      .then(() => { this.refreshed.set(session, this.now()); });
    this.queues.set(dir, run);
    return run;
  }
}
