import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { execOk } from "../src/exec.ts";
import { answer, fakeAdapter, fixture, verdict } from "./helpers.ts";

test("a ready ticket is implemented, gated, squash-merged and closed", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const orch = await fx.orchestrator(fakeAdapter((req) => answer(req, "ok\n")));

  const summary = await orch.run();

  assert.deepEqual(summary, { closed: 1, blocked: 0, stopped: "idle" });
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "closed");
  assert.equal(ticket.metadata.tokens, 300, "the executor call and the verifier call");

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
  assert.deepEqual(fx.journal.gateResults(fx.ids.a!).map((g) => [g.gate, g.verdict, g.reason_code]), [
    [5, "fail", "UNIT_FAIL"],
    [5, "pass", null],
    [6, "pass", null],
    [7, "pass", null],
  ]);
  assert.deepEqual(fx.journal.agentCalls(fx.ids.a!).map((c) => [c.role, c.attempt]), [
    ["executor", 1],
    ["executor", 2],
    ["verifier", 2],
  ]);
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

test("a ticket out of attempts starts again with another approach on the strong model before a human is asked", async () => {
  const fx = await fixture([{ key: "a", title: "Hard" }]);
  const agent = fakeAdapter((req, call) => answer(req, call <= 2 ? "wrong\n" : "ok\n"));
  const orch = await fx.orchestrator(agent, { attempts: 2, restarts: 1 });
  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });
  assert.deepEqual(agent.requests.map((r) => r.modelTier), ["standard", "standard", "strong"]);
  assert.doesNotMatch(agent.requests[1]!.task, /another approach/);
  assert.match(agent.requests[2]!.task, /UNIT_FAIL[\s\S]*choose another approach/);

  const never = await fixture([{ key: "a", title: "Hopeless" }]);
  const stubborn = fakeAdapter((req) => answer(req, "wrong\n"));
  assert.equal((await (await never.orchestrator(stubborn, { attempts: 1, restarts: 2 })).run()).blocked, 1);
  assert.equal(stubborn.requests.length, 3, "and it ends");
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

test("a ticket with a green gate is reviewed by a verifier with a clean context, then merged and closed", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer", acceptance: "Given answer.txt Then it says ok" }]);
  let statusInReview = "";
  const agent = fakeAdapter(
    async (req) => {
      await answer(req, "ok\n");
      return { summary: "EXECUTOR-CHATTER" };
    },
    async () => {
      statusInReview = (await fx.tracker.get(fx.ids.a!)).status;
    },
  );
  const orch = await fx.orchestrator(agent);

  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.equal(statusInReview, "in_review");
  assert.equal(agent.reviews.length, 1);
  const review = agent.reviews[0]!;
  assert.equal(review.modelTier, "strong");
  assert.deepEqual(review.role.tools, ["read"]);
  assert.match(review.task, new RegExp(`Ticket ${fx.ids.a}: Write the answer`));
  assert.match(review.task, /Given answer\.txt Then it says ok/);
  assert.match(agent.diffs[0]!, /\+\+\+ b\/answer\.txt\n@@.*\n\+ok/, "the diff against the epic branch");
  assert.doesNotMatch(review.task, /EXECUTOR-CHATTER/, "nothing from the executor's conversation");

  assert.equal((await fx.git("show", `${fx.epicBranch}:answer.txt`)).trim(), "ok");
  assert.deepEqual(fx.journal.agentCalls(fx.ids.a!).map((c) => [c.role, c.outcome, c.attempt]), [
    ["executor", "ok", 1],
    ["verifier", "ok", 1],
  ]);
  assert.deepEqual(fx.journal.gateResults(fx.ids.a!).map((g) => [g.gate, g.verdict]), [
    [5, "pass"],
    [6, "pass"],
    [7, "pass"],
  ]);
});

test("a ticket that changes the user interface is compared with the mockups at once, others wait for the check of the epic", async () => {
  const fx = await fixture([{ key: "a", title: "Button" }, { key: "b", title: "Server", blockedBy: ["a"] }]);
  await writeFile(join(fx.service, "product.yaml"), `repos:\n  - id: app\n    url: ${fx.code}\n    commands: { test: "true" }\n    design: { mockups: design, start: "npm start", url: "http://localhost:3000", paths: [web] }\n`);
  const agent = fakeAdapter(async (req) => {
    const folder = join(req.workdir, /: Button/.test(req.task) ? "web" : "api");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "file.txt"), "ok\n");
  });
  const orch = await fx.orchestrator(agent, {}, {}, {}, {}, undefined, false);

  assert.deepEqual(await orch.run(), { closed: 2, blocked: 0, stopped: "idle" });

  assert.deepEqual(agent.reviews.map((r) => r.role.id), ["look-verifier"]);
  assert.match(agent.reviews[0]!.task, /: Button[\s\S]*folder `design`[\s\S]*`npm start`[\s\S]*http:\/\/localhost:3000/);
  assert.match(agent.requests[0]!.task, /decide whether your work is taken[\s\S]*- `true`/, "the executor knows the commands of the gate");
});

