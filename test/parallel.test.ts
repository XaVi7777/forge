import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import type { AgentRequest } from "../src/adapter.ts";
import { gitWorkspace } from "../src/workspace.ts";
import { answer, fakeAdapter, fixture } from "./helpers.ts";

/** The key of the ticket a request is about: tickets here are titled "Ticket <key>". */
const keyOf = (req: AgentRequest) => /: Ticket (\w+)$/m.exec(req.task)![1]!;

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (await condition()) return;
    await sleep(100);
  }
  assert.fail(`timed out waiting until ${what}`);
}

const keys = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
const tickets = (ks: string[]) => ks.map((key) => ({ key, title: `Ticket ${key}` }));

test("ten independent tickets are worked on at the same time, up to the parallel limit, and each lands as one commit", async () => {
  const fx = await fixture(tickets(keys(10)), "test -f README.md");
  let active = 0;
  let most = 0;
  let started = 0;
  const tracked = async (work: () => Promise<void>) => {
    most = Math.max(most, ++active);
    try {
      await work();
    } finally {
      active--;
    }
  };
  const agent = fakeAdapter(
    (req) =>
      tracked(async () => {
        // The first four executors finish only when all four are at work together.
        if (++started <= 4) await until(() => started >= 4, "four executors run together");
        await writeFile(join(req.workdir, `${keyOf(req)}.txt`), "x\n");
      }),
    () => tracked(() => sleep(50)),
  );
  const orch = await fx.orchestrator(agent, { parallel: 4 });

  assert.deepEqual(await orch.run(), { closed: 10, blocked: 0, stopped: "idle" });

  assert.equal(most, 4, "never more agents than the limit, and the limit is used");
  const subjects = (await fx.git("log", "--format=%s", fx.epicBranch)).trim().split("\n");
  assert.deepEqual(subjects.slice().sort(), [...keys(10).map((k) => `${fx.ids[k]}: Ticket ${k}`), "init"].sort());
  assert.equal((await fx.git("rev-list", "--count", "--merges", fx.epicBranch)).trim(), "0");
  assert.equal(
    (await fx.git("ls-tree", "-r", "--name-only", fx.epicBranch)).trim(),
    ["README.md", ...keys(10).map((k) => `${k}.txt`)].sort().join("\n"),
  );
  assert.equal((await fx.git("branch", "--list", "ticket/*")).trim(), "", "ticket branches are removed");
  for (const k of keys(10)) {
    assert.equal((await fx.tracker.get(fx.ids[k]!)).status, "closed");
    assert.deepEqual(fx.journal.gateResults(fx.ids[k]!).map((g) => [g.gate, g.verdict]), [[5, "pass"], [6, "pass"], [7, "pass"]]);
  }
});

test("two tickets that change the same file: the second is returned with MERGE_CONFLICT and succeeds on the next attempt", async () => {
  const fx = await fixture(tickets(["a", "b"]));
  let started = 0;
  let conflict = "";
  const agent = fakeAdapter(async (req) => {
    // Both first attempts start from the same epic branch.
    if (++started <= 2) await until(() => started >= 2, "both executors run together");
    if (started === 3) conflict = await readFile(join(req.workdir, "answer.txt"), "utf8");
    if (started === 3) return; // leaves the markers
    await answer(req, `ok from ${keyOf(req)}\n`);
  });
  const orch = await fx.orchestrator(agent, { parallel: 2 });

  assert.deepEqual(await orch.run(), { closed: 2, blocked: 0, stopped: "idle" });

  assert.equal(agent.requests.length, 4);
  assert.match(conflict, /<<<<<<<[\s\S]*ok from [ab][\s\S]*=======[\s\S]*ok from [ab][\s\S]*>>>>>>>/, "the earlier work is not lost");
  assert.match(agent.requests[3]!.task, /- answer\.txt/);
  const loser = keyOf(agent.requests[2]!);
  const winner = loser === "a" ? "b" : "a";
  assert.match(agent.requests[2]!.task, /MERGE_CONFLICT/);
  assert.deepEqual(fx.journal.gateResults(fx.ids[winner]!).map((g) => [g.gate, g.verdict, g.reason_code]), [
    [5, "pass", null], [6, "pass", null], [7, "pass", null],
  ]);
  assert.deepEqual(fx.journal.gateResults(fx.ids[loser]!).map((g) => [g.gate, g.verdict, g.reason_code]), [
    [5, "pass", null], [6, "pass", null], [7, "fail", "MERGE_CONFLICT"],
    [5, "pass", null], [6, "pass", null], [7, "pass", null],
  ]);
  assert.equal((await fx.tracker.get(fx.ids[loser]!)).metadata.attempts, 2, "markers left in a file are no result");
  assert.match(agent.diffs[2]!, new RegExp(`-ok from ${winner}\\n\\+ok from ${loser}`), "the second attempt builds on the merged ticket");
  assert.equal((await fx.git("show", `${fx.epicBranch}:answer.txt`)).trim(), `ok from ${loser}`);
  assert.deepEqual((await fx.git("log", "--format=%s", fx.epicBranch)).trim().split("\n"), [
    `${fx.ids[loser]}: Ticket ${loser}`, `${fx.ids[winner]}: Ticket ${winner}`, "init",
  ]);
});

