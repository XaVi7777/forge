import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

/**
 * The keys of a data folder (NFR-6, design 9.3): `NAME=value` lines of its `.env`, with the process
 * environment on top. The file is read anew every time, so a key can be replaced during a run.
 */
export interface Keys {
  /** Throws an error that says where to put the key if it is missing. */
  get(name: string): string;
  /** The names that begin with `prefix` and have a value, sorted. */
  names(prefix: string): string[];
  /** The file, for messages. */
  path: string;
}

export function openKeys(dataDir: string, env: NodeJS.ProcessEnv = process.env): Keys {
  const path = join(dataDir, ".env");

  function read(): Record<string, string | undefined> {
    let text: string;
    try {
      // Windows has no permission bits; there the file is protected by the access list of the user's folder.
      if (process.platform !== "win32" && statSync(path).mode & 0o077) throw new Error(`Key file ${path} must have permissions 600`);
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw e;
    }
    return parseEnv(text.replace(/^\uFEFF/, "")); // some Windows editors save a byte order mark
  }
  const value = (file: Record<string, string | undefined>, name: string) => (env[name] || file[name] || "").trim();

  return {
    path,
    get(name) {
      const found = value(read(), name);
      if (!found) throw new Error(`${name} is not set: add a line ${name}=<key> to ${path} (see .env.example)`);
      return found;
    },
    names(prefix) {
      const file = read();
      return [...new Set([...Object.keys(file), ...Object.keys(env)])].filter((n) => n.startsWith(prefix) && value(file, n)).sort();
    },
  };
}
