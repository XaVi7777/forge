import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentResult } from "../src/adapter.ts";
import { loadProfile, loadRole, loadSettings, pollSeconds } from "../src/config.ts";
import type { Candidate, FollowUp, Question, Reply } from "../src/linear.ts";
import type { EpicSummary } from "../src/epic.ts";
import { createPlanner, type Plan } from "../src/planner.ts";
import { createWatcher } from "../src/watch.ts";
import { answer, fakeAdapter, fixture } from "./helpers.ts";

const issue = (id: string, over: Partial<Candidate> = {}): Candidate => ({
  id, title: `Title ${id}`, description: `Text ${id}`, url: "u", priority: "High", project: null, labels: [], taken: false, blockedBy: [], ...over,
});
type Choice = { feature: string | null; reason: string; links: { feature: string; blocker: string; kind: string; reason: string; area: string | null; title: string; text: string }[] };
const plan = (keys: string[], blocking: string[] = []): Plan => ({
  summary: "s", assumptions: [], out_of_scope: ["No PIN"], questions: blocking.map((text) => ({ text, blocking: true })),
  tickets: keys.map((key) => ({ key, title: `Do ${key}`, repo: "app", area: "backend", depends_on: [], documents: [], description: "d", acceptance: ["works"] })),
});

const fakeLinear = (issues: Candidate[]) => ({ issues, comments: [] as { id: string; issue: string; body: string }[], replies: {} as Record<string, Reply[]>, moves: [] as string[], asked: [] as Question[], followUps: [] as FollowUp[], answers: new Map<string, string>(), claims: {} as Record<string, { issue: string; key: string }>, down: false });

/** A watcher over a Linear the test edits. `answers`: what the product manager and the planner say, in turn. */
async function watching(issues: Candidate[], answers: (string | null | Plan | Choice)[], work: (call: number) => string = (n) => `ok ${n}`, shared?: { linear: ReturnType<typeof fakeLinear> }, statuses?: { done: string }) {
  const f = await fixture([]);
  const pool = (await f.accounts(["a"])).open();
  const linear: ReturnType<typeof fakeLinear> = shared?.linear ?? fakeLinear(issues);
  const up = () => assert.ok(!linear.down, "Linear is down");
  const client = {
    candidates: async () => (up(), linear.issues),
    user: async () => ({ id: "u", url: "u" }),
    ask: async (q: Question) => (up(), void (linear.asked.some((a) => a.id === q.id) || linear.asked.push(q))),
    followUp: async (f: FollowUp) => (up(), void (linear.followUps.some((x) => x.id === f.id) || linear.followUps.push(f))),
    claim: async (on: string, id: string, _body: string, key: string) => (up(), (linear.claims[id] ??= { issue: on, key }).key === key),
    answers: async () => (up(), linear.answers),
    comment: async (on: string, id: string, body: string, tags: string[] = []) => {
      up();
      if (!linear.comments.some((c) => c.id === id)) linear.comments.push({ id, issue: on, body: [...tags.map((t) => `@${t}`), body].join(" ") });
    },
    replies: async (id: string) => (up(), linear.replies[id] ?? []),
    move: async (id: string, status: string) => {
      up();
      if (linear.moves.findLast((m) => m.startsWith(`${id} `)) !== `${id} ${status}`) linear.moves.push(`${id} ${status}`);
      linear.issues = linear.issues.filter((i) => i.id !== id);
    },
    feature: async (id: string) => issue(id),
    documents: async () => [],
  };
  const tasks: string[] = [];
  const settings = await loadSettings();
  const profile = { ...(await loadProfile(f.service)), linear: { team: "MOD", customer_label: "Customer", statuses } };
  const base = {
    journal: f.journal, pool, settings, dataDir: f.dataDir, runId: "watch",
    adapter: {
      async run(req: { role: { id: string }; task: string; logPath: string }) {
        tasks.push(`${req.role.id}\n${req.task}`);
        const a = answers[tasks.length - 1];
        const resultJson = a === null || typeof a === "string" ? { feature: a, reason: "r" } : a;
        return { status: "done", summary: "", model: "fake", usage: { durationS: 1 }, logPath: req.logPath, resultJson } as AgentResult;
      },
    },
  };
  const role = await loadRole("planner");
  const pm = await loadRole("product-manager");
  const agent = fakeAdapter(async (req, call) => answer(req, work(call)));
  const runs: { epic: string; decision?: string }[] = [];
  const ends: EpicSummary[] = [];
  const open = () => createWatcher({
    ...base, tracker: f.tracker, profile, linear: () => client, role: pm, owners: { default: "ivan", areas: { it: "artem" } }, secrets: () => ["No PIN"],
    planner: async () => {
      if (it.broken-- > 0) throw new Error("no documents");
      return createPlanner({ ...base, tracker: f.tracker, profile, role, feature: client.feature });
    },
    run: async (epic, decision) => {
      runs.push({ epic, decision });
      return ends.shift() ?? f.complete(agent, { attempts: 1 }, epic);
    },
    deliver: async (epic) => ({ lines: [`app: branch epic/${epic}`], merged: true }),
    cleanUp: async (epic) => {
      it.cleaned.push(epic);
      if (it.dirty-- > 0) throw new Error("offline");
      return undefined;
    },
  });
  const say = (body: string, secondsAgo = 120) => (linear.replies[linear.comments.at(-1)!.id] = [{ id: "r", body, createdAt: new Date(Date.now() - secondsAgo * 1000).toISOString() }]);
  const it = { ...f, linear, tasks, open, say, runs, ends, agent, broken: 0, cleaned: [] as string[], dirty: 0 };
  return it;
}

