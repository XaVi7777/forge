import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Delivery } from "./github.ts";
import { agentCaller, NoAccount, type CallerDeps } from "./call.ts";
import type { Profile, RoleSpec } from "./config.ts";
import type { Candidate, Feature, LinearClient } from "./linear.ts";
import type { EpicSummary } from "./epic.ts";
import type { Draft, createPlanner } from "./planner.ts";
import type { Tracker } from "./tracker.ts";

/**
 * Where a feature is. `planning` is saved before the planner starts, so that a failure on the way does
 * not choose again and does not lose `said`, the answers no plan has taken in yet. The last three wait for a human's answer in the thread of `comment`:
 * `questions` of the plan, tickets that are `stuck`, product `documents` that changed during the run.
 */
interface Progress {
  stage: "planning" | "running" | "delivered" | "questions" | "stuck" | "documents";
  title: string;
  epic?: string;
  comment?: string;
  said?: string;
}

/** `watch.json` of the data folder: everything the watcher must not forget between two looks. */
interface State {
  features: Record<string, Progress>;
  /** What is still to be written to Linear, in order. It stays here until Linear has it. */
  outbox: ({ issue: string; comment: string; body: string } | { issue: string; status: string })[];
  /** The candidates among which nothing was found, so that they are not judged again until one changes. */
  nothingIn?: string;
  /** Links people were already told about, as "blocked<blocker": once is enough. */
  doubted?: string[];
}

export interface WatchDeps extends CallerDeps {
  tracker: Tracker;
  profile: Profile;
  linear: () => LinearClient;
  /** The product manager role, which chooses what to build. */
  role: RoleSpec;
  /** A planner for a feature, with the product documents as they are now. */
  planner: (feature: string) => Promise<Pick<ReturnType<typeof createPlanner>, "draft" | "approve">>;
  /** Works through an epic; `decision` is a human's answer about changed documents. */
  run: (epic: string, decision?: "accept" | "keep") => Promise<EpicSummary>;
  /** Hands over a checked epic: a line per repository, and whether all of it is merged. */
  deliver: (epic: string, feature: Pick<Feature, "id" | "title">, remarks: string[]) => Promise<Delivery>;
  /** Values that must never reach Linear (NFR-6). */
  secrets: () => string[];
  now?: () => Date;
}

const bullets = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
const ASK = "**Reply in this thread.** Forge continues with your answer; other features do not wait for it.";

/**
 * Works through the features of a Linear team without being told which (FR-7, design 9.4): chooses
 * one, plans it, runs the epic, hands over the result, takes the next. Whatever needs a human is
 * asked in the feature. One feature is built at a time; those that wait for an answer do not hold the others.
 */
