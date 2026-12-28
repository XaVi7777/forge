import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AccountHandle, AgentResult } from "./adapter.ts";

const STATE_FILE = "state.json";

export type Acquired =
  | { status: "ok"; account: AccountHandle }
  /** Every usable account waits for its limit window; the earliest is back at `until` (FR-16). */
  | { status: "paused"; until: Date }
  /** No account can ever serve a call until a human replaces the listed token files. */
  | { status: "rejected"; accounts: string[] };

export interface AccountState {
  id: string;
  /** Out of rotation until then (FR-15). */
  pausedUntil?: string;
  /** The provider refused the token then; the account is out until its token file is replaced. */
  rejectedAt?: string;
}

/**
 * The account pool (spec 6.4). Provider-neutral: an account is a token file
 * `<id>.token` in the pool folder. Pauses and rejections are kept in `state.json`
 * next to the tokens, so they survive a restart (FR-2). No token is ever kept here.
 */
export interface AccountPool {
  /** The next account that can serve a call now, in turn; or why there is none. */
  acquire(): Acquired;
  /** Takes in the result of a call on the account: a limit pauses it, a rejected token excludes it. */
  report(account: AccountHandle, result: AgentResult): void;
  /** Every account with its current state, for logs and reports. */
  accounts(): AccountState[];
}

export interface AccountPoolOptions {
  /** `<data dir>/accounts`. */
  dir: string;
  /** How long an account rests after a limit whose reset time the provider did not report. */
  limitPauseMinutes: number;
  now?: () => Date;
}

/** Refuses a file with a secret that other users can read (NFR-6). */
export function checkPrivate(path: string, what: string): void {
  // Windows has no permission bits; there the file is protected by the access list of the user's folder.
  if (process.platform === "win32") return;
  if (statSync(path).mode & 0o077) throw new Error(`${what} ${path} must have permissions 600`);
}

const checkTokenFile = (path: string) => checkPrivate(path, "Token file");

/** The account's token, for the adapter only. Refuses a file others can read (NFR-6). */
export function readToken(account: AccountHandle): string {
  checkTokenFile(account.tokenFile);
  const token = readFileSync(account.tokenFile, "utf8").trim();
  if (!token) throw new Error(`Token file ${account.tokenFile} is empty`);
  return token;
}

type Stored = Record<string, { pausedUntil?: string; rejected?: { at: string; tokenMtimeMs: number } }>;

/** Throws if the folder holds no account or a token file is readable by others. */
export function openAccountPool(opts: AccountPoolOptions): AccountPool {
  const now = opts.now ?? (() => new Date());
  let files: string[] = [];
  try {
    files = readdirSync(opts.dir).filter((f) => f.endsWith(".token")).sort();
  } catch {}
  if (files.length === 0) throw new Error(`No accounts: put a token file <id>.token with permissions 600 into ${opts.dir}`);
  const handles: AccountHandle[] = files.map((f) => ({ id: basename(f, ".token"), tokenFile: join(opts.dir, f) }));
  for (const a of handles) checkTokenFile(a.tokenFile);

  const statePath = join(opts.dir, STATE_FILE);
  let state: Stored = {};
  try {
    state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {}

  function save(): void {
    writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2));
    renameSync(`${statePath}.tmp`, statePath);
  }

  const mtime = (a: AccountHandle) => {
    try {
      return statSync(a.tokenFile).mtimeMs;
    } catch {
      return undefined;
    }
  };

  /** The state of an account at this moment: expired pauses and rejections of a replaced token are gone. */
  function current(a: AccountHandle): AccountState {
    const s = state[a.id] ?? {};
    const at = mtime(a);
    const rejected = s.rejected && (at === undefined || at === s.rejected.tokenMtimeMs);
    const paused = s.pausedUntil && new Date(s.pausedUntil) > now();
    return { id: a.id, ...(paused ? { pausedUntil: s.pausedUntil } : {}), ...(rejected ? { rejectedAt: s.rejected!.at } : {}) };
  }

  let next = 0;

  return {
    acquire() {
      const states = handles.map(current);
      for (let i = 0; i < handles.length; i++) {
        const at = (next + i) % handles.length;
        if (!states[at]!.pausedUntil && !states[at]!.rejectedAt) {
          next = at + 1;
          return { status: "ok", account: handles[at]! };
        }
      }
      const waits = states.filter((s) => !s.rejectedAt).map((s) => new Date(s.pausedUntil!).getTime());
      if (waits.length === 0) return { status: "rejected", accounts: states.map((s) => s.id) };
      return { status: "paused", until: new Date(Math.min(...waits)) };
    },

    report(account, result) {
      if (result.status !== "limit") return;
      if (result.limit?.reason === "rejected") {
        state[account.id] = { ...state[account.id], rejected: { at: now().toISOString(), tokenMtimeMs: mtime(account) ?? 0 } };
      } else {
        const reported = result.limit?.resetsAt ? new Date(result.limit.resetsAt) : undefined;
        const until = reported && reported > now() ? reported : new Date(now().getTime() + opts.limitPauseMinutes * 60_000);
        state[account.id] = { pausedUntil: until.toISOString() };
      }
      save();
    },

    accounts: () => handles.map(current),
  };
}