test("a rejected ticket is returned unmerged, and the next attempt sees the reason code and the findings", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter(
    (req) => answer(req, "ok\n"),
    async (req, call) =>
      call === 1
        ? verdict(req, "rejected", "TEST_WEAKENED", [{ file: "answer.txt", note: "FINDING-NO-NEWLINE-CHECK" }, { note: "x".repeat(9000) }])
        : undefined,
  );
  const orch = await fx.orchestrator(agent);

  assert.equal(await orch.step(), "returned");
  const returned = await fx.tracker.get(fx.ids.a!);
  assert.equal(returned.status, "returned");
  assert.equal(returned.metadata.attempts, 1);
  assert.equal(returned.metadata.last_reason, "TEST_WEAKENED");
  assert.equal((await fx.git("rev-list", "--count", fx.epicBranch)).trim(), "1", "nothing is merged");

  assert.equal(await orch.step(), "queued");
  assert.equal(await orch.step(), "closed");
  assert.match(agent.requests[1]!.task, /TEST_WEAKENED/);
  assert.match(agent.requests[1]!.task, /FINDING-NO-NEWLINE-CHECK/);
  const gates = fx.journal.gateResults(fx.ids.a!).filter((g) => g.gate === 6);
  assert.deepEqual(gates.map((g) => [g.verdict, g.reason_code]), [
    ["fail", "TEST_WEAKENED"],
    ["pass", null],
  ]);
  assert.match(await readFile(gates[0]!.evidence_path!, "utf8"), /FINDING-NO-NEWLINE-CHECK/);
});

test("a ticket the verifier keeps rejecting uses up its attempts and is blocked", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter(
    (req) => answer(req, "ok\n"),
    async (req) => verdict(req, "rejected", "CRITERIA_NOT_MET", [{ note: "no" }]),
  );
  const orch = await fx.orchestrator(agent);

  assert.deepEqual(await orch.run(), { closed: 0, blocked: 1, stopped: "idle" });

  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "blocked");
  assert.equal(ticket.metadata.attempts, 3);
  assert.equal(ticket.metadata.last_reason, "CRITERIA_NOT_MET");
  assert.equal(agent.requests.length, 3);
  assert.equal((await fx.git("rev-list", "--count", fx.epicBranch)).trim(), "1");
});

test("a verifier that crashes or returns no valid verdict never accepts; the review is repeated, then the ticket is blocked", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter(
    (req) => answer(req, "ok\n"),
    async (req, call) =>
      call === 1 ? { status: "crash" as const, resultJson: undefined }
      : call === 2 ? { resultJson: "LGTM, accepted" }
      : verdict(req, "rejected", "NOT_A_REASON_CODE"),
  );
  const orch = await fx.orchestrator(agent);

  assert.deepEqual(await orch.run(), { closed: 0, blocked: 1, stopped: "idle" });

  assert.equal(agent.requests.length, 1, "the executor is not asked to redo work nobody judged");
  assert.equal(agent.reviews.length, 3);
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "blocked");
  assert.equal(ticket.metadata.crashes, 3);
  assert.equal(ticket.metadata.last_reason, "AGENT_CRASH");
  assert.equal(ticket.metadata.attempts, undefined);
  assert.equal((await fx.git("rev-list", "--count", fx.epicBranch)).trim(), "1", "nothing is merged");
  const calls = fx.journal.agentCalls(fx.ids.a!).filter((c) => c.role === "verifier");
  assert.deepEqual(calls.map((c) => [c.outcome, c.reason_code]), [
    ["crash", "AGENT_CRASH"],
    ["fail", "AGENT_CRASH"],
    ["fail", "AGENT_CRASH"],
  ]);
  const gates = fx.journal.gateResults(fx.ids.a!).filter((g) => g.gate === 6);
  assert.deepEqual(gates.map((g) => [g.verdict, g.reason_code]), Array(3).fill(["fail", "AGENT_CRASH"]));
});

test("a verdict for another ticket or an acceptance with a reason code is not an acceptance", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter(
    (req) => answer(req, "ok\n"),
    async (_req, call) => ({
      resultJson:
        call === 1
          ? { ticket: "other-1", verdict: "accepted", reason_code: null, findings: [] }
          : { ticket: fx.ids.a, verdict: "accepted", reason_code: "CRITERIA_NOT_MET", findings: [] },
    }),
  );
  const orch = await fx.orchestrator(agent, { crashes: 2 });

  assert.deepEqual(await orch.run(), { closed: 0, blocked: 1, stopped: "idle" });
  assert.equal((await fx.git("rev-list", "--count", fx.epicBranch)).trim(), "1", "nothing is merged");
});

