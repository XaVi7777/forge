import { exec } from "./exec.ts";

export interface Ticket {
  id: string;
  title: string;
  description: string;
  acceptance: string;
  status: string;
  labels: string[];
  metadata: Record<string, unknown>;
}

/** The ticket tracker as the orchestrator sees it. The orchestrator is its only writer (FR-9). */
export interface Tracker {
  /** Makes sure the tracker knows the Forge statuses and keeps its events journal. */
  setup(): Promise<void>;
  /** Tickets of the epic that can be taken now: open, with no open blockers. */
  ready(epicId: string): Promise<string[]>;
  withStatus(epicId: string, status: string): Promise<string[]>;
  get(id: string): Promise<Ticket>;
  /** Atomically takes a ticket. False if someone else already holds it. */
  claim(id: string): Promise<boolean>;
  /** Gives a held ticket back to the queue. Metadata is kept. */
  release(id: string): Promise<void>;
  setStatus(id: string, status: string): Promise<void>;
  /** Merges the patch into the ticket metadata. */
  setMetadata(id: string, patch: Record<string, unknown>): Promise<void>;
  close(id: string, reason: string): Promise<void>;
}

/** Statuses beads does not have built in (design section 5). `wip` keeps them out of the ready list. */
const CUSTOM_STATUSES = "in_review:wip,merge_queue:wip,returned:wip";

/** Tracker backed by one beads database in `dir`, written under one actor name. */
export function beadsTracker(dir: string, actor = "forge"): Tracker {
  const env = { ...process.env, BD_NON_INTERACTIVE: "1" };
  const bd = (args: string[]) => exec("bd", ["-C", dir, "--actor", actor, ...args], { env });

  async function ok(args: string[]): Promise<string> {
    const r = await bd(args);
    if (r.code !== 0) throw new Error(`bd ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  }
  async function ids(args: string[]): Promise<string[]> {
    const rows = JSON.parse(await ok([...args, "--json"])) as { id: string }[];
    return rows.map((r) => r.id);
  }

  return {
    async setup() {
      await ok(["config", "set", "status.custom", CUSTOM_STATUSES]);
      await ok(["config", "set", "events-journal", "true"]);
    },
    ready: (epicId) => ids(["ready", "--parent", epicId, "--exclude-type", "epic", "--limit", "0"]),
    withStatus: (epicId, status) => ids(["list", "--parent", epicId, "--status", status, "--limit", "0"]),
    async get(id) {
      const [i] = JSON.parse(await ok(["show", id, "--json"]));
      return {
        id: i.id,
        title: i.title,
        description: i.description ?? "",
        acceptance: i.acceptance_criteria ?? "",
        status: i.status,
        labels: i.labels ?? [],
        metadata: i.metadata ?? {},
      };
    },
    async claim(id) {
      const r = await bd(["update", id, "--claim"]);
      if (r.code === 0) return true;
      if (/already claimed/.test(r.stderr + r.stdout)) return false;
      throw new Error(`bd claim ${id} failed: ${(r.stderr || r.stdout).trim()}`);
    },
    async release(id) {
      await ok(["unclaim", id]);
    },
    async setStatus(id, status) {
      await ok(["update", id, "-s", status]);
    },
    async setMetadata(id, patch) {
      await ok(["update", id, "--metadata", JSON.stringify(patch)]);
    },
    async close(id, reason) {
      await ok(["close", id, "--reason", reason]);
    },
  };
}
