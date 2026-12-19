import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderAdapter } from "./adapter.ts";
import type { Profile, RepoProfile, RoleSpec, Settings } from "./config.ts";
import { ticketGate } from "./gate.ts";
import type { Journal } from "./journal.ts";
import type { Sandbox } from "./sandbox.ts";
import type { Ticket, Tracker } from "./tracker.ts";
import type { Workspace } from "./workspace.ts";

export interface OrchestratorDeps {
  tracker: Tracker;
  journal: Journal;
  adapter: ProviderAdapter;
  /** Where the gate commands run. */
  sandbox: Sandbox;
  workspace: Workspace;
  profile: Profile;
  settings: Settings;
  /** The executor role. */
  role: RoleSpec;
  dataDir: string;
  epicId: string;
  runId: string;
  log?: (message: string) => void;
}

export type StepOutcome = "idle" | "limit" | "closed" | "returned" | "blocked" | "released";

export interface RunSummary {
  closed: number;
  blocked: number;
  /** Why the run stopped: nothing left to take, or the account hit its limit. */
  stopped: "idle" | "limit";
}

/**
 * The outer loop of a run (FR-1). Build stage 1: one executor at a time,
 * ticket gate, squash merge into the epic branch. All state lives in the
 * tracker, git and the journal, so a new process continues where the old one stopped (FR-2, FR-3).
 */
