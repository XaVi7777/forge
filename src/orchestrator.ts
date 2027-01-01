import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AccountPool, Acquired } from "./accounts.ts";
import type { AccountHandle, AgentResult, ProviderAdapter } from "./adapter.ts";
import { stackRules, type Profile, type RepoProfile, type RoleSpec, type Settings } from "./config.ts";
import { ticketGate } from "./gate.ts";
import type { Journal } from "./journal.ts";
import type { Knowledge } from "./knowledge.ts";
import type { Sandbox } from "./sandbox.ts";
import type { Ticket, Tracker } from "./tracker.ts";
import { DIFF_FILE, parseVerdict, verifierTask } from "./verifier.ts";
import type { Workspace } from "./workspace.ts";

export interface OrchestratorDeps {
  tracker: Tracker;
  journal: Journal;
  adapter: ProviderAdapter;
  /** The accounts the agent calls are made on (FR-14). */
  pool: AccountPool;
  /** Where the gate commands run. */
  sandbox: Sandbox;
  workspace: Workspace;
  profile: Profile;
  settings: Settings;
  /** The executor role. */
  role: RoleSpec;
  /** The verifier role. */
  verifier: RoleSpec;
  /** Judges tickets that change what people see, against the mockups. */
  lookVerifier?: RoleSpec;
  /** The product documents agents work from (FR-72), if the profile names any. */
  knowledge?: Knowledge;
  dataDir: string;
  epicId: string;
  runId: string;
  log?: (message: string) => void;
  /** Waits for the moment the paused accounts are back at (FR-16). Tests replace the real wait. */
  sleepUntil?: (at: Date) => Promise<void>;
}

/** Why no account can serve a call now. */
type Unserved = Exclude<Acquired, { status: "ok" }>;

const MAX_TIMER_MS = 2 ** 31 - 1; // a longer timer fires at once

/**
 * What a step ended with. `idle`: nothing is running and nothing can be started. `waiting`: the only
 * work left is held by a lease that has not run out yet. `paused`: the step waited until an account
 * was back from its limit. `accounts_rejected`: work is left, but the token of every account is
 * rejected. `knowledge_changed`: the product documents changed and a human must decide. The rest is what happened to one ticket; `queued` means the verifier accepted it and it
 * entered the merge queue, `limit` that it went back to wait for an account, `in_review` that its review
 * was not started because the product documents changed.
 */
export type StepOutcome =
  | "idle" | "waiting" | "paused" | "accounts_rejected" | "knowledge_changed"
  | "limit" | "in_review" | "queued" | "closed" | "returned" | "blocked" | "released" | "unverified";

export interface RunSummary {
  closed: number;
  blocked: number;
  /**
   * Why the run stopped: nothing left to take, or a human is needed: to replace the account tokens, or
   * to decide whether changed product documents apply to the epic (FR-8).
   */
  stopped: "idle" | "accounts_rejected" | "knowledge_changed";
}

/**
 * The outer loop of a run (FR-1). Several tickets at a time go through the executor and, if the settings
 * ask for it, the ticket gate and the verifier; then they reach the epic branch through the merge queue, one at a time
 * per repository (FR-19). All state lives in the tracker, git and the journal, so a new process
 * continues where the old one stopped (FR-2, FR-3).
 */
