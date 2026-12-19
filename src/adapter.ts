import type { ModelTier, RoleSpec } from "./config.ts";

export interface AgentRequest {
  workdir: string;
  role: RoleSpec;
  task: string;
  modelTier: ModelTier;
  /** Provider model for the tier, from settings. */
  model: string;
  timeoutMs: number;
  /** Where the adapter saves the raw agent output. */
  logPath: string;
}

export interface AgentResult {
  status: "done" | "failed" | "limit" | "crash";
  summary: string;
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
