import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { answer, fakeAdapter, fixture } from "./helpers.ts";

test("concurrent calls to one beads database all succeed and lose no write", async () => {
  const keys = Array.from({ length: 8 }, (_, i) => `t${i}`);
  const fx = await fixture(keys.map((key) => ({ key, title: key })));
  const ids = keys.map((k) => fx.ids[k]!);
  await fx.tracker.setup();

  assert.deepEqual(await Promise.all(ids.map((id) => fx.tracker.claim(id))), ids.map(() => true));
  await Promise.all(ids.flatMap((id) => [
    fx.tracker.setMetadata(id, { attempts: 1 }),
    fx.tracker.heartbeat(id),
    fx.tracker.list(fx.ids.epic!),
  ]));
  await Promise.all(ids.flatMap((id) => [fx.tracker.setMetadata(id, { report: id }), fx.tracker.setStatus(id, "in_review")]));

  const after = await fx.tracker.list(fx.ids.epic!);
  assert.deepEqual(
    after.map((t) => [t.id, t.status, t.metadata.attempts, t.metadata.report]).sort(),
    ids.map((id) => [id, "in_review", 1, id]).sort(),
  );
});

test("the lease of a ticket is refreshed while its executor works", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const heartbeatAt = async () => JSON.parse(await fx.bd("show", fx.ids.a!, "--json"))[0].heartbeat_at as string;
  let atStart = "";
  let later = "";
  const agent = fakeAdapter(async (req) => {
    atStart = await heartbeatAt();
    await sleep(3000);
    later = await heartbeatAt();
    await answer(req, "ok\n");
  });
  const orch = await fx.orchestrator(agent, {}, { heartbeat_seconds: 0.5 });

  assert.equal((await orch.run()).closed, 1);
  assert.ok(Date.parse(later) > Date.parse(atStart), `the heartbeat moved on (${atStart} -> ${later})`);
});

test("a slow tracker does not make the refreshes of a lease pile up", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const { heartbeat } = fx.tracker;
  let active = 0;
  let most = 0;
  let calls = 0;
  fx.tracker.heartbeat = async (id) => {
    calls++;
    most = Math.max(most, ++active);
    await sleep(700);
    return heartbeat(id).finally(() => active--);
  };
  const agent = fakeAdapter(async (req) => {
    await sleep(3000);
    await answer(req, "ok\n");
  });
  const orch = await fx.orchestrator(agent, {}, { heartbeat_seconds: 0.1 });

  assert.equal((await orch.run()).closed, 1);
  assert.ok(calls >= 2, "the lease was refreshed");
  assert.ok(most <= 2, `one refresh at a time, and the check after the agent call beside it at most (${most})`);
});

// Slow by nature: beads fixes the lease at 5 minutes, and only an expired lease proves its holder dead.
test("a ticket left in progress by a dead orchestrator returns to the queue when its lease runs out, not before", async () => {
  const fx = await fixture([
    { key: "held", title: "Held" },
    { key: "free", title: "Free" },
  ]);
  await fx.tracker.setup();
  assert.equal(await fx.tracker.claim(fx.ids.held!), true); // the old process took it and died
  const expires = Date.parse(JSON.parse(await fx.bd("show", fx.ids.held!, "--json"))[0].lease_expires_at);

  const startedAt: Record<string, number> = {};
  const agent = fakeAdapter(async (req) => {
    const title = /: (Held|Free)$/m.exec(req.task)![1]!;
    startedAt[title] = Date.now();
    await answer(req, `ok, says ${title}\n`);
  });
  const orch = await fx.orchestrator(agent, {}, { reclaim_grace_seconds: 1, poll_seconds: 5 });

  assert.deepEqual(await orch.run(), { closed: 2, blocked: 0, stopped: "idle" });

  assert.ok(startedAt.Free! < expires, "the rest of the epic does not wait");
  assert.ok(startedAt.Held! >= expires, "a ticket whose lease is alive is not taken from its holder");
  assert.equal((await fx.tracker.get(fx.ids.held!)).status, "closed");
});
