import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AccountPool } from "./accounts.ts";
import type { AgentResult, ProviderAdapter } from "./adapter.ts";
import type { Profile, RoleSpec, Settings } from "./config.ts";
import { exec, execOk } from "./exec.ts";
import type { Journal } from "./journal.ts";
import type { Knowledge } from "./knowledge.ts";
import type { Feature } from "./linear.ts";
import type { Tracker } from "./tracker.ts";

/** The planner's result (`schemas/plan.json`). */
export interface Plan {
  summary: string;
  tickets: {
    key: string;
    title: string;
    repo: string;
    area: string;
    depends_on: string[];
    documents: string[];
    description: string;
    acceptance: string[];
  }[];
  questions: { text: string; blocking: boolean }[];
  assumptions: string[];
  out_of_scope: string[];
}

/** A plan that waits for a human, as kept in `plans/<feature>.json` of the data folder. */
export interface Draft {
  feature: Feature;
  plan: Plan;
  /** Everything the human has said about the plans of this feature so far. */
  remarks: string[];
}

export interface PlannerDeps {
  tracker: Tracker;
  journal: Journal;
  adapter: ProviderAdapter;
  pool: AccountPool;
  profile: Profile;
  settings: Settings;
  role: RoleSpec;
  knowledge?: Knowledge;
  /** Reads a feature from Linear. */
  feature: (id: string) => Promise<Feature>;
  dataDir: string;
  runId: string;
  log?: (message: string) => void;
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);

/** Checks the shape of an agent's structured result: the provider was asked to follow the schema, not trusted to. */
function parsePlan(value: unknown): Plan | null {
  const p = value as Plan | null | undefined;
  if (typeof p !== "object" || p === null || typeof p.summary !== "string") return null;
  if (!isTexts(p.assumptions) || !isTexts(p.out_of_scope)) return null;
  if (!Array.isArray(p.questions) || !p.questions.every((q) => isText(q?.text) && typeof q.blocking === "boolean")) return null;
  const isTicket = (t: Plan["tickets"][number]) =>
    [t?.key, t?.title, t?.repo, t?.area, t?.description].every(isText) && [t.depends_on, t.documents, t.acceptance].every(isTexts);
  return Array.isArray(p.tickets) && p.tickets.every(isTicket) ? p : null;
}

/** What is left of the tickets when those that can be done are taken away one after another: the cycles and what waits for them. */
function stuck(tickets: Plan["tickets"]): string[] {
  let left = tickets;
  for (;;) {
    const next = left.filter((t) => t.depends_on.some((d) => left.some((o) => o.key === d)));
    if (next.length === left.length) return left.map((t) => t.key);
    left = next;
  }
}

/** The part of gate 2 that needs no judgement (design section 6). */
function mistakesIn(plan: Plan, profile: Profile, knowledge?: Knowledge): string[] {
  const keys = plan.tickets.map((t) => t.key);
  const cycle = stuck(plan.tickets);
  return [
    ...(keys.length === 0 ? ["The plan has no tickets."] : []),
    ...new Set(keys.filter((k, i) => keys.indexOf(k) !== i).map((k) => `The key ${k} is used twice.`)),
    ...plan.tickets.flatMap((t) => [
      ...(profile.repos.some((r) => r.id === t.repo) ? [] : [`Ticket ${t.key}: there is no repository ${t.repo}.`]),
      ...t.depends_on.filter((d) => !keys.includes(d)).map((d) => `Ticket ${t.key} depends on ${d}, which is not in the plan.`),
      ...(knowledge ? knowledge.missing(t.documents) : t.documents).map((d) => `Ticket ${t.key}: there is no document ${d}.`),
      ...(t.acceptance.length === 0 ? [`Ticket ${t.key} has no acceptance criteria.`] : []),
    ]),
    ...(cycle.length > 0 ? [`There is a cycle of dependencies among: ${cycle.join(", ")}.`] : []),
  ];
}

