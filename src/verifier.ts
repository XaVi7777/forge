import type { RoleSpec } from "./config.ts";
import type { Ticket } from "./tracker.ts";

/** The verifier verdict (design 11.3). */
export interface Verdict {
  ticket: string;
  verdict: "accepted" | "rejected";
  reason_code: string | null;
  findings: { scenario?: string; file?: string; note: string; /** Left as it is by an acceptance, to be repaired at the end of the epic. */ small?: boolean }[];
}

/** Reason codes a rejection may carry: data in the role's output schema, not code (FR-28). */
function reasonCodes(role: RoleSpec): string[] {
  const codes = (role.output_schema as any)?.properties?.reason_code?.enum;
  return Array.isArray(codes) ? codes.filter((c) => typeof c === "string") : [];
}

/** The file in the verifier's working folder that holds the diff. Never committed: the folder is reset after the call. */
export const DIFF_FILE = ".forge-review.diff";

/**
 * The verifier's whole input (FR-21): the ticket and the diff, nothing from the
 * executor's conversation or from earlier attempts. The diff can be larger than
 * a task may be, so the task only names the file it is in.
 */
export function verifierTask(role: RoleSpec, ticket: Ticket, documents?: string, rules?: string): string {
  const parts = [role.goal, ...role.instructions.map((i) => `- ${i}`), "", `Ticket ${ticket.id}: ${ticket.title}`];
  if (ticket.description) parts.push("", ticket.description);
  if (ticket.acceptance) parts.push("", "Acceptance criteria:", ticket.acceptance);
  if (documents) parts.push("", documents, "A diff that contradicts these documents does not meet the criteria.");
  if (rules) parts.push("", rules);
  parts.push(
    "",
    `The diff of the ticket branch against the epic branch is in the file ${DIFF_FILE} in the current directory. ` +
      "Read it first; it is not part of the ticket's changes.",
    "",
    `Return the verdict as JSON: {"ticket": "${ticket.id}", "verdict": "accepted" | "rejected", ` +
      `"reason_code": null | ${reasonCodes(role).map((c) => `"${c}"`).join(" | ")}, ` +
      `"findings": [{"file": "...", "note": "...", "small": true | false}]}`,
  );
  return parts.join("\n");
}

/**
 * Checks an agent's structured result as a verdict for this ticket. Anything that is
 * not exactly an acceptance or a rejection with a known reason code is no verdict (null).
 */
export function parseVerdict(value: unknown, ticketId: string, role: RoleSpec): Verdict | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.ticket !== ticketId) return null;
  if (!Array.isArray(v.findings) || !v.findings.every((f) => typeof f?.note === "string" && ["undefined", "boolean"].includes(typeof f.small))) return null;
  const accepted = v.verdict === "accepted" && v.reason_code === null;
  const rejected = v.verdict === "rejected" && typeof v.reason_code === "string" && reasonCodes(role).includes(v.reason_code);
  return accepted || rejected ? (v as unknown as Verdict) : null;
}
