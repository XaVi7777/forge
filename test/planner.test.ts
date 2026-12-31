import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openAccountPool } from "../src/accounts.ts";
import type { AgentRequest, AgentResult } from "../src/adapter.ts";
import { loadProfile, loadRole, loadSettings } from "../src/config.ts";
import { openKeys } from "../src/env.ts";
import { openKnowledge } from "../src/knowledge.ts";
import { createPlanner, planText, type Plan } from "../src/planner.ts";
import { answer, fakeAdapter, fixture } from "./helpers.ts";

const FEATURE = { id: "MOD-27", title: "Sign-in", description: "People sign in with a password.", url: "https://linear.app/x/issue/MOD-27", comments: ["Reading all orders takes nine minutes."] };

const ticket = (key: string, over: Partial<Plan["tickets"][number]> = {}): Plan["tickets"][number] => ({
  key, title: `Do ${key}`, repo: "app", area: "backend", depends_on: [], documents: [], description: `Why ${key}`, acceptance: [`${key} works`], ...over,
});
const plan = (tickets: Plan["tickets"], over: Partial<Plan> = {}): Plan => ({ summary: "s", tickets, questions: [], assumptions: [], out_of_scope: [], ...over });

/** A planner whose agent answers with `answers` in turn; `null` is a call without a structured result. */
async function planning(answers: (Plan | Partial<AgentResult> | null)[]) {
  const f = await fixture([]);
  await f.accounts(["a", "b"]);
  const requests: AgentRequest[] = [];
  const seen: string[] = [];
  const knowledge = await openKnowledge({
    sources: [{ id: "adr", roles: ["planner", "executor"], linear: { project: "p" } }],
    dir: join(f.dataDir, "knowledge", FEATURE.id), serviceDir: f.service,
    linear: () => ({ documents: async () => [{ id: "00000003-a", title: "ADR-0003: Errors", content: "One format.", updatedAt: "2026-12-23T00:00:00.000Z" }] }),
  });
  const settings = await loadSettings();
  const planner = createPlanner({
    tracker: f.tracker, journal: f.journal, profile: await loadProfile(f.service), settings, knowledge,
    role: await loadRole("planner"), dataDir: f.dataDir, runId: "plan-run",
    pool: openAccountPool({ dir: join(f.dataDir, "accounts"), keys: openKeys(f.dataDir, {}), limitPauseMinutes: 60 }),
    feature: async (id) => ({ ...FEATURE, id }),
    adapter: {
      async run(req) {
        requests.push(req);
        seen.push(await readFile(join(req.workdir, "app", "README.md"), "utf8"));
        const a = answers[requests.length - 1] ?? null;
        return {
          status: "done", summary: "", model: "fake", usage: { tokensIn: 1, durationS: 1 }, logPath: req.logPath,
          ...(a && "status" in a ? a : { resultJson: a ?? undefined }),
        } as AgentResult;
      },
    },
  });
  return { ...f, planner, requests, seen };
}

test("an approved plan becomes an epic with tickets that a run works through in the order of their dependencies", async () => {
  const p = await planning([plan([ticket("web", { depends_on: ["api"] }), ticket("api", { documents: ["ADR-0003"] })])]);
  await p.planner.draft("MOD-27");

  const [req] = p.requests;
  assert.equal(req!.modelTier, "strong");
  assert.deepEqual(req!.role.tools, ["read"]);
  assert.match(req!.task, /MOD-27: Sign-in[\s\S]*People sign in with a password/);
  assert.match(req!.task, /\/knowledge\/index\.md/);
  assert.equal(p.seen[0], "toy product\n", "the planner sees the code");
  assert.equal(existsSync(req!.workdir), false, "its copy of the code is removed");
  assert.equal(await p.tracker.epicOf("MOD-27"), undefined, "nothing is written to beads before a human approves");

  const epic = await p.planner.approve("MOD-27");
  assert.equal(await p.tracker.epicOf("MOD-27"), epic);
  const tickets = await p.tracker.list(epic);
  const api = tickets.find((t) => t.title === "Do api")!;
  assert.deepEqual([...api.labels].sort(), ["area:backend", "doc:ADR-0003", "repo:app"]);
  assert.match(api.description, /Why api/);
  assert.equal(api.acceptance, "- api works");
  assert.deepEqual(await p.tracker.ready(epic), [api.id], "the dependent ticket waits");
  assert.equal(p.journal.gateResults("MOD-27").at(-1)?.verdict, "pass");

  await assert.rejects(p.planner.approve("MOD-27"), new RegExp(epic), "approved once");
  await assert.rejects(p.planner.draft("MOD-27"), new RegExp(epic));
  assert.equal(p.requests.length, 1);
});

