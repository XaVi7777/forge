import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AccountHandle, AgentResult } from "./adapter.ts";
import type { Keys } from "./env.ts";

const STATE_FILE = "state.json";
/** What follows it in the name of a key is the id of the account. */
const PREFIX = "ACCOUNT_TOKEN_";

export type Acquired =
  | { status: "ok"; account: AccountHandle }
  /** Every usable account waits for its limit window; the earliest is back at `until` (FR-16). */
  | { status: "paused"; until: Date }
  /** No account can ever serve a call until a human replaces the tokens of the listed accounts. */
  | { status: "rejected"; accounts: string[] };

export interface AccountState {
  id: string;
  /** Out of rotation until then (FR-15). */
  pausedUntil?: string;
  /** The provider refused the token then; the account is out until its token is replaced. */
  rejectedAt?: string;
}

/**
 * The account pool (spec 6.4). Provider-neutral: an account is a key
 * `ACCOUNT_TOKEN_<id>` of the data folder. Pauses and rejections are kept in `state.json`
 * of the pool folder, so they survive a restart (FR-2). No token is ever kept there.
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
  keys: Keys;
  /** How long an account rests after a limit whose reset time the provider did not report. */
  limitPauseMinutes: number;
  now?: () => Date;
}

type Stored = Record<string, { pausedUntil?: string; rejected?: { at: string; token: string } }>;

/** Throws if there is no account or the key file is readable by others. */
export function openAccountPool(opts: AccountPoolOptions): AccountPool {
  const now = opts.now ?? (() => new Date());
  const names = opts.keys.names(PREFIX);
  if (names.length === 0) throw new Error(`No accounts: add a line ${PREFIX}<id>=<token> to ${opts.keys.path} (see .env.example)`);
  const handles: AccountHandle[] = names.map((name) => ({ id: name.slice(PREFIX.length), token: () => opts.keys.get(name) }));

  const statePath = join(opts.dir, STATE_FILE);
  let state: Stored = {};
  try {
    state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {}

  function save(): void {
    mkdirSync(opts.dir, { recursive: true });
    writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2));
    renameSync(`${statePath}.tmp`, statePath);
  }

  /** Tells a replaced token from the rejected one without keeping either. */
  const mark = (a: AccountHandle) => {
    try {
      return createHash("sha256").update(a.token()).digest("hex").slice(0, 16);
    } catch {
      return undefined;
    }
  };

  /** The state of an account at this moment: expired pauses and rejections of a replaced token are gone. */
  function current(a: AccountHandle): AccountState {
    const s = state[a.id] ?? {};
    const token = s.rejected && mark(a);
    const rejected = s.rejected && (token === undefined || token === s.rejected.token);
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
        state[account.id] = { ...state[account.id], rejected: { at: now().toISOString(), token: mark(account) ?? "" } };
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
