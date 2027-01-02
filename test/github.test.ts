import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execOk } from "../src/exec.ts";
import { cleanUp, deliver, githubRepo, runsOnPullRequest } from "../src/github.ts";

test("a GitHub repository is recognised in every form of its URL", () => {
  for (const url of ["https://github.com/o/r.js.git", "https://github.com/o/r.js", "git@github.com:o/r.js.git", "ssh://git@github.com/o/r.js"]) assert.equal(githubRepo(url), "o/r.js");
  for (const url of ["/mnt/c/code", "https://gitlab.com/o/r.git", "https://github.com.evil.io/o/r"]) assert.equal(githubRepo(url), undefined);
});

/** Clones with an epic branch, a folder that stands for github.com, and a GitHub API the test edits. */
async function github(ids: string[], branch = "dev", workflow?: string) {
  const root = await mkdtemp(join(tmpdir(), "forge-github-"));
  const git = (cwd: string, ...args: string[]) => execOk("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd });
  const remote = join(root, "o", "r.git");
  await execOk("git", ["init", "-q", "--bare", "-b", branch, remote]);
  const fake = join(root, "gitconfig");
  await writeFile(fake, `[url "${root.replaceAll("\\", "/")}/"]\n  insteadOf = https://github.com/\n`);
  for (const id of ids) {
    const clone = join(root, "data", "repos", id);
    await execOk("git", ["clone", "-q", remote, clone]);
    await git(clone, "checkout", "-q", "-B", branch);
    await git(clone, "commit", "-q", "--allow-empty", "-m", "init");
    if (id === "app") await git(clone, "push", "-q", "origin", branch);
    await git(clone, "update-ref", `refs/remotes/origin/${branch}`, branch);
    await git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
    await git(clone, "checkout", "-q", "-b", "epic/x");
    if (workflow) {
      await mkdir(join(clone, ".github", "workflows"), { recursive: true });
      await writeFile(join(clone, ".github", "workflows", "ci.yml"), workflow);
      await git(clone, "add", ".");
    }
    if (id !== "untouched") await git(clone, "commit", "-q", "--allow-empty", "-m", "work");
  }
  const hub = { pulls: [] as any[], runs: [] as any[], behind: 0, merges: [] as any[], auth: new Set<string | undefined>() };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    hub.auth.add(req.headers.authorization);
    const path = req.url!.replace("/repos/o/r", "");
    const answer = (): unknown => {
      if (path.startsWith("/actions/runs")) return { workflow_runs: hub.runs };
      if (path.startsWith("/compare/")) return { behind_by: hub.behind };
      if (path.endsWith("/merge")) {
        hub.merges.push(JSON.parse(text));
        Object.assign(hub.pulls[0], { state: "closed", merged_at: "now", head: { sha: JSON.parse(text).sha } });
        return { merged: true };
      }
      if (path === "") return { default_branch: branch };
      if (req.method === "GET") return hub.pulls;
      const { base, ...rest } = JSON.parse(text);
      hub.pulls.push({ ...rest, base: { ref: base }, number: 1, state: "open", merged_at: null, created_at: new Date().toISOString(), html_url: "https://github.com/o/r/pull/1", head: { sha: "" } });
      return hub.pulls[0];
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(answer()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.GIT_CONFIG_GLOBAL = fake;
  return {
    hub, remote, data: join(root, "data"), git,
    clean: () => cleanUp({
      dataDir: join(root, "data"), epic: "x", tickets: ["t-1"], token: () => "secret",
      repos: ids.map((id) => ({ id, url: id === "app" ? "git@github.com:o/r.git" : `/${id}`, commands: {} })),
    }),
    go: () => deliver({
      dataDir: join(root, "data"), branch: "epic/x", issue: "MOD-60", title: "MOD-60: Finish MOD-34: T", body: "B. Fixes MOD-34.", token: () => "secret",
      repos: ids.map((id) => ({ id, url: id === "app" ? "git@github.com:o/r.git" : `/${id}`, commands: {} })),
    }, `http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    close: () => {
      delete process.env.GIT_CONFIG_GLOBAL;
      server.close();
      server.closeAllConnections();
    },
  };
}

test("a checked epic is merged into dev through a pull request once its workflows are green, and only once", async () => {
  const g = await github(["app"]);
  try {
    g.hub.runs = [{ name: "ci", status: "in_progress", conclusion: null }];
    await assert.rejects(g.go(), /workflows .* not finished/);
    g.hub.runs = [{ name: "ci", status: "completed", conclusion: "success" }];
    g.hub.behind = 1;
    await assert.rejects(g.go(), /dev has changed/);
    assert.equal(g.hub.merges.length, 0);
    g.hub.behind = 0;
    const done = { lines: ["app: https://github.com/o/r/pull/1, merged into `dev`"], merged: true };
    assert.deepEqual(await g.go(), done);
    assert.deepEqual(await g.go(), done, "a restart after the merge");
    assert.equal(g.hub.pulls.length, 1);
    // Linear closes every issue whose number it finds in a title, and after words such as "fixes" in a text.
    assert.deepEqual([g.hub.pulls[0].title, g.hub.pulls[0].body], ["MOD 60: Finish MOD 34: T", "Part of MOD-60.\n\nB. Fixes MOD 34."]);
    const commit = (await execOk("git", ["rev-parse", "epic/x"], { cwd: g.remote })).trim();
    assert.deepEqual(g.hub.merges, [{ sha: commit, merge_method: "merge" }], "exactly the commit that was checked");
    assert.deepEqual([...g.hub.auth], ["Bearer secret"]);
  } finally {
    g.close();
  }
});

test("what a merged epic leaves behind is removed here and on GitHub; what is not in dev yet stays", async () => {
  const g = await github(["app"]);
  const clone = join(g.data, "repos", "app");
  const branches = async (dir: string) => (await execOk("git", ["for-each-ref", "--format=%(refname)"], { cwd: dir })).split("\n").filter((b) => /epic|ticket/.test(b));
  try {
    await g.git(clone, "remote", "set-url", "origin", "https://github.com/o/r.git");
    await g.git(clone, "branch", "epic/other");
    await g.git(clone, "branch", "ticket/t-1");
    await g.git(clone, "worktree", "add", "-q", "--detach", join(g.data, "worktrees", "app", "epic"));
    for (const dir of ["logs", "evidence", "knowledge/x", "knowledge/other"]) await mkdir(join(g.data, dir), { recursive: true });
    for (const f of ["logs/t-1-5.log", "logs/t-10-5.log", "evidence/x-app-1.json"]) await writeFile(join(g.data, f), "");
    await mkdir(join(g.data, "evidence", "x-app-1-pictures"));
    await g.git(clone, "push", "-q", "https://github.com/o/r.git", "epic/x");

    assert.match((await g.clean())!, /app: epic\/x is not in dev/);
    assert.deepEqual(await branches(g.remote), ["refs/heads/epic/x"]);
    assert.equal((await readdir(join(g.data, "evidence"))).length, 2);

    await g.git(clone, "push", "-q", "https://github.com/o/r.git", "epic/x:dev");
    assert.equal(await g.clean(), undefined);
    assert.deepEqual(await branches(g.remote), []);
    assert.deepEqual(await branches(clone), ["refs/heads/epic/other"]);
    assert.deepEqual(await readdir(join(g.data, "worktrees", "app")), []);
    assert.deepEqual([await readdir(join(g.data, "logs")), await readdir(join(g.data, "evidence")), await readdir(join(g.data, "knowledge"))], [["t-10-5.log"], [], ["other"]]);
    assert.equal(await g.clean(), undefined, "a second time finds nothing to do");
  } finally {
    g.close();
  }
});

test("a commit somebody added to the branch on GitHub after the merge is not lost", async () => {
  const g = await github(["app"]);
  const clone = join(g.data, "repos", "app");
  try {
    await g.git(clone, "remote", "set-url", "origin", "https://github.com/o/r.git");
    await g.git(clone, "push", "-q", "origin", "epic/x:dev");
    const added = (await g.git(clone, "commit-tree", "epic/x^{tree}", "-p", "epic/x", "-m", "by a human")).trim();
    await g.git(clone, "push", "-q", "origin", `${added}:refs/heads/epic/x`);
    assert.match((await g.clean())!, /on GitHub has commits that are not in dev/);
    assert.equal((await execOk("git", ["rev-parse", "epic/x"], { cwd: g.remote })).trim(), added);
  } finally {
    g.close();
  }
});

test("red workflows, a repository without dev and a local one leave the merge to a human", async () => {
  const red = await github(["app"]);
  try {
    red.hub.runs = [{ name: "ci", status: "completed", conclusion: "failure" }];
    const r = await red.go();
    assert.equal(r.merged, false);
    assert.match(r.lines[0]!, /not merged, its workflows failed: ci/);
    assert.equal(red.hub.merges.length, 0);
  } finally {
    red.close();
  }
  const main = await github(["app", "local", "untouched"], "main");
  try {
    const r = await main.go();
    assert.equal(r.merged, false);
    assert.equal(r.lines[0], "app: https://github.com/o/r/pull/1 into `main`");
    assert.match(r.lines[1]!, /^local: branch `epic\/x` in /);
    assert.equal(r.lines.length, 2);
    assert.equal(main.hub.merges.length, 0);
  } finally {
    main.close();
  }
});

test("the merge waits for workflows that have yet to start, but not for those a pull request does not start", async () => {
  const waits = await github(["app"], "dev", "on: pull_request\njobs: {}\n");
  try {
    await assert.rejects(waits.go(), /workflows .* not finished/);
  } finally {
    waits.close();
  }
  const images = await github(["app"], "dev", "on:\n  push:\n    branches: [dev]\njobs: {}\n");
  try {
    assert.equal((await images.go()).merged, true);
  } finally {
    images.close();
  }
});

test("whether a workflow runs for a pull request into dev is read from its triggers, and doubt means yes", () => {
  const runs = (on: string) => runsOnPullRequest(`on: ${on}\njobs: {}\n`, "epic/x");
  for (const on of [
    "push", "pull_request", "[workflow_dispatch, pull_request]", "{ pull_request: { branches: [dev] } }", "{ pull_request: { branches: ['d*'] } }", "{ pull_request_target: }",
    "{ push: { branches: ['epic/**'] } }", "{ push: { branches: [epic/x] } }", "{ push: { branches: ['**', '!main'] } }", "{ push: { branches-ignore: [main] } }",
    "{ push: { branches: [dev], tags: ['v*'] }, pull_request: }", "create", "something_new",
  ]) assert.equal(runs(on), true, on);
  for (const on of [
    "workflow_dispatch", "{ schedule: [{ cron: '0 0 * * *' }] }", "{ push: { branches: [dev, main] } }", "{ push: { branches: dev } }", "{ push: { tags: ['v*'] } }",
    "{ push: { branches: [dev] }, pull_request: { branches: [main] }, workflow_dispatch: }",
  ]) assert.equal(runs(on), false, on);
  for (const text of ["", "jobs: {}", "on: [", "just text"]) assert.equal(runsOnPullRequest(text, "epic/x"), true, text);
});
