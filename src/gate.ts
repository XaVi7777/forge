import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { exec } from "./exec.ts";
import type { Settings } from "./config.ts";

export interface GateVerdict {
  verdict: "pass" | "fail";
  reasonCode: string | null;
  evidencePath: string;
}

/**
 * The ticket gate (gate 5): runs the project profile's check commands in `workdir`
 * and stops at the first failure. The full output is saved as evidence.
 */
export async function ticketGate(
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
    const r = await exec("sh", ["-c", command], { cwd: workdir, timeoutMs });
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
