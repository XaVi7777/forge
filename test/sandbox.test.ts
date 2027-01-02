import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { after, before, test as nodeTest } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { claudeAdapter } from "../src/adapters/claude.ts";
import type { AccountHandle } from "../src/adapter.ts";
import type { RoleSpec } from "../src/config.ts";
import { exec, execOk } from "../src/exec.ts";
import { ticketGate } from "../src/gate.ts";
import { containersThatFit, dockerSandbox } from "../src/sandbox.ts";

// Switched off only where no Linux containers exist: the Windows runners of CI.
const NO_DOCKER = process.env.FORGE_TEST_DOCKER === "off";
const test = NO_DOCKER ? nodeTest.skip : nodeTest;

const IMAGE = "forge-fake-agent:test";
const ALLOWED = "registry.npmjs.org";
const LIMITS = { image: IMAGE, memory: "512m", cpus: 1, network: { proxy_image: "node:24-alpine", allow: [ALLOWED] } };
const OTHER_ALLOW = "forge-test.invalid";
const ROLE: RoleSpec = { id: "executor", goal: "g", model_tier: "standard", tools: ["files", "shell"], instructions: [] };

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "forge-sandbox-"));
}

/** An account whose token is `<id>-token`. */
const account = (id = "test"): AccountHandle => ({ id, token: () => `${id}-token` });

async function request(workdir: string, task: string, timeoutMs = 60_000) {
  return { workdir, role: ROLE, task, modelTier: "standard" as const, model: "sonnet", account: account(), timeoutMs, logPath: join(workdir, "..", `${Date.now()}.log`) };
}

/** Names of the proxy containers that serve exactly this allowlist. */
async function proxies(allow: string): Promise<string[]> {
  const out = await execOk("docker", ["ps", "-a", "--filter", `label=forge.allow=${allow}`, "--format", "{{.Names}}"]);
  return out.split("\n").filter(Boolean);
}

/** Runs a script with node in the sandbox and returns what it printed. */
async function inSandbox(sandbox: Awaited<ReturnType<typeof dockerSandbox>>, script: string, flags: string[] = []): Promise<string> {
  const r = await sandbox.run(await tempDir(), ["node", ...flags, "-e", script], { timeoutMs: 60_000 });
  return r.stdout.trim() + r.stderr.trim();
}

/** Sends a raw request line to the proxy from the sandbox and prints the status line of the answer. */
const viaProxy = (requestLine: string) => `
  const p = new URL(process.env.HTTPS_PROXY);
  const s = require("net").connect(p.port, p.hostname, () => s.write("${requestLine} HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n"));
  s.once("data", (d) => { console.log(String(d).split("\\r\\n")[0]); s.destroy(); });
  s.on("error", (e) => console.log(e.code));`;

before(async () => {
  if (NO_DOCKER) return;
  await execOk("docker", ["build", "-q", "-t", IMAGE, join(import.meta.dirname, "fake-agent")]);
});

after(async () => {
  if (NO_DOCKER) return;
  for (const name of [...(await proxies(ALLOWED)), ...(await proxies(OTHER_ALLOW))]) {
    await exec("docker", ["rm", "--force", name]);
    await exec("docker", ["network", "rm", name]);
  }
});

