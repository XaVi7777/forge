import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { execOk } from "../src/exec.ts";
import { DIFF_FILE } from "../src/verifier.ts";
import { answer, fakeAdapter, fixture, verdict } from "./helpers.ts";

const finding = (title: string, blocking: boolean) => ({ title, blocking, file: "answer.txt", description: `Because ${title}`, acceptance: ["it is fixed"] });
const found = (...findings: object[]) => ({ resultJson: { summary: "s", findings } });

test("tickets go straight to the merge queue; what the reviewers find is repaired until only small things are left", async () => {
  const fx = await fixture([{ key: "a", title: "Answer", acceptance: "answer.txt says ok" }]);
  const diffs: string[] = [];
  const agent = fakeAdapter(
    async (req, call) => answer(req, `ok ${call}`),
    undefined,
    async (req, call) => {
      diffs.push(await readFile(join(req.workdir, DIFF_FILE), "utf8"));
      if (call > 2) return found(finding("Nicer text", false));
      return req.role.id === "security-reviewer" ? found(finding("Close the hole", true), finding("Old remark", false)) : found();
    },
  );
  const summary = await fx.complete(agent);
  assert.deepEqual(summary, { closed: 2, blocked: 0, stopped: "idle", accepted: true, remarks: ["Nicer text (answer.txt): Because Nicer text"] }, "small remarks alone do not hold the epic");
  assert.equal(agent.reviews.length, 0, "no verifier per ticket");
  assert.deepEqual(agent.epicReviews.map((r) => r.role.id).sort(), ["epic-verifier", "epic-verifier", "security-reviewer", "security-reviewer"]);
  assert.match(agent.epicReviews[0]!.task, /Ticket: Answer[\s\S]*answer\.txt says ok/);
  assert.match(diffs[0]!, /\+ok 1/);
  assert.match(agent.requests[1]!.task, /Close the hole[\s\S]*Because Close the hole[\s\S]*Old remark[\s\S]*it is fixed/);
  assert.deepEqual(fx.journal.gateResults(fx.ids.a!).map((g) => g.gate), [7], "one run of the ticket gate");
  assert.deepEqual(fx.journal.gateResults(fx.ids.epic!).map((g) => `${g.gate} ${g.verdict}`).sort(), ["8 fail", ...Array(5).fill("8 pass")]);

  const again = await fx.complete(agent);
  assert.equal(again.accepted, true);
  assert.deepEqual(again.remarks, summary.remarks, "remarks survive a restart");
  assert.equal(agent.epicReviews.length, 4, "a checked commit is not checked again");
});

test("small things a ticket was accepted with are repaired before the epic is checked, those of a repair do not go round again", async () => {
  const fx = await fixture([{ key: "a", title: "Button" }]);
  await writeFile(join(fx.service, "product.yaml"), `repos:\n  - id: app\n    url: ${fx.code}\n    commands: { test: "true" }\n    design: { mockups: design, start: "npm start", url: "http://localhost:3000", paths: [web] }\n`);
  const agent = fakeAdapter(
    async (req, call) => {
      await mkdir(join(req.workdir, "web"), { recursive: true });
      await writeFile(join(req.workdir, "web", "a.css"), `${call}\n`);
    },
    async (req, call) => verdict(req, "accepted", null, call === 1
      ? [{ file: "web/a.css", note: "The gap is 14 px, not 20", small: true }, { note: "The colour was checked" }]
      : [{ file: "web/a.css", note: "The icon is a little low", small: true }]),
    async () => {
      assert.equal(agent.requests.length, 2, "the epic is checked after the repair");
      return found();
    },
  );
  const summary = await fx.complete(agent);
  assert.deepEqual([summary.accepted, summary.closed, summary.blocked], [true, 2, 0]);
  assert.match(agent.requests[1]!.task, /Button[\s\S]*The gap is 14 px, not 20[\s\S]*web\/a\.css/);
  assert.doesNotMatch(agent.requests[1]!.task, /The colour was checked/);
  assert.equal(summary.remarks.length, 1);
  assert.match(summary.remarks[0]!, /The icon is a little low/);
  assert.deepEqual((await fx.complete(agent)).remarks, summary.remarks, "a restart repeats nothing");
  assert.equal(agent.requests.length, 2);
});

