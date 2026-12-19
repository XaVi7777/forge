import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { exec, execOk } from "./exec.ts";
import type { RepoProfile } from "./config.ts";

/** Git side of a ticket: an isolated worktree on a ticket branch, squash-merged into the epic branch. */
export interface Workspace {
  /** Returns the ticket's working folder, on `ticket/<id>`, up to date with the epic branch. */
  prepare(repo: RepoProfile, ticketId: string): Promise<string>;
  /** Commits everything the agent left in the working folder. */
  commit(repo: RepoProfile, ticketId: string, message: string): Promise<void>;
  /** True if the ticket branch differs from the epic branch. */
  hasChanges(repo: RepoProfile, ticketId: string): Promise<boolean>;
  /**
   * For the verifier: puts the working folder back to the committed state of the ticket branch
   * and returns it with that commit and the diff against the epic branch.
   */
  review(repo: RepoProfile, ticketId: string): Promise<{ workdir: string; commit: string; diff: string }>;
  /** Puts the ticket branch and the working folder back to `commit`, dropping everything else. */
  restore(repo: RepoProfile, ticketId: string, commit: string): Promise<void>;
  /** Squash-merges the ticket into the epic branch as one commit. False on conflict. */
  merge(repo: RepoProfile, ticketId: string, message: string): Promise<boolean>;
  /** Removes the working folder and the ticket branch. */
  cleanup(repo: RepoProfile, ticketId: string): Promise<void>;
}

const IDENTITY = ["-c", "user.name=forge", "-c", "user.email=forge@localhost"];

export function gitWorkspace(dataDir: string, epicBranch: string): Workspace {
  const cloneDir = (repo: RepoProfile) => join(dataDir, "repos", repo.id);
  const workDir = (repo: RepoProfile, id: string) => join(dataDir, "worktrees", repo.id, id);
  const branch = (id: string) => `ticket/${id}`;
  const git = (cwd: string, ...args: string[]) => execOk("git", [...IDENTITY, ...args], { cwd });
  const tryGit = (cwd: string, ...args: string[]) => exec("git", [...IDENTITY, ...args], { cwd });

  /** The orchestrator's clone, checked out on the epic branch. */
  async function clone(repo: RepoProfile): Promise<string> {
    const dir = cloneDir(repo);
    if (!existsSync(dir)) {
      await mkdir(join(dataDir, "repos"), { recursive: true });
      await execOk("git", ["clone", "-q", repo.url, dir]);
    }
    if ((await tryGit(dir, "checkout", "-q", epicBranch)).code !== 0) {
      const hasDev = (await tryGit(dir, "rev-parse", "--verify", "-q", "origin/dev")).code === 0;
      await git(dir, "checkout", "-q", "-b", epicBranch, hasDev ? "origin/dev" : "HEAD");
    }
    return dir;
  }

  return {
    async prepare(repo, id) {
      const dir = await clone(repo);
      const wt = workDir(repo, id);
      if (!existsSync(wt)) {
        await git(dir, "worktree", "prune");
        await git(dir, "worktree", "add", "-q", "-B", branch(id), wt, epicBranch);
      } else if ((await tryGit(wt, "merge", "-q", "--no-edit", epicBranch)).code !== 0) {
        // The earlier attempt conflicts with what was merged since: start over from the epic branch.
        await tryGit(wt, "merge", "--abort");
        await git(wt, "reset", "-q", "--hard", epicBranch);
      }
      return wt;
    },
    async commit(repo, id, message) {
      const wt = workDir(repo, id);
      await git(wt, "add", "-A");
      if ((await tryGit(wt, "diff", "--cached", "--quiet")).code !== 0) {
        await git(wt, "commit", "-q", "-m", message);
      }
    },
    async hasChanges(repo, id) {
      return (await tryGit(cloneDir(repo), "diff", "--quiet", epicBranch, branch(id))).code !== 0;
    },
    async review(repo, id) {
      const workdir = workDir(repo, id);
      const commit = (await git(workdir, "rev-parse", "HEAD")).trim();
      await this.restore(repo, id, commit);
      return { workdir, commit, diff: await git(cloneDir(repo), "diff", epicBranch, commit) };
    },
    async restore(repo, id, commit) {
      const wt = workDir(repo, id);
      await git(wt, "reset", "-q", "--hard", commit);
      await git(wt, "clean", "-q", "-fd");
    },
    async merge(repo, id, message) {
      const dir = cloneDir(repo);
      if ((await tryGit(dir, "merge", "-q", "--squash", branch(id))).code !== 0) {
        await git(dir, "reset", "-q", "--hard", "HEAD");
        return false;
      }
      await git(dir, "commit", "-q", "-m", message);
      return true;
    },
    async cleanup(repo, id) {
      const dir = cloneDir(repo);
      await tryGit(dir, "worktree", "remove", "--force", workDir(repo, id));
      await tryGit(dir, "branch", "-q", "-D", branch(id));
    },
  };
}
