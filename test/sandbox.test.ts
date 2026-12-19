import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { claudeAdapter } from "../src/adapters/claude.ts";
import type { RoleSpec } from "../src/config.ts";
import { exec, execOk } from "../src/exec.ts";
import { ticketGate } from "../src/gate.ts";
import { dockerSandbox } from "../src/sandbox.ts";

const IMAGE = "forge-fake-agent:test";
const LIMITS = { image: IMAGE, memory: "512m", cpus: 1 };
const ROLE: RoleSpec = { id: "executor", goal: "g", model_tier: "standard", tools: ["files", "shell"], instructions: [] };

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "forge-sandbox-"));
}

async function tokenFile(mode = 0o600): Promise<string> {
  const path = join(await tempDir(), "claude.token");
  await writeFile(path, "test-token\n");
  await chmod(path, mode);
  return path;
}

function request(workdir: string, task: string, timeoutMs = 60_000) {
  return { workdir, role: ROLE, task, modelTier: "standard" as const, model: "sonnet", timeoutMs, logPath: join(workdir, "..", `${Date.now()}.log`) };
}

before(async () => {
  await execOk("docker", ["build", "-q", "-t", IMAGE, join(import.meta.dirname, "fake-agent")]);
});

test("the agent runs in a container: sees the worktree and the token, not the host", async () => {
  process.env.ANTHROPIC_API_KEY = "must-not-leak";
  const root = await tempDir();
  const workdir = join(root, "work");
  await execOk("mkdir", [workdir]);
  await writeFile(join(root, "outside.txt"), "host only");

  const sandbox = await dockerSandbox(LIMITS);
  const adapter = await claudeAdapter({ sandbox, tokenFile: await tokenFile() });
  const result = await adapter.run(request(workdir, "do the ticket"));

  assert.equal(result.status, "done");
  assert.match(result.summary, /token=test-token /);
  assert.match(result.summary, /key=none /, "an API key must not reach the agent (FR-17)");
  assert.match(result.summary, /Bash/, "the shell tool is allowed");
  assert.equal(result.model, "fake-model");
  assert.equal(result.usage.tokensOut, 2);
  assert.equal(await readFile(join(workdir, "made-by-agent.txt"), "utf8"), "made in the container\n");

  const probe = await sandbox.run(workdir, ["sh", "-c", `ls ${join(root, "outside.txt")} /var/run/docker.sock`]);
  assert.notEqual(probe.code, 0, "nothing outside the worktree is mounted");
  assert.doesNotMatch(probe.stdout, /outside\.txt|docker\.sock/);
});

test("a timed out agent is reported as failed and its container is removed", async () => {
  const workdir = await tempDir();
  const adapter = await claudeAdapter({ sandbox: await dockerSandbox(LIMITS), tokenFile: await tokenFile() });
  const result = await adapter.run(request(workdir, "HANG", 3_000));

  assert.equal(result.status, "failed");
  assert.equal(result.summary, "timed out");
  const left = await execOk("docker", ["ps", "-aq", "--filter", `ancestor=${IMAGE}`]);
  assert.equal(left.trim(), "");
});

test("a rejected token stops the run like a limit, without using an attempt", async () => {
  const adapter = await claudeAdapter({ sandbox: await dockerSandbox(LIMITS), tokenFile: await tokenFile() });
  const result = await adapter.run(request(await tempDir(), "BADTOKEN"));
  assert.equal(result.status, "limit");
  assert.match(result.summary, /authenticate/);
});

test("a token file readable by others is refused", async () => {
  await assert.rejects(
    async () => claudeAdapter({ sandbox: await dockerSandbox(LIMITS), tokenFile: await tokenFile(0o644) }),
    /600/,
  );
});

test("a missing image is reported before the run starts", async () => {
  await assert.rejects(dockerSandbox({ ...LIMITS, image: "forge-no-such-image:0" }), /forge-no-such-image:0/);
});

test("the ticket gate runs its commands in the sandbox", async () => {
  const workdir = await tempDir();
  const evidence = join(await tempDir(), "gate.log");
  const steps = [{ command: "test", reason: "UNIT_FAIL" }];
  const sandbox = await dockerSandbox(LIMITS);

  const inContainer = await ticketGate(sandbox, workdir, { test: "test -f /.dockerenv" }, steps, evidence, 60_000);
  assert.equal(inContainer.verdict, "pass");
  const red = await ticketGate(sandbox, workdir, { test: "echo broken; exit 1" }, steps, evidence, 60_000);
  assert.equal(red.reasonCode, "UNIT_FAIL");
  assert.match(await readFile(evidence, "utf8"), /broken/);
  assert.equal((await exec("docker", ["ps", "-aq", "--filter", `ancestor=${IMAGE}`])).stdout.trim(), "");
});