test("a ticket left in review by a dead orchestrator is verified after a restart, not merged blindly or redone", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const pool = await fx.accounts(["a"]);
  // The first process dies in the middle of the review: the verifier leaves leftovers in the working
  // folder and hits the limit of the only account, and the process is killed while it waits for the reset.
  const first = fakeAdapter(
    (req) => answer(req, "ok\n"),
    async (req) => {
      await writeFile(join(req.workdir, "leftover.txt"), "x\n");
      return { status: "limit" as const, resultJson: undefined };
    },
  );
  const killed = await fx.orchestrator(first, {}, {}, { pool: pool.open(), sleepUntil: () => Promise.reject(new Error("killed")) });
  await assert.rejects(killed.run(), /killed/);
  const waiting = await fx.tracker.get(fx.ids.a!);
  assert.equal(waiting.status, "in_review");
  assert.equal(waiting.metadata.attempts, undefined);
  assert.equal((await fx.git("rev-list", "--count", fx.epicBranch)).trim(), "1", "nothing is merged");

  // The new process finds the account still paused, waits for its reset and continues by itself (FR-16).
  const second = fakeAdapter(async () => assert.fail("the executor must not run again"));
  const restarted = await fx.orchestrator(second, {}, {}, { pool: pool.open(), sleepUntil: pool.sleepUntil });
  assert.deepEqual(await restarted.run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.equal(pool.slept.length, 1, "the pause of the account survived the restart");
  assert.equal(second.reviews.length, 1);
  assert.equal(existsSync(join(second.reviews[0]!.workdir, "leftover.txt")), false, "the verifier sees the committed state");
  assert.match(second.diffs[0]!, /\+ok/);
  assert.equal((await fx.tracker.get(fx.ids.a!)).status, "closed");
  assert.equal((await fx.git("show", `${fx.epicBranch}:answer.txt`)).trim(), "ok");
  assert.deepEqual(fx.journal.agentCalls(fx.ids.a!).map((c) => [c.role, c.outcome]), [
    ["executor", "ok"],
    ["verifier", "limit"],
    ["verifier", "ok"],
  ]);
});

test("whatever the verifier does to the working folder or the ticket branch does not reach the epic branch", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter(
    (req) => answer(req, "ok\n"),
    async (req) => {
      await writeFile(join(req.workdir, "answer.txt"), "ok, edited by the verifier\n");
      await writeFile(join(req.workdir, "committed.txt"), "x\n");
      await execOk("git", ["add", "committed.txt"], { cwd: req.workdir });
      await execOk("git", ["-c", "user.name=v", "-c", "user.email=v@localhost", "commit", "-q", "-m", "sneak"], { cwd: req.workdir });
      await writeFile(join(req.workdir, "untracked.txt"), "x\n");
    },
  );
  const orch = await fx.orchestrator(agent);

  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.equal((await fx.git("show", `${fx.epicBranch}:answer.txt`)).trim(), "ok");
  assert.equal((await fx.git("ls-tree", "-r", "--name-only", fx.epicBranch)).trim(), "README.md\nanswer.txt");
});

test("an attempt ended by its time budget is returned for that reason, whatever the clock of the machine says", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const agent = fakeAdapter(async (req, call) => {
    if (call === 1) return { status: "failed" as const, timedOut: true, usage: { durationS: 1 } };
    await answer(req, "ok\n");
  });

  await (await fx.orchestrator(agent)).run();

  assert.equal(fx.journal.agentCalls(fx.ids.a!)[0]?.reason_code, "BUDGET_EXCEEDED");
});

test("crashes are counted in a row: a call that did not crash resets the counter", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  // crash, crash, a red gate, crash, crash, done: four crashes, never three in a row.
  const agent = fakeAdapter(async (req, call) => {
    if (call === 3) return answer(req, "wrong\n");
    if (call === 6) return answer(req, "ok\n");
    return { status: "crash" as const };
  });
  const orch = await fx.orchestrator(agent);

  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.equal(agent.requests.length, 6);
  const ticket = await fx.tracker.get(fx.ids.a!);
  assert.equal(ticket.status, "closed");
  assert.equal(ticket.metadata.crashes, 0);
  assert.equal(ticket.metadata.attempts, 1, "only the red gate used up an attempt");
});

test("a diff larger than a command-line argument reaches the verifier as a file that is never committed", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const big = "BIG-LINE ".repeat(8).concat("\n").repeat(40_000); // about 3 MB
  let seenByVerifier = "";
  const agent = fakeAdapter(
    async (req) => {
      await answer(req, "ok\n");
      await writeFile(join(req.workdir, "big.txt"), big);
    },
    async (req) => {
      const file = /in the file (\S+) in the current directory/.exec(req.task)![1]!;
      seenByVerifier = await readFile(join(req.workdir, file), "utf8");
    },
  );
  const orch = await fx.orchestrator(agent);

  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.ok(agent.reviews[0]!.task.length < 10_000, "the task itself stays small");
  assert.ok(seenByVerifier.length > big.length, "the whole diff is in the file the task names");
  assert.match(seenByVerifier, /\+\+\+ b\/answer\.txt\n@@.*\n\+ok/);
  assert.equal((await fx.git("ls-tree", "-r", "--name-only", fx.epicBranch)).trim(), "README.md\nanswer.txt\nbig.txt");
});
