import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parse } from "yaml";

export type ModelTier = "strong" | "standard" | "cheap";

export interface Settings {
  limits: { attempts: number; crashes: number; ticket_minutes: number };
  models: Record<ModelTier, string>;
  sandbox: { image: string; memory: string; cpus: number; network: { proxy_image: string; allow: string[] } };
  ticket_gate: { command: string; reason: string }[];
}

export interface RoleSpec {
  id: string;
  goal: string;
  model_tier: ModelTier;
  tools: string[];
  instructions: string[];
}

export interface RepoProfile {
  id: string;
  url: string;
  commands: Record<string, string>;
}

/** The project profile: `product.yaml` in the product service repository. */
export interface Profile {
  repos: RepoProfile[];
  budgets?: { ticket_minutes?: number };
}

const platformRoot = fileURLToPath(new URL("..", import.meta.url));

async function yaml<T>(path: string): Promise<T> {
  return parse(await readFile(path, "utf8")) as T;
}

export const loadSettings = () => yaml<Settings>(join(platformRoot, "config", "settings.yaml"));
export const loadRole = (id: string) => yaml<RoleSpec>(join(platformRoot, "roles", `${id}.yaml`));
export const loadProfile = (serviceDir: string) => yaml<Profile>(join(serviceDir, "product.yaml"));
