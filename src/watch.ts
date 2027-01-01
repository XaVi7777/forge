import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Delivery } from "./github.ts";
import { agentCaller, NoAccount, type CallerDeps } from "./call.ts";
import type { Owners, Profile, RoleSpec } from "./config.ts";
import type { Blocker, Candidate, Feature, LinearClient, FollowUp, Question } from "./linear.ts";
import type { EpicSummary } from "./epic.ts";
import type { Draft, createPlanner } from "./planner.ts";
import type { Tracker } from "./tracker.ts";

/**
 * Where a feature is. `planning` is saved before the planner starts, so that a failure on the way does
 * not choose again and does not lose `said`, the answers no plan has taken in yet. The last two wait for a human's answer in the thread of `comment`:
 * `questions` of the plan, tickets that are `stuck`.
 */
interface Progress {
  stage: "planning" | "running" | "delivered" | "questions" | "stuck";
  title: string;
  epic?: string;
  comment?: string;
  said?: string;
  /** With `questions`: the issues the customer was asked in, by their UUIDs. All of them must be finished. */
  asked?: string[];
  /** With `questions`: nobody is asked in the thread, only in the issues. */
  threadless?: boolean;
  /** With `delivered`: nothing of its epic is left behind. */
  cleaned?: boolean;
}

/** `watch.json` of the data folder: everything the watcher must not forget between two looks. */
interface State {
  features: Record<string, Progress>;
  /** What is still to be written to Linear, in order. It stays here until Linear has it. */
  outbox: ({ issue: string; comment: string; body: string; tags?: string[] } | { issue: string; status: string } | { ask: Question } | { followUp: FollowUp })[];
  /** The candidates among which nothing was found, so that they are not judged again until one changes. */
  nothingIn?: string;
  /** Links people were already told about, as "blocked<blocker": once is enough. */
  doubted?: string[];
  /** Which Forge this is, for others that work on the same team. */
  forge?: string;
  /** Features another Forge has taken. */
  elsewhere?: string[];
}

/** How the comment on a merged feature begins. Every Forge of the team recognises merged features by it: do not change it. */
const MERGED = "Forge finished this feature: checked as a whole, reviewed for security and merged.";

export interface WatchDeps extends CallerDeps {
  tracker: Tracker;
  profile: Profile;
  linear: () => LinearClient;
  /** The product manager role, which chooses what to build. */
  role: RoleSpec;
  /** Who answers questions (FR-61). Without it nobody is tagged and the customer is asked in the feature. */
  owners?: Owners;
  /** A planner for a feature, with the product documents as they are now. */
  planner: (feature: string) => Promise<Pick<ReturnType<typeof createPlanner>, "draft" | "approve">>;
  /** Works through an epic; `decision` accepts changed documents. */
  run: (epic: string, decision?: "accept" | "keep") => Promise<EpicSummary>;
  /** Hands over a checked epic: a line per repository, and whether all of it is merged. */
  deliver: (epic: string, feature: Pick<Feature, "id" | "title">, remarks: string[]) => Promise<Delivery>;
  /** Removes what an epic leaves behind once it is in `dev`. Returns why something was kept. */
  cleanUp: (epic: string) => Promise<string | undefined>;
  /** Values that must never reach Linear (NFR-6). */
  secrets: () => string[];
  now?: () => Date;
}

