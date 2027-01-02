import type { ModelTier, RoleSpec } from "./config.ts";

/**
 * One account of the pool (FR-14). The core knows only its id; what the token is
 * for is the adapter's business.
 */
export interface AccountHandle {
  id: string;
  /** Reads the token at the moment of the call (NFR-6). Throws if it is unusable. */
  token(): string;
}

export interface AgentRequest {
  workdir: string;
  role: RoleSpec;
  task: string;
  modelTier: ModelTier;
  /** Provider model for the tier, from settings. */
  model: string;
  /** The account that serves the call, from the pool (`src/accounts.ts`). */
  account: AccountHandle;
  timeoutMs: number;
  /** The folder with the product documents of the role; the agent sees it read-only at `KNOWLEDGE_DIR` of the sandbox. */
  knowledge?: string;
  /** Where the adapter saves the raw agent output. */
  logPath: string;
}

export interface AgentResult {
  status: "done" | "failed" | "limit" | "crash";
  summary: string;
  /** With status "failed": the call was ended by its time budget, not by the agent. */
  timedOut?: boolean;
  /**
   * With status "limit": why the account could not serve the call. `exhausted` is a used-up
   * limit window, with its reset time when the provider reports one; `rejected` is a token
   * the provider refuses, which only a human can fix. Absent means exhausted, reset unknown.
   */
  limit?: { reason: "exhausted" | "rejected"; resetsAt?: string };
  /**
   * The structured result of a role that has an `output_schema`. The adapter asks the provider
   * to follow the schema; the caller still checks the value before acting on it.
   */
  resultJson?: unknown;
  /** The model that actually served the call. */
  model: string;
  usage: {
    tokensIn?: number;
    tokensOut?: number;
    tokensCache?: number;
    /** Notional price at API rates. */
    apiPriceUsd?: number;
    durationS: number;
  };
  logPath: string;
}

/**
 * The provider boundary (FR-26, design 11.2). Implementations of this interface
 * are the only modules allowed to know anything about a specific AI provider.
 */
export interface ProviderAdapter {
  /** Runs one agent session to completion or timeout. Never throws. */
  run(req: AgentRequest): Promise<AgentResult>;
}