export function createOrchestrator(deps: OrchestratorDeps) {
  const { tracker, journal, adapter, sandbox, workspace, profile, settings, role, dataDir, epicId, runId } = deps;
  const log = deps.log ?? (() => {});
  const timeoutMs = (profile.budgets?.ticket_minutes ?? settings.limits.ticket_minutes) * 60_000;

  function repoOf(ticket: Ticket): RepoProfile {
    const label = ticket.labels.find((l) => l.startsWith("repo:"))?.slice("repo:".length);
    const repo = label ? profile.repos.find((r) => r.id === label) : profile.repos.length === 1 ? profile.repos[0] : undefined;
    if (!repo) throw new Error(`Ticket ${ticket.id}: cannot tell its repository (label repo:<id>)`);
    return repo;
  }

  async function task(ticket: Ticket): Promise<string> {
    const parts = [role.goal, ...role.instructions.map((i) => `- ${i}`), "", `Ticket ${ticket.id}: ${ticket.title}`];
    if (ticket.description) parts.push("", ticket.description);
    if (ticket.acceptance) parts.push("", "Acceptance criteria:", ticket.acceptance);
    const reason = ticket.metadata.last_reason;
    if (reason) {
      parts.push("", `The previous attempt was returned with the reason code ${reason}.`);
      const evidence = ticket.metadata.last_evidence;
      if (typeof evidence === "string") {
        const text = await readFile(evidence, "utf8").catch(() => "");
        if (text) parts.push("End of the check log:", text.slice(-4000));
      }
    }
    return parts.join("\n");
  }

  /** Takes the next ticket: a returned one first, then a ready one. */
  async function take(): Promise<string | undefined> {
    const [returned] = await tracker.withStatus(epicId, "returned");
    if (returned) {
      await tracker.setStatus(returned, "in_progress");
      return returned;
    }
    for (const id of await tracker.ready(epicId)) {
      if (await tracker.claim(id)) return id;
    }
    return undefined;
  }

  async function sendBack(ticket: Ticket, attempt: number, reason: string, evidence?: string): Promise<StepOutcome> {
    await tracker.setMetadata(ticket.id, { attempts: attempt, last_reason: reason, last_evidence: evidence ?? null });
    const blocked = attempt >= settings.limits.attempts;
    await tracker.setStatus(ticket.id, blocked ? "blocked" : "returned");
    log(`${ticket.id} ${blocked ? "blocked" : "returned"}: ${reason} (attempt ${attempt})`);
    return blocked ? "blocked" : "returned";
  }

  /** Returns tickets left in progress by a dead orchestrator to the queue. */
  async function recover(): Promise<void> {
    await tracker.setup();
    for (const id of await tracker.withStatus(epicId, "in_progress")) {
      await tracker.release(id);
      log(`${id} recovered to the queue`);
    }
  }

  /** One attempt at one ticket. */
  async function step(): Promise<StepOutcome> {
    const id = await take();
    if (!id) return "idle";
    const ticket = await tracker.get(id);
    const repo = repoOf(ticket);
    const attempt = Number(ticket.metadata.attempts ?? 0) + 1;
    const workdir = await workspace.prepare(repo, id);
    log(`${id} in progress: ${ticket.title} (attempt ${attempt})`);

    const started = new Date();
    const result = await adapter.run({
      workdir,
      role,
      task: await task(ticket),
      modelTier: role.model_tier,
      model: settings.models[role.model_tier],
      timeoutMs,
      logPath: join(dataDir, "logs", `${id}-${started.getTime()}.log`),
    });
    const overBudget = result.status === "failed" && result.usage.durationS * 1000 >= timeoutMs;
    const callReason =
      result.status === "crash" ? "AGENT_CRASH"
      : result.status === "limit" ? "LIMIT_HIT"
      : overBudget ? "BUDGET_EXCEEDED"
      : result.status === "failed" ? "CRITERIA_NOT_MET"
      : null;
    journal.agentCall({
      run_id: runId, epic_id: epicId, ticket_id: id, repo: repo.id, role: role.id, model: result.model,
      account_id: "default", attempt, started_at: started.toISOString(), duration_s: result.usage.durationS,
      tokens_in: result.usage.tokensIn ?? null, tokens_out: result.usage.tokensOut ?? null,
      tokens_cache: result.usage.tokensCache ?? null, api_price_usd: result.usage.apiPriceUsd ?? null,
      outcome: result.status === "done" ? "ok" : result.status === "failed" ? "fail" : result.status,
      reason_code: callReason,
    });

    if (result.status === "limit") {
      await tracker.release(id);
      log(`${id} released: account limit`);
      return "limit";
    }
    if (result.status === "crash") {
      // A crash is not an attempt, but a ticket that keeps killing its agent must not loop forever.
      const crashes = Number(ticket.metadata.crashes ?? 0) + 1;
      await tracker.setMetadata(id, { crashes, last_reason: "AGENT_CRASH", last_evidence: null });
      if (crashes >= settings.limits.crashes) {
        await tracker.setStatus(id, "blocked");
        log(`${id} blocked: AGENT_CRASH x${crashes}`);
        return "blocked";
      }
      await tracker.release(id);
      log(`${id} released after an agent crash (${crashes})`);
      return "released";
    }
    if (result.status === "failed") return sendBack(ticket, attempt, callReason!);

    await workspace.commit(repo, id, `${id}: ${ticket.title}`);
    if (!(await workspace.hasChanges(repo, id))) return sendBack(ticket, attempt, "CRITERIA_NOT_MET");

    const gate = await ticketGate(
      sandbox, workdir, repo.commands, settings.ticket_gate, join(dataDir, "evidence", `${id}-${attempt}.log`), timeoutMs,
    );
    journal.gateResult({
      run_id: runId, ticket_id: id, gate: 5, verdict: gate.verdict, reason_code: gate.reasonCode,
      evidence_path: gate.evidencePath, at: new Date().toISOString(),
    });
    if (gate.verdict === "fail") return sendBack(ticket, attempt, gate.reasonCode!, gate.evidencePath);

    if (!(await workspace.merge(repo, id, `${id}: ${ticket.title}`))) return sendBack(ticket, attempt, "MERGE_CONFLICT");
    await workspace.cleanup(repo, id);
    const totals = journal.ticketTotals(id);
    await tracker.setMetadata(id, { tokens: totals.tokens, api_price_usd: totals.api_price_usd, agent_calls: totals.calls });
    await tracker.close(id, result.summary.slice(0, 500) || "done");
    log(`${id} closed`);
    return "closed";
  }

  /** Works until nothing can be taken or the account limit is hit. */
  async function run(): Promise<RunSummary> {
    await recover();
    const summary: RunSummary = { closed: 0, blocked: 0, stopped: "idle" };
    for (;;) {
      const outcome = await step();
      if (outcome === "closed") summary.closed++;
      if (outcome === "blocked") summary.blocked++;
      if (outcome === "idle" || outcome === "limit") {
        summary.stopped = outcome;
        return summary;
      }
    }
  }

  return { recover, step, run };
}
