import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execOk } from "../src/exec.ts";
import { fetchPackages } from "../src/packages.ts";
import type { Sandbox } from "../src/sandbox.ts";
import { gitWorkspace } from "../src/workspace.ts";

test("the packages of dev are downloaded once; a failure holds nothing up and is made good the next time", async () => {
  const root = await mkdtemp(join(tmpdir(), "forge-packages-"));
  const code = join(root, "code");
  const git = (...args: string[]) => execOk("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: code });
  const commit = async (lock: string) => {
    await writeFile(join(code, "lock"), lock);
    await git("add", "-A");
    await git("commit", "-q", "-m", lock);
  };
  await mkdir(code);
  await git("init", "-q", "-b", "dev");
  await commit("one");

  const seen: unknown[] = [];
  const folders: string[] = [];
  let code_ = 1;
  const sandbox: Sandbox = {
    async run(workdir, argv, opts) {
      folders.push(workdir);
      seen.push([await readFile(join(workdir, "lock"), "utf8"), argv.at(-1), opts?.packages]);
      return { code: code_, stdout: "", stderr: "no network", timedOut: false };
    },
  };
  const dataDir = join(root, "data");
  const logged: string[] = [];
  const go = (epic: string) => fetchPackages({
    sandbox, workspace: gitWorkspace(dataDir, `epic/${epic}`), dataDir, timeoutMs: 1000, log: (line) => logged.push(line),
    repos: [{ id: "app", url: code, commands: {}, packages: "get them" }, { id: "none", url: "/nowhere", commands: {} }],
  });

  await go("a");
  assert.match(logged.at(-1)!, /app.*no network/);
  code_ = 0;
  await go("a");
  await go("a");
  assert.deepEqual(seen, [["one", "get them", true], ["one", "get them", true]]);

  // What tickets of the epic changed is not checked yet: only `dev` counts.
  await commit("two");
  await go("b");
  assert.deepEqual(seen.slice(2), [["two", "get them", true]]);
  assert.deepEqual(folders.filter((f) => existsSync(f)), [], "the working folder is thrown away");
});
