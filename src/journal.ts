import { DatabaseSync } from "node:sqlite";

export interface AgentCall {
  run_id: string;
  epic_id: string;
  ticket_id: string | null;
  repo: string | null;
  role: string;
  model: string;
  account_id: string;
  attempt: number;
  started_at: string;
  duration_s: number;
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_cache: number | null;
  api_price_usd: number | null;
  outcome: "ok" | "fail" | "crash" | "limit";
  reason_code: string | null;
}

export interface GateResult {
  run_id: string;
  ticket_id: string;
  gate: number;
  verdict: "pass" | "fail";
  reason_code: string | null;
  evidence_path: string | null;
  at: string;
}

/** A document of the knowledge base a run worked from (design 9.1). */
export interface KnowledgeRecord {
  run_id: string;
  source_id: string;
  document_id: string;
  title: string;
  updated_at: string | null;
  sha256: string;
  at: string;
}

/** The event journal (design section 10). Written by the orchestrator only (FR-64). */
export interface Journal {
  agentCall(row: AgentCall): void;
  gateResult(row: GateResult): void;
  knowledgeDocument(row: KnowledgeRecord): void;
  agentCalls(ticketId: string): AgentCall[];
  gateResults(ticketId: string): GateResult[];
  knowledgeDocuments(runId: string): KnowledgeRecord[];
  /** Cost of a ticket over all its attempts. */
  ticketTotals(ticketId: string): { tokens: number; api_price_usd: number; calls: number };
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_calls (
  id            INTEGER PRIMARY KEY,
  run_id        TEXT NOT NULL,
  epic_id       TEXT NOT NULL,
  ticket_id     TEXT,
  repo          TEXT,
  role          TEXT NOT NULL,
  model         TEXT NOT NULL,
  account_id    TEXT NOT NULL,
  attempt       INTEGER NOT NULL,
  started_at    TEXT NOT NULL,
  duration_s    INTEGER NOT NULL,
  tokens_in     INTEGER,
  tokens_out    INTEGER,
  tokens_cache  INTEGER,
  api_price_usd REAL,
  outcome       TEXT NOT NULL,
  reason_code   TEXT
);
CREATE TABLE IF NOT EXISTS gate_results (
  id INTEGER PRIMARY KEY, run_id TEXT, ticket_id TEXT, gate INTEGER,
  verdict TEXT, reason_code TEXT, evidence_path TEXT, at TEXT
);
CREATE TABLE IF NOT EXISTS knowledge_documents (
  run_id TEXT, source_id TEXT, document_id TEXT, title TEXT,
  updated_at TEXT, sha256 TEXT, at TEXT
);`;

function insert(db: DatabaseSync, table: string, row: object): void {
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
    ...Object.values(row),
  );
}

export function openJournal(path: string): Journal {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return {
    agentCall: (row) => insert(db, "agent_calls", row),
    gateResult: (row) => insert(db, "gate_results", row),
    knowledgeDocument: (row) => insert(db, "knowledge_documents", row),
    agentCalls: (ticketId) =>
      db.prepare("SELECT * FROM agent_calls WHERE ticket_id = ? ORDER BY id").all(ticketId) as unknown as AgentCall[],
    gateResults: (ticketId) =>
      db.prepare("SELECT * FROM gate_results WHERE ticket_id = ? ORDER BY id").all(ticketId) as unknown as GateResult[],
    knowledgeDocuments: (runId) =>
      db.prepare("SELECT * FROM knowledge_documents WHERE run_id = ? ORDER BY rowid").all(runId) as unknown as KnowledgeRecord[],
    ticketTotals: (ticketId) =>
      db
        .prepare(
          `SELECT COALESCE(SUM(COALESCE(tokens_in,0) + COALESCE(tokens_out,0) + COALESCE(tokens_cache,0)), 0) AS tokens,
                  COALESCE(SUM(api_price_usd), 0) AS api_price_usd, COUNT(*) AS calls
           FROM agent_calls WHERE ticket_id = ?`,
        )
        .get(ticketId) as unknown as { tokens: number; api_price_usd: number; calls: number },
    close: () => db.close(),
  };
}
