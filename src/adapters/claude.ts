import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { exec } from "../exec.ts";
import type { AgentRequest, AgentResult, ProviderAdapter } from "../adapter.ts";

/** Neutral role tools -> Claude Code tools. */
const TOOLS: Record<string, string[]> = {
  files: ["Read", "Edit", "Write", "Glob", "Grep"],
  shell: ["Bash"],
  git: ["Bash"],
};

/** Runs Claude Code in headless mode on the subscription of the logged-in account. */
export function claudeAdapter(): ProviderAdapter {
  return {
    async run(req: AgentRequest): Promise<AgentResult> {
      const tools = [...new Set(req.role.tools.flatMap((t) => TOOLS[t] ?? []))];
      // FR-17: an API key in the environment would silently override the subscription.
      const env = { ...process.env };
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;

      const started = Date.now();
      const r = await exec(
        "claude",
        ["-p", req.task, "--output-format", "json", "--model", req.model,
         "--permission-mode", "acceptEdits", "--allowedTools", tools.join(",")],
        { cwd: req.workdir, env, timeoutMs: req.timeoutMs },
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
        const limit = out.api_error_status === 429 || /usage limit|rate limit/i.test(summary);
        return { ...base, model, status: limit ? "limit" : "failed", summary, usage };
      }
      return { ...base, model, status: "done", summary, usage };
    },
  };
}