test("the agent runs in a container: sees the worktree and the token, not the host", async () => {
  process.env.ANTHROPIC_API_KEY = "must-not-leak";
  const root = await tempDir();
  const workdir = join(root, "work");
  await execOk("mkdir", [workdir]);
  await writeFile(join(root, "outside.txt"), "host only");

  const sandbox = await dockerSandbox(LIMITS);
  const adapter = claudeAdapter({ sandbox });
  const result = await adapter.run(await request(workdir, "do the ticket"));

  assert.equal(result.status, "done");
  assert.match(result.summary, /token=test-token /);
  assert.match(result.summary, /key=none /, "an API key must not reach the agent (FR-17)");
  assert.match(result.summary, /background=1 /, "the agent does not wait for a server it left running");
  assert.match(result.summary, /Bash/, "the shell tool is allowed");
  assert.equal(result.model, "fake-model");
  assert.equal(result.usage.tokensOut, 2);
  assert.equal(await readFile(join(workdir, "made-by-agent.txt"), "utf8"), "made in the container\n");

  const probe = await sandbox.run(workdir, ["sh", "-c", `ls ${join(root, "outside.txt")} /var/run/docker.sock`]);
  assert.notEqual(probe.code, 0, "nothing outside the worktree is mounted");
  assert.doesNotMatch(probe.stdout, /outside\.txt|docker\.sock/);
});

test("the measuring of a mockup against the product names every difference, and nothing else", () => {
  const { differences } = createRequire(import.meta.url)("../docker/agent/compare.cjs");
  const text = (over: object = {}, box: object = {}) => ({
    text: "Save", at: { x: 10, y: 5, width: 40, height: 18 }, style: { "font-size": "14px", "font-family": '"Golos Text", sans-serif' },
    box: { id: 1, at: { x: 0, y: 0, width: 60, height: 28 }, style: { "background-color": "rgb(1, 2, 3)", ...box } }, ...over,
  });
  const element = (...texts: object[]) => ({ size: { x: 0, y: 0, width: 60, height: 28 }, box: { opacity: "1" }, texts, shapes: [] as object[] });
  assert.deepEqual(differences(element(text()), element(text({ style: { "font-size": "14px", "font-family": "Golos Text, Arial" } }))), [], "another fallback font is no difference");
  assert.deepEqual(differences(element(text()), element(text({ at: { x: 12, y: 5.2, width: 40, height: 18 } }, { "background-color": "red" }), text({ text: "Extra" }))), [
    "«Save» x: 12 px, mockup 10 px", "the box around «Save» background-color: red, mockup rgb(1, 2, 3)", "«Extra» is only in the product",
  ]);
  assert.deepEqual(differences(element(text()), element()), ["«Save» is only in the mockup"]);
  const track = (radius: string) => ({ ...element(), shapes: [{ at: { x: 0, y: 9, width: 60, height: 10 }, style: { "border-top-left-radius": radius } }] });
  assert.deepEqual(differences(track("5px"), track("6px")), ["box 1 without a text (at 0, 9) border-top-left-radius: 6px, mockup 5px"]);
  assert.deepEqual(differences(track("5px"), element()), ["0 boxes and pictures without a text, mockup 1"]);
});

test("a screen that a mockup draws shrunk to fit its page is measured at full size and as wide as the window", (t) => {
  const { fullSize } = createRequire(import.meta.url)("../docker/agent/compare.cjs");
  t.after(() => Reflect.deleteProperty(globalThis, "getComputedStyle"));
  Object.assign(globalThis, { getComputedStyle: (e: { zoom: string }) => e });
  const node = (zoom: string, parentElement: object | null) => {
    const set: string[] = [];
    return { zoom, parentElement, set, style: { setProperty: (...a: string[]) => set.push(a.join(" ")) } };
  };
  const page = node("1", null);
  const frame = node("0.27", page);
  const button = node("1", frame);
  fullSize(button, 390);
  assert.deepEqual([page.set, frame.set, button.set], [[], ["zoom 1 important", "width 390px important"], []]);
  const plain = node("1", page);
  fullSize(plain, 390);
  assert.deepEqual([page.set, plain.set], [[], []], "a mockup at full size stays as it is");
});

