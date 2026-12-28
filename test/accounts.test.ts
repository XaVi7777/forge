import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openAccountPool } from "../src/accounts.ts";
import type { AccountHandle, AgentResult } from "../src/adapter.ts";
import { openKeys } from "../src/env.ts";

const START = new Date("2026-12-19T10:00:00Z");
const MINUTE = 60_000;

/** A data folder with one account key per id, and a clock the test moves. */
async function fixture(ids: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "forge-accounts-"));
  await writeFile(join(dir, ".env"), "OTHER_KEY=x\nACCOUNT_TOKEN_unused=\n" + ids.map((id) => `ACCOUNT_TOKEN_${id}=secret-of-${id}\n`).join(""), { mode: 0o600 });
  let time = START.getTime();
  const open = () => openAccountPool({ dir: join(dir, "accounts"), keys: openKeys(dir, {}), limitPauseMinutes: 60, now: () => new Date(time) });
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

test("accounts are the account keys of the data folder and take calls in turn", async () => {
  const { open } = await fixture(["a", "b"]);
  const pool = open();

  assert.deepEqual(pool.accounts(), [{ id: "a" }, { id: "b" }]);
  const first = account(pool);
  assert.deepEqual([account(pool).id, account(pool).id, account(pool).id], ["b", "a", "b"]);
  assert.equal(first.token(), "secret-of-a");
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

test("a rejected account returns once its token is replaced", async () => {
  const { dir, open } = await fixture(["a"]);
  const pool = open();
  pool.report(account(pool), rejected());
  await writeFile(join(dir, ".env"), "# another line changed\nACCOUNT_TOKEN_a=secret-of-a\n", { mode: 0o600 });
  assert.equal(pool.acquire().status, "rejected");

  await writeFile(join(dir, ".env"), "ACCOUNT_TOKEN_a=new-secret\n", { mode: 0o600 });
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

  assert.doesNotMatch(await readFile(join(dir, "accounts", "state.json"), "utf8"), /secret/);
});

test("a data folder without accounts is refused, and the message says what to add", async () => {
  const { open } = await fixture([]);
  assert.throws(open, /No accounts: add a line ACCOUNT_TOKEN_<id>=<token> to .*\.env/);
});

// Windows has no permission bits to check.
test("a key file readable by others is refused", { skip: process.platform === "win32" }, async () => {
  const { dir, open } = await fixture(["a"]);
  const first = account(open());
  await chmod(join(dir, ".env"), 0o640);
  assert.throws(open, /\.env must have permissions 600/);
  assert.throws(() => first.token(), /600/);
});
