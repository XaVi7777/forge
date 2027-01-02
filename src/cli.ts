import { mkdir } from "node:fs/promises";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { openAccountPool, type AccountPool } from "./accounts.ts";
import { claudeAdapter } from "./adapters/claude.ts";
import { loadOwners, loadProfile, loadRole, loadSettings, pollSeconds } from "./config.ts";
import { openKeys } from "./env.ts";
import { cleanUp, deliver, gitAuth, githubRepo } from "./github.ts";
import { openJournal, type Journal } from "./journal.ts";
import { openKnowledge, type Knowledge } from "./knowledge.ts";
import { linearClient } from "./linear.ts";
import { lockDataDir } from "./lock.ts";
import { completeEpic, type EpicSummary } from "./epic.ts";
import { createOrchestrator } from "./orchestrator.ts";
import { fetchPackages } from "./packages.ts";
import { createPlanner, planText } from "./planner.ts";
import { containersThatFit, dockerSandbox, type Sandbox } from "./sandbox.ts";
import { beadsTracker } from "./tracker.ts";
import { createWatcher } from "./watch.ts";
import { gitWorkspace } from "./workspace.ts";

const USAGE = `Usage:
  forge watch --service <service repo dir> --data <data dir> [--poll <seconds>]
  forge plan --service <service repo dir> --data <data dir> --feature <Linear issue, such as MOD-27> [--remarks <text> | --approve]
  forge run --service <service repo dir> --data <data dir> --epic <beads epic id> [--knowledge accept|keep]`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    service: { type: "string" }, data: { type: "string" }, epic: { type: "string" }, knowledge: { type: "string" },
    feature: { type: "string" }, remarks: { type: "string" }, approve: { type: "boolean" }, poll: { type: "string" },
  },
});
const decision = values.knowledge as "accept" | "keep" | undefined;
const planning = positionals[0] === "plan";
const watching = positionals[0] === "watch";
const usable = watching || (planning
  ? /^[A-Z][A-Z0-9]*-\d+$/.test(values.feature ?? "") && !(values.remarks && values.approve)
  : positionals[0] === "run" && values.epic && [undefined, "accept", "keep"].includes(decision));
if (!usable || !values.service || !values.data) {
  console.error(USAGE);
  process.exit(2);
}

// Node gives a connection 250 ms per address of a host. From far away Linear and GitHub need more, and most calls failed.
setDefaultAutoSelectFamilyAttemptTimeout(5000);

