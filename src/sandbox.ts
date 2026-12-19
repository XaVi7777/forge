import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { exec, type ExecResult } from "./exec.ts";

export interface SandboxRunOptions {
  /** The only variables the command gets besides the image's own. */
  env?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Where agents and product commands run (design 12.1). `workdir` is the only
 * part of the machine the command can see or change.
 */
export interface Sandbox {
  /** Runs a command to completion or timeout. Never rejects. */
  run(workdir: string, argv: string[], opts?: SandboxRunOptions): Promise<ExecResult>;
}

export interface DockerSandboxConfig {
  image: string;
  memory: string;
  cpus: number;
}

/**
 * One throwaway container per command: the worktree is mounted at /work, nothing
 * else from the host is. Throws if Docker or the image is missing.
 */
export async function dockerSandbox(cfg: DockerSandboxConfig): Promise<Sandbox> {
  const probe = await exec("docker", ["image", "inspect", "--format", "ok", cfg.image]);
  if (probe.code !== 0) {
    throw new Error(`Sandbox image ${cfg.image} is not available (${probe.stderr.trim()}). Build it with: npm run agent-image`);
  }
  const { uid, gid } = userInfo();

  return {
    async run(workdir, argv, opts = {}) {
      const name = `forge-${randomBytes(6).toString("hex")}`;
      const env = opts.env ?? {};
      const result = await exec(
        "docker",
        [
          "run", "--rm", "--init", "--name", name,
          "--user", `${uid}:${gid}`,
          "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
          "--memory", cfg.memory, "--cpus", String(cfg.cpus),
          "--volume", `${workdir}:/work`, "--workdir", "/work",
          // Names only: the values travel in the docker client's environment, not in its arguments.
          ...Object.keys(env).flatMap((k) => ["--env", k]),
          cfg.image, ...argv,
        ],
        { env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST, ...env }, timeoutMs: opts.timeoutMs },
      );
      // A timeout kills only the docker client; make sure the container is gone too.
      await exec("docker", ["rm", "--force", name]);
      return result;
    },
  };
}

/** No isolation: the command runs on the host. For tests of the orchestrator only. */
export function hostSandbox(): Sandbox {
  return {
    run: (workdir, argv, opts = {}) =>
      exec(argv[0]!, argv.slice(1), { cwd: workdir, env: { ...process.env, ...opts.env }, timeoutMs: opts.timeoutMs }),
  };
}
