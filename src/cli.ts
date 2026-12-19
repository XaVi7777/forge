import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { claudeAdapter } from "./adapters/claude.ts";
import { loadProfile, loadRole, loadSettings } from "./config.ts";
import { openJournal } from "./journal.ts";
import { createOrchestrator } from "./orchestrator.ts";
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

const journal = openJournal(join(dataDir, "forge.db"));
const orchestrator = createOrchestrator({
  tracker: beadsTracker(serviceDir),
  journal,
  adapter: claudeAdapter(),
  workspace: gitWorkspace(dataDir, `epic/${values.epic}`),
  profile: await loadProfile(serviceDir),
  settings: await loadSettings(),
  role: await loadRole("executor"),
  dataDir,
  epicId: values.epic,
  runId: `run-${new Date().toISOString()}`,
  log: (m) => console.log(`${new Date().toISOString()} ${m}`),
});

const summary = await orchestrator.run();
journal.close();
console.log(`Stopped (${summary.stopped}): ${summary.closed} closed, ${summary.blocked} blocked`);
