import { spawn } from "node:child_process";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Ended by `stop`. */
  stopped?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** What the process reads from its standard input. Unlike an argument or a variable (128 KB on Linux) it may be of any size. */
  input?: string;
  /** Ends the process once it has printed this text so many times. */
  stop?: { text: string; times: number };
}

/** Runs a process to completion. Never rejects: failures are reported in the result. */
export function exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    child.stdin?.on("error", () => {}); // it ended without reading all of it
    child.stdin?.end(opts.input);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stopped = false;
    let searched = 0;
    let seen = 0;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;
    child.stdout!.on("data", (d) => {
      stdout += d;
      if (!opts.stop || stopped) return;
      for (let at; (at = stdout.indexOf(opts.stop.text, searched)) >= 0; seen++) searched = at + opts.stop.text.length;
      searched = Math.max(searched, stdout.length - opts.stop.text.length + 1); // the text may come in two pieces
      if (seen < opts.stop.times) return;
      stopped = true;
      child.kill("SIGKILL");
    });
    child.stderr!.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(e), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, stopped });
    });
  });
}

/** Runs a process and returns its stdout; throws if it exits non-zero. */
export async function execOk(cmd: string, args: string[], opts: ExecOptions = {}): Promise<string> {
  const r = await exec(cmd, args, opts);
  if (r.code !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}