test("the gap above an element is measured too, wherever the page keeps the block above it", (t) => {
  const { gapAbove, differences } = createRequire(import.meta.url)("../docker/agent/compare.cjs");
  t.after(() => Reflect.deleteProperty(globalThis, "getComputedStyle"));
  Object.assign(globalThis, { getComputedStyle: (e: { position?: string }) => ({ position: e.position ?? "static" }) });
  interface Node { parentElement: Node | null; previousElementSibling: Node | null; position?: string }
  const node = (top: number, bottom: number, children: Node[] = [], position?: string): Node => {
    const e = { parentElement: null, previousElementSibling: null, position, checkVisibility: () => bottom > top, getBoundingClientRect: () => ({ top, bottom, height: bottom - top }) };
    children.forEach((c, i) => Object.assign(c, { parentElement: e, previousElementSibling: children[i - 1] ?? null }));
    return e;
  };
  // The mockup: the card in a grid of its own. The product: beside the head, after an element that takes no place.
  const card = node(120, 300);
  node(0, 300, [node(0, 100), node(120, 300, [card])]);
  const own = node(114, 300);
  node(0, 300, [node(0, 100), node(100, 100), own]);
  assert.deepEqual([gapAbove(card), gapAbove(own)], [20, 14]);
  const inRow = node(50, 80);
  node(0, 80, [node(0, 40), node(50, 80, [node(50, 80), inRow])]);
  assert.equal(gapAbove(inRow), 10, "what stands beside it is not above it");
  const dialog = node(200, 300, [], "fixed");
  node(0, 300, [node(0, 100), dialog]);
  assert.equal(gapAbove(dialog), undefined, "a dialog floats");
  const side = (above?: number) => ({ size: { width: 1, height: 1 }, box: {}, texts: [], shapes: [], above });
  assert.deepEqual(differences(side(20), side(14)), ["the gap above the element: 14 px, mockup 20 px"]);
  assert.deepEqual(differences(side(20), side()), []);
});

test("what the product does not show comes first, in one line, so that a cut or filtered output still has it", () => {
  const { report } = createRequire(import.meta.url)("../docker/agent/compare.cjs");
  const found = new Map([
    ["the element width: 10 px, mockup 12 px", ["390 light", "390 dark"]], ["«Extra» is only in the product", ["390 light", "390 dark"]],
    ["«My orders» is only in the mockup", ["390 light", "390 dark"]], ["«shield» is only in the mockup", ["390 light"]],
  ]);
  assert.deepEqual(report(found, 2), [
    "MISSING, the mockup shows it and the product does not: «My orders», «shield» [390 light]",
    "EXTRA, the product shows it and the mockup does not: «Extra»",
    "the element width: 10 px, mockup 12 px  [everywhere]",
  ]);
  const many = new Map(Array.from({ length: 70 }, (_, i) => [`line ${i}`, ["390 light"]]));
  assert.equal(report(many, 2).at(-1), "... and 10 more");
});

test("no process of the container shows the task in its command line, so an agent that kills processes by name does not hit itself", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const task = "start next, it's $HOME `id`";
  const result = await adapter.run({ ...(await request(await tempDir(), task)), role: { ...ROLE, done: "it is done" } });
  assert.equal(result.summary, `task=${task} seen=0 bytes=${task.length}`);
});

test("a command that ends processes by a search does not end the agent", async () => {
  const sandbox = await dockerSandbox(LIMITS);
  // What the agent image puts in place of pkill; the image itself is too large for a test.
  const workdir = await tempDir();
  await copyFile(join(import.meta.dirname, "..", "docker", "agent", "pkill"), join(workdir, "pkill"));
  const probe = await sandbox.run(workdir, ["sh", "-c", "pkill() { sh ./pkill \"$@\"; }; pkill -P 0; sleep 1; echo alive"]);
  assert.match(probe.stdout, /alive/);
  assert.match(probe.stderr, /kill <pid>/, "it is told what to do instead");
});

test("a task may be longer than an argument of a process, such as that of a reviewer of a large epic", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const task = "x".repeat(300_000);
  const result = await adapter.run({ ...(await request(await tempDir(), task)), role: { ...ROLE, done: "it is done" } });
  assert.match(result.summary, /bytes=300000$/);
});

