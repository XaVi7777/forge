import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RepoProfile } from "./config.ts";
import { exec, execOk } from "./exec.ts";

/** `owner/name` of a repository on GitHub, from any form of its URL. */
export const githubRepo = (url: string) => /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1];

/**
 * The environment that lets git read and write GitHub repositories over https with a token. The token
 * is not in the arguments of a command, in a URL or in the configuration of a clone (NFR-6).
 */
export function gitAuth(token: string): NodeJS.ProcessEnv {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf", GIT_CONFIG_VALUE_1: "git@github.com:",
  };
}

/** Pushes a branch of the clone and opens a pull request for it, or finds the open one. Returns its URL. */
export async function pullRequest(
  opts: { repo: string; cloneDir: string; branch: string; title: string; body: string; token: string }, api = "https://api.github.com",
): Promise<string> {
  const { repo, branch } = opts;
  async function request(method: string, path: string, body?: object): Promise<any> {
    const res = await fetch(`${api}/repos/${repo}${path}`, {
      method, headers: { authorization: `Bearer ${opts.token}`, accept: "application/vnd.github+json", "user-agent": "forge" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    const answer: any = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${repo}${path}: ${answer?.message ?? "no message"}`);
    return answer;
  }
  await execOk("git", ["push", "-q", `https://github.com/${repo}.git`, `${branch}:${branch}`], { cwd: opts.cloneDir, env: { ...process.env, ...gitAuth(opts.token) } });
  const [open] = await request("GET", `/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`);
  if (open) return open.html_url;
  const branches: { name: string }[] = await request("GET", "/branches?per_page=100");
  const base = branches.some((b) => b.name === "dev") ? "dev" : (await request("GET", "")).default_branch;
  return (await request("POST", "/pulls", { title: opts.title, body: opts.body, head: branch, base })).html_url;
}

/**
 * Hands over the epic branch of every repository the epic changed: a pull request on GitHub, or the
 * place of the branch for a repository that is elsewhere. Returns a line for each.
 */
export async function deliver(
  opts: { dataDir: string; repos: RepoProfile[]; branch: string; title: string; body: string; token: () => string }, api?: string,
): Promise<string[]> {
  const lines: string[] = [];
  for (const { id, url } of opts.repos) {
    const cloneDir = join(opts.dataDir, "repos", id);
    if (!existsSync(cloneDir)) continue;
    // The branch the epic started from, as in the workspace.
    const hasDev = (await exec("git", ["rev-parse", "--verify", "-q", "origin/dev"], { cwd: cloneDir })).code === 0;
    const commits = await exec("git", ["rev-list", "--count", `${hasDev ? "origin/dev" : "origin/HEAD"}..${opts.branch}`], { cwd: cloneDir });
    if (commits.code !== 0 || commits.stdout.trim() === "0") continue;
    const repo = githubRepo(url);
    lines.push(`${id}: ${repo ? await pullRequest({ repo, cloneDir, branch: opts.branch, title: opts.title, body: opts.body, token: opts.token() }, api) : `branch \`${opts.branch}\` in \`${cloneDir}\``}`);
  }
  return lines;
}