export function createWatcher(deps: WatchDeps) {
  const { tracker, profile, role, dataDir, settings } = deps;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const call = agentCaller(deps);
  const path = join(dataDir, "watch.json");
  const status = {
    running: profile.linear?.statuses?.in_progress ?? "In Progress",
    delivered: profile.linear?.statuses?.acceptance ?? "In Review",
    merged: profile.linear?.statuses?.done ?? "Done",
  };
  let state: State | undefined;

  async function save(): Promise<void> {
    await writeFile(`${path}.tmp`, JSON.stringify(state, null, 2));
    await rename(`${path}.tmp`, path);
  }

  /** Sends what is waiting. What Linear does not take stays, and stops the watcher from going on without it. */
  async function flush(): Promise<void> {
    while (state!.outbox.length > 0) {
      const post = state!.outbox[0]!;
      if ("status" in post) await deps.linear().move(post.issue, post.status);
      else await deps.linear().comment(post.issue, post.comment, post.body);
      state!.outbox.shift();
      await save();
    }
  }

  const clean = (text: string) => deps.secrets().reduce((t, s) => t.replaceAll(s, "[removed]"), text);

  /** The next stage of a feature, with what people see of it in Linear. Saved before anything is sent. */
  async function enter(id: string, next: Progress, body: string, move?: string): Promise<void> {
    const comment = randomUUID();
    state!.features[id] = { ...next, comment };
    state!.outbox.push({ issue: id, comment, body: clean(body) });
    if (move) state!.outbox.push({ issue: id, status: move });
    delete state!.nothingIn;
    await save();
    log(`${id}: ${next.stage}`);
    await flush();
  }

  /** Plans a feature, with the answers if there are any, and starts it unless the plan has blocking questions. */
  async function plan(id: string, { title, said }: Progress): Promise<void> {
    let draft: Draft;
    let epic = await tracker.epicOf(id); // a watcher that died right after the approval
    if (!epic) {
      const planner = await deps.planner(id);
      try {
        draft = await planner.draft(id, said);
      } catch (e) {
        if (e instanceof NoAccount) throw e;
        // Not again by itself: every try is several calls of the strongest model.
        return enter(id, { stage: "questions", title, said }, `Forge could not plan this feature: ${(e as Error).message}\n\nReply in this thread with what may help, and it tries again.`);
      }
      const { questions, out_of_scope, assumptions, tickets, summary } = draft.plan;
      const blocking = questions.filter((q) => q.blocking);
      const open = questions.filter((q) => !q.blocking);
      const rest = [
        ...(open.length > 0 ? [`**Settled as recommended unless you object**\n${bullets(open.map((q) => q.text))}`] : []),
        ...(out_of_scope.length > 0 ? [`**Out of scope**\n${bullets(out_of_scope)}`] : []),
        ...(assumptions.length > 0 ? [`**Assumptions**\n${bullets(assumptions)}`] : []),
      ];
      if (blocking.length > 0) {
        return enter(id, { stage: "questions", title }, ["Forge needs answers before it starts.", blocking.map((q, i) => `${i + 1}. ${q.text}`).join("\n"), ASK, ...rest].join("\n\n"));
      }
      epic = await planner.approve(id);
      return enter(id, { stage: "running", title, epic }, ["Forge starts this feature.", summary, `**Tickets**\n${bullets(tickets.map((t) => t.title))}`, ...rest].join("\n\n"), status.running);
    }
    await enter(id, { stage: "running", title, epic }, "Forge starts this feature.", status.running);
  }

  /** Runs the epic of a feature and reports how it ended. */
  async function work(id: string, feature: Progress, decision?: "accept" | "keep"): Promise<void> {
    const epic = feature.epic!;
    log(`${id}: running ${epic}`);
    const summary = await deps.run(epic, decision);
    if (summary.stopped === "accounts_rejected") throw new NoAccount("The token of every account is rejected");
    if (summary.stopped === "knowledge_changed") {
      return enter(id, { ...feature, stage: "documents" }, "The product documents changed while Forge was working on this feature. Reply in this thread with one word: `accept` to use the new versions for the remaining tickets, or `keep` to finish on the old ones.");
    }
    const left = await tracker.list(epic);
    if (summary.accepted) {
      const { lines, merged } = await deps.deliver(epic, { id, title: feature.title }, summary.remarks);
      return enter(id, { ...feature, stage: "delivered" }, [
        merged ? "Forge finished this feature: checked as a whole, reviewed for security and merged." : "Forge finished and checked this feature. **It waits for you to merge it.**",
        bullets(lines), ...(summary.remarks.length > 0 ? [`**Noticed, not fixed**\n${bullets(summary.remarks)}`] : []),
      ].join("\n\n"), merged ? status.merged : status.delivered);
    }
    const blocked = await Promise.all(left.filter((t) => t.status === "blocked").map(async (t) => {
      const evidence = String(t.metadata.last_evidence ?? "");
      const verdict = evidence.endsWith("-verdict.json") ? JSON.parse(await readFile(evidence, "utf8").catch(() => "{}")) : {};
      const notes = (verdict.findings ?? []).map((f: { note: string }) => `\n  - ${f.note}`).join("");
      return `${t.title}: ${t.metadata.last_reason ?? "unknown"}${notes}`;
    }));
    await enter(id, { ...feature, stage: "stuck" }, [
      `Forge cannot finish this feature by itself: ${left.length} tickets are left. These failed several times:`, bullets(blocked),
      "**Reply in this thread** with what the agents should do differently, and they try again.",
    ].join("\n\n"));
  }

  /** The answer in the thread of a feature, once its author has stopped writing. */
  async function answerTo(feature: Progress): Promise<string | undefined> {
    const replies = await deps.linear().replies(feature.comment!);
    const last = replies.at(-1);
    if (!last || now().getTime() - Date.parse(last.createdAt) < settings.watch.quiet_seconds * 1000) return undefined;
    return replies.map((r) => r.body).join("\n\n");
  }

  /** Takes up a feature whose question was answered. True if there was one. */
  async function resume(): Promise<boolean> {
    for (const [id, feature] of Object.entries(state!.features)) {
      if (!["questions", "stuck", "documents"].includes(feature.stage)) continue;
      const answer = await answerTo(feature);
      if (!answer) continue;
      log(`${id}: answered`);
      if (feature.stage === "questions") {
        state!.features[id] = { stage: "planning", title: feature.title, said: [feature.said, answer].filter(Boolean).join("\n\n") };
        await save();
        await plan(id, state!.features[id]);
      } else if (feature.stage === "stuck") {
        for (const t of await tracker.list(feature.epic!)) if (t.status === "blocked") await tracker.reopen(t.id, answer);
        await enter(id, { ...feature, stage: "running" }, "Forge continues with your answer.");
      } else {
        const words = answer.toLowerCase().match(/\b(accept|keep)\b/g) ?? [];
        if (new Set(words).size !== 1) await enter(id, feature, "Forge did not understand the answer. Reply in this thread with one word: `accept` or `keep`.");
        else await work(id, feature, words[0] as "accept" | "keep");
      }
      return true;
    }
    return false;
  }

  async function choose(): Promise<Candidate | undefined> {
    const all = await deps.linear().candidates(profile.linear!.team);
    const ours = all.filter((c) => !c.taken && !state!.features[c.id]);
    const free = ours.filter((c) => c.blockedBy.length === 0);
    const blocked = ours.filter((c) => c.blockedBy.length > 0);
    const seen = JSON.stringify(ours);
    if (ours.length === 0 || seen === state!.nothingIn) return undefined;

    log(`choosing among ${free.map((c) => c.id).join(", ") || "nothing"}; blocked: ${blocked.map((c) => c.id).join(", ") || "none"}`);
    const blockers = new Map(blocked.flatMap((c) => c.blockedBy.map((b) => [b.id, b])));
    const about = (c: Candidate) => [
      "", `### ${c.id}: ${c.title}`, `Priority: ${c.priority}. Project: ${c.project ?? "none"}. Labels: ${c.labels.join(", ") || "none"}.`,
      ...(c.blockedBy.length > 0 ? [`Blocked by: ${c.blockedBy.map((b) => b.id).join(", ")}.`] : []), c.description.slice(0, 2000),
    ].join("\n");
    const workdir = join(dataDir, "choice");
    await mkdir(workdir, { recursive: true });
    const task = [
      role.goal, ...role.instructions.map((i) => `- ${i}`), "", `Repositories: ${profile.repos.map((r) => r.id).join(", ")}`,
      "", "## Candidates", ...(free.length > 0 ? free.map(about) : ["None."]),
      "", "## Blocked issues", ...(blocked.length > 0 ? blocked.map(about) : ["None."]),
      "", "## What blocks them", ...[...blockers.values()].map((b) => ["", `### ${b.id}: ${b.title}`, b.description.slice(0, 2000),
        ...(b.comments.length > 0 ? ["Comments, the latest last:", b.comments.join("\n---\n").slice(-6000)] : [])].join("\n")),
    ].join("\n");
    const result = await call(role, "choice", workdir, task);
    await rm(workdir, { recursive: true, force: true });
    const answer = result.resultJson as { feature?: unknown; reason?: unknown; links?: { feature?: unknown; blocker?: unknown; blocks?: unknown; reason?: unknown; comment?: unknown }[] } | undefined;
    const chosen = result.status === "done" ? free.find((c) => c.id === answer?.feature) : undefined;
    log(`chosen: ${chosen?.id ?? "nothing"}. ${answer?.reason ?? `No answer (${result.status}: ${result.summary.slice(0, 200)})`}`);
    if (result.status === "done" && Array.isArray(answer?.links)) {
      for (const { feature, blocker, blocks, reason, comment } of answer.links) {
        const link = `${feature}<${blocker}`;
        const real = blocked.some((c) => c.id === feature && c.blockedBy.some((b) => b.id === blocker));
        if (!real) continue;
        log(`${feature}: ${blocker} ${blocks === false ? "does not really block it" : "blocks it"}. ${reason}`);
        if (blocks !== false || typeof comment !== "string" || !comment.trim() || state!.doubted?.includes(link)) continue;
        (state!.doubted ??= []).push(link);
        state!.outbox.push({ issue: String(feature), comment: randomUUID(), body: clean(comment) });
      }
    }
    if (!chosen) state!.nothingIn = seen;
    await save();
    await flush();
    return chosen;
  }

  /** Does the next thing there is to do. False if there is nothing until something changes in Linear. */
  async function step(): Promise<boolean> {
    state ??= existsSync(path) ? JSON.parse(await readFile(path, "utf8")) : { features: {}, outbox: [] };
    await flush();
    const all = Object.entries(state!.features);
    const running = all.find(([, f]) => f.stage === "running");
    const planning = all.find(([, f]) => f.stage === "planning");
    if (running) await work(...running);
    else if (planning) await plan(...planning);
    if (running || planning) return true;
    if (await resume()) return true;
    const next = await choose();
    if (!next) return false;
    state!.features[next.id] = { stage: "planning", title: next.title };
    await save();
    await plan(next.id, state!.features[next.id]!);
    return true;
  }

  return { step };
}