const serviceDir = resolve(values.service);
const dataDir = resolve(values.data);
await mkdir(dataDir, { recursive: true });
let unlock: () => void;
try {
  unlock = lockDataDir(dataDir);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const settings = await loadSettings();
const profile = await loadProfile(serviceDir);
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
// The keys live in the data folder, which no container can see (design 12.1).
const keys = openKeys(dataDir);
const linear = () => linearClient(keys.get("LINEAR_API_KEY"));

const secrets = () => ["LINEAR_API_KEY", "GITHUB_TOKEN", ...keys.names("ACCOUNT_TOKEN_")].filter((n) => keys.names(n).includes(n)).map((n) => keys.get(n));
// Private repositories on GitHub are read with the token, if there is one.
const gitEnv = [...profile.repos.map((r) => r.url), ...(profile.knowledge ?? []).flatMap((k) => k.repo ?? [])].some(githubRepo) && keys.names("GITHUB_TOKEN").length > 0 ? gitAuth(keys.get("GITHUB_TOKEN")) : {};

if (planning || watching) {
  try {
    await (planning ? plan(values.feature!) : watch());
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  process.exit(0);
}

let pool: AccountPool;
let knowledge: Knowledge | undefined;
try {
  pool = openPool();
  knowledge = await documentsOf(values.epic!, decision);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const journal = openJournal(join(dataDir, "forge.db"));
// Alone on the data folder, so whatever containers carry its label were left by a dead orchestrator.
const sandbox = await dockerSandbox(settings.sandbox, { dataDir });
await fitParallel();
const summary = await runEpic(values.epic!, { pool, journal, sandbox, knowledge });
journal.close();
unlock();
console.log(`Stopped (${summary.stopped}): ${summary.closed} closed, ${summary.blocked} blocked${summary.accepted ? ". The epic branch passed the check of the whole epic" : ""}`);
for (const r of summary.remarks) console.log(`Noticed, not fixed: ${r}`);
if (summary.stopped === "knowledge_changed") {
  console.log("The product documents changed (see above). Run again with --knowledge accept to use the new versions, or --knowledge keep to finish this epic on the old ones");
}
for (const a of pool.accounts()) {
  if (a.rejectedAt) console.log(`Account ${a.id}: token rejected, replace ACCOUNT_TOKEN_${a.id} in ${keys.path}`);
  else if (a.pausedUntil) console.log(`Account ${a.id}: limit, paused until ${a.pausedUntil}`);
}

/** Lowers `limits.parallel` to what the memory of Docker holds (FR-10). */
async function fitParallel(): Promise<void> {
  const fit = await containersThatFit(settings.sandbox.memory);
  if (fit >= settings.limits.parallel) return;
  log(`tickets at a time: ${fit} instead of ${settings.limits.parallel}, the memory of Docker holds no more containers of ${settings.sandbox.memory}`);
  settings.limits.parallel = fit;
}

function openPool(): AccountPool {
  return openAccountPool({ dir: join(dataDir, "accounts"), keys, limitPauseMinutes: settings.accounts.limit_pause_minutes });
}

/** The product documents for an epic or, under its id, for the plan of a feature. */
async function documentsOf(id: string, decision?: "accept" | "keep"): Promise<Knowledge | undefined> {
  if (!profile.knowledge?.length) return undefined;
  const knowledge = await openKnowledge({ sources: profile.knowledge, dir: join(dataDir, "knowledge", id), serviceDir, decision, log, linear });
  log(`product documents: ${knowledge.documents().length}`);
  return knowledge;
}

async function runEpic(epicId: string, on: { pool: AccountPool; journal: Journal; sandbox: Sandbox; knowledge?: Knowledge }): Promise<EpicSummary> {
  const common = {
    ...on, profile, settings, dataDir, epicId, log,
    tracker: beadsTracker(serviceDir),
    adapter: claudeAdapter({ sandbox: on.sandbox }),
    workspace: gitWorkspace(dataDir, `epic/${epicId}`, gitEnv),
    runId: `run-${new Date().toISOString()}`,
  };
  await fetchPackages({ ...common, repos: profile.repos, timeoutMs: (profile.budgets?.ticket_minutes ?? settings.limits.ticket_minutes) * 60_000 });
  const orchestrator = createOrchestrator({ ...common, role: await loadRole("executor"), verifier: await loadRole("verifier"), lookVerifier: await loadRole("look-verifier") });
  return completeEpic({
    ...common, runTickets: orchestrator.run,
    reviewers: [await loadRole("epic-verifier"), await loadRole("security-reviewer")],
    designer: await loadRole("design-reviewer"),
    sleepUntil: async (at) => void (await sleep(Math.max(0, at.getTime() - Date.now()))),
  });
}

/** `forge watch`: works through the features of the Linear team until it is stopped (design 9.4). */
async function watch(): Promise<never> {
  if (!profile.linear?.team) throw new Error("product.yaml does not name the Linear team: add linear: { team: <key, such as MOD> }");
  linear(); // a missing key is reported now, not after the first feature
  if (profile.repos.some((r) => githubRepo(r.url))) keys.get("GITHUB_TOKEN");
  settings.watch.poll_seconds = pollSeconds(values.poll, keys.names("FORGE_POLL_SECONDS").includes("FORGE_POLL_SECONDS") ? keys.get("FORGE_POLL_SECONDS") : undefined, settings.watch.poll_seconds);
  const owners = await loadOwners(serviceDir);
  if (profile.linear.customer_label && !owners) throw new Error("product.yaml names linear.customer_label, but there is no owners.yaml that says who gets the questions");
  for (const name of owners ? new Set([owners.default, ...Object.values(owners.areas ?? {})]) : []) await linear().user(name);
  const areas = Object.keys(owners?.areas ?? {});
  const tracker = beadsTracker(serviceDir);
  const pool = openPool();
  const journal = openJournal(join(dataDir, "forge.db"));
  const sandbox = await dockerSandbox(settings.sandbox, { dataDir });
  await fitParallel();
  const common = { tracker, journal, pool, profile, settings, dataDir, log, adapter: claudeAdapter({ sandbox }), runId: `watch-${new Date().toISOString()}` };
  const plannerRole = await loadRole("planner");
  const watcher = createWatcher({
    ...common, linear, secrets, owners,
    role: await loadRole("product-manager"),
    planner: async (id) => createPlanner({ ...common, role: plannerRole, gitEnv, areas, feature: (f) => linear().feature(f), knowledge: await documentsOf(id, "accept") }),
    run: async (epic, decision) => runEpic(epic, { pool, journal, sandbox, knowledge: await documentsOf(epic, decision) }),
    cleanUp: async (epic) => cleanUp({ dataDir, repos: profile.repos, epic, tickets: (await tracker.all(epic)).map((t) => t.id), token: () => keys.get("GITHUB_TOKEN") }),
    deliver: (epic, feature, remarks) => deliver({
      dataDir, repos: profile.repos, branch: `epic/${epic}`, token: () => keys.get("GITHUB_TOKEN"), issue: feature.id, title: `${feature.id}: ${feature.title}`,
      body: [
        `Built by Forge from ${feature.id}, epic ${epic}: one commit per ticket. The branch as a whole passed the project's checks, a check against the requirements and a security review.`,
        ...(remarks.length > 0 ? [`**Noticed, not fixed**\n${remarks.map((r) => `- ${r}`).join("\n")}`] : []),
      ].join("\n\n"),
    }),
  });
  log(`watching the Linear team ${profile.linear.team} every ${settings.watch.poll_seconds} s`);
  let pause = 0; // seconds; grows while something keeps failing
  let last = "";
  for (;;) {
    try {
      const busy = await watcher.step();
      pause = busy ? 0 : settings.watch.poll_seconds;
      last = "";
    } catch (e) {
      const message = (e as Error).message;
      pause = Math.min(Math.max(pause, settings.watch.poll_seconds) * 2, Math.max(settings.watch.retry_minutes * 60, settings.watch.poll_seconds));
      if (message !== last) log(`cannot go on, trying again: ${message}`);
      last = message;
    }
    if (pause > 0) await sleep(pause * 1000);
  }
}

/** `forge plan`: drafts the plan of a feature, changes it by remarks, or writes the approved one to beads. */
async function plan(featureId: string): Promise<void> {
  const again = `npm run forge -- plan --service ${values.service} --data ${values.data} --feature ${featureId}`;
  const tracker = beadsTracker(serviceDir);
  const journal = openJournal(join(dataDir, "forge.db"));
  // Approval needs neither an agent nor the documents: the draft was checked against them.
  const knowledge = values.approve ? undefined : await documentsOf(featureId, "accept");
  const planner = createPlanner({
    tracker, journal, profile, settings, knowledge, dataDir, log, gitEnv,
    pool: openPool(),
    adapter: claudeAdapter({ sandbox: await dockerSandbox(settings.sandbox, { dataDir }) }),
    role: await loadRole("planner"),
    feature: (id) => linear().feature(id),
    runId: `plan-${new Date().toISOString()}`,
  });
  if (values.approve) {
    const epic = await planner.approve(featureId);
    console.log(`Created the epic ${epic}. Start it with:\n  npm run forge -- run --service ${values.service} --data ${values.data} --epic ${epic}`);
    return;
  }
  const draft = await planner.draft(featureId, values.remarks);
  console.log(`\n${planText(draft)}`);
  console.log(`The plan is in ${join(dataDir, "plans", `${featureId}.md`)}. Nothing is written to beads yet.`);
  console.log(`To change it or answer its questions:\n  ${again} --remarks "..."\nTo approve it:\n  ${again} --approve`);
}
