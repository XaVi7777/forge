import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openAccountPool, type AccountPool } from "./accounts.ts";
import { claudeAdapter } from "./adapters/claude.ts";
import { loadProfile, loadRole, loadSettings } from "./config.ts";
import { openKeys } from "./env.ts";
import { openJournal } from "./journal.ts";
import { openKnowledge, type Knowledge } from "./knowledge.ts";
import { linearClient } from "./linear.ts";
import { lockDataDir } from "./lock.ts";
import { createOrchestrator } from "./orchestrator.ts";
import { dockerSandbox } from "./sandbox.ts";
import { beadsTracker } from "./tracker.ts";
import { gitWorkspace } from "./workspace.ts";

const USAGE = "Usage: forge run --service <service repo dir> --data <data dir> --epic <beads epic id> [--knowledge accept|keep]";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { service: { type: "string" }, data: { type: "string" }, epic: { type: "string" }, knowledge: { type: "string" } },
});
const decision = values.knowledge as "accept" | "keep" | undefined;
if (positionals[0] !== "run" || !values.service || !values.data || !values.epic || ![undefined, "accept", "keep"].includes(decision)) {
  console.error(USAGE);
  process.exit(2);
}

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
let pool: AccountPool;
let knowledge: Knowledge | undefined;
try {
  pool = openAccountPool({ dir: join(dataDir, "accounts"), keys, limitPauseMinutes: settings.accounts.limit_pause_minutes });
  if (profile.knowledge?.length) {
    knowledge = await openKnowledge({
      sources: profile.knowledge, dir: join(dataDir, "knowledge", values.epic), serviceDir, decision, log,
      linear: () => linearClient(keys.get("LINEAR_API_KEY")),
    });
    log(`product documents: ${knowledge.documents().length}`);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
// Alone on the data folder, so whatever containers carry its label were left by a dead orchestrator.
const sandbox = await dockerSandbox(settings.sandbox, { dataDir });

const journal = openJournal(join(dataDir, "forge.db"));
const orchestrator = createOrchestrator({
  tracker: beadsTracker(serviceDir),
  journal,
  adapter: claudeAdapter({ sandbox }),
  pool,
  sandbox,
  workspace: gitWorkspace(dataDir, `epic/${values.epic}`),
  profile,
  settings,
  role: await loadRole("executor"),
  verifier: await loadRole("verifier"),
  knowledge,
  dataDir,
  epicId: values.epic,
  runId: `run-${new Date().toISOString()}`,
  log,
});

const summary = await orchestrator.run();
journal.close();
unlock();
console.log(`Stopped (${summary.stopped}): ${summary.closed} closed, ${summary.blocked} blocked`);
if (summary.stopped === "knowledge_changed") {
  console.log("The product documents changed (see above). Run again with --knowledge accept to use the new versions, or --knowledge keep to finish this epic on the old ones");
}
for (const a of pool.accounts()) {
  if (a.rejectedAt) console.log(`Account ${a.id}: token rejected, replace ACCOUNT_TOKEN_${a.id} in ${keys.path}`);
  else if (a.pausedUntil) console.log(`Account ${a.id}: limit, paused until ${a.pausedUntil}`);
}
