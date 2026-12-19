import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRequest, AgentResult, ProviderAdapter } from "../src/adapter.ts";
import { loadProfile, loadRole, loadSettings, type Settings } from "../src/config.ts";
import { execOk } from "../src/exec.ts";
import { openJournal } from "../src/journal.ts";
import { createOrchestrator } from "../src/orchestrator.ts";
import { hostSandbox } from "../src/sandbox.ts";
import { beadsTracker } from "../src/tracker.ts";
import { gitWorkspace } from "../src/workspace.ts";

export interface PlanTicket {
  key: string;
  title: string;
  blockedBy?: string[];
  acceptance?: string;
}

const GIT = ["-c", "user.name=test", "-c", "user.email=test@localhost"];
const BD_ENV = { ...process.env, BD_NON_INTERACTIVE: "1" };

/**
 * A product workspace in a temp folder: a code repository whose only check is
 * "answer.txt contains ok", and a service repository with a real beads database
 * holding one epic with the given tickets.
 */
export async function fixture(tickets: PlanTicket[]) {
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
    `repos:\n  - id: app\n    url: ${code}\n    commands: { test: "grep -q ok answer.txt" }\n`,
  );
  const plan = {
    nodes: [
      { key: "epic", title: "Epic", type: "epic" },
      ...tickets.map((t) => ({ key: t.key, title: t.title, type: "task", parent_key: "epic", labels: ["repo:app"] })),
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

  /** A fresh orchestrator over the same state, as after a process restart. */
  async function orchestrator(adapter: ProviderAdapter, limits: Partial<Settings["limits"]> = {}) {
    const settings = await loadSettings();
    return createOrchestrator({
      tracker,
      journal,
      adapter,
      sandbox: hostSandbox(),
      workspace: gitWorkspace(dataDir, epicBranch),
      profile: await loadProfile(service),
      settings: { ...settings, limits: { ...settings.limits, ...limits } },
      role: await loadRole("executor"),
      verifier: await loadRole("verifier"),
      dataDir,
      epicId: ids.epic!,
      runId: "test-run",
    });
  }

  /** Runs git in the orchestrator's clone of the code repository. */
  const git = (...args: string[]) => execOk("git", args, { cwd: join(dataDir, "repos", "app") });

  return { ids, tracker, journal, orchestrator, git, epicBranch };
}

/** The verifier verdict (design 11.3) as an agent result. */
export function verdict(
  req: AgentRequest,
  value: "accepted" | "rejected",
  reasonCode: string | null = null,
  findings: { file?: string; note: string }[] = [],
): Partial<AgentResult> {
  const ticket = /^Ticket (\S+):/m.exec(req.task)![1];
  return { resultJson: { ticket, verdict: value, reason_code: reasonCode, findings } };
}

type Act = (req: AgentRequest, call: number) => Promise<Partial<AgentResult> | void>;

/**
 * An agent scripted by the test. `act` is the executor: it does the "work" and may
 * override parts of the result. `verify` is the verifier; it accepts unless scripted otherwise.
 */
export function fakeAdapter(
  act: Act,
  verify: Act = async () => {},
): ProviderAdapter & { requests: AgentRequest[]; reviews: AgentRequest[] } {
  const requests: AgentRequest[] = [];
  const reviews: AgentRequest[] = [];
  return {
    requests,
    reviews,
    async run(req) {
      const isVerifier = req.role.id === "verifier";
      const calls = isVerifier ? reviews : requests;
      calls.push(req);
      const override = (await (isVerifier ? verify : act)(req, calls.length)) ?? {};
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
