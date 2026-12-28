import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { checkPrivate } from "./accounts.ts";

/**
 * The keys of the external services the orchestrator itself uses (design 9.3): `.env` in the data
 * folder, with the process environment on top. Returns a function that gives a key or throws an
 * error that says where to put it. The keys are never passed on to containers.
 */
export function openKeys(dataDir: string, env: NodeJS.ProcessEnv = process.env): (name: string) => string {
  const path = join(dataDir, ".env");
  let file: Record<string, string | undefined> = {};
  if (existsSync(path)) {
    checkPrivate(path, "Key file");
    file = parseEnv(readFileSync(path, "utf8"));
  }
  return (name) => {
    const value = (env[name] || file[name] || "").trim();
    if (!value) throw new Error(`${name} is not set: add a line ${name}=<key> to ${path} (see .env.example)`);
    return value;
  };
}