test("a plan with mistakes goes back to the planner with the list of them", async () => {
  const bad = plan([
    ticket("a", { depends_on: ["b"] }), ticket("b", { depends_on: ["a"] }), ticket("c", { depends_on: ["ghost"], repo: "nope" }),
    ticket("c", { documents: ["ADR-9999"], acceptance: [] }),
  ]);
  const p = await planning([bad, null, plan([ticket("a")])]);
  const draft = await p.planner.draft("MOD-27");
  assert.deepEqual(draft.plan.tickets.map((t) => t.key), ["a"]);
  for (const mistake of [/cycle.*a.*b/i, /ghost/, /nope/, /c.*twice/i, /ADR-9999/, /acceptance/]) assert.match(p.requests[1]!.task, mistake);
  assert.equal(p.requests.length, 3);

  const never = await planning([bad, bad, bad, plan([ticket("a")])]);
  await assert.rejects(never.planner.draft("MOD-27"), /ghost/);
  assert.equal(never.requests.length, 3, "limits.attempts");
  await assert.rejects(never.planner.approve("MOD-27"), /no plan/i);
});

test("remarks of a human change the plan; a blocking question must be answered before approval", async () => {
  const question = { text: "Is the PIN in scope?", blocking: true };
  const p = await planning([plan([ticket("pin")], { questions: [question] }), plan([ticket("password")]), plan([ticket("last")])]);
  const first = await p.planner.draft("MOD-27");
  assert.match(planText(first), /Is the PIN in scope\?/);
  await assert.rejects(p.planner.approve("MOD-27"), /question/i);

  await p.planner.draft("MOD-27", "No PIN.");
  assert.match(p.requests[1]!.task, /Do pin[\s\S]*No PIN\./, "the earlier plan and the remarks");
  await p.planner.draft("MOD-27", "Smaller.");
  assert.match(p.requests[2]!.task, /No PIN\.[\s\S]*Smaller\./, "earlier remarks stay in force");
  const epic = await p.planner.approve("MOD-27");
  assert.deepEqual((await p.tracker.list(epic)).map((t) => t.title), ["Do last"]);
});

test("the planner reads what people wrote under the feature", async () => {
  const p = await planning([plan([ticket("a")])]);
  await p.planner.draft("MOD-27");
  assert.match(p.requests[0]!.task, /People sign in with a password[\s\S]*Comments[\s\S]*Reading all orders takes nine minutes/);
});

test("a call that hits the limit of an account goes on with the next one and is not an attempt", async () => {
  const limit = { status: "limit", limit: { reason: "exhausted" } } as const;
  const p = await planning([limit, plan([ticket("a")])]);
  await p.planner.draft("MOD-27");
  assert.notEqual(p.requests[0]!.account.id, p.requests[1]!.account.id);

  const out = await planning([limit, limit]);
  await assert.rejects(out.planner.draft("MOD-27"), /limit.*until/i);
  assert.equal(out.requests.length, 2);
});

test("a planned epic runs", async () => {
  const p = await planning([plan([ticket("a"), ticket("b", { depends_on: ["a"] })])]);
  await p.planner.draft("MOD-27");
  const epic = await p.planner.approve("MOD-27");
  const agent = fakeAdapter(async (req, call) => answer(req, `ok ${call}`));
  const summary = await (await p.orchestrator(agent, {}, {}, {}, {}, epic)).run();
  assert.deepEqual(summary, { closed: 2, blocked: 0, stopped: "idle" });
});
