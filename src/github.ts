import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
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

export interface Delivery {
  /** For people: what happened in each repository. */
  lines: string[];
  /** Everything is in `dev`. If not, a human has to merge. */
  merged: boolean;
}

export interface DeliveryOptions {
  dataDir: string;
  repos: RepoProfile[];
  branch: string;
  title: string;
  body: string;
  token: () => string;
}

const CI_START_MS = 5 * 60_000; // how long after opening a pull request its workflows may still be missing

/** Triggers that neither a push to the epic branch nor its pull request sets off. */
const OTHER_TRIGGERS = ["workflow_dispatch", "workflow_call", "workflow_run", "repository_dispatch", "schedule", "release"];

/** Whether GitHub may run this workflow for a pull request of `branch` into `dev`. In doubt it may. */
export function runsOnPullRequest(workflow: string, branch: string): boolean {
  let on: any;
  try {
    on = parse(workflow)?.on;
  } catch {
    return true;
  }
  if (!on) return true;
  const triggers: [string, any][] = typeof on === "string" ? [[on, null]] : Array.isArray(on) ? on.map((name) => [name, null]) : Object.entries(on);
  // Only a list of plain names says for sure that a branch is not meant.
  const excludes = (branches: unknown, name: string) => branches !== undefined && [branches].flat().every((b) => typeof b === "string" && /^[\w./-]+$/.test(b) && b !== name);
  return triggers.some(([name, filter]) => {
    if (OTHER_TRIGGERS.includes(name)) return false;
    if (name === "push") return !(excludes(filter?.branches, branch) || (filter?.tags && !filter.branches && !filter["branches-ignore"]));
    if (name === "pull_request" || name === "pull_request_target") return !excludes(filter?.branches, "dev");
    return true;
  });
}

/**
 * Hands over the checked epic branch of every repository the epic changed (gate 9): a pull request on
 * GitHub, merged into `dev` once the workflows of the repository are green. A repository without a `dev` keeps the
 * pull request open: only a human merges into another branch (FR-52). One that is not on GitHub keeps the local branch.
 * Throws if this has to be tried again later: the workflows are running, or `dev` has moved on since the check.
 */
export async function deliver(opts: DeliveryOptions, api = "https://api.github.com"): Promise<Delivery> {
  const { branch } = opts;
  const lines: string[] = [];
  const ready: { id: string; pull: any; request: ReturnType<typeof client>; commit: string }[] = [];
  let merged = true;

  function client(repo: string) {
    return async (method: string, path: string, body?: object): Promise<any> => {
      const res = await fetch(`${api}/repos/${repo}${path}`, {
        method, headers: { authorization: `Bearer ${opts.token()}`, accept: "application/vnd.github+json", "user-agent": "forge" },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      });
      const answer: any = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${repo}${path}: ${answer?.message ?? "no message"}`);
      return answer;
    };
  }

  for (const { id, url } of opts.repos) {
    const cloneDir = join(opts.dataDir, "repos", id);
    const git = (...args: string[]) => exec("git", args, { cwd: cloneDir });
    if (!existsSync(cloneDir) || (await git("rev-parse", "--verify", "-q", branch)).code !== 0) continue;
    const commit = (await git("rev-parse", branch)).stdout.trim();
    const hasDev = (await git("rev-parse", "--verify", "-q", "origin/dev")).code === 0;
    const changed = (await git("rev-list", "--count", `${hasDev ? "origin/dev" : "origin/HEAD"}..${branch}`)).stdout.trim() !== "0";
    const repo = githubRepo(url);
    if (!repo) {
      if (!changed) continue;
      merged = false;
      lines.push(`${id}: branch \`${branch}\` in \`${cloneDir}\``);
      continue;
    }
    const request = client(repo);
    const pulls: any[] = await request("GET", `/pulls?state=all&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`);
    // Merged by an earlier try that did not get to report it.
    const done = pulls.find((p) => p.merged_at && p.head.sha === commit);
    if (done) lines.push(`${id}: ${done.html_url}, merged into \`${done.base.ref}\``);
    if (done || !changed) continue;

    await execOk("git", ["push", "-q", `https://github.com/${repo}.git`, `${branch}:${branch}`], { cwd: cloneDir, env: { ...process.env, ...gitAuth(opts.token()) } });
    const base = hasDev ? "dev" : (await request("GET", "")).default_branch;
    const pull = pulls.find((p) => p.state === "open") ?? (await request("POST", "/pulls", { title: opts.title, body: opts.body, head: branch, base }));
    if (base !== "dev") {
      merged = false;
      lines.push(`${id}: ${pull.html_url} into \`${base}\``);
      continue;
    }
    const { workflow_runs: runs } = await request("GET", `/actions/runs?head_sha=${commit}&per_page=100`);
    const files = (await git("ls-tree", "-z", "--name-only", branch, ".github/workflows/")).stdout.split("\0").filter((f) => /\.ya?ml$/.test(f));
    const workflows = await Promise.all(files.map((f) => execOk("git", ["show", `${branch}:${f}`], { cwd: cloneDir })));
    const starting = runs.length === 0 && workflows.some((w) => runsOnPullRequest(w, branch)) && Date.now() - Date.parse(pull.created_at) < CI_START_MS;
    if (starting || runs.some((r: any) => r.status !== "completed")) throw new Error(`${id}: the workflows of ${pull.html_url} are not finished`);
    const red = runs.filter((r: any) => !["success", "skipped", "neutral"].includes(r.conclusion)).map((r: any) => r.name);
    if (red.length > 0) {
      merged = false;
      lines.push(`${id}: ${pull.html_url} is not merged, its workflows failed: ${red.join(", ")}`);
      continue;
    }
    // The check of the epic holds only for the `dev` it was made on.
    if ((await request("GET", `/compare/dev...${encodeURIComponent(branch)}`)).behind_by > 0) throw new Error(`${id}: dev has changed since the epic was checked; it is checked again`);
    ready.push({ id, pull, request, commit });
  }

  // Together or not at all, as far as GitHub allows (FR-50).
  for (const { id, pull, request, commit } of ready) {
    if (merged) await request("PUT", `/pulls/${pull.number}/merge`, { sha: commit, merge_method: "merge" });
    lines.push(merged ? `${id}: ${pull.html_url}, merged into \`dev\`` : `${id}: ${pull.html_url} into \`dev\`, not merged because of the others`);
  }
  return { lines, merged };
}