test("a feature goes from Linear to a delivered epic by itself, and the next one follows", async () => {
  const w = await watching([issue("MOD-1", { blockedBy: [{ id: "MOD-9", title: "Hosting", description: "", labels: [], status: "Todo", comments: [] }] }), issue("MOD-2", { taken: true }), issue("MOD-3"), issue("MOD-4")], ["MOD-3", plan(["a"]), null]);
  assert.equal(await w.open().step(), true);
  assert.match(w.tasks[0]!, /^product-manager[\s\S]*MOD-3[\s\S]*MOD-4/);
  assert.match(w.tasks[0]!, /## Blocked issues[\s\S]*MOD-1[\s\S]*## What blocks them[\s\S]*MOD-9: Hosting/);
  assert.doesNotMatch(w.tasks[0]!, /MOD-2/, "somebody else's");
  assert.deepEqual(w.linear.moves, ["MOD-3 In Progress"]);
  assert.match(w.linear.comments[0]!.body, /\n\n\+\+\+ Tickets \(1\)\n\n- Do a\n\n\+\+\+/, "details are folded");
  assert.match(w.linear.comments[0]!.body, /\[removed\]/, "a key never reaches Linear");

  assert.equal(await w.open().step(), true, "a new process goes on");
  assert.deepEqual(w.linear.moves, ["MOD-3 In Progress", "MOD-3 Done"]);
  assert.match(w.linear.comments[1]!.body, /branch epic\//);
  assert.equal(await w.open().step(), false);
  assert.equal(await w.open().step(), false);
  assert.equal(w.tasks.length, 3, "the same candidates are not judged twice");
});

test("what a delivered epic leaves behind is removed once, and a failure of that holds nothing up", async () => {
  const w = await watching([issue("MOD-3")], ["MOD-3", plan(["a"]), null]);
  w.ends.push({ closed: 1, blocked: 0, stopped: "idle", accepted: true, remarks: [] });
  w.dirty = 1;
  await w.open().step();
  const watcher = w.open();
  await watcher.step();
  assert.deepEqual(w.cleaned, [], "not before people were told");
  await watcher.step();
  await watcher.step();
  assert.equal(w.cleaned.length, 1, "a failure is not repeated all the time");
  await w.open().step();
  await w.open().step();
  assert.equal(w.cleaned.length, 2, "the next start tries again, and then it is done");
  assert.equal(w.cleaned[0], w.runs[0]!.epic);
});

test("a merged feature does not hold the next one while a human reviews it", async () => {
  const merged = "@ivan Forge finished this feature: checked as a whole, reviewed for security and merged.\n\n- app";
  const by = (id: string, status: string, comments: string[]) => [{ id, title: "T", description: "", labels: [], status, comments }];
  const w = await watching([
    issue("MOD-1", { blockedBy: by("MOD-10", "In Review", [merged]) }),
    issue("MOD-2", { blockedBy: by("MOD-11", "In Review", ["It waits for you to merge it."]) }),
    issue("MOD-3", { blockedBy: by("MOD-12", "In Progress", [merged, "Please redo"]) }),
  ], [null], undefined, undefined, { done: "In Review" });
  await w.open().step();
  const [free, blocked] = w.tasks[0]!.split("## Blocked issues");
  assert.match(free!, /### MOD-1:/);
  assert.doesNotMatch(free!, /### MOD-[23]:/);
  assert.match(blocked!, /### MOD-2:[\s\S]*### MOD-3:/, "not merged yet, or sent back");
  assert.doesNotMatch(blocked!, /MOD-10/);
});

test("what is left after the last check of an epic becomes the next feature, once", async () => {
  const w = await watching([issue("MOD-3")], ["MOD-3", plan(["a"])]);
  w.ends.push({ closed: 1, blocked: 0, stopped: "idle", accepted: true, remarks: ["Two banners (a.tsx): No PIN twice"] });
  await w.open().step();
  await w.open().step();
  assert.deepEqual(w.linear.followUps.map((f) => [f.title, f.after, f.team]), [["Finish MOD-3: Title MOD-3", "MOD-3", "MOD"]]);
  assert.match(w.linear.followUps[0]!.description, /- Two banners \(a\.tsx\): \[removed\] twice/);
  assert.match(w.linear.comments.at(-1)!.body, /issue of their own[\s\S]*Two banners/);

  const last = await watching([issue("MOD-4", { title: "Finish MOD-3: Title" })], ["MOD-4", plan(["a"])]);
  last.ends.push({ closed: 1, blocked: 0, stopped: "idle", accepted: true, remarks: ["Nicer name"] });
  await last.open().step();
  await last.open().step();
  assert.deepEqual(last.linear.followUps, [], "or it would never end");
  assert.match(last.linear.comments.at(-1)!.body, /Noticed, not fixed[\s\S]*Nicer name/);
});

test("mistakes in the mockups are told to people in a comment of their own, and the work goes on", async () => {
  const w = await watching([issue("MOD-3")], ["MOD-3", { ...plan(["a"]), mockup_faults: ["W01: the text cannot be read. No PIN"] }]);
  w.ends.push({ closed: 1, blocked: 0, stopped: "idle", accepted: true, remarks: [], mockup_faults: ["W02: two buttons overlap"] });
  await w.open().step();
  const about = () => w.linear.comments.filter((c) => /mockups/i.test(c.body)).map((c) => c.body);
  assert.equal(about().length, 1);
  assert.match(about()[0]!, /^@ivan [\s\S]*- W01: the text cannot be read\. \[removed\]/, "somebody has to correct them");
  assert.match(w.linear.comments.at(-1)!.body, /^Forge starts this feature/, "it does not wait");
  assert.match((await w.tracker.get((await w.tracker.epicOf("MOD-3"))!)).description, /mockups[\s\S]*W01: the text cannot be read/, "the check of the epic knows them");
  await w.open().step();
  assert.equal(about().length, 2);
  assert.match(about()[1]!, /- W02: two buttons overlap/);
  assert.equal(w.linear.moves.at(-1), "MOD-3 Done");
  assert.deepEqual(w.linear.followUps, [], "nothing to do in the code");
});

test("a blocking question waits for its answer without holding other features", async () => {
  const w = await watching([issue("MOD-3"), issue("MOD-4")], ["MOD-3", plan(["a"], ["Which library?"]), "MOD-4", plan(["b"]), plan(["c"])]);
  const watcher = w.open();
  await watcher.step();
  assert.match(w.linear.comments[0]!.body, /1\. Which library\?[\s\S]*Reply in this thread/);
  assert.deepEqual(w.linear.moves, ["MOD-3 In Progress"], "nobody else takes it while it waits");
  assert.equal(w.runs.length, 0);
  const asked = w.linear.comments[0]!.id;

  await watcher.step(); // chooses MOD-4
  assert.match(w.tasks[2]!, /## Features in work, not merged yet\n- MOD-3: Title MOD-3\n/, "it can see whose code is still missing");
  await watcher.step(); // builds it
  assert.deepEqual(w.linear.moves, ["MOD-3 In Progress", "MOD-4 In Progress", "MOD-4 Done"]);

  w.linear.replies[asked] = [{ id: "r", body: "better-auth", createdAt: new Date().toISOString() }];
  assert.equal(await watcher.step(), false, "the author may still be writing");
  w.linear.replies[asked]![0]!.createdAt = new Date(Date.now() - 120_000).toISOString();
  await watcher.step();
  assert.match(w.tasks.at(-1)!, /^planner[\s\S]*better-auth/);
  assert.equal(w.linear.comments.at(-1)!.issue, "MOD-3");
  assert.match(w.linear.comments.at(-1)!.body, /^Forge starts this feature/);
});

test("tickets that failed for good are asked about, and the answer gives them new attempts", async () => {
  const w = await watching([issue("MOD-3")], ["MOD-3", plan(["a"])], (call) => (call === 1 ? "bad" : "ok"));
  const watcher = w.open();
  await watcher.step();
  await watcher.step();
  assert.match(w.linear.comments.at(-1)!.body, /Do a: UNIT_FAIL/);
  assert.equal(await watcher.step(), false);
  w.say("Write ok.");
  await watcher.step();
  await watcher.step();
  assert.match(w.agent.requests[1]!.task, /Write ok\./);
  assert.equal(w.linear.moves.at(-1), "MOD-3 Done");
});

test("when the product documents change, Forge goes on with the new versions and says so, without asking", async () => {
  const w = await watching([issue("MOD-3")], ["MOD-3", plan(["a"])]);
  const watcher = w.open();
  await watcher.step();
  w.ends.push({ closed: 0, blocked: 0, stopped: "knowledge_changed", accepted: false, remarks: [] });
  await watcher.step();
  assert.ok(w.linear.comments.some((c) => /documents changed/.test(c.body) && !/reply/i.test(c.body)));
  assert.deepEqual(w.runs.map((r) => r.decision), [undefined, "accept"]);
  assert.equal(w.linear.moves.at(-1), "MOD-3 Done");
});

test("a plan that cannot be made is reported once; what Linear did not take is sent later, once", async () => {
  const w = await watching([issue("MOD-3")], ["MOD-3", plan([]), plan([]), plan([]), plan(["a"])]);
  const watcher = w.open();
  w.linear.issues = [issue("MOD-3")];
  await watcher.step();
  assert.match(w.linear.comments[0]!.body, /could not plan[\s\S]*no tickets/);
  assert.equal(await watcher.step(), false);
  assert.equal(w.tasks.length, 4);

  w.say("Try again");
  await watcher.step();
  assert.match(w.tasks.at(-1)!, /Try again/);
  assert.deepEqual(w.linear.moves, ["MOD-3 In Progress"]);
  w.linear.down = true;
  await assert.rejects(watcher.step(), /Linear is down/);
  await assert.rejects(watcher.step(), /Linear is down/);
  assert.equal(w.runs.length, 1, "nothing goes on without Linear");
  w.linear.down = false;
  await watcher.step();
  assert.equal(w.linear.moves.at(-1), "MOD-3 Done");
  assert.equal(w.linear.comments.filter((c) => /finished/.test(c.body)).length, 1);
});

test("a failure before the plan neither chooses again nor loses the answer", async () => {
  const w = await watching([issue("MOD-3")], ["MOD-3", plan(["a"], ["Which library?"]), plan(["a"])]);
  const watcher = w.open();
  w.broken = 1;
  await assert.rejects(watcher.step(), /no documents/);
  await watcher.step();
  assert.deepEqual(w.tasks.map((t) => t.split("\n")[0]), ["product-manager", "planner"]);
  w.say("better-auth");
  w.broken = 1;
  await assert.rejects(watcher.step(), /no documents/);
  await w.open().step();
  assert.match(w.tasks.at(-1)!, /better-auth/);
  assert.deepEqual(w.linear.moves, ["MOD-3 In Progress"]);
});

test("a link that does not really block is pointed out once, and the issue waits until people remove it", async () => {
  const blockedBy = ["MOD-22", "MOD-23"].map((id) => ({ id, title: "T", description: "", labels: [], status: "Todo", comments: ["The server is ready"] }));
  const doubt = (feature: string, blocker: string, kind = "settled") => ({ feature, blocker, kind, reason: "r", area: "it", title: `Ask ${blocker}`, text: `About ${blocker}, No PIN` });
  const none: Choice = { feature: "MOD-26", reason: "r", links: [doubt("MOD-26", "MOD-22"), doubt("MOD-26", "MOD-23", "decision"), doubt("MOD-26", "MOD-99"), doubt("MOD-5", "MOD-22")] };
  const w = await watching([issue("MOD-26", { blockedBy })], [none, none, "MOD-26", plan(["a"])]);
  const watcher = w.open();
  assert.equal(await watcher.step(), false, "a blocked issue is never started, whatever the agent says");
  assert.match(w.tasks[0]!, /The server is ready/);
  assert.deepEqual(w.linear.comments.map((c) => [c.issue, c.body]), [["MOD-26", "@artem About MOD-22, [removed]"], ["MOD-26", "@artem About MOD-23, [removed]"]]);
  assert.equal(await watcher.step(), false);
  assert.equal(w.tasks.length, 1, "nothing changed, nothing to judge");

  w.linear.issues = [issue("MOD-26", { blockedBy, description: "new" })];
  await w.open().step();
  assert.equal(w.linear.comments.length, 2);
  w.linear.issues = [issue("MOD-26")];
  await watcher.step(); // the older process has its own memory; the link is gone for it as well
  assert.deepEqual(w.linear.moves, ["MOD-26 In Progress"]);
});

test("the polling interval comes from the flag, the variable or the settings", () => {
  assert.equal(pollSeconds(undefined, undefined, 60), 60);
  assert.equal(pollSeconds(undefined, "30", 60), 30);
  assert.equal(pollSeconds("10", "30", 60), 10);
  for (const bad of ["0", "4", "1.5", "fast", ""]) assert.throws(() => pollSeconds(bad, "30", 60), /5 or more/);
});

test("only the customer can answer: an issue of their own, given to the person of the area; closing it continues the work", async () => {
  const ask: Plan = { ...plan(["a"]), questions: [{ text: "Which discount?", blocking: true, to: "customer", area: "it", title: "Discount" }] };
  const w = await watching([issue("MOD-3")], ["MOD-3", ask, plan(["a"])]);
  const watcher = w.open();
  await watcher.step();
  const [q] = w.linear.asked;
  assert.deepEqual({ ...q, id: 0, link: 0 }, { id: 0, link: 0, team: "MOD", title: "Discount", description: "Which discount?", label: "Customer", owner: "artem", blocks: "MOD-3" });
  assert.match(w.linear.comments[0]!.body, /^Forge needs answers[\s\S]*separate issues/, "nobody is tagged twice");
  w.say("just talking");
  assert.equal(await watcher.step(), false, "the issue is still open");
  w.linear.answers = new Map([[q!.id, "Answer: 5 percent"]]);
  await w.open().step();
  assert.match(w.tasks.at(-1)!, /^planner[\s\S]*Answer: 5 percent/);
  assert.deepEqual(w.linear.moves, ["MOD-3 In Progress"]);
});

test("a blocker that needs the customer becomes a question, unless it is one or other work comes first", async () => {
  const by = (id: string, labels: string[] = []) => ({ id, title: "T", description: "", labels, status: "Todo", comments: [] });
  const link = (feature: string, blocker: string, kind: string) => ({ feature, blocker, kind, reason: "r", area: null, title: `Ask ${blocker}`, text: "Text" });
  const w = await watching(
    [issue("MOD-1", { blockedBy: [by("MOD-10")] }), issue("MOD-2", { blockedBy: [by("MOD-11", ["Customer"])] }), issue("MOD-3", { blockedBy: [by("MOD-10"), by("MOD-1")] })],
    [{ feature: null, reason: "r", links: [link("MOD-1", "MOD-10", "customer"), link("MOD-2", "MOD-11", "customer"), link("MOD-3", "MOD-10", "customer"), link("MOD-3", "MOD-1", "work")] }],
  );
  assert.equal(await w.open().step(), false);
  assert.deepEqual(w.linear.asked.map((q) => [q.blocks, q.title, q.owner]), [["MOD-1", "Ask MOD-10", "ivan"]]);
  assert.equal(w.linear.comments.length, 0);
});

test("two Forges on one team: a feature goes to one of them, and people are told and asked once", async () => {
  const by = (id: string) => ({ id, title: "T", description: "", labels: [], status: "Todo", comments: [] });
  const link = (feature: string, blocker: string, kind: string) => ({ feature, blocker, kind, reason: "r", area: null, title: "Ask", text: "Text" });
  const links = [link("MOD-1", "MOD-10", "settled"), link("MOD-2", "MOD-11", "customer")];
  const issues = [issue("MOD-1", { blockedBy: [by("MOD-10")] }), issue("MOD-2", { blockedBy: [by("MOD-11")] }), issue("MOD-3"), issue("MOD-4")];
  const a = await watching(issues, [{ feature: "MOD-3", reason: "r", links }, plan(["a"], ["Which?"])]);
  const b = await watching([], [{ feature: "MOD-3", reason: "r", links }, "MOD-4", plan(["b"], ["What?"])], undefined, a);
  await a.open().step();
  a.linear.issues = issues; // the other one read the list before the status changed
  const second = b.open();
  assert.equal(await second.step(), true);
  assert.equal(b.tasks.length, 1, "somebody else's feature is not planned");
  await second.step();
  assert.doesNotMatch(b.tasks[1]!.split("## Candidates")[1]!.split("## Blocked issues")[0]!, /MOD-3/);
  assert.match(b.tasks[2]!, /^planner[\s\S]*MOD-4/);
  assert.deepEqual(a.linear.moves, ["MOD-3 In Progress", "MOD-4 In Progress"]);
  assert.equal(a.linear.comments.filter((c) => c.issue === "MOD-1").length, 1);
  assert.equal(a.linear.asked.length, 1);
});