test("a ticket gate that turns red on top of the fresh epic branch returns the ticket, and the epic branch stays green", async () => {
  // Green with either file, red with both: each ticket passes alone, the second one fails once rebased.
  const fx = await fixture(tickets(["a", "b"]), "test ! -f a.txt || test ! -f b.txt");
  let started = 0;
  const agent = fakeAdapter(async (req, call) => {
    if (++started <= 2) await until(() => started >= 2, "both executors run together");
    if (call <= 2) return void (await writeFile(join(req.workdir, `${keyOf(req)}.txt`), "x\n"));
    // The next attempt works on the rebased branch and makes room.
    assert.ok(existsSync(join(req.workdir, "a.txt")) && existsSync(join(req.workdir, "b.txt")));
    await rm(join(req.workdir, `${keyOf(req)}.txt`));
    await writeFile(join(req.workdir, "c.txt"), "x\n");
  });
  const orch = await fx.orchestrator(agent, { parallel: 2 });

  assert.deepEqual(await orch.run(), { closed: 2, blocked: 0, stopped: "idle" });

  assert.equal(agent.requests.length, 3);
  const loser = keyOf(agent.requests[2]!);
  const winner = loser === "a" ? "b" : "a";
  assert.match(agent.requests[2]!.task, /UNIT_FAIL/);
  assert.match(agent.requests[2]!.task, /test ! -f a\.txt/, "the log of the repeat gate is passed on");
  assert.deepEqual(fx.journal.gateResults(fx.ids[loser]!).map((g) => [g.gate, g.verdict, g.reason_code]), [
    [5, "pass", null], [6, "pass", null], [7, "fail", "UNIT_FAIL"],
    [5, "pass", null], [6, "pass", null], [7, "pass", null],
  ]);
  assert.deepEqual(
    (await fx.git("ls-tree", "-r", "--name-only", fx.epicBranch)).trim().split("\n"),
    ["README.md", `${winner}.txt`, "c.txt"].sort(),
  );
  assert.equal((await fx.git("rev-list", "--count", fx.epicBranch)).trim(), "3", "the red state was never merged");
});

test("what was merged while a ticket was in work is not counted as that ticket's change", async () => {
  const fx = await fixture(tickets(["first", "late", "empty"]), "test -f README.md");
  const firstMerged = async () => existsSync(join(fx.dataDir, "repos", "app")) && (await fx.git("rev-list", "--count", fx.epicBranch)).trim() === "2";
  const agent = fakeAdapter(async (req) => {
    const key = keyOf(req);
    if (key !== "first") await until(firstMerged, "the first ticket is merged");
    if (key !== "empty") await writeFile(join(req.workdir, `${key}.txt`), "x\n");
  });
  const orch = await fx.orchestrator(agent, { parallel: 3, attempts: 1 });

  assert.deepEqual(await orch.run(), { closed: 2, blocked: 1, stopped: "idle" });

  const empty = await fx.tracker.get(fx.ids.empty!);
  assert.equal(empty.status, "blocked", "an executor that changed nothing is not saved by the epic branch moving");
  assert.equal(empty.metadata.last_reason, "CRITERIA_NOT_MET");
  const late = agent.diffs[agent.reviews.findIndex((r) => keyOf(r) === "late")]!;
  assert.deepEqual(late.match(/^\+\+\+ .*$/gm), ["+++ b/late.txt"], "the verifier sees only the ticket's own change");
  assert.doesNotMatch(late, /first\.txt/);
});

test("a ticket found in the merge queue after a restart is merged, not lost, executed or verified again", async () => {
  const fx = await fixture(tickets(["a"]));
  const first = await fx.orchestrator(fakeAdapter((req) => answer(req, "ok\n")));
  assert.equal(await first.step(), "queued"); // and the process is killed here
  assert.equal((await fx.tracker.get(fx.ids.a!)).status, "merge_queue");
  // Killed in the middle of git commands: their locks are still there.
  await writeFile(join(fx.dataDir, "repos", "app", ".git", "index.lock"), "");
  await writeFile(join(fx.dataDir, "repos", "app", ".git", "worktrees", fx.ids.a!, "index.lock"), "");

  const agent = fakeAdapter(
    async () => assert.fail("the executor must not run again"),
    async () => assert.fail("the verifier must not run again"),
  );
  assert.deepEqual(await (await fx.orchestrator(agent)).run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.equal((await fx.tracker.get(fx.ids.a!)).status, "closed");
  assert.deepEqual((await fx.git("log", "--format=%s", fx.epicBranch)).trim().split("\n"), [`${fx.ids.a}: Ticket a`, "init"]);
  assert.deepEqual(fx.journal.gateResults(fx.ids.a!).map((g) => [g.gate, g.verdict]), [[5, "pass"], [6, "pass"], [7, "pass"]]);
});

test("a ticket that was merged but not closed before a restart is closed, not merged twice", async () => {
  const fx = await fixture(tickets(["a"]));
  const first = await fx.orchestrator(fakeAdapter((req) => answer(req, "ok\n")));
  assert.equal(await first.step(), "queued");
  // The dead process got as far as moving the epic branch.
  const workspace = gitWorkspace(fx.dataDir, fx.epicBranch);
  const repo = { id: "app", url: "", commands: {} };
  assert.equal((await workspace.rebase(repo, fx.ids.a!, `${fx.ids.a}: Ticket a`)).state, "rebased");
  await workspace.merge(repo, fx.ids.a!);

  const agent = fakeAdapter(async () => assert.fail("the executor must not run again"));
  assert.deepEqual(await (await fx.orchestrator(agent)).run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.equal(agent.reviews.length, 0);
  assert.equal((await fx.tracker.get(fx.ids.a!)).status, "closed");
  assert.deepEqual((await fx.git("log", "--format=%s", fx.epicBranch)).trim().split("\n"), [`${fx.ids.a}: Ticket a`, "init"]);
  assert.equal((await fx.git("branch", "--list", "ticket/*")).trim(), "");
  assert.deepEqual(fx.journal.gateResults(fx.ids.a!).map((g) => [g.gate, g.verdict]), [[5, "pass"], [6, "pass"], [7, "pass"]]);
});
