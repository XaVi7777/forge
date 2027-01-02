import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentRequest, AgentResult, ProviderAdapter } from "../adapter.ts";
import { KNOWLEDGE_DIR, type Sandbox } from "../sandbox.ts";

/** Neutral role tools -> Claude Code tools. */
const TOOLS: Record<string, string[]> = {
  read: ["Read", "Glob", "Grep"],
  files: ["Read", "Edit", "Write", "Glob", "Grep"],
  shell: ["Bash"],
  git: ["Bash"],
};

export interface ClaudeAdapterOptions {
  sandbox: Sandbox;
}

/**
 * When the exhausted limit window resets, from the `rate_limit_event` of the stream.
 * The event is undocumented (seen on Claude Code 2.1.352) and its shape on an
 * exhausted account is assumed, not observed (to verify). Without it the reset
 * time is unknown and the pool falls back to its default pause.
 */
function resetsAt(events: any[]): string | undefined {
  const info = events.findLast((e) => e?.type === "rate_limit_event")?.rate_limit_info;
  if (!info) return undefined;
  const windows: any[] = Object.values(info.unifiedWindows ?? {});
  // Several exhausted windows (five hours, seven days): the account is back when the last one resets.
  const seconds = [...windows, info].filter((w) => w?.status === "rejected" && Number.isFinite(w.resetsAt)).map((w) => w.resetsAt);
  return seconds.length ? new Date(Math.max(...seconds) * 1000).toISOString() : undefined;
}

/**
 * Claude Code does not exit before its own background commands end, so an agent that left the server of the product
 * running would wait for its time limit with the result ready. Without them a server started with `&` ends with the
 * container. A long command is then not moved to the background either and needs the time to finish.
 * The model that judges the goal does not keep to the limit of rounds in it: agents were sent back over twenty
 * times. The last variable ends an agent that is sent back a third time in a row without having used a tool;
 * `rounds` of a role ends one that does use tools in between.
 */
const SHELL_ENV = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", BASH_DEFAULT_TIMEOUT_MS: "600000", CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "2" };

/** In the stream, the record of an agent that was sent back. In a text of the agent the quotes would be escaped. */
const SENT_BACK = '"goal_not_met":true';

const TASK_FILE = "/tmp/task.md";
/** The model that judges the condition sees only the conversation, not the system prompt: without this it does not know the criteria. */
const SHOW_TASK = `The file ${TASK_FILE} is the task. It was read whole before anything else, and the result is judged against its words: `;
/** A longer task, such as that of a reviewer of a whole epic, would fill the context twice. */
const SHOWN_TASK_CHARS = 20_000;
/**
 * Puts the task into a file of the container before the agent starts. In its arguments the agent would kill
 * itself: `pkill -f next` ends every process with "next" in the command line, and the task may say it.
 */
const WITH_TASK = `cat > ${TASK_FILE}; exec "$@" < /dev/null`;

/**
 * Runs Claude Code in headless mode inside the sandbox, on a subscription.
 * An account's token comes from `claude setup-token`. It is the only
 * credential the agent gets, so an API key on the host can never override the
 * subscription (FR-17), and it reaches only the container of its own call (design 12.1).
 */
export function claudeAdapter(opts: ClaudeAdapterOptions): ProviderAdapter {
  return {
    async run(req: AgentRequest): Promise<AgentResult> {
      const base = { model: req.model, logPath: req.logPath };
      let token: string;
      try {
        token = req.account.token();
      } catch (e) {
        // An unusable key file needs a human, like a token the provider refuses.
        return { ...base, status: "limit", limit: { reason: "rejected" }, summary: (e as Error).message, usage: { durationS: 0 } };
      }
      const tools = [...new Set(req.role.tools.flatMap((t) => TOOLS[t] ?? []))];
      const started = Date.now();
      const r = await opts.sandbox.run(
        req.workdir,
        // The stream carries the same result record as `--output-format json`, plus the limit events.
        [...(req.role.done ? ["sh", "-c", WITH_TASK, "sh"] : []), "claude", "-p", ...(req.role.done
          // Claude Code goes on until the condition holds, judged after every answer. The condition is short, so the task goes beside it.
          ? [`/goal ${req.task.length > SHOWN_TASK_CHARS ? "" : SHOW_TASK}${req.role.done}`, "--append-system-prompt-file", TASK_FILE]
          : [req.task]), ...(req.knowledge ? ["--add-dir", KNOWLEDGE_DIR] : []), "--output-format", "stream-json", "--verbose", "--model", req.model,
         "--permission-mode", "acceptEdits", "--allowedTools", tools.join(","),
         // --tools removes every other built-in tool from the session: acceptEdits alone would still let a read-only role edit.
         "--tools", tools.join(","),
         ...(req.role.output_schema ? ["--json-schema", JSON.stringify(req.role.output_schema)] : [])],
        // A role with no writing tool cannot change the worktree by any other means either (FR-29).
        { env: { CLAUDE_CODE_OAUTH_TOKEN: token, ...SHELL_ENV },
          input: req.role.done ? req.task : undefined, timeoutMs: req.timeoutMs, knowledge: req.knowledge, stop: req.role.rounds ? { text: SENT_BACK, times: req.role.rounds } : undefined, readOnly: req.role.tools.every((t) => t === "read") },
      );
      const durationS = Math.round((Date.now() - started) / 1000);
      await mkdir(dirname(req.logPath), { recursive: true });
      await writeFile(req.logPath, r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : ""));

      if (r.timedOut) return { ...base, status: "failed", timedOut: true, summary: "timed out", usage: { durationS } };

      const events: any[] = r.stdout.split("\n").flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
      // An agent ended by `rounds` leaves no result record: its usage is in its messages, each of which comes in several events.
      const messages = new Map(events.filter((e) => e?.type === "assistant").map((e) => [e.message?.id, e.message?.usage]));
      const sum = (key: string) => [...messages.values()].reduce((n, u) => n + (u?.[key] ?? 0), 0);
      const out = events.findLast((e) => e?.type === "result") ?? (r.stopped
        ? { usage: Object.fromEntries(["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].map((k) => [k, sum(k)])) }
        : undefined);
      if (!out) return { ...base, status: "crash", summary: `no result (exit ${r.code})`, usage: { durationS } };
      const u = out.usage ?? {};
      const usage = {
        tokensIn: u.input_tokens,
        tokensOut: u.output_tokens,
        tokensCache: (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        apiPriceUsd: out.total_cost_usd,
        durationS,
      };
      const model = Object.keys(out.modelUsage ?? {})[0] ?? req.model;
      // An agent ended by the cap on its goal has an empty result: its last words are in the stream.
      const said = events.findLast((e) => e?.type === "assistant" && e.message?.content?.some?.((c: any) => c.type === "text"));
      const summary = String(out.result || said?.message.content.findLast((c: any) => c.type === "text").text || "");
      if (out.is_error) {
        // A refused token: only a human can fix the account.
        if ([401, 403].includes(out.api_error_status)) {
          return { ...base, model, status: "limit", limit: { reason: "rejected" }, summary, usage };
        }
        // The wording of an exhausted subscription is assumed (to verify).
        if (out.api_error_status === 429 || /usage limit|rate limit/i.test(summary)) {
          return { ...base, model, status: "limit", limit: { reason: "exhausted", resetsAt: resetsAt(events) }, summary, usage };
        }
        return { ...base, model, status: "failed", summary, usage };
      }
      return { ...base, model, status: "done", summary, resultJson: out.structured_output, usage };
    },
  };
}
