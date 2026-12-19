import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;

/**
 * Makes this process the only orchestrator of the data folder (FR-2, design section 5): tickets in
 * review and in the merge queue have no lease, so two orchestrators would work on them twice.
 * The lock is an exclusive SQLite transaction on `orchestrator.lock`, held through an open file,
 * so the operating system drops it when the process dies and a stale lock cannot exist.
 * Throws if another live process holds it. Returns a function that gives the lock up.
 */
export function lockDataDir(dataDir: string): () => void {
  const db = new DatabaseSync(join(dataDir, "orchestrator.lock"));
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    if ((e as { errcode?: number }).errcode !== SQLITE_BUSY) throw e;
    throw new Error(`Another orchestrator is already working on the data folder ${dataDir}. Stop it first, or use another data folder.`);
  }
  return () => db.close();
}
