import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Settings } from "./config.ts";
import type { Sandbox } from "./sandbox.ts";

export interface GateVerdict {
  verdict: "pass" | "fail";
  reasonCode: string | null;
  evidencePath: string;
}

/**
 * The ticket gate (gate 5): runs the project profile's check commands in the sandbox
 * and stops at the first failure. The full output is saved as evidence.
 */
export async function ticketGate(
  sandbox: Sandbox,
  workdir: string,
  commands: Record<string, string>,
  steps: Settings["ticket_gate"],
  evidencePath: string,
  timeoutMs: number,
): Promise<GateVerdict> {
  let log = "";
  let reasonCode: string | null = null;
  for (const step of steps) {
    const command = commands[step.command];
    if (!command) continue;
    const r = await sandbox.run(workdir, ["sh", "-c", command], { timeoutMs });
    log += `$ ${command}\n${r.stdout}${r.stderr}\n[exit ${r.timedOut ? "timeout" : r.code}]\n\n`;
    if (r.code !== 0) {
      reasonCode = step.reason;
      break;
    }
  }
  await mkdir(dirname(evidencePath), { recursive: true });
  await writeFile(evidencePath, log);
  return { verdict: reasonCode ? "fail" : "pass", reasonCode, evidencePath };
}
