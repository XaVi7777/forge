import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { exec } from "../src/exec.ts";
import { lockDataDir } from "../src/lock.ts";

const LOCK_MODULE = pathToFileURL(join(import.meta.dirname, "..", "src", "lock.ts")).href; // import() takes no Windows path
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

/** Another process that takes the lock of the data folder and lives until killed. */
async function holder(dataDir: string): Promise<ChildProcess> {
  const script = `const { lockDataDir } = await import(${JSON.stringify(LOCK_MODULE)});
    globalThis.held = lockDataDir(${JSON.stringify(dataDir)}); console.log("locked"); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const died = once(child, "exit").then(([code]) => Promise.reject(new Error(`the lock holder exited with ${code}`)));
  await Promise.race([once(child.stdout!, "data"), died]);
  died.catch(() => {}); // killed later by the test
  return child;
}

test("a data folder has one orchestrator: a second lock is refused until the first is given up", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "forge-lock-"));
  const other = await mkdtemp(join(tmpdir(), "forge-lock-"));

  const release = lockDataDir(dataDir);
  assert.throws(() => lockDataDir(dataDir), /Another orchestrator is already working on the data folder/);
  lockDataDir(other)(); // another data folder is not affected

  release();
  lockDataDir(dataDir)();
});

test("a second orchestrator on the data folder of a live one is refused with a clear error, a dead one is no obstacle", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "forge-lock-"));
  const first = await holder(dataDir);
  try {
    assert.throws(() => lockDataDir(dataDir), /Another orchestrator/);

    const second = await exec(process.execPath, [CLI, "run", "--service", dataDir, "--data", dataDir, "--epic", "x"]);
    assert.equal(second.code, 1);
    assert.match(second.stderr, /Another orchestrator is already working on the data folder/);
    assert.doesNotMatch(second.stderr, /\n\s+at /, "an explanation, not a stack trace");
  } finally {
    first.kill("SIGKILL");
    await once(first, "exit");
  }

  // The lock of the killed process is stale: nothing has to be cleaned up by hand.
  lockDataDir(dataDir)();
});
