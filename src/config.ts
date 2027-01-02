import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parse } from "yaml";
import type { KnowledgeSource } from "./knowledge.ts";

export type ModelTier = "strong" | "standard" | "cheap";

export interface Settings {
  limits: { attempts: number; crashes: number; ticket_minutes: number; parallel: number; restarts: number; epic_rounds: number; fix_findings: number; design_reviewers: number };
  tickets: { review: boolean };
  accounts: { limit_pause_minutes: number };
  knowledge: { check_minutes: number };
  watch: { poll_seconds: number; quiet_seconds: number; retry_minutes: number };
  lease: { heartbeat_seconds: number; reclaim_grace_seconds: number; poll_seconds: number };
  models: Record<ModelTier, string>;
  sandbox: { image: string; memory: string; cpus: number; network: { proxy_image: string; allow: string[] } };
  ticket_gate: { command: string; reason: string }[];
  epic_gate: { command: string; reason: string }[];
}

export interface RoleSpec {
  id: string;
  goal: string;
  /** The condition the agent keeps working for: checked by the provider's tool after every answer. */
  done?: string;
  /** How often the agent may be sent back because `done` is not met. Then its work is taken as it is. For a role without `output_schema`. */
  rounds?: number;
  model_tier: ModelTier;
  tools: string[];
  instructions: string[];
  /** JSON Schema of the role's structured result. A path in the role file; `loadRole` loads the schema itself. */
  output_schema?: Record<string, unknown>;
}

export interface RepoProfile {
  id: string;
  url: string;
  commands: Record<string, string>;
  /** The command that downloads the packages of the repository into the store that all containers share (design 12.1). */
  packages?: string;
  /** The stacks whose rules agents get: folders of `rules/stacks/` (design section 4). */
  stacks?: string[];
  /** For a repository with a user interface: what it must look like, and how to see it. */
  design?: {
    /** The folder of the mockups in the repository. Tickets cannot change it. */
    mockups: string;
    /** The command that serves the built product, and the address it answers on. */
    start: string;
    url: string;
    /** The folders of the user interface: a ticket that changes them is compared with the mockups by itself. */
    paths?: string[];
  };
}

/** The project profile: `product.yaml` in the product service repository. */
export interface Profile {
  repos: RepoProfile[];
  knowledge?: KnowledgeSource[];
  /** The team `forge watch` takes features from, by its key, and the names of the statuses it moves them to. */
  linear?: { team: string; statuses?: { in_progress?: string; acceptance?: string; done?: string }; /** The label of a question to the customer. */ customer_label?: string };
  budgets?: { ticket_minutes?: number };
}

/** Who answers what (FR-61): `owners.yaml` of the service repository. People are named by their display name in Linear. */
export interface Owners {
  default: string;
  areas?: Record<string, string>;
}

const platformRoot = fileURLToPath(new URL("..", import.meta.url));

async function yaml<T>(path: string): Promise<T> {
  return parse(await readFile(path, "utf8")) as T;
}

/** How often `forge watch` looks into Linear, in seconds: the flag, or else the variable, or else the settings. */
export function pollSeconds(flag: string | undefined, variable: string | undefined, setting: number): number {
  const text = flag ?? variable;
  if (text === undefined) return setting;
  // More often than this could use up Linear's hourly limit of requests.
  if (!/^\d+$/.test(text) || Number(text) < 5) throw new Error(`The polling interval must be a whole number of seconds, 5 or more, not "${text}"`);
  return Number(text);
}

export const loadSettings = () => yaml<Settings>(join(platformRoot, "config", "settings.yaml"));
export async function loadRole(id: string): Promise<RoleSpec> {
  const role = await yaml<Omit<RoleSpec, "output_schema"> & { output_schema?: string }>(join(platformRoot, "roles", `${id}.yaml`));
  if (!role.output_schema) return { ...role, output_schema: undefined };
  return { ...role, output_schema: JSON.parse(await readFile(join(platformRoot, role.output_schema), "utf8")) };
}
export const loadOwners = async (serviceDir: string): Promise<Owners | undefined> =>
  existsSync(join(serviceDir, "owners.yaml")) ? yaml<Owners>(join(serviceDir, "owners.yaml")) : undefined;
export async function loadProfile(serviceDir: string): Promise<Profile> {
  const profile = await yaml<Profile>(join(serviceDir, "product.yaml"));
  for (const repo of profile.repos) for (const stack of repo.stacks ?? []) {
    const known = readdirSync(stacksDir);
    if (!known.includes(stack)) throw new Error(`product.yaml: ${repo.id} names the stack ${stack}, but Forge has rules only for: ${known.join(", ")}`);
  }
  return profile;
}

const stacksDir = join(platformRoot, "rules", "stacks");

/** The rules a role gets for the stacks of these repositories, as text for its task. */
export function stackRules(role: string, repos: RepoProfile[]): string | undefined {
  const texts = [...new Set(repos.flatMap((r) => r.stacks ?? []))].flatMap((stack) =>
    readdirSync(join(stacksDir, stack)).sort().flatMap((file) => {
      const [, header, text] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(readFileSync(join(stacksDir, stack, file), "utf8")) ?? [];
      if (!header) throw new Error(`rules/stacks/${stack}/${file} has no header with roles`);
      return (parse(header) as { roles: string[] }).roles.includes(role) ? [text!.trim()] : [];
    }));
  return texts.length > 0 ? ["Rules of the platform for this stack:", ...texts].join("\n\n") : undefined;
}
