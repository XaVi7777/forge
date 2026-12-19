import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentRequest, AgentResult, ProviderAdapter } from "../adapter.ts";
import type { Sandbox } from "../sandbox.ts";

/** Neutral role tools -> Claude Code tools. */
const TOOLS: Record<string, string[]> = {
  read: ["Read", "Glob", "Grep"],
  files: ["Read", "Edit", "Write", "Glob", "Grep"],
  shell: ["Bash"],
  git: ["Bash"],
};

export interface ClaudeAdapterOptions {
  sandbox: Sandbox;
  /** File with the subscription token from `claude setup-token`, permissions 600. */
  tokenFile: string;
}

/**
 * Runs Claude Code in headless mode inside the sandbox, on a subscription.
 * The token is the only credential the agent gets, so an API key on the host
 * can never override the subscription (FR-17).
 */
export async function claudeAdapter(opts: ClaudeAdapterOptions): Promise<ProviderAdapter> {
  const info = await stat(opts.tokenFile).catch(() => null);
  if (!info) throw new Error(`Token file ${opts.tokenFile} not found. Create it with: claude setup-token`);
  if (info.mode & 0o077) throw new Error(`Token file ${opts.tokenFile} must have permissions 600`);
  const token = (await readFile(opts.tokenFile, "utf8")).trim();

  return {
    async run(req: AgentRequest): Promise<AgentResult> {
      const tools = [...new Set(req.role.tools.flatMap((t) => TOOLS[t] ?? []))];
      const started = Date.now();
      const r = await opts.sandbox.run(
        req.workdir,
        ["claude", "-p", req.task, "--output-format", "json", "--model", req.model,
         "--permission-mode", "acceptEdits", "--allowedTools", tools.join(","),
         // --tools removes every other built-in tool from the session: acceptEdits alone would still let a read-only role edit.
         "--tools", tools.join(","),
         ...(req.role.output_schema ? ["--json-schema", JSON.stringify(req.role.output_schema)] : [])],
        // A role with no writing tool cannot change the worktree by any other means either (FR-29).
        { env: { CLAUDE_CODE_OAUTH_TOKEN: token }, timeoutMs: req.timeoutMs, readOnly: req.role.tools.every((t) => t === "read") },
      );
      const durationS = Math.round((Date.now() - started) / 1000);
      await mkdir(dirname(req.logPath), { recursive: true });
      await writeFile(req.logPath, r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : ""));

      const base = { model: req.model, logPath: req.logPath };
      if (r.timedOut) return { ...base, status: "failed", summary: "timed out", usage: { durationS } };

      let out: any;
      try {
        out = JSON.parse(r.stdout);
      } catch {
        return { ...base, status: "crash", summary: `no result (exit ${r.code})`, usage: { durationS } };
      }
      const u = out.usage ?? {};
      const usage = {
        tokensIn: u.input_tokens,
        tokensOut: u.output_tokens,
        tokensCache: (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        apiPriceUsd: out.total_cost_usd,
        durationS,
      };
      const model = Object.keys(out.modelUsage ?? {})[0] ?? req.model;
      const summary = String(out.result ?? "");
      if (out.is_error) {
        // A rejected token is treated like a limit: the account cannot serve calls,
        // so the run stops instead of spending the ticket's attempts.
        const limit = [401, 403, 429].includes(out.api_error_status) || /usage limit|rate limit/i.test(summary);
        return { ...base, model, status: limit ? "limit" : "failed", summary, usage };
      }
      return { ...base, model, status: "done", summary, resultJson: out.structured_output, usage };
    },
  };
}
