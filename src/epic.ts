import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentCaller, type CallerDeps } from "./call.ts";
import { stackRules, type Profile, type RepoProfile, type RoleSpec } from "./config.ts";
import { ticketGate } from "./gate.ts";
import type { Knowledge } from "./knowledge.ts";
import type { RunSummary } from "./orchestrator.ts";
import type { Sandbox } from "./sandbox.ts";
import type { NewTicket, Tracker } from "./tracker.ts";
import { DIFF_FILE } from "./verifier.ts";
import type { Workspace } from "./workspace.ts";

export interface EpicDeps extends CallerDeps {
  tracker: Tracker;
  sandbox: Sandbox;
  workspace: Workspace;
  profile: Profile;
  /** The roles that review the whole epic, each on its own. */
  reviewers: RoleSpec[];
  /** The role that compares the running product with the mockups, in repositories that have them. */
  designer?: RoleSpec;
  knowledge?: Knowledge;
  epicId: string;
  /** Works through the tickets of the epic that are not closed. */
  runTickets: () => Promise<RunSummary>;
}

export interface EpicSummary extends RunSummary {
  /** Gate 8 passed: every changed repository is checked in the state its epic branch has now. */
  accepted: boolean;
  /** What the last check allowed noticed and nobody fixed. It does not stop the epic. */
  remarks: string[];
}

/** Where the design reviewer leaves its pictures, in the working copy. They are kept as evidence. */
const PICTURES = ".forge-pictures";

interface Finding {
  title: string;
  blocking: boolean;
  file: string | null;
  description: string;
  acceptance: string[];
}

function parseReview(value: unknown): Finding[] | null {
  const findings = (value as { findings?: unknown } | null | undefined)?.findings;
  const ok = (f: any) =>
    typeof f?.title === "string" && f.title.trim() && typeof f.blocking === "boolean" && typeof f.description === "string" &&
    Array.isArray(f.acceptance) && f.acceptance.every((a: unknown) => typeof a === "string");
  return Array.isArray(findings) && findings.every(ok) ? (findings as Finding[]) : null;
}

/**
 * An epic from its tickets to an epic branch that can be merged (gate 8, design section 6): works
 * through the tickets, then checks the branch as a whole. What the checks find becomes new tickets of
 * the epic, until nothing is found or the rounds are used up. What was checked on which commit is
 * kept in the metadata of the epic, so a restart does not repeat it.
 */
