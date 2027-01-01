import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAccountPool } from "../src/accounts.ts";
import type { AgentRequest, AgentResult, ProviderAdapter } from "../src/adapter.ts";
import { loadProfile, loadRole, loadSettings, type Settings } from "../src/config.ts";
import { completeEpic } from "../src/epic.ts";
import { openKeys } from "../src/env.ts";
import { execOk } from "../src/exec.ts";
import { openJournal } from "../src/journal.ts";
import { createOrchestrator, type OrchestratorDeps } from "../src/orchestrator.ts";
import { hostSandbox } from "../src/sandbox.ts";
import { beadsTracker } from "../src/tracker.ts";
import { DIFF_FILE } from "../src/verifier.ts";
import { gitWorkspace } from "../src/workspace.ts";

export interface PlanTicket {
  key: string;
  title: string;
  blockedBy?: string[]; labels?: string[];
  acceptance?: string;
}

const GIT = ["-c", "user.name=test", "-c", "user.email=test@localhost"];
const BD_ENV = { ...process.env, BD_NON_INTERACTIVE: "1" };

/**
 * A product workspace in a temp folder: a code repository whose only check is
 * "answer.txt contains ok" (or the given `check`), and a service repository with a
 * real beads database holding one epic with the given tickets.
 */
export async function fixture(tickets: PlanTicket[], check = "grep -q ok answer.txt") {
  const root = await mkdtemp(join(tmpdir(), "forge-test-"));
  const code = join(root, "code");
  const service = join(root, "service");
  const dataDir = join(root, "data");
  await mkdir(code);
  await mkdir(service);
  await mkdir(dataDir);

  await execOk("git", ["init", "-q", "-b", "dev"], { cwd: code });
  await writeFile(join(code, "README.md"), "toy product\n");
  await execOk("git", ["add", "-A"], { cwd: code });
  await execOk("git", [...GIT, "commit", "-q", "-m", "init"], { cwd: code });

  await execOk("git", ["init", "-q"], { cwd: service });
  await execOk("git", [...GIT, "commit", "-q", "--allow-empty", "-m", "init"], { cwd: service });
  await execOk("bd", ["init", "-p", "t", "--skip-agents", "--skip-hooks"], { cwd: service, env: BD_ENV });
  await writeFile(
    join(service, "product.yaml"),
    `repos:\n  - id: app\n    url: ${code}\n    commands: { test: ${JSON.stringify(check)} }\n`,
  );
  const plan = {
    nodes: [
      { key: "epic", title: "Epic", type: "epic" },
      ...tickets.map((t) => ({ key: t.key, title: t.title, type: "task", parent_key: "epic", labels: ["repo:app", ...(t.labels ?? [])] })),
    ],
    edges: tickets.flatMap((t) => (t.blockedBy ?? []).map((b) => ({ from_key: t.key, to_key: b, type: "blocks" }))),
  };
  await writeFile(join(root, "plan.json"), JSON.stringify(plan));
  const out = await execOk("bd", ["create", "--graph", join(root, "plan.json"), "--json"], { cwd: service, env: BD_ENV });
  const ids = JSON.parse(out).ids as Record<string, string>;
  for (const t of tickets) {
    if (t.acceptance) await execOk("bd", ["update", ids[t.key]!, "--acceptance", t.acceptance], { cwd: service, env: BD_ENV });
  }

  const tracker = beadsTracker(service);
  const journal = openJournal(join(dataDir, "forge.db"));
  const epicBranch = `epic/${ids.epic}`;

  /**
   * The account pool of the data folder with one key per id, and a clock the test owns:
   * `sleepUntil` moves the clock to the moment instead of waiting and records it in `slept`.
   * Every `open()` reads the stored state again, as a new process does.
   */
  async function accounts(ids: string[]) {
    const dir = join(dataDir, "accounts");
    await writeFile(join(dataDir, ".env"), ids.map((id) => `ACCOUNT_TOKEN_${id}=secret-of-${id}\n`).join(""), { mode: 0o600 });
    const keys = openKeys(dataDir, {});
    let time = Date.now();
    const slept: Date[] = [];
    return {
      open: () => openAccountPool({ dir, keys, limitPauseMinutes: 60, now: () => new Date(time) }),
      now: () => new Date(time),
      slept,
      sleepUntil: async (at: Date) => {
        slept.push(at);
        time = Math.max(time, at.getTime());
      },
    };
  }
  const single = await accounts(["a"]);

  /** A fresh orchestrator over the same state, as after a process restart. One account unless a pool is given. */
  async function orchestrator(
    adapter: ProviderAdapter,
    limits: Partial<Settings["limits"]> = {},
    lease: Partial<Settings["lease"]> = {},
    waiting: Partial<Pick<OrchestratorDeps, "pool" | "sleepUntil" | "knowledge">> = {},
    check: Partial<Settings["knowledge"]> = {},
    epicId = ids.epic!,
    review = true,
  ) {
    const settings = await loadSettings();
    return createOrchestrator({
      pool: single.open(),
      // A test that expects no wait for a limit must not get a silent one.
      sleepUntil: (at) => Promise.reject(new Error(`unexpected wait until ${at.toISOString()}`)),
      ...waiting,
      tracker,
      journal,
      adapter,
      sandbox: hostSandbox(),
      workspace: gitWorkspace(dataDir, `epic/${epicId}`),
      profile: await loadProfile(service),
      settings: { ...settings, tickets: { review }, limits: { ...settings.limits, restarts: 0, ...limits }, lease: { ...settings.lease, ...lease }, knowledge: { ...settings.knowledge, ...check } },
      role: await loadRole("executor"),
      verifier: await loadRole("verifier"),
      lookVerifier: await loadRole("look-verifier"),
      dataDir,
      epicId,
      runId: "test-run",
    });
  }

  /** The whole way of an epic with the default settings: tickets without a review, then gate 8. */
  async function complete(adapter: ProviderAdapter, limits: Partial<Settings["limits"]> = {}, epicId = ids.epic!) {
    const settings = await loadSettings();
    const pool = single.open();
    return completeEpic({
      tracker, journal, adapter, pool, dataDir, epicId, runId: "test-run", sandbox: hostSandbox(),
      workspace: gitWorkspace(dataDir, `epic/${epicId}`), profile: await loadProfile(service),
      settings: { ...settings, limits: { ...settings.limits, restarts: 0, ...limits } },
      reviewers: [await loadRole("epic-verifier"), await loadRole("security-reviewer")],
      designer: await loadRole("design-reviewer"),
      runTickets: (await orchestrator(adapter, limits, {}, { pool }, {}, epicId, false)).run,
    });
  }

  /** Runs git in the orchestrator's clone of the code repository. */
  const git = (...args: string[]) => execOk("git", args, { cwd: join(dataDir, "repos", "app") });

  /** Runs bd on the tracker's database, for what the tracker interface does not show. */
  const bd = (...args: string[]) => execOk("bd", ["-C", service, ...args], { env: BD_ENV });

  return { ids, tracker, journal, orchestrator, complete, code, accounts, git, bd, epicBranch, dataDir, service };
}