test("when the rounds are used up the findings wait for a human as blocked tickets", async () => {
  const fx = await fixture([{ key: "a", title: "Answer" }]);
  const agent = fakeAdapter(async (req, call) => answer(req, `ok ${call}`), undefined, async (req) =>
    req.role.id === "epic-verifier" ? found(finding("Never right", true)) : found());
  const summary = await fx.complete(agent, { epic_rounds: 2 });
  assert.equal(summary.accepted, false);
  assert.equal(summary.blocked, 1);
  const left = await fx.tracker.list(fx.ids.epic!);
  assert.deepEqual(left.map((t) => [t.title, t.status, t.metadata.last_reason]), [["Never right", "blocked", "CRITERIA_NOT_MET"]]);
  assert.equal(agent.requests.length, 2);
});

test("the rules of the stacks a repository names reach the executor and the reviewers", async () => {
  const fx = await fixture([{ key: "a", title: "Answer" }]);
  const profile = (stacks: string) => writeFile(join(fx.service, "product.yaml"), `repos:\n  - id: app\n    url: ${fx.code}\n    commands: { test: "grep -q ok answer.txt" }\n${stacks}`);
  await profile("    stacks: [cobol]\n");
  await assert.rejects(fx.complete(fakeAdapter(async () => {})), /app names the stack cobol, but Forge has rules only for: web/);
  await profile("    stacks: [web]\n");
  const agent = fakeAdapter(async (req) => answer(req, "ok"), undefined, async () => found());
  assert.equal((await fx.complete(agent)).accepted, true);
  assert.match(agent.requests[0]!.task, /Rules of the platform[\s\S]*from 320 px to 2560 px/);
  const byRole = Object.fromEntries(agent.epicReviews.map((r) => [r.role.id, r.task.includes("Rules of the platform")]));
  assert.deepEqual(byRole, { "epic-verifier": true, "security-reviewer": false }, "only the roles the rules name");
});

test("a serious finding is repaired as often as it takes, without a human", async () => {
  const fx = await fixture([{ key: "a", title: "Answer" }]);
  const agent = fakeAdapter(async (req, call) => answer(req, `ok ${call}`), undefined, async (req, call) =>
    req.role.id !== "epic-verifier" ? found() : call <= 4 ? found(finding("Broken", true)) : found(finding("Nicer text", false)));
  const summary = await fx.complete(agent);
  assert.deepEqual([summary.accepted, summary.closed, summary.blocked], [true, 3, 0]);
  assert.equal(summary.remarks.length, 1, "small ones are left to a follow-up");
});

