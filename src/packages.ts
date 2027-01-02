import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { RepoProfile } from "./config.ts";
import type { Sandbox } from "./sandbox.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Downloads the packages of every repository once for all containers (design 12.1), so that not each of them
 * does it again. Only from `dev`, whose code has passed the checks: what runs here can change what all
 * containers use. Without the packages everything works, only slower, so a failure is logged and no more.
 */
export async function fetchPackages(deps: {
  sandbox: Sandbox; workspace: Workspace; repos: RepoProfile[]; dataDir: string; timeoutMs: number; log: (line: string) => void;
}): Promise<void> {
  const { sandbox, workspace, dataDir, timeoutMs, log } = deps;
  for (const repo of deps.repos) {
    const command = repo.packages;
    if (!command) continue;
    const done = join(dataDir, "packages", `${repo.id}.commit`);
    try {
      await workspace.base(repo, async (workdir, commit) => {
        if ((await readFile(done, "utf8").catch(() => "")) === commit) return;
        log(`${repo.id}: downloading the packages of dev for all containers`);
        const r = await sandbox.run(workdir, ["sh", "-c", command], { timeoutMs, packages: true });
        // What it has downloaded so far stays and is not downloaded again.
        if (r.code !== 0) throw new Error(r.timedOut ? "out of time" : (r.stderr || r.stdout).trim().slice(-300));
        await mkdir(join(dataDir, "packages"), { recursive: true });
        await writeFile(done, commit);
        log(`${repo.id}: the packages are there`);
      });
    } catch (e) {
      log(`${repo.id}: not all packages could be downloaded, containers get the rest themselves: ${(e as Error).message}`);
    }
  }
}
