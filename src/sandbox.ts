import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { exec, type ExecResult } from "./exec.ts";

export interface SandboxRunOptions {
  /** The only variables the command gets besides the image's own. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** What the command reads from its standard input. */
  input?: string;
  /** Ends the command once it has printed this text so many times. */
  stop?: { text: string; times: number };
  /** The command can read `workdir` but not change it (FR-29). */
  readOnly?: boolean;
  /** A folder of product documents, mounted read-only at `KNOWLEDGE_DIR`, outside the worktree (design 9.1). */
  knowledge?: string;
  /** The command fills the packages that all containers share. Without it they can only read them, at `PACKAGES_DIR`. */
  packages?: boolean;
}

/** Where a command finds the folder given as `knowledge`. */
export const KNOWLEDGE_DIR = "/knowledge";

/** Where the agent image looks for the packages downloaded once for all containers. */
const PACKAGES_DIR = "/packages";

/**
 * Where agents and product commands run (design 12.1). `workdir` is the only
 * part of the machine the command can change, and besides `knowledge` and the shared packages the only one it can see.
 */
export interface Sandbox {
  /** Runs a command to completion or timeout. Never rejects. */
  run(workdir: string, argv: string[], opts?: SandboxRunOptions): Promise<ExecResult>;
}

export interface DockerSandboxConfig {
  image: string;
  memory: string;
  cpus: number;
  /** The hosts the sandbox may reach, and the image (with node) that runs the proxy to them. */
  network: { proxy_image: string; allow: string[] };
}

/** What the docker client itself needs from the orchestrator's environment; the last four on Windows. */
const CLIENT_ENV = ["PATH", "HOME", "DOCKER_HOST", "USERPROFILE", "SystemRoot", "ProgramData", "ProgramFiles"];

const PROXY_PORT = 3128; // docker/proxy/proxy.cjs listens on it
const PROXY_LABEL = "forge.proxy";
const DATA_LABEL = "forge.data";

/**
 * The network of the sandbox (design 12.1): a Docker network with no route out,
 * plus one long-lived proxy container that also sits on the default bridge and
 * lets through only the allowed hosts. Both carry the same name, derived from the
 * configuration: every orchestrator with these settings shares them, and they
 * outlive it. Returns the name and a function that makes sure they are up.
 */
async function proxyNetwork(cfg: DockerSandboxConfig["network"]): Promise<{ name: string; ensure(): Promise<void> }> {
  const script = await readFile(new URL("../docker/proxy/proxy.cjs", import.meta.url), "utf8");
  const allow = cfg.allow.join(",");
  const name = `forge-proxy-${createHash("sha256").update([cfg.proxy_image, allow, script].join("\n")).digest("hex").slice(0, 12)}`;
  const docker = (...args: string[]) => exec("docker", args);

  // Proxies of other configurations that no sandbox container is using are left over
  // from earlier settings. One taken from a live orchestrator is recreated by its next run.
  const others = (await docker("ps", "--all", "--filter", `label=${PROXY_LABEL}`, "--format", "{{.Names}}")).stdout.split("\n");
  for (const other of others.filter((n) => n && n !== name)) {
    const attached = await docker("network", "inspect", "--format", "{{len .Containers}}", other);
    if (Number(attached.stdout) > 1) continue;
    await docker("rm", "--force", other);
    await docker("network", "rm", other);
  }

  async function listening(): Promise<boolean> {
    for (let i = 0; i < 50; i++) {
      const state = (await docker("inspect", "--format", "{{.State.Status}}", name)).stdout.trim();
      if (state !== "running") return false;
      if ((await docker("logs", name)).stdout.includes("listening")) return true;
      await sleep(100);
    }
    return false;
  }

  // Every step tolerates another orchestrator doing the same at the same moment.
  async function ensure(): Promise<void> {
    let failure = "";
    for (let attempt = 0; ; attempt++) {
      if (await listening()) return;
      if (attempt === 3) throw new Error(`Sandbox proxy ${name} did not start (${failure})`);
      const state = (await docker("inspect", "--format", "{{.State.Status}}", name)).stdout.trim();
      // Stopped, for example by a restart of Docker: start again from nothing.
      if (state !== "" && state !== "created") await docker("rm", "--force", name);
      await docker("network", "create", "--internal", "--label", PROXY_LABEL, name);
      const subnet = (await docker("network", "inspect", "--format", "{{(index .IPAM.Config 0).Subnet}}", name)).stdout.trim();
      const created = await docker(
        "create", "--name", name, "--network", name, "--init",
        "--label", PROXY_LABEL, "--label", `forge.allow=${allow}`,
        "--user", "65534:65534", "--read-only",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--env", `ALLOW=${allow}`, "--env", `LISTEN_SUBNET=${subnet}`,
        cfg.proxy_image, "node", "-e", script,
      );
      await docker("network", "connect", "bridge", name);
      const started = await docker("start", name);
      failure = (started.stderr || created.stderr).trim();
    }
  }

  // Parallel runs of one orchestrator share a single check.
  let pending: Promise<void> | undefined;
  return { name, ensure: () => (pending ??= ensure().finally(() => (pending = undefined))) };
}

const UNITS: Record<string, number> = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