test("a red check of the whole epic is fixed before the review, and a change of dev is checked again", async () => {
  const fx = await fixture([{ key: "a", title: "Answer" }]);
  const lint = "test ! -f broken.txt";
  await writeFile(join(fx.service, "product.yaml"), `repos:\n  - id: app\n    url: ${fx.code}\n    commands: { test: "grep -q ok answer.txt", lint: "${lint}" }\n`);
  const commit = async () => {
    await execOk("git", ["add", "-A"], { cwd: fx.code });
    await execOk("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "human"], { cwd: fx.code });
  };
  const agent = fakeAdapter(async (req, call) => {
    if (call === 1) {
      // Meanwhile a human breaks `dev`: the ticket itself is fine.
      await writeFile(join(fx.code, "broken.txt"), "");
      await commit();
      return answer(req, "ok");
    }
    await execOk("git", ["rm", "-q", "-f", "broken.txt"], { cwd: req.workdir });
  });
  assert.equal((await fx.complete(agent)).accepted, true);
  assert.match(agent.requests[1]!.task, /Make the checks of the epic branch green: LINT[\s\S]*test ! -f broken\.txt/);
  assert.equal(agent.epicReviews.length, 2, "nothing is reviewed while the checks are red");

  await writeFile(join(fx.code, "other.txt"), "by a human\n");
  await commit();
  assert.equal((await fx.complete(agent)).accepted, true);
  assert.equal(agent.epicReviews.length, 4);
  assert.ok(existsSync(join(agent.epicReviews[3]!.workdir, "other.txt")), "the check sees dev as it is now");
  assert.equal(existsSync(join(agent.epicReviews[3]!.workdir, DIFF_FILE)), false);
});

test("a conflict of the finished epic with dev is resolved by an agent, and nothing with markers is checked or accepted", async () => {
  const fx = await fixture([{ key: "a", title: "Answer" }]);
  const agent = fakeAdapter(async (req, call) => {
    if (call === 1) {
      // Meanwhile somebody else merges their own version into `dev`.
      await writeFile(join(fx.code, "answer.txt"), "ok from dev\n");
      await execOk("git", ["add", "-A"], { cwd: fx.code });
      await execOk("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "other"], { cwd: fx.code });
      return answer(req, "ok from the epic\n");
    }
    if (call === 2) assert.match(await readFile(join(req.workdir, "answer.txt"), "utf8"), /<<<<<<< [\s\S]*ok from the epic[\s\S]*=======[\s\S]*ok from dev[\s\S]*>>>>>>> /);
    // The first answer forgets a marker, though the command of the project does not mind.
    return answer(req, call === 2 ? "<<<<<<< HEAD\nok from the epic\nok from dev\n" : "ok from the epic\nok from dev\n");
  }, undefined, async (req) => {
    assert.equal(await readFile(join(req.workdir, "answer.txt"), "utf8"), "ok from the epic\nok from dev\n");
    return found();
  });
  const summary = await fx.complete(agent);
  assert.deepEqual([summary.accepted, summary.blocked], [true, 0]);
  assert.match(agent.requests[1]!.task, /MERGE_CONFLICT[\s\S]*answer\.txt|answer\.txt[\s\S]*MERGE_CONFLICT/);
  assert.equal(agent.requests.length, 3);
  assert.equal(agent.epicReviews.length, 2);
  await fx.git("merge-base", "--is-ancestor", "origin/dev", fx.epicBranch);
});

test("a ticket that breaks the linter goes back before it reaches the epic branch", async () => {
  const fx = await fixture([{ key: "a", title: "Answer" }]);
  await writeFile(join(fx.service, "product.yaml"), `repos:\n  - id: app\n    url: ${fx.code}\n    commands: { test: "grep -q ok answer.txt", lint: "test ! -f broken.txt" }\n`);
  const agent = fakeAdapter(async (req, call) => {
    await answer(req, "ok");
    if (call === 1) await writeFile(join(req.workdir, "broken.txt"), "");
    else await rm(join(req.workdir, "broken.txt"));
  });
  assert.equal((await fx.complete(agent)).closed, 1);
  assert.deepEqual(fx.journal.gateResults(fx.ids.a!).map((g) => g.reason_code), ["LINT", null]);
});

test("findings about one file stay in one ticket, and a ticket takes several files up to a limit", async () => {
  const fx = await fixture([{ key: "a", title: "Answer" }]);
  const agent = fakeAdapter(async (req, call) => answer(req, `ok ${call}`), undefined, async (req, call) => {
    if (call > 2) return found();
    return req.role.id === "security-reviewer"
      ? found(finding("Guessable link", true), { ...finding("No docs", true), file: "docs.md" })
      : found(finding("Weak token", true));
  });
  assert.equal((await fx.complete(agent, { fix_findings: 2 })).accepted, true);
  const added = (await fx.tracker.all(fx.ids.epic!)).filter((t) => t.id !== fx.ids.a);
  assert.equal(added.length, 2);
  const both = added.find((t) => t.description.includes("File: answer.txt"))!;
  assert.match(both.description, /Weak token[\s\S]*Because Weak token/);
  assert.match(both.description, /Guessable link[\s\S]*Because Guessable link/);
  assert.equal(both.acceptance, "- it is fixed", "the same criterion once");
});

test("the comparison with the mockups is shared out among several reviewers, and their findings come together", async () => {
  const fx = await fixture([{ key: "a", title: "Button" }, { key: "b", title: "Table", blockedBy: ["a"] }, { key: "c", title: "Menu", blockedBy: ["b"] }]);
  await writeFile(join(fx.service, "product.yaml"), `repos:\n  - id: app\n    url: ${fx.code}\n    commands: { test: "grep -q ok answer.txt" }\n    design: { mockups: design, start: "npm start", url: "http://localhost:3000" }\n`);
  const agent = fakeAdapter(async (req, call) => answer(req, `ok ${call}`), undefined, async (req, call) => {
    if (req.role.id !== "design-reviewer") return found();
    const mine = /leave the rest to the others:\n((?:- .*\n?)+)/.exec(req.task)![1]!;
    return call <= 4 ? found({ ...finding(`Wrong ${mine.split("\n")[0]!.slice(2)}`, true), file: `${call}.css` }) : found();
  });
  const summary = await fx.complete(agent, { design_reviewers: 2 });
  assert.deepEqual([summary.accepted, summary.closed], [true, 4], "two findings, one ticket");
  assert.equal(agent.epicReviews.filter((r) => r.role.id === "design-reviewer").length, 4);
  const fix = agent.requests.at(-1)!.task;
  assert.match(fix, /Fix 2 findings/);
  assert.match(fix, /Wrong (Button|Table|Menu)[\s\S]*Wrong (Button|Table|Menu)/);
});

test("the product is compared with the mockups after the other reviews, and tickets cannot change the mockups", async () => {
  const fx = await fixture([{ key: "a", title: "Button" }]);
  await writeFile(join(fx.service, "product.yaml"), `repos:\n  - id: app\n    url: ${fx.code}\n    commands: { test: "grep -q ok answer.txt" }\n    design: { mockups: design, start: "npm start", url: "http://localhost:3000" }\n`);
  const agent = fakeAdapter(
    async (req, call) => {
      await answer(req, `ok ${call}`);
      if (call === 1) await mkdir(join(req.workdir, "design")), await writeFile(join(req.workdir, "design", "kit.html"), "mine");
      if (call === 2) await rm(join(req.workdir, "design"), { recursive: true });
    },
    undefined,
    async (req, call) => {
      if (req.role.id !== "design-reviewer") return found();
      await writeFile(join(req.workdir, ".forge-pictures", "button.png"), "picture");
      const answer = call === 3 ? found(finding("Wrong colour", true)) : found();
      return { resultJson: { ...answer.resultJson, mockup_faults: [call === 3 ? "Seen first" : "The label overlaps"] } };
    },
  );
  const summary = await fx.complete(agent);
  assert.equal(summary.accepted, true);
  assert.deepEqual(summary.mockup_faults, ["The label overlaps"], "of the last check, and no ticket for it");
  assert.equal(summary.closed, 2);
  assert.match(agent.requests[1]!.task, /must not change them[\s\S]*design\/kit\.html/);
  assert.equal(agent.epicReviews[2]!.role.id, "design-reviewer", "alone, when the readers are done");
  assert.match(agent.epicReviews[2]!.task, /`design`[\s\S]*`npm start` serves it on http:\/\/localhost:3000/);
  assert.match(agent.requests[2]!.task, /Wrong colour/);
  assert.equal((await readdir(join(fx.dataDir, "evidence"))).filter((f) => f.endsWith("-pictures")).length, 2);
});