const list = (title: string, items: string[]) => (items.length > 0 ? [`## ${title}`, "", ...items.map((i) => `- ${i}`), ""] : []);

/** The plan as Markdown, for a human to decide on. */
export function planText({ feature, plan }: Draft): string {
  return [
    `# ${feature.id}: ${feature.title}`, "", plan.summary, "",
    ...list("Questions", plan.questions.map((q) => (q.blocking ? `**Blocking.** ${q.text}` : q.text))),
    ...list("Out of scope", plan.out_of_scope),
    ...list("Assumptions", plan.assumptions),
    "## Tickets", "",
    ...plan.tickets.flatMap((t, i) => [
      `### ${i + 1}. ${t.title}`, "",
      [`\`${t.key}\``, t.repo, t.area, ...(t.depends_on.length > 0 ? [`after ${t.depends_on.join(", ")}`] : []), ...t.documents].join(" · "), "",
      t.description, "", ...t.acceptance.map((a) => `- [ ] ${a}`), "",
    ]),
  ].join("\n");
}

/**
 * Turns a feature into an epic in two steps: an agent drafts the plan (the planner role, design
 * section 3), and a human approves it. Only then are the tickets written, by Forge itself (FR-9).
 */
export function createPlanner(deps: PlannerDeps) {
  const { tracker, journal, adapter, pool, profile, settings, role, knowledge, dataDir, runId } = deps;
  const log = deps.log ?? (() => {});
  const plans = join(dataDir, "plans");
  const pathOf = (id: string) => join(plans, `${id}.json`);

  async function saved(id: string): Promise<Draft | undefined> {
    return existsSync(pathOf(id)) ? JSON.parse(await readFile(pathOf(id), "utf8")) : undefined;
  }

  async function refuseIfPlanned(id: string): Promise<void> {
    const epic = await tracker.epicOf(id);
    if (epic) throw new Error(`${id} already has the epic ${epic}`);
  }

  function task(feature: Feature, before: Draft | undefined, remarks: string[], mistakes: string[], failed: Plan | null): string {
    const parts = [
      role.goal, ...role.instructions.map((i) => `- ${i}`), "",
      `Repositories: ${profile.repos.map((r) => r.id).join(", ")}`, "",
      `Feature ${feature.id}: ${feature.title}`, "", feature.description,
    ];
    const documents = knowledge?.note(role.id, []);
    if (documents) parts.push("", documents);
    if (before) parts.push("", "The earlier plan, as JSON:", JSON.stringify(before.plan));
    if (remarks.length > 0) parts.push("", "What the human said about it. Follow it, change the plan accordingly and keep the rest:", ...remarks.map((r) => `- ${r}`));
    if (mistakes.length > 0) {
      if (failed) parts.push("", "Your last answer, as JSON:", JSON.stringify(failed));
      parts.push("", "It was not accepted. Correct these mistakes and return the whole plan again:", ...mistakes.map((m) => `- ${m}`));
    }
    return parts.join("\n");
  }

  /** One call on the first account that can serve it. A used-up limit is not an attempt (FR-15). */
  async function call(featureId: string, attempt: number, workdir: string, text: string): Promise<AgentResult> {
    for (;;) {
      const next = pool.acquire();
      if (next.status !== "ok") {
        throw new Error(next.status === "paused" ? `Every account is at its limit until ${next.until.toISOString()}; run the command again then` : "The token of every account is rejected");
      }
      const started = new Date();
      const result = await adapter.run({
        workdir, role, task: text, modelTier: role.model_tier, model: settings.models[role.model_tier], account: next.account,
        timeoutMs: settings.limits.ticket_minutes * 60_000, knowledge: knowledge?.dirFor(role.id),
        logPath: join(dataDir, "logs", `${featureId}-${started.getTime()}-planner.log`),
      });
      pool.report(next.account, result);
      const outcome = result.status === "done" ? "ok" : result.status === "failed" ? "fail" : result.status;
      journal.agentCall({
        run_id: runId, epic_id: featureId, ticket_id: null, repo: null, role: role.id, model: result.model, account_id: next.account.id,
        attempt, started_at: started.toISOString(), duration_s: result.usage.durationS, tokens_in: result.usage.tokensIn ?? null,
        tokens_out: result.usage.tokensOut ?? null, tokens_cache: result.usage.tokensCache ?? null, api_price_usd: result.usage.apiPriceUsd ?? null,
        outcome, reason_code: result.status === "limit" ? "LIMIT_HIT" : result.status === "crash" ? "AGENT_CRASH" : null,
      });
      if (result.status !== "limit") return result;
      log(`${featureId}: account ${next.account.id} is at its limit`);
    }
  }

  return {
    /** Drafts a plan, or changes the last one by a human's remarks. Nothing is written to beads. */
    async draft(id: string, remark?: string): Promise<Draft> {
      await refuseIfPlanned(id);
      const before = await saved(id);
      if (remark && !before) throw new Error(`There is no plan of ${id} yet`);
      const remarks = [...(before?.remarks ?? []), ...(remark ? [remark] : [])];
      const feature = await deps.feature(id);

      const workdir = join(plans, `${id}-code`);
      await rm(workdir, { recursive: true, force: true });
      await mkdir(workdir, { recursive: true });
      try {
        for (const repo of profile.repos) {
          const dir = join(workdir, repo.id);
          await execOk("git", ["-c", "core.autocrlf=false", "clone", "-q", repo.url, dir]);
          // The branch an epic starts from (design section 2); without it, the default one.
          await exec("git", ["-c", "core.autocrlf=false", "checkout", "-q", "--detach", "origin/dev"], { cwd: dir });
        }
        let mistakes: string[] = [];
        let failed: Plan | null = null;
        for (let attempt = 1; attempt <= settings.limits.attempts; attempt++) {
          log(`${id}: planning (attempt ${attempt})`);
          const result = await call(id, attempt, workdir, task(feature, before, remarks, mistakes, failed));
          failed = result.status === "done" ? parsePlan(result.resultJson) : null;
          mistakes = failed ? mistakesIn(failed, profile, knowledge) : [`No plan in the required format (${result.status}: ${result.summary.slice(0, 200)})`];
          if (failed && mistakes.length === 0) {
            const draft: Draft = { feature, plan: failed, remarks };
            await writeFile(pathOf(id), JSON.stringify(draft, null, 2));
            await writeFile(join(plans, `${id}.md`), planText(draft));
            return draft;
          }
          log(`${id}: the plan goes back to the planner: ${mistakes.join(" ")}`);
        }
        throw new Error(`No usable plan of ${id} after ${settings.limits.attempts} attempts: ${mistakes.join(" ")}`);
      } finally {
        await rm(workdir, { recursive: true, force: true });
      }
    },

    /** A human's approval of the last draft: writes the epic with its tickets and returns the id of the epic. */
    async approve(id: string): Promise<string> {
      await refuseIfPlanned(id);
      const draft = await saved(id);
      if (!draft) throw new Error(`There is no plan of ${id} yet`);
      const { feature, plan } = draft;
      if (plan.questions.some((q) => q.blocking)) throw new Error(`The plan of ${id} has blocking questions: answer them with --remarks first`);
      const epic = await tracker.createEpic({
        feature: id, title: feature.title, description: `${feature.url}\n\n${plan.summary}`,
        tickets: plan.tickets.map((t) => ({
          key: t.key, title: t.title, description: t.description, acceptance: t.acceptance.map((a) => `- ${a}`).join("\n"), dependsOn: t.depends_on,
          labels: [`repo:${t.repo}`, `area:${t.area}`, ...t.documents.map((d) => `doc:${d}`)],
        })),
      });
      journal.gateResult({ run_id: runId, ticket_id: id, gate: 2, verdict: "pass", reason_code: null, evidence_path: pathOf(id), at: new Date().toISOString() });
      return epic;
    },
  };
}