/** The verifier verdict (design 11.3) as an agent result. */
export function verdict(
  req: AgentRequest,
  value: "accepted" | "rejected",
  reasonCode: string | null = null,
  findings: { file?: string; note: string; small?: boolean }[] = [],
): Partial<AgentResult> {
  const ticket = /^Ticket (\S+):/m.exec(req.task)![1];
  return { resultJson: { ticket, verdict: value, reason_code: reasonCode, findings } };
}

type Act = (req: AgentRequest, call: number) => Promise<Partial<AgentResult> | void>;

/**
 * An agent scripted by the test. `act` is the executor: it does the "work" and may
 * override parts of the result. `verify` is the verifier; it accepts unless scripted otherwise.
 * `diffs` holds the diff file each verifier call was given.
 */
export function fakeAdapter(
  act: Act,
  verify: Act = async () => {},
  review: Act = async () => {},
): ProviderAdapter & { requests: AgentRequest[]; reviews: AgentRequest[]; diffs: string[]; epicReviews: AgentRequest[] } {
  const requests: AgentRequest[] = [];
  const reviews: AgentRequest[] = [];
  const diffs: string[] = [];
  const epicReviews: AgentRequest[] = [];
  return {
    requests,
    reviews,
    diffs,
    epicReviews,
    async run(req) {
      if (["epic-verifier", "security-reviewer", "design-reviewer"].includes(req.role.id)) {
        const call = epicReviews.push(req);
        const none = { resultJson: { summary: "", findings: [] } };
        return { status: "done", summary: "done", model: "fake", usage: { durationS: 1 }, logPath: req.logPath, ...none, ...(await review(req, call)) };
      }
      const isVerifier = ["verifier", "look-verifier"].includes(req.role.id);
      const calls = isVerifier ? reviews : requests;
      const call = calls.push(req);
      if (isVerifier) diffs[call - 1] = await readFile(join(req.workdir, DIFF_FILE), "utf8");
      const override = (await (isVerifier ? verify : act)(req, call)) ?? {};
      return {
        status: "done",
        summary: "done",
        model: "fake",
        usage: { tokensIn: 100, tokensOut: 50, tokensCache: 0, durationS: 1 },
        logPath: req.logPath,
        ...(isVerifier ? verdict(req, "accepted") : {}),
        ...override,
      };
    },
  };
}

/** Writes `text` to answer.txt in the agent's working folder. */
export const answer = (req: AgentRequest, text: string) => writeFile(join(req.workdir, "answer.txt"), text);
