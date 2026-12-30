import { join } from "node:path";
import type { AccountPool } from "./accounts.ts";
import type { AgentResult, ProviderAdapter } from "./adapter.ts";
import type { RoleSpec, Settings } from "./config.ts";
import type { Journal } from "./journal.ts";
import type { Knowledge } from "./knowledge.ts";

export interface CallerDeps {
  adapter: ProviderAdapter;
  pool: AccountPool;
  journal: Journal;
  settings: Settings;
  dataDir: string;
  runId: string;
  log?: (message: string) => void;
  /** Waits until the earliest account is back from its limit; without it such a call fails with `NoAccount`. */
  sleepUntil?: (at: Date) => Promise<void>;
}

/** No account can serve a call now: all are at their limits, or a human must replace the tokens. */
export class NoAccount extends Error {}

/**
 * Agent calls outside the tickets of an epic: about a feature. Takes the first account that can
 * serve; a call that hits a limit goes on with the next one (FR-15). Every call is in the journal.
 */
export function agentCaller(deps: CallerDeps) {
  const { adapter, pool, journal, settings, dataDir, runId } = deps;
  return async function call(
    role: RoleSpec, about: string, workdir: string, task: string, opts: { attempt?: number; knowledge?: Knowledge; /** Tells apart calls of one role at the same time. */ name?: string } = {},
  ): Promise<AgentResult> {
    for (;;) {
      const next = pool.acquire();
      if (next.status === "paused" && deps.sleepUntil) {
        deps.log?.(`all accounts are paused: waiting until ${next.until.toISOString()}`);
        await deps.sleepUntil(next.until);
        continue;
      }
      if (next.status === "paused") throw new NoAccount(`Every account is at its limit until ${next.until.toISOString()}; run the command again then`);
      if (next.status === "rejected") throw new NoAccount("The token of every account is rejected");
      const started = new Date();
      const result = await adapter.run({
        workdir, role, task, modelTier: role.model_tier, model: settings.models[role.model_tier], account: next.account,
        timeoutMs: settings.limits.ticket_minutes * 60_000, knowledge: opts.knowledge?.dirFor(role.id),
        logPath: join(dataDir, "logs", `${about}-${started.getTime()}-${opts.name ?? role.id}.log`),
      });
      pool.report(next.account, result);
      journal.agentCall({
        run_id: runId, epic_id: about, ticket_id: null, repo: null, role: role.id, model: result.model, account_id: next.account.id,
        attempt: opts.attempt ?? 1, started_at: started.toISOString(), duration_s: result.usage.durationS, tokens_in: result.usage.tokensIn ?? null,
        tokens_out: result.usage.tokensOut ?? null, tokens_cache: result.usage.tokensCache ?? null, api_price_usd: result.usage.apiPriceUsd ?? null,
        outcome: result.status === "done" ? "ok" : result.status === "failed" ? "fail" : result.status,
        reason_code: result.status === "limit" ? "LIMIT_HIT" : result.status === "crash" ? "AGENT_CRASH" : null,
      });
      if (result.status !== "limit") return result;
      deps.log?.(`${about}: account ${next.account.id} is at its limit`);
    }
  };
}
