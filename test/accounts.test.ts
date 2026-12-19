import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openAccountPool, pooled, readToken } from "../src/accounts.ts";
import type { AccountHandle, AgentRequest, AgentResult, ProviderAdapter } from "../src/adapter.ts";

const START = new Date("2026-12-19T10:00:00Z");
const MINUTE = 60_000;

/** A pool folder with one token file per id, and a clock the test moves. */
async function fixture(ids: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "forge-accounts-"));
  for (const id of ids) {
    await writeFile(join(dir, `${id}.token`), `secret-of-${id}\n`);
    await chmod(join(dir, `${id}.token`), 0o600);
  }
  let time = START.getTime();
  const open = () => openAccountPool({ dir, limitPauseMinutes: 60, now: () => new Date(time) });
  return { dir, open, at: (minutes: number) => new Date(START.getTime() + minutes * MINUTE), advance: (minutes: number) => (time += minutes * MINUTE) };
}

function result(status: AgentResult["status"], limit?: AgentResult["limit"]): AgentResult {
  return { status, limit, summary: "", model: "m", usage: { durationS: 1 }, logPath: "" };
}
const exhausted = (resetsAt?: Date) => result("limit", { reason: "exhausted", resetsAt: resetsAt?.toISOString() });
const rejected = () => result("limit", { reason: "rejected" });

/** Acquires and insists on an account. */
function account(pool: ReturnType<typeof openAccountPool>): AccountHandle {
  const got = pool.acquire();
  assert.equal(got.status, "ok");
  return (got as { account: AccountHandle }).account;
}

test("accounts are the token files of the folder and take calls in turn", async () => {
  const { dir, open } = await fixture(["a", "b"]);
  await writeFile(join(dir, "notes.txt"), "not an account");
  const pool = open();

  assert.deepEqual(pool.accounts(), [{ id: "a" }, { id: "b" }]);
  const first = account(pool);
  assert.deepEqual(first, { id: "a", tokenFile: join(dir, "a.token") });
  assert.deepEqual([account(pool).id, account(pool).id, account(pool).id], ["b", "a", "b"]);
  assert.equal(readToken(first), "secret-of-a");
});

test("results other than a limit change nothing", async () => {
  const { open } = await fixture(["a"]);
  const pool = open();
  for (const status of ["done", "failed", "crash"] as const) pool.report(account(pool), result(status));
  assert.deepEqual(pool.accounts(), [{ id: "a" }]);
});

test("a limit takes the account out of rotation until its reset time", async () => {
  const { open, at, advance } = await fixture(["a", "b"]);
  const pool = open();
  pool.report(account(pool), exhausted(at(120)));

  assert.deepEqual(pool.accounts(), [{ id: "a", pausedUntil: at(120).toISOString() }, { id: "b" }]);
  assert.deepEqual([account(pool).id, account(pool).id], ["b", "b"]);
  advance(120);
  assert.deepEqual([account(pool).id, account(pool).id], ["a", "b"]);
});

test("when every account is exhausted the pool is paused until the earliest reset, then resumes", async () => {
  const { open, at, advance } = await fixture(["a", "b"]);
  const pool = open();
  pool.report(account(pool), exhausted(at(300)));
  pool.report(account(pool), exhausted(at(90)));

  assert.deepEqual(pool.acquire(), { status: "paused", until: at(90) });
  advance(89);
  assert.deepEqual(pool.acquire(), { status: "paused", until: at(90) });
  advance(1);
  assert.equal(account(pool).id, "b");
  assert.equal(account(pool).id, "b", "a is still waiting for its own window");
});

test("a limit without a usable reset time pauses for the default from settings", async () => {
  const { open, at } = await fixture(["a", "b", "c"]);
  const pool = open();
  pool.report(account(pool), exhausted());
  pool.report(account(pool), exhausted(at(-5)));
  pool.report(account(pool), result("limit"));

  assert.deepEqual(pool.accounts().map((a) => a.pausedUntil), [at(60), at(60), at(60)].map((d) => d.toISOString()));
});