test("an agent that only argues with the judge of its goal is ended, and its last words are the report", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const result = await adapter.run(await request(await tempDir(), "CUT_SHORT"));
  assert.deepEqual([result.status, result.summary], ["done", "cap=2"]);
});

test("an agent is ended when the judge of its goal has sent it back as often as its role allows, and its last words are the report", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const result = await adapter.run({ ...(await request(await tempDir(), "t")), role: { ...ROLE, done: "JUDGED", rounds: 3 } });
  assert.deepEqual([result.status, result.summary, result.usage.tokensOut], ["done", "answer 3", 6]);
});

test("a role without a writing tool gets the worktree read-only", async () => {
  const workdir = await tempDir();
  await writeFile(join(workdir, "code.txt"), "the diff");
  const sandbox = await dockerSandbox(LIMITS);
  const adapter = claudeAdapter({ sandbox });
  const result = await adapter.run({ ...(await request(workdir, "judge the ticket")), role: { ...ROLE, id: "verifier", tools: ["read"] } });

  assert.equal(result.status, "done", "the agent itself still runs");
  await assert.rejects(readFile(join(workdir, "made-by-agent.txt")), "the agent could not write into the worktree");

  const probe = await sandbox.run(workdir, ["sh", "-c", "cat code.txt && echo changed > code.txt"], { readOnly: true });
  assert.match(probe.stdout, /the diff/);
  assert.notEqual(probe.code, 0);
  assert.equal(await readFile(join(workdir, "code.txt"), "utf8"), "the diff");
});

test("the product documents of a role are mounted read-only outside the worktree", async () => {
  const workdir = await tempDir();
  const knowledge = await tempDir();
  await writeFile(join(knowledge, "index.md"), "the index");
  const sandbox = await dockerSandbox(LIMITS);
  const probe = await sandbox.run(workdir, ["sh", "-c", "cat /knowledge/index.md && echo changed > /knowledge/index.md"], { knowledge });
  assert.match(probe.stdout, /the index/);
  assert.notEqual(probe.code, 0);
  assert.equal(await readFile(join(knowledge, "index.md"), "utf8"), "the index");
  assert.equal((await sandbox.run(workdir, ["ls", "/work"])).stdout, "");
  assert.notEqual((await sandbox.run(workdir, ["ls", "/knowledge"])).code, 0, "only a command that is given them sees them");

  const result = await claudeAdapter({ sandbox }).run({ ...(await request(workdir, "do the ticket")), knowledge });
  assert.match(result.summary, /--add-dir \/knowledge /);
});

test("packages downloaded once serve every container, and only Forge can change them", async () => {
  const sandbox = await dockerSandbox(LIMITS, { dataDir: await tempDir() });
  const sh = async (script: string, opts = {}) => {
    const r = await sandbox.run(await tempDir(), ["sh", "-c", script], { timeoutMs: 60_000, ...opts });
    return (r.stdout + r.stderr).trim();
  };
  assert.equal(await sh("echo good > /packages/one && cat /packages/one", { packages: true }), "good");
  assert.match(await sh("cat /packages/one; echo bad > /packages/one; rm -f /packages/one"), /^good\n.*[Rr]ead-only/);
  assert.equal(await sh("cat /packages/one"), "good");
});

