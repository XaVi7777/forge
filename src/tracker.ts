import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** An epic to create with all its tickets; `key` and `dependsOn` hold only inside it. */
export interface NewEpic {
  /** The feature in Linear, the only link between the two (FR-6). */
  feature: string;
  title: string;
  description: string;
  tickets: { key: string; title: string; description: string; acceptance: string; labels: string[]; dependsOn: string[] }[];
}

/** A ticket added to an epic that exists, with what made it necessary. */
export interface NewTicket {
  title: string;
  description: string;
  acceptance: string;
  labels: string[];
  reason: string;
  /** A file the executor gets the end of. */
  evidence?: string;
}

/** The ticket tracker as the orchestrator sees it. The orchestrator is its only writer (FR-9). */
export interface Tracker {
  /** Makes sure the tracker knows the Forge statuses and keeps its events journal. */
  setup(): Promise<void>;
  /** Tickets of the epic that can be taken now: open, with no open blockers. */
  ready(epicId: string): Promise<string[]>;
  /** Tickets of the epic that are not closed, the longest unchanged first. */
  list(epicId: string): Promise<Ticket[]>;
  /** All tickets of the epic, closed ones included. */
  all(epicId: string): Promise<Ticket[]>;
  get(id: string): Promise<Ticket>;
  /** Atomically takes a ticket, with a lease. False if someone else already holds it. */
  claim(id: string): Promise<boolean>;
  /** Refreshes the lease of a ticket in progress. False if this actor no longer holds it. */
  heartbeat(id: string): Promise<boolean>;
  /**
   * Returns to the queue those of the given tickets in progress whose lease ran out more than
   * `graceSeconds` ago: their holder is dead. Metadata is kept. Returns the tickets it took back.
   */
  reclaim(ids: string[], graceSeconds: number): Promise<string[]>;
  /** Gives a held ticket back to the queue. Metadata is kept. */
  release(id: string): Promise<void>;
  setStatus(id: string, status: string): Promise<void>;
  /** Merges the patch into the ticket metadata. */
  setMetadata(id: string, patch: Record<string, unknown>): Promise<void>;
  close(id: string, reason: string): Promise<void>;
  /** Gives a blocked ticket back to the queue with all its attempts, and what a human said added to its description. */
  reopen(id: string, note: string): Promise<void>;
  /** The epic of a Linear feature, closed ones included. */
  epicOf(feature: string): Promise<string | undefined>;
  /** Adds a ticket to an epic; a blocked one waits for a human. */
  createTicket(epicId: string, ticket: NewTicket, blocked: boolean): Promise<void>;
  /** Creates the epic and its tickets, all or nothing. Returns the id of the epic. */
  createEpic(epic: NewEpic): Promise<string>;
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
  const ticket = (i: any): Ticket => ({
    id: i.id,
    title: i.title,
    description: i.description ?? "",
    acceptance: i.acceptance_criteria ?? "",
    status: i.status,
    labels: i.labels ?? [],
    metadata: i.metadata ?? {},
  });

  return {
    async setup() {
      await ok(["config", "set", "status.custom", CUSTOM_STATUSES]);
      await ok(["config", "set", "events-journal", "true"]);
    },
    async ready(epicId) {
      const rows = JSON.parse(await ok(["ready", "--parent", epicId, "--exclude-type", "epic", "--limit", "0", "--json"]));
      return rows.map((r: { id: string }) => r.id);
    },
    async list(epicId) {
      return JSON.parse(await ok(["list", "--parent", epicId, "--sort", "updated", "--reverse", "--limit", "0", "--json"])).map(ticket);
    },
    async all(epicId) {
      return JSON.parse(await ok(["list", "--parent", epicId, "--all", "--limit", "0", "--json"])).map(ticket);
    },
    async get(id) {
      return ticket(JSON.parse(await ok(["show", id, "--json"]))[0]);
    },
    async claim(id) {
      const r = await bd(["update", id, "--claim"]);
      if (r.code === 0) return true;
      if (/already claimed/.test(r.stderr + r.stdout)) return false;
      throw new Error(`bd claim ${id} failed: ${(r.stderr || r.stdout).trim()}`);
    },
    async heartbeat(id) {
      const r = await bd(["heartbeat", id]);
      if (r.code === 0) return true;
      if (/lease not held|already claimed/.test(r.stderr + r.stdout)) return false;
      throw new Error(`bd heartbeat ${id} failed: ${(r.stderr || r.stdout).trim()}`);
    },
    async reclaim(ids, graceSeconds) {
      if (ids.length === 0) return [];
      const out = await ok(["reclaim", ...ids.flatMap((id) => ["--id", id]), "--older-than", `${graceSeconds}s`, "--json"]);
      return JSON.parse(out).reclaimed.map((r: { id: string }) => r.id);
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
    async reopen(id, note) {
      const { description } = ticket(JSON.parse(await ok(["show", id, "--json"]))[0]);
      await ok(["update", id, "--description", `${description}\n\nA human added, after earlier attempts had failed:\n${note}`,
        "--metadata", JSON.stringify({ attempts: 0, crashes: 0 }), "-s", "open"]);
    },
    async epicOf(feature) {
      const rows = JSON.parse(await ok(["list", "--type", "epic", "--metadata-field", `feature=${feature}`, "--all", "--limit", "0", "--json"]));
      return rows[0]?.id;
    },
    async createTicket(epicId, t, blocked) {
      const metadata = { finding: true, last_reason: t.reason, last_evidence: t.evidence ?? null };
      const { id } = JSON.parse(await ok(["create", t.title, "--parent", epicId, "--type", "task", "--description", t.description,
        "--acceptance", t.acceptance, "--labels", t.labels.join(","), "--metadata", JSON.stringify(metadata), "--json"]));
      if (blocked) await ok(["update", id, "-s", "blocked"]);
    },
    async createEpic(epic) {
      const graph = {
        nodes: [
          { key: "", title: epic.title, type: "epic", description: epic.description, metadata: { feature: epic.feature } },
          ...epic.tickets.map((t) => ({
            key: t.key, title: t.title, type: "task", parent_key: "", description: t.description, acceptance_criteria: t.acceptance, labels: t.labels,
          })),
        ].map((n) => ({ ...n, key: `n:${n.key}`, ...("parent_key" in n ? { parent_key: "n:" } : {}) })),
        edges: epic.tickets.flatMap((t) => t.dependsOn.map((d) => ({ from_key: `n:${t.key}`, to_key: `n:${d}`, type: "blocks" }))),
      };
      const tmp = await mkdtemp(join(tmpdir(), "forge-plan-"));
      try {
        await writeFile(join(tmp, "plan.json"), JSON.stringify(graph));
        return JSON.parse(await ok(["create", "--graph", join(tmp, "plan.json"), "--json"])).ids["n:"];
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  };
}