export function createOrchestrator(deps: OrchestratorDeps) {
  const { tracker, journal, adapter, pool, sandbox, workspace, profile, settings, role, verifier: codeVerifier, lookVerifier, knowledge, dataDir, epicId, runId } = deps;
  const log = deps.log ?? (() => {});
  const sleepUntil = deps.sleepUntil ?? (async (at) => void (await sleep(Math.min(at.getTime() - Date.now(), MAX_TIMER_MS))));
  const timeoutMs = (profile.budgets?.ticket_minutes ?? settings.limits.ticket_minutes) * 60_000;

  /**
   * The tickets this process is working on right now, and the repository of those in the merge queue.
   * Not state: after a restart it is empty, and the ticket statuses say what to continue.
   */
  const running = new Map<string, { merging?: string; done: Promise<{ id: string; outcome: StepOutcome }> }>();
  let setup: Promise<void> | undefined;
  /** The product documents changed: nothing new starts until a human decides (FR-8). */
  let knowledgeChanged = false;

  async function checkKnowledge(): Promise<void> {
    if (!knowledge || knowledgeChanged) return;
    try {
      const changes = await knowledge.changes();
      if (changes.length === 0) return;
      knowledgeChanged = true;
      log(`the product documents changed, no new work is started: ${changes.join("; ")}`);
    } catch (e) {
      log(`could not check the product documents, going on with the saved ones: ${(e as Error).message}`);
    }
  }

  function repoOf(ticket: Ticket): RepoProfile {
    const label = ticket.labels.find((l) => l.startsWith("repo:"))?.slice("repo:".length);
    const repo = label ? profile.repos.find((r) => r.id === label) : profile.repos.length === 1 ? profile.repos[0] : undefined;
    if (!repo) throw new Error(`Ticket ${ticket.id}: cannot tell its repository (label repo:<id>)`);
    return repo;
  }

  /** Whether the ticket changes what people see. Mistakes there are cheap to find now and dear at the end of the epic. */
  const isVisible = async (repo: RepoProfile, id: string) => {
    if (!lookVerifier) return false;
    for (const path of repo.design?.paths ?? []) if ((await workspace.changesIn(repo, id, path)).length > 0) return true;
    return false;
  };

  /** The product documents a ticket names, as labels `doc:<name>` (design 11.4). */
  const documentsOf = (ticket: Ticket) => ticket.labels.filter((l) => l.startsWith("doc:")).map((l) => l.slice("doc:".length));

  /** A ticket that names a document agents cannot get is a mistake to fix before an agent works without it. */
  async function checkTicketDocuments(): Promise<void> {
    const mistakes = (await tracker.list(epicId)).flatMap((t) => {
      const names = documentsOf(t);
      const missing = knowledge ? knowledge.missing(names) : names;
      return missing.length > 0 ? [`Ticket ${t.id}: no document ${missing.join(", ")} (label doc:<name>)`] : [];
    });
    if (mistakes.length > 0) throw new Error(mistakes.join("\n"));
  }

  async function task(ticket: Ticket, conflicts: string[] = []): Promise<string> {
    const parts = [role.goal, ...role.instructions.map((i) => `- ${i}`), "", `Ticket ${ticket.id}: ${ticket.title}`];
    if (ticket.description) parts.push("", ticket.description);
    if (ticket.acceptance) parts.push("", "Acceptance criteria:", ticket.acceptance);
    const { commands } = repoOf(ticket);
    const checks = settings.ticket_gate.flatMap(({ command }) => commands[command] ?? []);
    parts.push(
      "", "These commands decide whether your work is taken. The directory may lack dependencies and builds: run them in this order before you change anything, so that dependencies are there and you know what was green, and again after your last change. All of them must pass; a failure is not the environment's fault until you have found its cause.",
      ...checks.map((c) => `- \`${c}\``),
    );
    const documents = knowledge?.note(role.id, documentsOf(ticket));
    if (documents) parts.push("", documents);
    const rules = stackRules(role.id, [repoOf(ticket)]);
    if (rules) parts.push("", rules);
    const reason = ticket.metadata.last_reason;
    if (reason) {
      parts.push("", `The previous attempt was returned with the reason code ${reason}.`);
      const evidence = ticket.metadata.last_evidence;
      if (typeof evidence === "string") {
        const text = await readFile(evidence, "utf8").catch(() => "");
        // Of a log the end says what failed. The findings of a verifier are needed whole: the first is the most serious.
        if (text) parts.push(...(evidence.endsWith(".json") ? ["The findings:", text] : ["End of the evidence:", text.slice(-4000)]));
      }
    }
    if (conflicts.length > 0) {
      parts.push("", "The code in the directory is your earlier work, joined with what other tickets have merged since. These files have places where both changed the same lines, between the markers <<<<<<<, ======= and >>>>>>>, the version of the others below. Resolve every place so that both changes keep their purpose, remove the markers, and leave the rest as it is:", ...conflicts.map((f) => `- ${f}`));
    }
    if (Number(ticket.metadata.restarts ?? 0) > 0) {
      parts.push("", "All earlier attempts failed, and the code in the directory is theirs. Do not go on in the same way: find out first why they failed, then choose another approach, and throw their code away if it stands in the way. Never weaken a test or a check.");
    }
    return parts.join("\n");
  }

  async function sendBack(ticket: Ticket, attempt: number, reason: string, evidence?: string): Promise<StepOutcome> {
    await tracker.setMetadata(ticket.id, { attempts: attempt, last_reason: reason, last_evidence: evidence ?? null });
    const spent = attempt >= settings.limits.attempts;
    const restarts = Number(ticket.metadata.restarts ?? 0);
    const blocked = spent && restarts >= settings.limits.restarts;
    if (spent && !blocked) {
      // Before a human is asked, another approach on the strong model (FR-23).
      await tracker.setMetadata(ticket.id, { attempts: 0, restarts: restarts + 1 });
      log(`${ticket.id} starts again with another approach (${restarts + 1} of ${settings.limits.restarts})`);
    }
    await tracker.setStatus(ticket.id, blocked ? "blocked" : "returned");
    log(`${ticket.id} ${blocked ? "blocked" : "returned"}: ${reason} (attempt ${attempt})`);
    return blocked ? "blocked" : "returned";
  }

  function journalCall(
    spec: RoleSpec, ticketId: string, repo: RepoProfile, account: AccountHandle, attempt: number, started: Date, result: AgentResult,
    outcome: "ok" | "fail" | "crash" | "limit", reason: string | null,
  ): void {
    journal.agentCall({
      run_id: runId, epic_id: epicId, ticket_id: ticketId, repo: repo.id, role: spec.id, model: result.model,
      account_id: account.id, attempt, started_at: started.toISOString(), duration_s: result.usage.durationS,
      tokens_in: result.usage.tokensIn ?? null, tokens_out: result.usage.tokensOut ?? null,
      tokens_cache: result.usage.tokensCache ?? null, api_price_usd: result.usage.apiPriceUsd ?? null,
      outcome, reason_code: reason,
    });
  }

  /**
   * Gate 6 for a ticket in review (FR-21). Only a valid "accepted" verdict lets the ticket into the merge queue.
   * A rejection returns it to the executor. A call that gives no verdict (crash, timeout, invalid
   * result) leaves the ticket in review to be verified again and counts as a crash, not as an attempt:
   * the executor's work was not judged. Without an account, or when the account hits its limit, the
   * ticket stays in review until an account can serve (FR-15).
   */
  async function verify(id: string, account: AccountHandle | undefined): Promise<StepOutcome> {
    if (!account) {
      log(`${id} stays in review: no account can serve now`);
      return "limit";
    }
    const ticket = await tracker.get(id);
    const repo = repoOf(ticket);
    const attempt = Number(ticket.metadata.attempts ?? 0) + 1;
    const visible = await isVisible(repo, id);
    const verifier = visible ? lookVerifier! : codeVerifier;
    const { workdir, commit, diff } = await workspace.review(repo, id);
    if (!diff) return sendBack(ticket, attempt, "CRITERIA_NOT_MET");
    log(`${id} in review (attempt ${attempt})`);

    await writeFile(join(workdir, DIFF_FILE), diff);
    const started = new Date();
    const result = await adapter.run({
      workdir,
      role: verifier,
      task: verifierTask(verifier, ticket, knowledge?.note(verifier.id, documentsOf(ticket)), stackRules(verifier.id, [repoOf(ticket)]))
        + (visible ? `\n\nMockups: the folder \`${repo.design!.mockups}\`. The product is built; \`${repo.design!.start}\` serves it on ${repo.design!.url}. Keep pictures in /tmp.` : ""),
      modelTier: verifier.model_tier,
      model: settings.models[verifier.model_tier],
      account,
      timeoutMs,
      knowledge: knowledge?.dirFor(verifier.id),
      logPath: join(dataDir, "logs", `${id}-${started.getTime()}-${verifier.id}.log`),
    });
    pool.report(account, result);
    // Whatever the verifier did to the working folder or the branch is dropped.
    await rm(join(workdir, DIFF_FILE), { force: true });
    await workspace.restore(repo, id, commit);

    const verdict = result.status === "done" ? parseVerdict(result.resultJson, id, verifier) : null;
    if (result.status === "limit") {
      journalCall(verifier, id, repo, account, attempt, started, result, "limit", "LIMIT_HIT");
      log(`${id} stays in review: account limit`);
      return "limit";
    }
    const at = new Date().toISOString();
    if (!verdict) {
      const reason = result.status === "failed" && result.usage.durationS * 1000 >= timeoutMs ? "BUDGET_EXCEEDED" : "AGENT_CRASH";
      journalCall(verifier, id, repo, account, attempt, started, result, result.status === "crash" ? "crash" : "fail", reason);
      journal.gateResult({ run_id: runId, ticket_id: id, gate: 6, verdict: "fail", reason_code: reason, evidence_path: result.logPath, at });
      const crashes = Number(ticket.metadata.crashes ?? 0) + 1;
      await tracker.setMetadata(id, { crashes, last_reason: reason, last_evidence: null });
      if (crashes >= settings.limits.crashes) {
        await tracker.setStatus(id, "blocked");
        log(`${id} blocked: no verdict, ${reason} x${crashes}`);
        return "blocked";
      }
      log(`${id} stays in review: no verdict, ${reason} (${crashes})`);
      return "unverified";
    }

    journalCall(verifier, id, repo, account, attempt, started, result, "ok", null);
    if (Number(ticket.metadata.crashes ?? 0) > 0) await tracker.setMetadata(id, { crashes: 0 });
    const evidence = join(dataDir, "evidence", `${id}-${attempt}-verdict.json`);
    await mkdir(join(dataDir, "evidence"), { recursive: true });
    await writeFile(evidence, JSON.stringify(verdict, null, 2));
    const accepted = verdict.verdict === "accepted";
    journal.gateResult({
      run_id: runId, ticket_id: id, gate: 6, verdict: accepted ? "pass" : "fail", reason_code: verdict.reason_code,
      evidence_path: evidence, at,
    });
    if (!accepted) return sendBack(ticket, attempt, verdict.reason_code!, evidence);

    const left = verdict.findings.filter((f) => f.small).map(({ file, note }) => ({ file, note }));
    // Also when there is nothing: an earlier acceptance may have been returned by the merge queue.
    if (left.length > 0 || ticket.metadata.left) await tracker.setMetadata(id, { left });
    await tracker.setStatus(id, "merge_queue");
    log(`${id} accepted${left.length > 0 ? ` with ${left.length} small things left` : ""}, in the merge queue`);
    return "queued";
  }

  /**
   * Gate 7 for a ticket in the merge queue (FR-19, FR-52): its branch becomes one commit on top of the
   * fresh epic branch, the ticket gate runs again on that, and the epic branch moves to the commit.
   * A conflict or a red gate returns the ticket to the executor. A ticket that a dead orchestrator
   * merged but did not close is only closed.
   */
  async function merge(id: string): Promise<StepOutcome> {
    const ticket = await tracker.get(id);
    const repo = repoOf(ticket);
    const attempt = Number(ticket.metadata.attempts ?? 0) + 1;
    const gate7 = (verdict: "pass" | "fail", reason: string | null, evidence: string | null) =>
      journal.gateResult({
        run_id: runId, ticket_id: id, gate: 7, verdict, reason_code: reason, evidence_path: evidence, at: new Date().toISOString(),
      });

    const { workdir, state } = await workspace.rebase(repo, id, `${id}: ${ticket.title}`);
    if (state === "conflict") {
      gate7("fail", "MERGE_CONFLICT", null);
      return sendBack(ticket, attempt, "MERGE_CONFLICT");
    }
    if (state === "rebased") {
      const gate = await ticketGate(
        sandbox, workdir, repo.commands, settings.ticket_gate, join(dataDir, "evidence", `${id}-${attempt}-merge.log`), timeoutMs,
      );
      if (gate.verdict === "fail") {
        gate7("fail", gate.reasonCode, gate.evidencePath);
        return sendBack(ticket, attempt, gate.reasonCode!, gate.evidencePath);
      }
      await workspace.merge(repo, id);
      gate7("pass", null, gate.evidencePath);
    } else {
      const last = journal.gateResults(id).at(-1);
      if (last?.gate !== 7 || last.verdict !== "pass") gate7("pass", null, null);
    }

    await workspace.cleanup(repo, id);
    const totals = journal.ticketTotals(id);
    await tracker.setMetadata(id, { tokens: totals.tokens, api_price_usd: totals.api_price_usd, agent_calls: totals.calls });
    await tracker.close(id, String(ticket.metadata.report ?? "") || "done");
    log(`${id} closed`);
    return "closed";
  }

  /**
   * One attempt of the executor at a ticket this process has claimed, up to the ticket gate (gate 5),
   * then the review. The lease of the claim is refreshed for as long as the attempt runs (design section 5).
   */
  async function execute(ticket: Ticket, account: AccountHandle): Promise<StepOutcome> {
    const id = ticket.id;
    // One refresh at a time: when the tracker is slow, more of them would only wait for each other.
    let beating = false;
    const beat = setInterval(() => {
      if (beating) return;
      beating = true;
      void tracker.heartbeat(id).catch(() => {}).finally(() => (beating = false));
    }, settings.lease.heartbeat_seconds * 1000);
    try {
      const outcome = await attemptTicket(ticket, account);
      if (outcome !== "in_review") return outcome;
    } finally {
      clearInterval(beat);
    }
    if (knowledgeChanged) return "in_review";
    const next = pool.acquire();
    return verify(id, next.status === "ok" ? next.account : undefined);
  }

  async function attemptTicket(ticket: Ticket, account: AccountHandle): Promise<StepOutcome> {
    const id = ticket.id;
    const repo = repoOf(ticket);
    const attempt = Number(ticket.metadata.attempts ?? 0) + 1;
    const workdir = await workspace.prepare(repo, id);
    const conflicts = await workspace.unresolved(repo, id);
    log(`${id} in progress: ${ticket.title} (attempt ${attempt})`);

    const tier = Number(ticket.metadata.restarts ?? 0) > 0 ? "strong" : role.model_tier;
    const started = new Date();
    const result = await adapter.run({
      workdir,
      role,
      task: await task(ticket, conflicts),
      modelTier: tier,
      model: settings.models[tier],
      account,
      timeoutMs,
      knowledge: knowledge?.dirFor(role.id),
      logPath: join(dataDir, "logs", `${id}-${started.getTime()}.log`),
    });
    pool.report(account, result);
    const overBudget = result.status === "failed" && result.usage.durationS * 1000 >= timeoutMs;
    const callReason =
      result.status === "crash" ? "AGENT_CRASH"
      : result.status === "limit" ? "LIMIT_HIT"
      : overBudget ? "BUDGET_EXCEEDED"
      : result.status === "failed" ? "CRITERIA_NOT_MET"
      : null;
    journalCall(
      role, id, repo, account, attempt, started, result,
      result.status === "done" ? "ok" : result.status === "failed" ? "fail" : result.status, callReason,
    );

    if (!(await tracker.heartbeat(id))) {
      // The lease ran out and the ticket was taken back: it is no longer this process's to decide.
      log(`${id} dropped: the lease was lost during the attempt`);
      return "released";
    }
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
    // Only crashes in a row count.
    if (Number(ticket.metadata.crashes ?? 0) > 0) await tracker.setMetadata(id, { crashes: 0 });
    if (result.status === "failed") return sendBack(ticket, attempt, callReason!);

    await workspace.commit(repo, id, `${id}: ${ticket.title}`);
    if (!(await workspace.hasChanges(repo, id))) return sendBack(ticket, attempt, "CRITERIA_NOT_MET");
    if ((await workspace.unresolved(repo, id)).length > 0) return sendBack(ticket, attempt, "MERGE_CONFLICT");
    const mockups = repo.design ? await workspace.changesIn(repo, id, repo.design.mockups) : [];
    if (mockups.length > 0) {
      const evidence = join(dataDir, "evidence", `${id}-${attempt}-mockups.txt`);
      await mkdir(join(dataDir, "evidence"), { recursive: true });
      await writeFile(evidence, `Mockups are what the product is compared with; a ticket must not change them. Put these files back as they were:\n${mockups.join("\n")}\n`);
      return sendBack(ticket, attempt, "CRITERIA_NOT_MET", evidence);
    }

    // The report is kept for the closing note; the verifier never sees it.
    await tracker.setMetadata(id, { report: result.summary.slice(0, 500) });
    if (!settings.tickets.review && !(await isVisible(repo, id))) {
      await tracker.setStatus(id, "merge_queue");
      return "queued";
    }

    const gate = await ticketGate(
      sandbox, workdir, repo.commands, settings.ticket_gate, join(dataDir, "evidence", `${id}-${attempt}.log`), timeoutMs,
    );
    journal.gateResult({
      run_id: runId, ticket_id: id, gate: 5, verdict: gate.verdict, reason_code: gate.reasonCode,
      evidence_path: gate.evidencePath, at: new Date().toISOString(),
    });
    if (gate.verdict === "fail") return sendBack(ticket, attempt, gate.reasonCode!, gate.evidencePath);

    await tracker.setStatus(id, "in_review");
    return "in_review";
  }

  /**
   * Starts everything that can start now, from the ticket statuses alone: the merge queue of each
   * repository, reviews, then executors for returned and ready tickets up to the parallel limit.
   * Tickets in progress that this process does not hold belong to an orchestrator that died (FR-3);
   * they return to the queue when their lease has run out. `lease`: such a lease is still being waited for.
   * Agent work starts only with an account from the pool, taken before the ticket is claimed, so a ticket
   * is not taken and given back in a loop while no account can serve; `unserved` says why none could.
   */
  async function schedule(): Promise<{ lease: boolean; unserved?: Unserved }> {
    const tickets = await tracker.list(epicId);
    const idle = tickets.filter((t) => !running.has(t.id));
    const start = (id: string, work: () => Promise<StepOutcome>, merging?: string) =>
      running.set(id, { merging, done: work().then((outcome) => ({ id, outcome })) });

    for (const t of idle.filter((t) => t.status === "merge_queue")) {
      const repo = repoOf(t).id;
      if (![...running.values()].some((r) => r.merging === repo)) start(t.id, () => merge(t.id), repo);
    }

    let unserved: Unserved | undefined;
    const account = (): AccountHandle | undefined => {
      const got = unserved ?? pool.acquire();
      if (got.status === "ok") return got.account;
      unserved = got;
      return undefined;
    };
    const free = () => settings.limits.parallel - [...running.values()].filter((r) => !r.merging).length;
    for (const t of idle.filter((t) => t.status === "in_review")) {
      if (free() <= 0) break;
      const on = account();
      if (!on) break;
      start(t.id, () => verify(t.id, on));
    }
    for (const t of idle.filter((t) => t.status === "returned")) {
      if (free() <= 0) break;
      const on = account();
      if (!on) break;
      // Through the queue, so that the ticket is claimed with a lease like any other.
      await tracker.setStatus(t.id, "open");
      if (await tracker.claim(t.id)) start(t.id, () => execute(t, on));
    }

    const orphans = idle.filter((t) => t.status === "in_progress").map((t) => t.id);
    const back = await tracker.reclaim(orphans, settings.lease.reclaim_grace_seconds);
    for (const id of back) log(`${id} recovered to the queue: its lease ran out`);

    if (free() > 0) {
      for (const id of await tracker.ready(epicId)) {
        if (free() <= 0) break;
        const ticket = tickets.find((t) => t.id === id);
        if (!ticket || running.has(id)) continue;
        const on = account();
        if (!on) break;
        if (await tracker.claim(id)) start(id, () => execute(ticket, on));
      }
    }
    const held = orphans.filter((id) => !back.includes(id));
    if (free() <= 0 || held.length === 0) return { lease: false, unserved };
    log(`waiting for the lease of ${held.join(", ")} to run out`);
    return { lease: true, unserved };
  }

  /**
   * Starts what can start and waits for the next thing to happen: a ticket of this process
   * reaches an outcome, or it is time to look again at a lease that is being waited for. When work is
   * left but no account can serve it, the tickets in work and the merge queue settle first; then the
   * step waits until the earliest account is back (FR-16), or reports that there is nothing to wait for.
   */
  async function step(): Promise<StepOutcome> {
    await (setup ??= tracker.setup());
    const { lease: waiting, unserved } = knowledgeChanged ? { lease: false } : await schedule();
    if (running.size === 0 && knowledgeChanged) return "knowledge_changed";
    if (running.size === 0 && unserved) {
      if (unserved.status === "rejected") {
        log(`the tokens of all accounts were rejected (${unserved.accounts.join(", ")}): a human must replace them`);
        return "accounts_rejected";
      }
      log(`all accounts are paused: waiting until ${unserved.until.toISOString()}`);
      await sleepUntil(unserved.until);
      return "paused";
    }
    if (running.size === 0 && !waiting) return "idle";

    let timer: NodeJS.Timeout | undefined;
    const tick = new Promise<{ id?: string; outcome: StepOutcome }>((resolve) => {
      if (waiting) timer = setTimeout(() => resolve({ outcome: "waiting" }), settings.lease.poll_seconds * 1000);
    });
    try {
      const { id, outcome } = await Promise.race([tick, ...[...running.values()].map((r) => r.done)]);
      if (id) running.delete(id);
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Works until nothing is left to do, through the pauses of the account pool. The other ends need a
   * human: the token of every account is rejected, or the product documents changed.
   */
  async function run(): Promise<RunSummary> {
    const summary: RunSummary = { closed: 0, blocked: 0, stopped: "idle" };
    const at = new Date().toISOString();
    for (const d of knowledge?.documents() ?? []) {
      journal.knowledgeDocument({
        run_id: runId, source_id: d.source, document_id: d.id, title: d.title, updated_at: d.updated_at, sha256: d.sha256, at,
      });
    }
    await checkKnowledge();
    if (!knowledgeChanged) await checkTicketDocuments(); // the change may be the very document a ticket names
    const checks = knowledge && setInterval(() => void checkKnowledge(), settings.knowledge.check_minutes * 60_000);
    try {
      for (;;) {
        const outcome = await step();
        if (outcome === "closed") summary.closed++;
        if (outcome === "blocked") summary.blocked++;
        if (outcome === "idle" || outcome === "accounts_rejected" || outcome === "knowledge_changed") {
          summary.stopped = outcome;
          return summary;
        }
      }
    } finally {
      clearInterval(checks);
    }
  }

  return { step, run };
}
