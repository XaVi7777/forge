import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openAccountPool, pooled } from "./accounts.ts";
import { claudeAdapter } from "./adapters/claude.ts";
import { loadProfile, loadRole, loadSettings } from "./config.ts";
import { openJournal } from "./journal.ts";
import { lockDataDir } from "./lock.ts";
import { createOrchestrator } from "./orchestrator.ts";
import { dockerSandbox } from "./sandbox.ts";
import { beadsTracker } from "./tracker.ts";
import { gitWorkspace } from "./workspace.ts";

const USAGE = "Usage: forge run --service <service repo dir> --data <data dir> --epic <beads epic id>";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { service: { type: "string" }, data: { type: "string" }, epic: { type: "string" } },
});
if (positionals[0] !== "run" || !values.service || !values.data || !values.epic) {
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
// Alone on the data folder, so whatever containers carry its label were left by a dead orchestrator.
const sandbox = await dockerSandbox(settings.sandbox, { dataDir });
// The account tokens live in the data folder, which no container can see (design 12.1).
const pool = openAccountPool({ dir: join(dataDir, "accounts"), limitPauseMinutes: settings.accounts.limit_pause_minutes });
const adapter = pooled(claudeAdapter({ sandbox }), pool);

const journal = openJournal(join(dataDir, "forge.db"));
const orchestrator = createOrchestrator({
  tracker: beadsTracker(serviceDir),
  journal,
  adapter,
  sandbox,
  workspace: gitWorkspace(dataDir, `epic/${values.epic}`),
  profile: await loadProfile(serviceDir),
  settings,
  role: await loadRole("executor"),
  verifier: await loadRole("verifier"),
  dataDir,
  epicId: values.epic,
  runId: `run-${new Date().toISOString()}`,
  log: (m) => console.log(`${new Date().toISOString()} ${m}`),
});

const summary = await orchestrator.run();
journal.close();
unlock();
console.log(`Stopped (${summary.stopped}): ${summary.closed} closed, ${summary.blocked} blocked`);
for (const a of pool.accounts()) {
  if (a.rejectedAt) console.log(`Account ${a.id}: token rejected, replace its token file`);
  else if (a.pausedUntil) console.log(`Account ${a.id}: limit, paused until ${a.pausedUntil}`);
}