export async function completeEpic(deps: EpicDeps): Promise<EpicSummary> {
  const { tracker, workspace, sandbox, profile, settings, journal, knowledge, reviewers, designer, dataDir, epicId, runId } = deps;
  const log = deps.log ?? (() => {});
  const call = agentCaller(deps);
  const timeoutMs = (profile.budgets?.ticket_minutes ?? settings.limits.ticket_minutes) * 60_000;
  const total = { closed: 0, blocked: 0 };

  const metadata = async () => (await tracker.get(epicId)).metadata;
  /** Which check passed on which commit, by `<repository>/<check>`. */
  const passed = async (key: string, commit: string) => ((await metadata()).checked as Record<string, string> | undefined)?.[key] === commit;
  const pass = async (key: string, commit: string, remarks: string[] = []) => {
    const m = await metadata();
    await tracker.setMetadata(epicId, { checked: { ...(m.checked as object | undefined), [key]: commit }, remarks: { ...(m.remarks as object | undefined), [key]: remarks } });
  };
  const record = (verdict: "pass" | "fail", reason: string | null, evidence: string | null) =>
    journal.gateResult({ run_id: runId, ticket_id: epicId, gate: 8, verdict, reason_code: reason, evidence_path: evidence, at: new Date().toISOString() });

  async function review(role: RoleSpec, repo: RepoProfile, workdir: string, commit: string, extra: string[] = []): Promise<Finding[]> {
    const epic = await tracker.get(epicId);
    const tickets = await tracker.all(epicId);
    const documents = knowledge?.note(role.id, []);
    const rules = stackRules(role.id, [repo]);
    const task = [
      role.goal, ...role.instructions.map((i) => `- ${i}`), "",
      `The changes of the epic in the repository ${repo.id} are in the file ${DIFF_FILE} in the current directory. The directory holds the code with these changes.`,
      ...extra, ...(documents ? ["", documents] : []), ...(rules ? ["", rules] : []),
      "", `Epic: ${epic.title}`, "", epic.description,
      ...tickets.flatMap((t) => ["", `## Ticket: ${t.title}`, t.description, "", "Acceptance criteria:", t.acceptance]),
    ].join("\n");
    for (let attempt = 1; attempt <= settings.limits.crashes; attempt++) {
      const result = await call(role, epicId, workdir, task, { attempt, knowledge });
      const findings = result.status === "done" ? parseReview(result.resultJson) : null;
      if (!findings) {
        log(`${epicId}: no result of ${role.id} (${result.status}: ${result.summary.slice(0, 200)})`);
        continue;
      }
      const evidence = join(dataDir, "evidence", `${epicId}-${repo.id}-${commit.slice(0, 8)}-${role.id}.json`);
      await mkdir(join(dataDir, "evidence"), { recursive: true });
      await writeFile(evidence, JSON.stringify(result.resultJson, null, 2));
      const blocking = findings.filter((f) => f.blocking).length;
      record(blocking ? "fail" : "pass", blocking ? "CRITERIA_NOT_MET" : null, evidence);
      log(`${epicId}: ${role.id} on ${repo.id}: ${blocking} blocking, ${findings.length - blocking} other`);
      return findings;
    }
    throw new Error(`${role.id} gave no valid result for ${epicId} in ${settings.limits.crashes} calls`);
  }

  /** The tickets the check of one repository asks for. None: it passed. From the `last` round for small findings on, only blocking ones become tickets. */
  async function check(repo: RepoProfile, last: boolean): Promise<NewTicket[]> {
    const epic = await workspace.epic(repo);
    if (!epic) return [];
    const { workdir, commit, diff } = epic;
    const labels = [`repo:${repo.id}`];
    if (!(await passed(`${repo.id}/commands`, commit))) {
      const gate = await ticketGate(
        sandbox, workdir, repo.commands, settings.epic_gate, join(dataDir, "evidence", `${epicId}-${repo.id}-${commit.slice(0, 8)}.log`), timeoutMs,
      );
      record(gate.verdict, gate.reasonCode, gate.evidencePath);
      log(`${epicId}: checks of ${repo.id}: ${gate.reasonCode ?? "green"}`);
      if (gate.verdict === "fail") {
        return [{
          title: `Make the checks of the epic branch green: ${gate.reasonCode}`, labels, evidence: gate.evidencePath, reason: gate.reasonCode!,
          description: "The checks of the whole epic fail on its branch. Find the cause and fix the code; do not weaken the check.",
          acceptance: `- ${Object.values(repo.commands).map((c) => `\`${c}\``).join(", ")} pass`,
        }];
      }
      await pass(`${repo.id}/commands`, commit);
    }

    await writeFile(join(workdir, DIFF_FILE), diff);
    try {
      const judge = async (role: RoleSpec, extra?: string[]) => {
        const key = `${repo.id}/${role.id}`;
        if (await passed(key, commit)) return { key, fix: [], remarks: undefined };
        const findings = await review(role, repo, workdir, commit, extra);
        return {
          key, fix: findings.filter((f) => f.blocking || !last),
          remarks: findings.filter((f) => !f.blocking).map((f) => `${f.title}${f.file ? ` (${f.file})` : ""}: ${f.description}`),
        };
      };
      const results = await Promise.all(reviewers.map((role) => judge(role)));
      if (repo.design && designer) {
        // After the others: it runs the product, which writes into the working copy they read.
        const { mockups, start, url } = repo.design;
        await mkdir(join(workdir, PICTURES), { recursive: true });
        results.push(await judge(designer, [
          "", `Mockups: the folder \`${mockups}\`. The product is built; \`${start}\` serves it on ${url}. Save every picture into \`${PICTURES}\`.`,
        ]));
        await cp(join(workdir, PICTURES), join(dataDir, "evidence", `${epicId}-${repo.id}-${commit.slice(0, 8)}-pictures`), { recursive: true });
      }
      for (const r of results) if (r.remarks && r.fix.length === 0) await pass(r.key, commit, r.remarks);
      // One ticket per file: the reviewers often find the same, and two agents must not fix it side by side.
      const groups = new Map<unknown, Finding[]>();
      for (const f of results.flatMap((r) => r.fix)) groups.set(f.file ?? f, [...(groups.get(f.file ?? f) ?? []), f]);
      return [...groups.values()].map((group) => ({
        title: group[0]!.title, labels, reason: "CRITERIA_NOT_MET",
        description: [
          ...(group.length > 1 ? ["Several findings about one file; some may describe the same problem."] : []),
          ...group.map((f) => (group.length > 1 ? `${f.title}\n${f.description}` : f.description)),
          ...(group[0]!.file ? [`File: ${group[0]!.file}`] : []),
        ].join("\n\n"),
        acceptance: [...new Set(group.flatMap((f) => f.acceptance))].map((a) => `- ${a}`).join("\n"),
      }));
    } finally {
      await rm(join(workdir, DIFF_FILE), { force: true });
      await rm(join(workdir, PICTURES), { recursive: true, force: true });
    }
  }

  for (;;) {
    const summary = await deps.runTickets();
    total.closed += summary.closed;
    total.blocked += summary.blocked;
    const end = async (accepted: boolean): Promise<EpicSummary> =>
      ({ ...summary, ...total, accepted, remarks: [...new Set(Object.values(((await metadata()).remarks ?? {}) as Record<string, string[]>).flat())] });
    if (summary.stopped !== "idle" || (await tracker.list(epicId)).length > 0) return end(false);

    const rounds = Number((await metadata()).rounds ?? 0) + 1;
    const last = rounds >= settings.limits.epic_rounds;
    const fixes: NewTicket[] = [];
    for (const repo of profile.repos) fixes.push(...(await check(repo, last)));
    if (fixes.length === 0) return end(true);

    // Blocking findings are repaired for as long as it takes. Only an epic that never gets clean is a human's:
    // its tickets are created blocked, like any other that agents could not do.
    const blocked = rounds >= settings.limits.epic_rounds_max;
    for (const fix of fixes) await tracker.createTicket(epicId, fix, blocked);
    await tracker.setMetadata(epicId, { rounds: blocked ? 0 : rounds });
    log(`${epicId}: ${fixes.length} tickets from the check of the epic${blocked ? ", blocked: the rounds are used up" : ` (round ${rounds})`}`);
    if (blocked) return { ...(await end(false)), blocked: total.blocked + fixes.length };
  }
}
