import { existsSync } from "node:fs";
import { glob, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { exec, execOk } from "./exec.ts";
import type { RepoProfile } from "./config.ts";

/**
 * Git side of a ticket: an isolated worktree on a ticket branch that reaches the epic branch
 * as one commit. Tickets are worked on in parallel, so every method takes the repository's
 * lock: git commands on one clone never overlap.
 */
export interface Workspace {
  /**
   * Returns the ticket's working folder, on `ticket/<id>`, up to date with the epic branch. Where an earlier
   * attempt conflicts with what was merged since, the files hold both versions between conflict markers.
   */
  prepare(repo: RepoProfile, ticketId: string): Promise<string>;
  /** Commits everything the agent left in the working folder. */
  commit(repo: RepoProfile, ticketId: string, message: string): Promise<void>;
  /** True if the ticket branch changes anything since it left the epic branch. */
  hasChanges(repo: RepoProfile, ticketId: string): Promise<boolean>;
  /** The files of the ticket branch that still have conflict markers. */
  unresolved(repo: RepoProfile, ticketId: string): Promise<string[]>;
  /** The files under `folder` that the ticket branch changes. */
  changesIn(repo: RepoProfile, ticketId: string, folder: string): Promise<string[]>;
  /**
   * For the verifier: puts the working folder back to the committed state of the ticket branch
   * and returns it with that commit and the diff of the ticket's own changes.
   */
  review(repo: RepoProfile, ticketId: string): Promise<{ workdir: string; commit: string; diff: string }>;
  /** Puts the ticket branch and the working folder back to `commit`, dropping everything else. */
  restore(repo: RepoProfile, ticketId: string, commit: string): Promise<void>;
  /**
   * For the merge queue: makes the ticket branch one commit with `message` on top of the fresh
   * epic branch. `conflict` leaves the ticket's changes on the branch; `merged` means the epic
   * branch already has them.
   */
  rebase(repo: RepoProfile, ticketId: string, message: string): Promise<{ workdir: string; state: "rebased" | "conflict" | "merged" }>;
  /** Moves the epic branch to the rebased ticket commit: one ticket, one commit. */
  merge(repo: RepoProfile, ticketId: string): Promise<void>;
  /**
   * For the check of the whole epic: the epic branch with the newest base branch merged in, in a
   * working folder of its own, with its commit and its diff against the base. Undefined if the epic
   * changed nothing in this repository. `conflicts`: files where the base and the epic changed the same. The epic
   * branch then holds both versions between conflict markers, until a ticket has resolved them.
   */
  epic(repo: RepoProfile): Promise<{ workdir: string; commit: string; diff: string; conflicts: string[] } | undefined>;
  /** Runs `work` in a throwaway working folder that holds the newest base branch, `dev` or else the default one. */
  base(repo: RepoProfile, work: (workdir: string, commit: string) => Promise<void>): Promise<void>;
  /** Removes the working folder and the ticket branch. */
  cleanup(repo: RepoProfile, ticketId: string): Promise<void>;
}

// Housekeeping runs inside the command that triggers it, under the lock, not in the background.
// Files reach the containers byte for byte as committed, whatever line endings the machine's git prefers.
const OPTIONS = ["-c", "user.name=forge", "-c", "user.email=forge@localhost", "-c", "gc.autoDetach=false", "-c", "core.autocrlf=false"];

/** `remoteEnv`: what git needs to read the repositories, if they are private. */
export function gitWorkspace(dataDir: string, epicBranch: string, remoteEnv: NodeJS.ProcessEnv = {}): Workspace {
  const cloneDir = (repo: RepoProfile) => join(dataDir, "repos", repo.id);
  const workDir = (repo: RepoProfile, id: string) => join(dataDir, "worktrees", repo.id, id);
  const branch = (id: string) => `ticket/${id}`;
  const git = (cwd: string, ...args: string[]) => execOk("git", [...OPTIONS, ...args], { cwd });
  const tryGit = (cwd: string, ...args: string[]) => exec("git", [...OPTIONS, ...args], { cwd });

  const queues = new Map<string, Promise<unknown>>();
  /** Runs `work` when every earlier git operation on this repository has finished. */
  function locked<T>(repo: RepoProfile, work: () => Promise<T>): Promise<T> {
    const run = (queues.get(repo.id) ?? Promise.resolve()).then(work);
    queues.set(repo.id, run.catch(() => {}));
    return run;
  }

  const opened = new Set<string>();
  /** The orchestrator's clone, checked out on the epic branch. */
  async function clone(repo: RepoProfile): Promise<string> {
    const dir = cloneDir(repo);
    if (opened.has(repo.id)) return dir;
    if (!existsSync(dir)) {
      await mkdir(join(dataDir, "repos"), { recursive: true });
      await execOk("git", [...OPTIONS, "clone", "-q", repo.url, dir], { env: { ...process.env, ...remoteEnv } });
    }
    // A killed orchestrator leaves the locks of its git commands behind. Nothing else works in this clone.
    for await (const lock of glob("**/*.lock", { cwd: join(dir, ".git") })) await rm(join(dir, ".git", lock));
    if ((await tryGit(dir, "checkout", "-q", "-f", epicBranch)).code !== 0) {
      // A new epic starts from what the repository is now, not from what it was at the time of an earlier one.
      await execOk("git", [...OPTIONS, "fetch", "-q", "origin"], { cwd: dir, env: { ...process.env, ...remoteEnv } });
      const hasDev = (await tryGit(dir, "rev-parse", "--verify", "-q", "origin/dev")).code === 0;
      await git(dir, "checkout", "-q", "-f", "-b", epicBranch, hasDev ? "origin/dev" : "origin/HEAD");
    }
    await git(dir, "reset", "-q", "--hard", epicBranch);
    opened.add(repo.id);
    return dir;
  }

  const baseBranch = async (dir: string) => ((await tryGit(dir, "rev-parse", "--verify", "-q", "origin/dev")).code === 0 ? "origin/dev" : "origin/HEAD");

  async function restore(repo: RepoProfile, id: string, commit: string): Promise<void> {
    const wt = workDir(repo, id);
    await git(wt, "reset", "-q", "--hard", commit);
    await git(wt, "clean", "-q", "-fd");
  }

  return {
    prepare: (repo, id) => locked(repo, async () => {
      const dir = await clone(repo);
      const wt = workDir(repo, id);
      if (!existsSync(wt)) {
        await git(dir, "worktree", "prune");
        await git(dir, "worktree", "add", "-q", "-B", branch(id), wt, epicBranch);
      } else if ((await tryGit(wt, "merge", "-q", "--no-edit", epicBranch)).code !== 0) {
        if ((await tryGit(wt, "rev-parse", "--verify", "-q", "MERGE_HEAD")).code === 0) {
          // The agent resolves the conflict in the files; it does not use git.
          await git(wt, "add", "-A");
          await git(wt, "commit", "-q", "--no-verify", "-m", "merge with conflicts");
        } else {
          await git(wt, "reset", "-q", "--hard", epicBranch);
        }
      }
      return wt;
    }),
    commit: (repo, id, message) => locked(repo, async () => {
      const wt = workDir(repo, id);
      await git(wt, "add", "-A");
      if ((await tryGit(wt, "diff", "--cached", "--quiet")).code !== 0) {
        await git(wt, "commit", "-q", "-m", message);
      }
    }),
    hasChanges: (repo, id) => locked(repo, async () =>
      (await tryGit(await clone(repo), "diff", "--quiet", `${epicBranch}...${branch(id)}`)).code !== 0),
    unresolved: (repo, id) => locked(repo, async () => {
      const { stdout } = await tryGit(await clone(repo), "diff", "--check", `${epicBranch}...${branch(id)}`);
      return [...new Set(stdout.split("\n").flatMap((l) => /^(.+):\d+: leftover conflict marker/.exec(l)?.[1] ?? []))];
    }),
    changesIn: (repo, id, folder) => locked(repo, async () =>
      (await git(await clone(repo), "diff", "--name-only", `${epicBranch}...${branch(id)}`, "--", folder)).split("\n").filter(Boolean)),
    review: (repo, id) => locked(repo, async () => {
      const dir = await clone(repo);
      const workdir = workDir(repo, id);
      const commit = (await git(dir, "rev-parse", branch(id))).trim();
      await restore(repo, id, commit);
      return { workdir, commit, diff: await git(dir, "diff", `${epicBranch}...${commit}`) };
    }),
    restore: (repo, id, commit) => locked(repo, () => restore(repo, id, commit)),
    rebase: (repo, id, message) => locked(repo, async () => {
      const dir = await clone(repo);
      const workdir = workDir(repo, id);
      const merged = async () => (await tryGit(dir, "merge-base", "--is-ancestor", branch(id), epicBranch)).code === 0;
      // A killed orchestrator may have stopped in the middle of this very rebase.
      await tryGit(workdir, "rebase", "--abort");
      await git(workdir, "checkout", "-q", "-f", branch(id));
      await restore(repo, id, branch(id));
      if (await merged()) return { workdir, state: "merged" as const };

      // The ticket's attempts as one commit first, so that only its net change meets the epic branch.
      const base = (await git(dir, "merge-base", epicBranch, branch(id))).trim();
      const squashed = (await git(dir, "commit-tree", `${branch(id)}^{tree}`, "-p", base, "-m", message)).trim();
      await git(workdir, "reset", "-q", "--hard", squashed);
      if ((await tryGit(workdir, "rebase", "-q", epicBranch)).code !== 0) {
        await git(workdir, "rebase", "--abort");
        return { workdir, state: "conflict" as const };
      }
      // A change that is already in the epic branch rebases to nothing.
      return { workdir, state: (await merged()) ? ("merged" as const) : ("rebased" as const) };
    }),
    merge: (repo, id) => locked(repo, async () => {
      await git(await clone(repo), "merge", "-q", "--ff-only", branch(id));
    }),
    epic: (repo) => locked(repo, async () => {
      if (!existsSync(cloneDir(repo))) return undefined;
      const dir = await clone(repo);
      await execOk("git", [...OPTIONS, "fetch", "-q", "origin"], { cwd: dir, env: { ...process.env, ...remoteEnv } });
      const base = await baseBranch(dir);
      if ((await git(dir, "rev-list", "--count", `${base}..${epicBranch}`)).trim() === "0") return undefined;
      const lines = async (...args: string[]) => (await git(dir, ...args)).split("\n").filter(Boolean);
      const conflicts = new Set<string>();
      if ((await tryGit(dir, "merge", "-q", "--no-edit", base)).code !== 0) {
        for (const file of await lines("diff", "--name-only", "--diff-filter=U")) conflicts.add(file);
        if (conflicts.size === 0) throw new Error(`${repo.id}: ${base} cannot be merged into ${epicBranch} in ${dir}`);
        await git(dir, "add", "-A");
        await git(dir, "commit", "-q", "--no-verify", "-m", `merge ${base} with conflicts`);
      }
      // Also those of an earlier merge that nobody has resolved yet.
      for (const file of await lines("diff", "--name-only", "-G^<<<<<<< |^>>>>>>> ", `${base}...${epicBranch}`)) conflicts.add(file);
      const commit = (await git(dir, "rev-parse", epicBranch)).trim();
      const workdir = workDir(repo, "epic");
      if (!existsSync(workdir)) {
        await git(dir, "worktree", "prune");
        await git(dir, "worktree", "add", "-q", "--detach", workdir, commit);
      }
      await restore(repo, "epic", commit);
      return { workdir, commit, diff: await git(dir, "diff", `${base}...${commit}`), conflicts: [...conflicts] };
    }),
    async base(repo, work) {
      const workdir = workDir(repo, "base");
      const drop = (dir: string) => tryGit(dir, "worktree", "remove", "--force", workdir);
      const { dir, commit } = await locked(repo, async () => {
        const dir = await clone(repo);
        await execOk("git", [...OPTIONS, "fetch", "-q", "origin"], { cwd: dir, env: { ...process.env, ...remoteEnv } });
        const commit = (await git(dir, "rev-parse", await baseBranch(dir))).trim();
        // Left by a killed orchestrator.
        await drop(dir);
        await git(dir, "worktree", "prune");
        await git(dir, "worktree", "add", "-q", "--detach", workdir, commit);
        return { dir, commit };
      });
      try {
        await work(workdir, commit);
      } finally {
        await locked(repo, () => drop(dir));
      }
    },
    cleanup: (repo, id) => locked(repo, async () => {
      const dir = await clone(repo);
      await tryGit(dir, "worktree", "remove", "--force", workDir(repo, id));
      await tryGit(dir, "branch", "-q", "-D", branch(id));
    }),
  };
}