test("pnpm in the agent image starts from the downloaded packages and keeps new ones to itself", async () => {
  const sandbox = await dockerSandbox(LIMITS, { dataDir: await tempDir() });
  // The image itself is too large for a test: its script, with another command in the place of pnpm.
  const script = (await readFile(join(import.meta.dirname, "..", "docker", "agent", "pnpm"), "utf8")).replace("exec /usr/local/bin/pnpm", "exec sh ./real");
  const pnpm = async (real: string, args: string, opts = {}) => {
    const workdir = await tempDir();
    await writeFile(join(workdir, "pnpm"), script);
    await writeFile(join(workdir, "real"), real);
    const r = await sandbox.run(workdir, ["sh", "-c", `export npm_config_store_dir=/home/agent/store; sh ./pnpm ${args}`], { timeoutMs: 60_000, ...opts });
    return (r.stdout + r.stderr).trim();
  };
  assert.equal(await pnpm("echo \"$npm_config_store_dir\"", "install"), "/home/agent/store", "nothing is downloaded yet");
  await pnpm('mkdir -p "$npm_config_store_dir/v1" && echo one > "$npm_config_store_dir/v1/a"', "fetch", { packages: true });
  assert.equal(await pnpm('cd "$npm_config_store_dir/v1" && cat a && echo two > b && cat b', "--silent install"), "one\ntwo");
  assert.equal(await pnpm('ls "$npm_config_store_dir/v1"', "install"), "a", "what one container added, no other gets");
  assert.match(await pnpm('ls "$npm_config_store_dir"', "test"), /No such file/, "a command that installs nothing does not wait for the links");
});

test("a timed out agent is reported as failed and its container is removed", async () => {
  const workdir = await tempDir();
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const result = await adapter.run(await request(workdir, "HANG", 3_000));

  assert.equal(result.status, "failed");
  assert.equal(result.summary, "timed out");
  assert.equal(result.timedOut, true);
  const left = await execOk("docker", ["ps", "-aq", "--filter", `ancestor=${IMAGE}`]);
  assert.equal(left.trim(), "");
});

test("each call gets the token of its own account and no other", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const [first, second] = [account("first"), account("second")];
  const workdir = await tempDir();
  const viaFirst = await adapter.run({ ...(await request(workdir, "one")), account: first });
  const viaSecond = await adapter.run({ ...(await request(workdir, "two")), account: second });

  assert.match(viaFirst.summary, /token=first-token /);
  assert.doesNotMatch(viaFirst.summary, /second-token/);
  assert.match(viaSecond.summary, /token=second-token /);
  assert.doesNotMatch(viaSecond.summary, /first-token|args=.*second-token/, "nor is the token in the arguments");
});

test("a rejected token is told apart from a limit: it needs a human", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const result = await adapter.run(await request(await tempDir(), "BADTOKEN"));
  assert.equal(result.status, "limit", "no attempt of the ticket is spent");
  assert.deepEqual(result.limit, { reason: "rejected" });
  assert.match(result.summary, /authenticate/);
});

test("an exhausted limit carries the reset time when the provider reports one", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const withReset = await adapter.run(await request(await tempDir(), "LIMIT_WITH_RESET"));
  assert.equal(withReset.status, "limit");
  assert.deepEqual(withReset.limit, { reason: "exhausted", resetsAt: "2100-01-01T00:00:00.000Z" });

  const withoutReset = await adapter.run(await request(await tempDir(), "LIMIT_NO_RESET"));
  assert.equal(withoutReset.status, "limit");
  assert.deepEqual(withoutReset.limit, { reason: "exhausted", resetsAt: undefined });
});

test("an ordinary provider error is a failure, not a limit", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const result = await adapter.run(await request(await tempDir(), "BROKEN"));
  assert.equal(result.status, "failed");
  assert.equal(result.limit, undefined);
});

test("an unusable token needs a human, and the agent does not start", async () => {
  const adapter = claudeAdapter({ sandbox: await dockerSandbox(LIMITS) });
  const workdir = await tempDir();
  const broken = { id: "a", token: () => { throw new Error("must have permissions 600"); } };
  const result = await adapter.run({ ...(await request(workdir, "do the ticket")), account: broken });
  assert.equal(result.status, "limit");
  assert.deepEqual(result.limit, { reason: "rejected" });
  assert.match(result.summary, /600/);
  await assert.rejects(readFile(join(workdir, "made-by-agent.txt")));
});

