import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { answer, fakeAdapter, fixture } from "./helpers.ts";

test("a ready ticket is implemented, gated, squash-merged and closed", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const orch = await fx.orchestrator(fakeAdapter((req) => answer(req, "ok\n")));

  const summary = await orch.run();

  assert.deepEqual(summary, { closed: 1, blocked: 0, stopped: "idle" });
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "closed");
  assert.equal(ticket.metadata.tokens, 150);

  assert.equal((await fx.git("show", `${fx.epicBranch}:answer.txt`)).trim(), "ok");
  const commits = (await fx.git("log", "--format=%s", fx.epicBranch)).trim().split("\n");
  assert.deepEqual(commits, [`${fx.ids.a}: Write the answer`, "init"]);
  assert.equal((await fx.git("branch", "--list", "ticket/*")).trim(), "", "ticket branch is removed");

  const [call] = fx.journal.agentCalls(fx.ids.a!);
  assert.equal(call?.outcome, "ok");
  assert.equal(call?.attempt, 1);
  assert.equal(fx.journal.gateResults(fx.ids.a!)[0]?.verdict, "pass");
});

test("a red gate returns the ticket, and the next attempt sees why", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter((req, call) => answer(req, call === 1 ? "wrong\n" : "ok\n"));
  const orch = await fx.orchestrator(agent);

  const summary = await orch.run();

  assert.equal(summary.closed, 1);
  assert.equal(agent.requests.length, 2);
  assert.doesNotMatch(agent.requests[0]!.task, /UNIT_FAIL/);
  assert.match(agent.requests[1]!.task, /UNIT_FAIL/);
  assert.match(agent.requests[1]!.task, /grep -q ok answer\.txt/, "the check log is passed on");
  assert.deepEqual(fx.journal.gateResults(fx.ids.a!).map((g) => [g.verdict, g.reason_code]), [
    ["fail", "UNIT_FAIL"],
    ["pass", null],
  ]);
  assert.deepEqual(fx.journal.agentCalls(fx.ids.a!).map((c) => c.attempt), [1, 2]);
  assert.equal((await fx.git("rev-list", "--count", fx.epicBranch)).trim(), "2", "one squash commit per ticket");
});

test("a ticket that keeps failing is blocked, and the rest of the epic continues", async () => {
  const fx = await fixture([
    { key: "bad", title: "Hopeless" },
    { key: "good", title: "Fine" },
  ]);
  const orch = await fx.orchestrator(
    fakeAdapter((req) => (req.task.includes("Hopeless") ? answer(req, "wrong\n") : answer(req, "ok\n"))),
  );

  const summary = await orch.run();

  assert.deepEqual(summary, { closed: 1, blocked: 1, stopped: "idle" });
  const bad = await fx.tracker.get(fx.ids.bad!);
  assert.equal(bad.status, "blocked");
  assert.equal(bad.metadata.attempts, 3);
  assert.equal(bad.metadata.last_reason, "UNIT_FAIL");
  assert.equal((await fx.tracker.get(fx.ids.good!)).status, "closed");
});

test("a ticket is not taken before the ticket it depends on is closed", async () => {
  const fx = await fixture([
    { key: "second", title: "Second", blockedBy: ["first"] },
    { key: "first", title: "First" },
  ]);
  const agent = fakeAdapter(async (req) => {
    if (req.task.includes("First")) return answer(req, "ok\n");
    await writeFile(join(req.workdir, "second.txt"), "x\n");
  });
  const orch = await fx.orchestrator(agent);

  const summary = await orch.run();

  assert.equal(summary.closed, 2);
  assert.match(agent.requests[0]!.task, /First/);
  assert.match(agent.requests[1]!.task, /Second/);
});

test("a ticket left in progress by a dead orchestrator is picked up after a restart", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  await fx.tracker.setup();
  assert.equal(await fx.tracker.claim(fx.ids.a!), true); // the old process took it and died

  const orch = await fx.orchestrator(fakeAdapter((req) => answer(req, "ok\n")));
  const summary = await orch.run();

  assert.equal(summary.closed, 1);
  assert.equal((await fx.tracker.get(fx.ids.a!)).status, "closed");
});

test("agent crashes do not use up attempts, but three in a row block the ticket", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter(async () => ({ status: "crash" as const }));
  const orch = await fx.orchestrator(agent);

  const summary = await orch.run();

  assert.deepEqual(summary, { closed: 0, blocked: 1, stopped: "idle" });
  assert.equal(agent.requests.length, 3);
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "blocked");
  assert.equal(ticket.metadata.crashes, 3);
  assert.equal(ticket.metadata.last_reason, "AGENT_CRASH");
  assert.equal(ticket.metadata.attempts, undefined);
  assert.deepEqual(fx.journal.agentCalls(fx.ids.a!).map((c) => c.outcome), ["crash", "crash", "crash"]);
});

test("an agent that reports done but changed nothing does not close the ticket", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const orch = await fx.orchestrator(fakeAdapter(async () => {}), { attempts: 1 });

  const summary = await orch.run();

  assert.deepEqual(summary, { closed: 0, blocked: 1, stopped: "idle" });
  assert.equal((await fx.tracker.get(fx.ids.a!)).metadata.last_reason, "CRITERIA_NOT_MET");
});

test("an account limit stops the run and leaves the ticket in the queue", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const limited = await fx.orchestrator(fakeAdapter(async () => ({ status: "limit" as const })));

  assert.deepEqual(await limited.run(), { closed: 0, blocked: 0, stopped: "limit" });
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "open");
  assert.equal(ticket.metadata.attempts, undefined);

  const resumed = await fx.orchestrator(fakeAdapter((req) => answer(req, "ok\n")));
  assert.equal((await resumed.run()).closed, 1);
});
