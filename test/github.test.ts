import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execOk } from "../src/exec.ts";
import { deliver, githubRepo } from "../src/github.ts";

test("a GitHub repository is recognised in every form of its URL", () => {
  for (const url of ["https://github.com/o/r.js.git", "https://github.com/o/r.js", "git@github.com:o/r.js.git", "ssh://git@github.com/o/r.js"]) assert.equal(githubRepo(url), "o/r.js");
  for (const url of ["/mnt/c/code", "https://gitlab.com/o/r.git", "https://github.com.evil.io/o/r"]) assert.equal(githubRepo(url), undefined);
});

test("a finished epic is pushed and gets one pull request, also when asked twice; a local repository keeps its branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "forge-github-"));
  const git = (cwd: string, ...args: string[]) => execOk("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd });
  // What stands for github.com: git is told to look for it in a folder.
  const remote = join(root, "o", "r.git");
  await execOk("git", ["init", "-q", "--bare", "-b", "dev", remote]);
  const fake = join(root, "gitconfig");
  await writeFile(fake, `[url "${root.replaceAll("\\", "/")}/"]\n  insteadOf = https://github.com/\n`);
  for (const id of ["app", "local", "untouched"]) {
    const clone = join(root, "data", "repos", id);
    await execOk("git", ["clone", "-q", remote, clone]);
    await git(clone, "checkout", "-q", "-B", "dev");
    await git(clone, "commit", "-q", "--allow-empty", "-m", "init");
    if (id === "app") await git(clone, "push", "-q", "origin", "dev");
    await git(clone, "update-ref", "refs/remotes/origin/dev", "dev");
    await git(clone, "checkout", "-q", "-b", "epic/x");
    if (id !== "untouched") await git(clone, "commit", "-q", "--allow-empty", "-m", "work");
  }

  const pulls: any[] = [];
  const auth = new Set<string | undefined>();
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    auth.add(req.headers.authorization);
    res.setHeader("content-type", "application/json");
    if (req.url!.startsWith("/repos/o/r/branches")) return void res.end(JSON.stringify([{ name: "main" }, { name: "dev" }]));
    if (req.method === "GET") return void res.end(JSON.stringify(pulls));
    pulls.push({ ...JSON.parse(text), html_url: "https://github.com/o/r/pull/1" });
    res.end(JSON.stringify(pulls[0]));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.GIT_CONFIG_GLOBAL = fake;
  try {
    const go = () => deliver({
      dataDir: join(root, "data"), branch: "epic/x", title: "T", body: "B", token: () => "secret",
      repos: [{ id: "app", url: "git@github.com:o/r.git", commands: {} }, { id: "local", url: "/code", commands: {} }, { id: "untouched", url: "/code2", commands: {} }],
    }, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const lines = await go();
    assert.equal(lines[0], "app: https://github.com/o/r/pull/1");
    assert.match(lines[1]!, /^local: branch `epic\/x` in /);
    assert.equal(lines.length, 2);
    assert.deepEqual({ ...pulls[0], html_url: undefined }, { title: "T", body: "B", head: "epic/x", base: "dev", html_url: undefined });
    assert.match(await execOk("git", ["log", "--format=%s", "epic/x"], { cwd: remote }), /^work\n/);
    assert.deepEqual(await go(), lines);
    assert.equal(pulls.length, 1);
    assert.deepEqual([...auth], ["Bearer secret"]);
  } finally {
    delete process.env.GIT_CONFIG_GLOBAL;
    server.close();
    server.closeAllConnections();
  }
});