const bullets = (items: string[]) => items.map((i) => `- ${i}`).join("\n");
/** A section Linear shows folded: people read the comment, not the list, unless they want to. */
const folded = (title: string, items: string[]) => (items.length > 0 ? [`+++ ${title} (${items.length})\n\n${bullets(items)}\n\n+++`] : []);
/** The same UUID on every computer for the same thing, so that Linear gets it once however many Forges there are. */
const sharedId = (about: string) => createHash("sha256").update(`forge ${about}`).digest("hex")
  .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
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
  /** At the start and after every hand-over, not at every look: an epic may wait long for a human to merge it. */
  let sweep = true;

  async function save(): Promise<void> {
    await writeFile(`${path}.tmp`, JSON.stringify(state, null, 2));
    await rename(`${path}.tmp`, path);
  }

  /** Sends what is waiting. What Linear does not take stays, and stops the watcher from going on without it. */
  async function flush(): Promise<void> {
    while (state!.outbox.length > 0) {
      const post = state!.outbox[0]!;
      if ("ask" in post) await deps.linear().ask(post.ask);
      else if ("followUp" in post) await deps.linear().followUp(post.followUp);
      else if ("status" in post) await deps.linear().move(post.issue, post.status);
      else await deps.linear().comment(post.issue, post.comment, post.body, post.tags);
      state!.outbox.shift();
      await save();
    }
  }

  /** Only tidiness: a failure is tried again at the next sweep and holds nothing up. */
  async function tidy(): Promise<void> {
    sweep = false;
    for (const [id, feature] of Object.entries(state!.features)) {
      if (feature.stage !== "delivered" || !feature.epic || feature.cleaned) continue;
      const kept = await deps.cleanUp(feature.epic).catch((e: Error) => e.message);
      log(`${id}: ${kept ? `what ${feature.epic} leaves behind is kept: ${kept}` : `removed what ${feature.epic} left behind`}`);
      if (kept) continue;
      feature.cleaned = true;
      await save();
    }
  }

  const clean = (text: string) => deps.secrets().reduce((t, s) => t.replaceAll(s, "[removed]"), text);

  const ownerOf = (area: unknown) => (typeof area === "string" && deps.owners?.areas?.[area]) || deps.owners?.default;
  const tagsOf = (areas: unknown[]) => [...new Set(areas.map(ownerOf))].filter((o) => o !== undefined);

  /** Puts a question to the customer into the outbox. Undefined if the product has no label or nobody to give it to. */
  function ask(issue: string, q: { title: string; text: string; area: unknown }, id = randomUUID() as string, link = randomUUID() as string): string | undefined {
    const label = profile.linear?.customer_label;
    const owner = ownerOf(q.area);
    if (!label || !owner) return undefined;
    state!.outbox.push({ ask: { id, link, team: profile.linear!.team, title: clean(q.title), description: clean(q.text), label, owner, blocks: issue } });
    return id;
  }

  /** Tells people about mistakes of the mockups, once. Nobody waits for the correction. */
  function tellFaults(issue: string, faults: string[] = []): void {
    if (faults.length === 0) return;
    state!.outbox.push({ issue, comment: sharedId(`mockups ${issue} ${faults.join("\n")}`), tags: tagsOf(["design"]), body: clean([
      "**Mistakes in the mockups.** Forge does not change mockups and does not wait: it follows the documents and the rules where a mockup is wrong.",
      bullets(faults), "Correct them where the mockups are kept, then replace the files in the repository.",
    ].join("\n\n")) });
  }

  /** The next stage of a feature, with what people see of it in Linear. Saved before anything is sent. */
  async function enter(id: string, next: Progress, body: string, move?: string, areas: unknown[] = [null]): Promise<void> {
    const comment = randomUUID();
    state!.features[id] = { ...next, comment };
    const waits = ["questions", "stuck"].includes(next.stage) && !next.threadless;
    state!.outbox.push({ issue: id, comment, body: clean(body), ...(waits ? { tags: tagsOf(areas) } : {}) });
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
        ...(open.length > 0 ? [`**${blocking.length > 0 ? "Settled as recommended unless you object" : "Settled as recommended"}**\n${bullets(open.map((q) => q.text))}`] : []),
        ...folded("Tickets", tickets.map((t) => t.title)), ...folded("Out of scope", out_of_scope), ...folded("Assumptions", assumptions),
      ];
      if (blocking.length > 0) {
        const asked: string[] = [];
        const team = blocking.filter((q) => {
          const issue = q.to === "customer" ? ask(id, { title: q.title || q.text.slice(0, 80), text: q.text, area: q.area }) : undefined;
          if (issue) asked.push(issue);
          return !issue;
        });
        return enter(id, { stage: "questions", title, asked, threadless: team.length === 0 }, [
          "Forge needs answers before it starts.",
          ...(asked.length > 0 ? [`Questions to the customer are separate issues that block this one: ${asked.length}. Write the answer as a comment there and close the issue.`] : []),
          ...(team.length > 0 ? [team.map((q, i) => `${i + 1}. ${q.text}`).join("\n"), ASK] : []), ...rest,
        ].join("\n\n"), undefined, team.map((q) => q.area ?? null));
      }
      epic = await planner.approve(id);
      tellFaults(id, draft.plan.mockup_faults);
      return enter(id, { stage: "running", title, epic }, ["Forge starts this feature.", summary, ...rest].join("\n\n"), status.running);
    }
    await enter(id, { stage: "running", title, epic }, "Forge starts this feature.", status.running);
  }

  /** Runs the epic of a feature and reports how it ended. */
  async function work(id: string, feature: Progress, decision?: "accept"): Promise<void> {
    const epic = feature.epic!;
    log(`${id}: running ${epic}`);
    const summary = await deps.run(epic, decision);
    if (summary.stopped === "accounts_rejected") throw new NoAccount("The token of every account is rejected");
    if (summary.stopped === "knowledge_changed") {
      // The new versions are what the product wants now. What closed tickets miss, the check of the epic finds.
      await enter(id, feature, "The product documents changed. Forge goes on with the new versions and checks the finished feature against them.");
      return work(id, feature, "accept");
    }
    const left = await tracker.list(epic);
    if (summary.accepted) {
      tellFaults(id, summary.mockup_faults);
      const { lines, merged } = await deps.deliver(epic, { id, title: feature.title }, summary.remarks);
      // Not after a follow-up: reviewers always find something more, and it would never end.
      const follow = summary.remarks.length > 0 && !/^Finish [A-Z][A-Z0-9]*-\d+: /.test(feature.title);
      if (follow) {
        state!.outbox.push({ followUp: {
          id: sharedId(`remarks ${id}`), link: sharedId(`remarks link ${id}`), team: profile.linear!.team, after: id, title: clean(`Finish ${id}: ${feature.title}`),
          description: clean(`The check of ${id} noticed this and it was not fixed there. Fix all of it.\n\n${bullets(summary.remarks)}`),
        } });
      }
      sweep = true;
      return enter(id, { ...feature, stage: "delivered" }, [
        merged ? MERGED : "Forge finished and checked this feature. **It waits for you to merge it.**",
        bullets(lines), ...(summary.remarks.length > 0 ? [`**${follow ? "Left for an issue of their own, which Forge takes up next" : "Noticed, not fixed"}**\n${bullets(summary.remarks)}`] : []),
      ].join("\n\n"), merged ? status.merged : status.delivered);
    }
    const blocked = await Promise.all(left.filter((t) => t.status === "blocked").map(async (t) => {
      const evidence = String(t.metadata.last_evidence ?? "");
      const verdict = evidence.endsWith("-verdict.json") ? JSON.parse(await readFile(evidence, "utf8").catch(() => "{}")) : {};
      const notes = (verdict.findings ?? []).map((f: { note: string }) => `\n  - ${f.note}`).join("");
      return `${t.title}: ${t.metadata.last_reason ?? "unknown"}${notes}`;
    }));
    await enter(id, { ...feature, stage: "stuck" }, [
      `Forge set this feature aside and goes on with others. ${left.length} tickets are left; these failed even after new starts with another approach:`, bullets(blocked),
      "**Reply in this thread** with what the agents should do differently, and they try again.",
    ].join("\n\n"));
  }

  /** The answers in the thread of a feature, once their author has stopped writing, and in the issues of the customer. */
  async function answerTo(feature: Progress): Promise<string | undefined> {
    const asked = feature.asked ?? [];
    const answers = asked.length > 0 ? await deps.linear().answers(asked) : new Map<string, string>();
    if (answers.size < asked.length) return undefined;
    if (feature.threadless) return [...answers.values()].join("\n\n");
    const replies = await deps.linear().replies(feature.comment!);
    const last = replies.at(-1);
    if (!last || now().getTime() - Date.parse(last.createdAt) < settings.watch.quiet_seconds * 1000) return undefined;
    return [...replies.map((r) => r.body), ...answers.values()].join("\n\n");
  }

  /** Takes up a feature whose question was answered. True if there was one. */
  async function resume(): Promise<boolean> {
    for (const [id, feature] of Object.entries(state!.features)) {
      if (!["questions", "stuck"].includes(feature.stage)) continue;
      const answer = await answerTo(feature);
      if (!answer) continue;
      log(`${id}: answered`);
      if (feature.stage === "questions") {
        state!.features[id] = { stage: "planning", title: feature.title, said: [feature.said, answer].filter(Boolean).join("\n\n") };
        await save();
        await plan(id, state!.features[id]);
      } else {
        for (const t of await tracker.list(feature.epic!)) if (t.status === "blocked") await tracker.reopen(t.id, answer);
        await enter(id, { ...feature, stage: "running" }, "Forge continues with your answer.");
      }
      return true;
    }
    return false;
  }

  async function choose(): Promise<Candidate | undefined> {
    // A feature that Forge merged no longer blocks: its code is in `dev`, also while a human still reviews it.
    // The comment tells it from one that waits to be merged by hand; the status, from one that was sent back.
    const inDev = (b: Blocker) => b.status === status.merged && b.comments.some((c) => c.includes(MERGED));
    const all = (await deps.linear().candidates(profile.linear!.team)).map((c) => ({ ...c, blockedBy: c.blockedBy.filter((b) => !inDev(b)) }));
    const ours = all.filter((c) => !c.taken && !state!.features[c.id] && !state!.elsewhere?.includes(c.id));
    const free = ours.filter((c) => c.blockedBy.length === 0);
    const blocked = ours.filter((c) => c.blockedBy.length > 0);
    // Started here, but the code is not in `dev` yet: what builds on it has to wait.
    const underway = Object.entries(state!.features).filter(([, f]) => f.stage !== "delivered").map(([id, f]) => `- ${id}: ${f.title}`);
    const seen = JSON.stringify([ours, underway]);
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
      `Areas of questions: ${Object.keys(deps.owners?.areas ?? {}).join(", ") || "none"}`,
      "", "## Features in work, not merged yet", ...(underway.length > 0 ? underway : ["None."]),
      "", "## Candidates", ...(free.length > 0 ? free.map(about) : ["None."]),
      "", "## Blocked issues", ...(blocked.length > 0 ? blocked.map(about) : ["None."]),
      "", "## What blocks them", ...[...blockers.values()].map((b) => ["", `### ${b.id}: ${b.title}`, `Labels: ${b.labels.join(", ") || "none"}.`, b.description.slice(0, 2000),
        ...(b.comments.length > 0 ? ["Comments, the latest last:", b.comments.join("\n---\n").slice(-6000)] : [])].join("\n")),
    ].join("\n");
    const result = await call(role, "choice", workdir, task);
    await rm(workdir, { recursive: true, force: true });
    const answer = result.resultJson as { feature?: unknown; reason?: unknown; links?: { feature?: unknown; blocker?: unknown; kind?: unknown; reason?: unknown; area?: unknown; title?: unknown; text?: unknown }[] } | undefined;
    const chosen = result.status === "done" ? free.find((c) => c.id === answer?.feature) : undefined;
    log(`chosen: ${chosen?.id ?? "nothing"}. ${answer?.reason ?? `No answer (${result.status}: ${result.summary.slice(0, 200)})`}`);
    if (result.status === "done" && Array.isArray(answer?.links)) {
      const links = answer.links.flatMap((l) => {
        const found = blocked.find((c) => c.id === l.feature)?.blockedBy.find((b) => b.id === l.blocker);
        return found ? [{ ...l, found }] : [];
      });
      for (const l of links) log(`${l.feature}: ${l.blocker} is ${l.kind}. ${l.reason}`);
      for (const { feature, blocker, kind, area, title, text, found } of links) {
        const link = `${feature}<${blocker}`;
        // People are asked only about what would let the work start: not while other work has to come first.
        const siblings = links.filter((l) => l.feature === feature);
        const waits = siblings.some((l) => l.kind === "work") || siblings.length < blocked.find((c) => c.id === feature)!.blockedBy.length;
        if (waits || kind === "work" || typeof text !== "string" || !text.trim() || state!.doubted?.includes(link)) continue;
        const issue = String(feature);
        if (kind === "customer") {
          // The blocker is that very question already.
          if (profile.linear?.customer_label && found.labels.includes(profile.linear.customer_label)) continue;
          if (!ask(issue, { title: String(title || `${blocker}`), text, area }, sharedId(`question ${link}`), sharedId(`relation ${link}`))) continue;
        } else {
          state!.outbox.push({ issue, comment: sharedId(`link ${link}`), body: clean(text), tags: tagsOf([area]) });
        }
        (state!.doubted ??= []).push(link);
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
    if (sweep) await tidy();
    const all = Object.entries(state!.features);
    const running = all.find(([, f]) => f.stage === "running");
    const planning = all.find(([, f]) => f.stage === "planning");
    if (running) await work(...running);
    else if (planning) await plan(...planning);
    if (running || planning) return true;
    if (await resume()) return true;
    const next = await choose();
    if (!next) return false;
    if (!state!.forge) {
      state!.forge = randomUUID().slice(0, 8);
      await save();
    }
    const mine = `Forge ${state!.forge}`;
    if (!(await deps.linear().claim(next.id, sharedId(`claim ${next.id}`), `${mine} takes this feature and plans it.`, mine))) {
      log(`${next.id}: another Forge has taken it`);
      (state!.elsewhere ??= []).push(next.id);
      await save();
      return true;
    }
    state!.features[next.id] = { stage: "planning", title: next.title };
    state!.outbox.push({ issue: next.id, status: status.running });
    await save();
    await flush();
    await plan(next.id, state!.features[next.id]!);
    return true;
  }

  return { step };
}
