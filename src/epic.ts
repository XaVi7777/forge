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
  /** Mistakes of the mockups themselves the last check noticed. */
  mockup_faults?: string[];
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

interface Review {
  findings: Finding[];
  faults: string[];
}

function parseReview(value: unknown): Review | null {
  const findings = (value as { findings?: unknown } | null | undefined)?.findings;
  const ok = (f: any) =>
    typeof f?.title === "string" && f.title.trim() && typeof f.blocking === "boolean" && typeof f.description === "string" &&
    Array.isArray(f.acceptance) && f.acceptance.every((a: unknown) => typeof a === "string");
  const faults = (value as { mockup_faults?: unknown } | null | undefined)?.mockup_faults;
  return Array.isArray(findings) && findings.every(ok)
    ? { findings: findings as Finding[], faults: Array.isArray(faults) ? faults.filter((f) => typeof f === "string" && f.trim()) : [] } : null;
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

  async function review(role: RoleSpec, repo: RepoProfile, workdir: string, commit: string, extra: string[] = [], name = role.id): Promise<Review> {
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
      const result = await call(role, epicId, workdir, task, { attempt, knowledge, name });
      const answer = result.status === "done" ? parseReview(result.resultJson) : null;
      if (!answer) {
        log(`${epicId}: no result of ${name} (${result.status}: ${result.summary.slice(0, 200)})`);
        continue;
      }
      const evidence = join(dataDir, "evidence", `${epicId}-${repo.id}-${commit.slice(0, 8)}-${name}.json`);
      await mkdir(join(dataDir, "evidence"), { recursive: true });
      await writeFile(evidence, JSON.stringify(result.resultJson, null, 2));
      const { findings } = answer;
      const blocking = findings.filter((f) => f.blocking).length;
      record(blocking ? "fail" : "pass", blocking ? "CRITERIA_NOT_MET" : null, evidence);
      log(`${epicId}: ${name} on ${repo.id}: ${blocking} blocking, ${findings.length - blocking} other`);
      return answer;
    }
    throw new Error(`${role.id} gave no valid result for ${epicId} in ${settings.limits.crashes} calls`);
  }

  /**
   * Findings as tickets. Those about one file stay together, because the reviewers often find the same and two agents
   * must not fix it side by side; neighbouring files share a ticket, because each ticket costs an agent of its own.
   */
  function repairs(found: Finding[], labels: string[]): NewTicket[] {
    const files = new Map<string | Finding, Finding[]>();
    for (const f of found) files.set(f.file ?? f, [...(files.get(f.file ?? f) ?? []), f]);
    const groups: Finding[][] = [];
    for (const group of [...files.values()].sort((a, b) => (a[0]!.file ?? "").localeCompare(b[0]!.file ?? ""))) {
      const last = groups.at(-1);
      if (last && last.length + group.length <= settings.limits.fix_findings) last.push(...group);
      else groups.push([...group]);
    }
    return groups.map((group) => ({
      title: group.length > 1 ? `Fix ${group.length} findings: ${group[0]!.title}` : group[0]!.title, labels, reason: "CRITERIA_NOT_MET",
      description: [
        ...(group.length > 1 ? ["Several findings of the check of the whole epic. Fix all of them; some may describe the same problem."] : []),
        ...group.map((f) => [...(group.length > 1 ? [`### ${f.title}`] : []), f.description, ...(f.file ? [`File: ${f.file}`] : [])].join("\n\n")),
      ].join("\n\n"),
      acceptance: [...new Set(group.flatMap((f) => f.acceptance))].map((a) => `- ${a}`).join("\n"),
    }));
  }

  /** The small things tickets were accepted with (gate 6), of the planned tickets or of the repairs. */
  async function leftovers(repo: RepoProfile, ofRepairs: boolean): Promise<{ findings: Finding[]; taken: () => Promise<void> }> {
    const tickets = (await tracker.all(epicId)).filter((t) => Boolean(t.metadata.finding) === ofRepairs
      && (t.metadata.left as unknown[] | undefined)?.length && (profile.repos.length === 1 || t.labels.includes(`repo:${repo.id}`)));
    return {
      findings: tickets.flatMap((t) => (t.metadata.left as { file?: string; note: string }[]).map((f) => ({
        title: `Left in "${t.title}"`, blocking: false, file: f.file ?? null, description: f.note, acceptance: ["Every small thing this ticket names is repaired"],
      }))),
      taken: async () => {
        for (const t of tickets) await tracker.setMetadata(t.id, { left: [] });
      },
    };
  }

  /** The tickets the check of one repository asks for. None: it passed, though small findings may be left as remarks. */
  async function check(repo: RepoProfile): Promise<NewTicket[]> {
    const epic = await workspace.epic(repo);
    if (!epic) return [];
    const { workdir, commit, diff, conflicts } = epic;
    const labels = [`repo:${repo.id}`];
    if (conflicts.length > 0) {
      record("fail", "MERGE_CONFLICT", null);
      log(`${epicId}: dev and the epic changed the same places of ${repo.id}: ${conflicts.join(", ")}`);
      return [{
        title: "Join the epic with what others have merged into dev", labels, reason: "MERGE_CONFLICT",
        description: [
          "The code holds the work of this epic joined with the newest `dev`. In these files both changed the same places. Where there are the markers <<<<<<<, ======= and >>>>>>>, the version of the epic is above and that of `dev` below; a file without markers was changed on one side and deleted or replaced on the other.",
          conflicts.map((f) => `- ${f}`).join("\n"),
          "Resolve every place so that both changes keep their purpose. What came from `dev` is finished work of others: do not drop or weaken it. Leave the rest as it is.",
        ].join("\n\n"),
        acceptance: "- No conflict marker is left in any file\n- What the epic added and what `dev` added both work, and the tests of both are there and pass",
      }];
    }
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
      const judge = async (role: RoleSpec, extra?: string[], name = role.id) => {
        const key = `${repo.id}/${name}`;
        const answer = (await passed(key, commit)) ? undefined : await review(role, repo, workdir, commit, extra, name);
        return { key, findings: answer?.findings, faults: answer?.faults };
      };
      const results = await Promise.all(reviewers.map((role) => judge(role)));
      if (repo.design && designer) {
        // After the others: it runs the product, which writes into the working copy they read.
        const { mockups, start, url } = repo.design;
        // Shared out by tickets, the planned ones first: they built the elements, the later ones only repaired some.
        const all = await tracker.all(epicId);
        const planned = all.filter((t) => !t.metadata.finding);
        const tickets = [...planned, ...all.filter((t) => t.metadata.finding)];
        const parts = Math.max(1, Math.min(settings.limits.design_reviewers, planned.length));
        results.push(...await Promise.all(Array.from({ length: parts }, async (_, part) => {
          const pictures = parts > 1 ? `${PICTURES}/${part + 1}` : PICTURES;
          await mkdir(join(workdir, pictures), { recursive: true });
          return judge(designer, [
            "", `Mockups: the folder \`${mockups}\`. The product is built; \`${start}\` serves it on ${url}. Save every picture into \`${pictures}\`.`,
            ...(parts > 1 ? [
              "", `${parts} reviewers share this check. Yours is only what these tickets built or changed; go through all of that, and leave the rest to the others:`,
              ...tickets.filter((_, i) => i % parts === part).map((t) => `- ${t.title}`),
            ] : []),
          ], parts > 1 ? `${designer.id}-${part + 1}` : designer.id);
        })));
        await cp(join(workdir, PICTURES), join(dataDir, "evidence", `${epicId}-${repo.id}-${commit.slice(0, 8)}-pictures`), { recursive: true });
      }
      // Of the last check only: the reviewers name the same mistake again in every round.
      const seen = Object.fromEntries(results.flatMap((r) => (r.faults ? [[r.key, r.faults]] : [])));
      await tracker.setMetadata(epicId, { mockup_faults: { ...((await metadata()).mockup_faults as object | undefined), ...seen } });
      // Those of the repairs count like small findings of the check, or a repair would ask for the next one without end.
      const left = await leftovers(repo, true);
      results.push({ key: `${repo.id}/left`, findings: left.findings, faults: undefined });
      const found = results.flatMap((r) => r.findings ?? []);
      // Small findings are repaired together with blocking ones. Alone they do not hold the epic.
      const repair = found.some((f) => f.blocking);
      for (const { key, findings } of results) {
        if (findings && (!repair || findings.length === 0)) await pass(key, commit, findings.map((f) => `${f.title}${f.file ? ` (${f.file})` : ""}: ${f.description}`));
      }
      if (!repair) return [];
      await left.taken();
      return repairs(found, labels);
    } finally {
      await rm(join(workdir, DIFF_FILE), { force: true });
      await rm(join(workdir, PICTURES), { recursive: true, force: true });
    }
  }

  for (;;) {
    const summary = await deps.runTickets();
    total.closed += summary.closed;
    total.blocked += summary.blocked;
    const end = async (accepted: boolean): Promise<EpicSummary> => {
      const m = await metadata();
      const all = (lists: unknown) => [...new Set(Object.values((lists ?? {}) as Record<string, string[]>).flat())];
      const faults = all(m.mockup_faults);
      return { ...summary, ...total, accepted, remarks: all(m.remarks), ...(faults.length > 0 ? { mockup_faults: faults } : {}) };
    };
    if (summary.stopped !== "idle" || (await tracker.list(epicId)).length > 0) return end(false);

    // First what the tickets were accepted with: the check would only find it again and cost one more round.
    let small = 0;
    for (const repo of profile.repos) {
      const left = await leftovers(repo, false);
      for (const fix of repairs(left.findings, [`repo:${repo.id}`])) await tracker.createTicket(epicId, fix, false), small++;
      await left.taken();
    }
    if (small > 0) {
      log(`${epicId}: ${small} tickets from the small things its tickets were accepted with`);
      continue;
    }

    const rounds = Number((await metadata()).rounds ?? 0) + 1;
    const fixes: NewTicket[] = [];
    for (const repo of profile.repos) fixes.push(...(await check(repo)));
    if (fixes.length === 0) return end(true);

    // Blocking findings are repaired for as long as it takes. Only an epic that never gets clean is a human's:
    // its tickets are created blocked, like any other that agents could not do.
    const blocked = rounds >= settings.limits.epic_rounds;
    for (const fix of fixes) await tracker.createTicket(epicId, fix, blocked);
    await tracker.setMetadata(epicId, { rounds: blocked ? 0 : rounds });
    log(`${epicId}: ${fixes.length} tickets from the check of the epic${blocked ? ", blocked: the rounds are used up" : ` (round ${rounds})`}`);
    if (blocked) return { ...(await end(false)), blocked: total.blocked + fixes.length };
  }
}