test("no more containers at once than the memory of Docker holds at their full limit, and never none", async () => {
  const gib = 1024 ** 3;
  assert.equal(await containersThatFit("4g", async () => 11.7 * gib), 2);
  assert.equal(await containersThatFit("4g", async () => 32 * gib), 8);
  assert.equal(await containersThatFit("512m", async () => 2 * gib), 4);
  assert.equal(await containersThatFit("4g", async () => 3 * gib), 1);
  // Without an answer the setting stays in force.
  assert.equal(await containersThatFit("4g", async () => NaN), Infinity);
  // The real Docker of this machine.
  const real = await containersThatFit("1m");
  assert.ok(real > 100 && Number.isFinite(real), String(real));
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

test("an allowed host is reachable from the sandbox through the proxy", async () => {
  const sandbox = await dockerSandbox(LIMITS);
  const fetched = await inSandbox(sandbox, `fetch("https://${ALLOWED}/-/ping").then((r) => console.log("status", r.status))`, ["--use-env-proxy"]);
  assert.equal(fetched, "status 200");
  assert.match(await inSandbox(sandbox, viaProxy(`CONNECT ${ALLOWED}:443`)), / 200 /);
  const vars = await inSandbox(sandbox, `const e = process.env; console.log(e.HTTPS_PROXY === e.https_proxy && e.HTTP_PROXY === e.http_proxy && e.HTTPS_PROXY === e.HTTP_PROXY, e.NO_PROXY, e.no_proxy)`);
  assert.equal(vars, "true localhost,127.0.0.1 localhost,127.0.0.1");
});

test("the proxy refuses everything that is not on the allowlist", async () => {
  const sandbox = await dockerSandbox(LIMITS);
  for (const requestLine of [
    "CONNECT example.com:443",
    "CONNECT 1.1.1.1:443",
    `CONNECT ${ALLOWED}:22`,
    "GET http://example.com/",
    "GET /",
  ]) {
    assert.match(await inSandbox(sandbox, viaProxy(requestLine)), / 403 /, requestLine);
  }
  const fetched = await inSandbox(sandbox, `fetch("https://example.com/").then((r) => console.log("status", r.status), () => console.log("refused"))`, ["--use-env-proxy"]);
  assert.equal(fetched, "refused");
});

test("the sandbox has no way out besides the proxy", async () => {
  const sandbox = await dockerSandbox(LIMITS);
  const direct = await inSandbox(sandbox, `
    const s = require("net").connect(443, "1.1.1.1", () => { console.log("CONNECTED"); s.destroy(); });
    s.setTimeout(5000, () => { console.log("timeout"); s.destroy(); });
    s.on("error", (e) => console.log(e.code));`);
  assert.match(direct, /^(ENETUNREACH|EHOSTUNREACH|timeout)$/);
  const dns = await inSandbox(sandbox, `require("dns").lookup("example.com", (e, a) => console.log(e ? "no dns" : a))`);
  assert.equal(dns, "no dns");
});

test("the proxy does not listen outside the sandbox network", async () => {
  await (await dockerSandbox(LIMITS)).run(await tempDir(), ["true"]);
  const [proxy] = await proxies(ALLOWED);
  const ip = (await execOk("docker", ["inspect", "--format", "{{.NetworkSettings.Networks.bridge.IPAddress}}", proxy!])).trim();
  assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/);
  const ports = (await execOk("docker", ["port", proxy!])).trim();
  assert.equal(ports, "", "no port is published on the host");
  const outside = await exec("docker", ["run", "--rm", "node:24-alpine", "node", "-e", `
    const s = require("net").connect(3128, "${ip}", () => { console.log("CONNECTED"); s.destroy(); });
    s.on("error", (e) => console.log(e.code));`]);
  assert.equal(outside.stdout.trim(), "ECONNREFUSED");
});

test("one proxy is shared, recreated when it is gone, and nothing else is left behind", async () => {
  const first = await dockerSandbox(LIMITS);
  const second = await dockerSandbox(LIMITS);
  const workdir = await tempDir();
  const parallel = await Promise.all([first, second, first].map((s) => s.run(workdir, ["true"])));
  assert.deepEqual(parallel.map((r) => r.code), [0, 0, 0]);
  const [proxy, ...extra] = await proxies(ALLOWED);
  assert.ok(proxy);
  assert.deepEqual(extra, []);

  // As after a restart of Docker or the machine: the proxy is stopped, then gone.
  await execOk("docker", ["stop", "-t", "0", proxy]);
  assert.match(await inSandbox(first, viaProxy(`CONNECT ${ALLOWED}:443`)), / 200 /);
  await execOk("docker", ["rm", "--force", proxy]);
  await execOk("docker", ["network", "rm", proxy]);
  assert.match(await inSandbox(second, viaProxy(`CONNECT ${ALLOWED}:443`)), / 200 /);

  assert.deepEqual(await proxies(ALLOWED), [proxy]);
  const attached = await execOk("docker", ["network", "inspect", "--format", "{{range .Containers}}{{.Name}} {{end}}", proxy]);
  assert.equal(attached.trim(), proxy, "only the proxy stays on the sandbox network");
});

test("an idle proxy of another allowlist is removed", async () => {
  const other = await dockerSandbox({ ...LIMITS, network: { ...LIMITS.network, allow: [OTHER_ALLOW] } });
  await other.run(await tempDir(), ["true"]);
  const [stale] = await proxies(OTHER_ALLOW);
  assert.ok(stale);

  await dockerSandbox(LIMITS);
  assert.deepEqual(await proxies(OTHER_ALLOW), []);
  assert.notEqual((await exec("docker", ["network", "inspect", stale])).code, 0, "its network is removed too");
});

test("containers left by a dead orchestrator of the data folder are removed on start; the proxy and other data folders are untouched", async () => {
  const [mine, theirs] = [await tempDir(), await tempDir()];
  const containers = async (dataDir: string) =>
    (await execOk("docker", ["ps", "-q", "--filter", `label=forge.data=${dataDir}`])).split("\n").filter(Boolean);
  const started = async (dataDir: string) => {
    for (let i = 0; i < 100 && (await containers(dataDir)).length === 0; i++) await sleep(100);
    return containers(dataDir);
  };

  // The agents of two orchestrators, each on its own data folder; then the first orchestrator dies.
  const dead = await dockerSandbox(LIMITS, { dataDir: mine });
  const neighbour = await dockerSandbox(LIMITS, { dataDir: theirs });
  const workdir = await tempDir();
  const leftover = dead.run(workdir, ["sleep", "600"], { timeoutMs: 120_000 });
  const foreign = neighbour.run(await tempDir(), ["sleep", "600"], { timeoutMs: 120_000 });
  try {
    assert.equal((await started(mine)).length, 1);
    const [other] = await started(theirs);
    assert.ok(other);
    const [proxy] = await proxies(ALLOWED);
    assert.ok(proxy);

    const fresh = await dockerSandbox(LIMITS, { dataDir: mine });

    assert.deepEqual(await containers(mine), [], "nothing of the dead orchestrator keeps writing to its worktrees");
    assert.deepEqual(await containers(theirs), [other]);
    assert.deepEqual(await proxies(ALLOWED), [proxy]);
    assert.equal((await execOk("docker", ["inspect", "--format", "{{.State.Status}}", proxy])).trim(), "running");
    assert.equal((await fresh.run(workdir, ["true"])).code, 0, "the new orchestrator works in the same worktree");
  } finally {
    await dockerSandbox(LIMITS, { dataDir: theirs });
    await dockerSandbox(LIMITS, { dataDir: mine });
    await Promise.all([leftover, foreign]);
  }
  assert.deepEqual(await containers(theirs), []);
});
