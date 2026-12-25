import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentRequest } from "../src/adapter.ts";
import { answer, fakeAdapter, fixture } from "./helpers.ts";

const MINUTE = 60_000;
const exhausted = (resetsAt?: Date) => ({ status: "limit" as const, limit: { reason: "exhausted" as const, resetsAt: resetsAt?.toISOString() } });
const rejected = { status: "limit" as const, limit: { reason: "rejected" as const } };

test("a limit on one account moves the work to the other account, and the run does not stop or wait", async () => {
  const fx = await fixture([
    { key: "x", title: "First" },
    { key: "y", title: "Second" },
  ], "grep -q ok *.txt");
  const pool = await fx.accounts(["a", "b"]);
  // A file of its own for each ticket: with the same change in both, the one taken after the other is merged has nothing to do.
  const work = (req: AgentRequest) => writeFile(join(req.workdir, `${/: (First|Second)$/m.exec(req.task)![1]}.txt`), "ok\n");
  const agent = fakeAdapter(
    async (req) => (req.account.id === "a" ? exhausted() : work(req)),
    async (req) => (req.account.id === "a" ? exhausted() : undefined),
  );
  const opened = pool.open();
  const orch = await fx.orchestrator(agent, { parallel: 2 }, {}, { pool: opened, sleepUntil: pool.sleepUntil });

  assert.deepEqual(await orch.run(), { closed: 2, blocked: 0, stopped: "idle" });

  assert.deepEqual(pool.slept, [], "one account was always free");
  const calls = [...fx.journal.agentCalls(fx.ids.x!), ...fx.journal.agentCalls(fx.ids.y!)];
  assert.deepEqual(calls.filter((c) => c.account_id === "a").map((c) => [c.outcome, c.reason_code]), [["limit", "LIMIT_HIT"]]);
  assert.ok(calls.filter((c) => c.account_id === "b").length >= 4, "both tickets were done and verified on the other account");
  assert.deepEqual([...new Set(calls.map((c) => c.account_id))].sort(), ["a", "b"]);
  assert.deepEqual(calls.filter((c) => c.outcome !== "limit").map((c) => c.outcome), ["ok", "ok", "ok", "ok"]);
  assert.deepEqual([...new Set(calls.map((c) => c.attempt))], [1], "a limit is not an attempt");
  assert.ok(opened.accounts()[0]!.pausedUntil, "the account that hit its limit is out of rotation");
});

test("when every account is paused the run waits for the earliest reset, resumes by itself and spends no attempt", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const pool = await fx.accounts(["a", "b"]);
  const [soon, late] = [new Date(pool.now().getTime() + 30 * MINUTE), new Date(pool.now().getTime() + 300 * MINUTE)];
  const agent = fakeAdapter(async (req, call) => {
    if (call === 1) return exhausted(late);
    if (call === 2) return exhausted(soon);
    await answer(req, "ok\n");
  });
  const orch = await fx.orchestrator(agent, {}, {}, { pool: pool.open(), sleepUntil: pool.sleepUntil });

  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.deepEqual(pool.slept, [soon], "one wait, until the first account is back");
  assert.equal(agent.requests.length, 3, "no call is made while no account can serve");
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "closed");
  assert.equal(ticket.metadata.attempts, undefined);
  assert.deepEqual(fx.journal.agentCalls(fx.ids.a!).map((c) => [c.role, c.outcome, c.attempt]), [
    ["executor", "limit", 1],
    ["executor", "limit", 1],
    ["executor", "ok", 1],
    ["verifier", "ok", 1],
  ]);
});

test("accepted tickets are merged while the accounts are paused", async () => {
  const fx = await fixture([
    { key: "x", title: "First" },
    { key: "y", title: "Second" },
  ]);
  const pool = await fx.accounts(["a"]);
  let atTheWait: string[] = [];
  const sleepUntil = async (at: Date) => {
    atTheWait = [(await fx.tracker.get(fx.ids.x!)).status, (await fx.tracker.get(fx.ids.y!)).status].sort();
    await pool.sleepUntil(at);
  };
  // One ticket at a time: the first is accepted, then the second hits the limit.
  const agent = fakeAdapter(async (req, call) => (call === 2 ? exhausted() : answer(req, `ok ${call}\n`)));
  const orch = await fx.orchestrator(agent, { parallel: 1 }, {}, { pool: pool.open(), sleepUntil });

  assert.deepEqual(await orch.run(), { closed: 2, blocked: 0, stopped: "idle" });
  assert.equal(pool.slept.length, 1);
  assert.deepEqual(atTheWait, ["closed", "open"], "the merge queue was emptied before the wait");
});

test("when the token of every account is rejected the run stops and says so", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const pool = await fx.accounts(["a", "b"]);
  const agent = fakeAdapter(async () => rejected);
  const opened = pool.open();
  const orch = await fx.orchestrator(agent, {}, {}, { pool: opened, sleepUntil: pool.sleepUntil });

  assert.deepEqual(await orch.run(), { closed: 0, blocked: 0, stopped: "accounts_rejected" });

  assert.deepEqual(pool.slept, [], "there is nothing to wait for");
  assert.equal(agent.requests.length, 2, "each account was tried once");
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "open");
  assert.equal(ticket.metadata.attempts, undefined);
  assert.deepEqual(opened.accounts().map((a) => Boolean(a.rejectedAt)), [true, true]);
});