/** Bytes of memory that Docker has for all its containers; NaN if it does not say. */
async function dockerMemory(): Promise<number> {
  const info = await exec("docker", ["info", "--format", "{{.MemTotal}}"]);
  return info.code === 0 ? Number(info.stdout.trim() || NaN) : NaN;
}

/**
 * How many containers of the size `memory` (as in `docker run --memory`) fit into Docker's memory at once, at least 1.
 * More than that can exhaust the machine and freeze it (FR-10, NFR-10). Infinity if the sizes are not known.
 */
export async function containersThatFit(memory: string, total: () => Promise<number> = dockerMemory): Promise<number> {
  const [, size, unit] = /^(\d+)([bkmg]?)$/i.exec(memory) ?? [];
  const fit = Math.floor((await total()) / (Number(size) * UNITS[(unit || "b").toLowerCase()]!));
  return Number.isNaN(fit) ? Infinity : Math.max(1, fit);
}

/**
 * One throwaway container per command: the worktree is mounted at /work, nothing
 * else from the host is except the product documents and the shared packages, and the network is closed except for the allowed hosts.
 * Throws if Docker or the image is missing.
 *
 * With `owner`, every container carries the data folder of its orchestrator as a label, and the
 * containers an earlier orchestrator of that folder left running are removed first, so that they
 * stop writing into worktrees that are about to be reused (design section 5). The caller must be
 * the only live orchestrator of the data folder (`lockDataDir`). The shared packages lie in `packages/` of that folder.
 */
export async function dockerSandbox(cfg: DockerSandboxConfig, owner?: { dataDir: string }): Promise<Sandbox> {
  const probe = await exec("docker", ["image", "inspect", "--format", "ok", cfg.image]);
  if (probe.code !== 0) {
    throw new Error(`Sandbox image ${cfg.image} is not available (${probe.stderr.trim()}). Build it with: npm run agent-image`);
  }
  const label = owner ? `${DATA_LABEL}=${owner.dataDir}` : undefined;
  if (label) {
    const left = (await exec("docker", ["ps", "--all", "--quiet", "--filter", `label=${label}`])).stdout.split("\n").filter(Boolean);
    if (left.length > 0) await exec("docker", ["rm", "--force", ...left]);
  }
  const packages = owner && join(owner.dataDir, "packages");
  // Docker would create a missing folder as root.
  if (packages) await mkdir(packages, { recursive: true });
  // Windows has no user ids, and Docker Desktop lets any container user write to a mounted folder there.
  const { uid, gid } = process.platform === "win32" ? { uid: 1000, gid: 1000 } : userInfo();
  const clientEnv = Object.fromEntries(CLIENT_ENV.map((k) => [k, process.env[k]]));
  const proxy = await proxyNetwork(cfg.network);
  const proxyUrl = `http://${proxy.name}:${PROXY_PORT}`;
  const proxyEnv = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].map((k) => `${k}=${proxyUrl}`)
    .concat(["NO_PROXY", "no_proxy"].map((k) => `${k}=localhost,127.0.0.1`));

  return {
    async run(workdir, argv, opts = {}) {
      const name = `forge-${randomBytes(6).toString("hex")}`;
      const env = opts.env ?? {};
      const once = () => exec(
        "docker",
        [
          "run", "--rm", "--init", ...(opts.input === undefined ? [] : ["--interactive"]), "--name", name,
          ...(label ? ["--label", label] : []),
          "--network", proxy.name,
          ...proxyEnv.flatMap((e) => ["--env", e]),
          "--user", `${uid}:${gid}`,
          "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
          "--memory", cfg.memory, "--cpus", String(cfg.cpus),
          "--volume", `${workdir}:/work${opts.readOnly ? ":ro" : ""}`, "--workdir", "/work",
          ...(opts.knowledge ? ["--volume", `${opts.knowledge}:${KNOWLEDGE_DIR}:ro`] : []),
          ...(packages ? ["--volume", `${packages}:${PACKAGES_DIR}${opts.packages ? "" : ":ro"}`] : []),
          // Names only: the values travel in the docker client's environment, not in its arguments.
          ...Object.keys(env).flatMap((k) => ["--env", k]),
          cfg.image, ...argv,
        ],
        { env: { ...clientEnv, ...env }, timeoutMs: opts.timeoutMs, input: opts.input, stop: opts.stop },
      );
      let result: ExecResult;
      try {
        await proxy.ensure();
        result = await once();
        // 125: Docker could not start the container, so the command did not run.
        // The network may have been removed since the check; try once more.
        if (result.code === 125) {
          await proxy.ensure();
          result = await once();
        }
      } catch (e) {
        return { code: null, stdout: "", stderr: String(e), timedOut: false };
      }
      // A timeout or `stop` kills only the docker client; make sure the container is gone too.
      await exec("docker", ["rm", "--force", name]);
      return result;
    },
  };
}

/** No isolation: the command runs on the host, `readOnly` is not enforced and `knowledge` is not mounted. For tests of the orchestrator only. */
export function hostSandbox(): Sandbox {
  return {
    run: (workdir, argv, opts = {}) =>
      exec(argv[0]!, argv.slice(1), { cwd: workdir, env: { ...process.env, ...opts.env }, timeoutMs: opts.timeoutMs, input: opts.input, stop: opts.stop }),
  };
}