test("an account whose token is rejected is excluded and reported", async () => {
  const { open, at, advance } = await fixture(["a", "b"]);
  const pool = open();
  pool.report(account(pool), rejected());

  assert.deepEqual(pool.accounts(), [{ id: "a", rejectedAt: at(0).toISOString() }, { id: "b" }]);
  advance(10_000);
  assert.deepEqual([account(pool).id, account(pool).id], ["b", "b"]);

  pool.report(account(pool), exhausted(at(10_030)));
  assert.deepEqual(pool.acquire(), { status: "paused", until: at(10_030) }, "the rejected account is not waited for");
  advance(30);
  pool.report(account(pool), rejected());
  assert.deepEqual(pool.acquire(), { status: "rejected", accounts: ["a", "b"] });
});

test("a rejected account returns once its token file is replaced", async () => {
  const { dir, open, at } = await fixture(["a"]);
  const pool = open();
  pool.report(account(pool), rejected());
  assert.equal(pool.acquire().status, "rejected");

  await writeFile(join(dir, "a.token"), "new-secret\n");
  await utimes(join(dir, "a.token"), at(5), at(5));
  assert.equal(account(pool).id, "a");
  assert.equal(account(open()).id, "a");
});

test("pauses and rejections survive a restart and no token is stored with them", async () => {
  const { dir, open, at, advance } = await fixture(["a", "b", "c"]);
  const before = open();
  before.report(account(before), exhausted(at(120)));
  before.report(account(before), rejected());

  const restarted = open();
  assert.deepEqual(restarted.accounts(), before.accounts());
  assert.deepEqual(restarted.accounts().map((a) => Object.keys(a).join()), ["id,pausedUntil", "id,rejectedAt", "id"]);
  assert.equal(account(restarted).id, "c");
  restarted.report(account(restarted), exhausted(at(45)));
  assert.deepEqual(open().acquire(), { status: "paused", until: at(45) });
  advance(120);
  assert.deepEqual([account(open()).id], ["a"]);

  assert.doesNotMatch(await readFile(join(dir, "state.json"), "utf8"), /secret/);
});

test("a token file readable by others is refused, and so is a folder without accounts", async () => {
  const { dir, open } = await fixture(["a", "b"]);
  await chmod(join(dir, "b.token"), 0o640);
  assert.throws(open, /b\.token must have permissions 600/);
  assert.throws(() => readToken({ id: "b", tokenFile: join(dir, "b.token") }), /600/);

  const empty = await fixture([]);
  assert.throws(empty.open, /No accounts/);
  assert.throws(() => openAccountPool({ dir: join(empty.dir, "missing"), limitPauseMinutes: 60 }), /No accounts/);
});

test("a pooled adapter assigns accounts, reports limits and makes no call when none can serve", async () => {
  const { open, at } = await fixture(["a", "b"]);
  const pool = open();
  const calls: string[] = [];
  const outcomes = [result("done"), exhausted(at(30)), rejected()];
  const inner: ProviderAdapter = {
    async run(req) {
      calls.push(req.account!.id);
      return outcomes.shift()!;
    },
  };
  const request: AgentRequest = {
    workdir: "", role: { id: "executor", goal: "", model_tier: "standard", tools: [], instructions: [] },
    task: "", modelTier: "standard", model: "m", timeoutMs: 1, logPath: "log",
  };
  const adapter = pooled(inner, pool);

  assert.equal((await adapter.run(request)).status, "done");
  assert.equal((await adapter.run(request)).status, "limit");
  assert.deepEqual(calls, ["a", "b"]);
  assert.deepEqual((await adapter.run(request)).limit, { reason: "rejected" });
  assert.deepEqual(calls, ["a", "b", "a"]);

  const refused = await adapter.run(request);
  assert.equal(refused.status, "limit");
  assert.deepEqual(refused.limit, { reason: "exhausted", resetsAt: at(30).toISOString() });
  assert.match(refused.summary, /paused until/);
  assert.equal(calls.length, 3, "the provider was not called");
});
