import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { glob, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execOk } from "./exec.ts";
import type { LinearClient, LinearQuery } from "./linear.ts";
import { KNOWLEDGE_DIR } from "./sandbox.ts";

/** An entry of `knowledge` in the project profile (design 9.1, 11.1). */
export interface KnowledgeSource {
  id: string;
  /** The roles that get its documents. */
  roles: string[];
  linear?: LinearQuery;
  /** A glob in the product service repository, or in `repo`. */
  files?: string;
  /** Another git repository to take `files` from: read by the orchestrator, agents get only the files. */
  repo?: string;
  /** The branch or tag of `repo`; without it, the default branch. */
  ref?: string;
  /** Only documents that begin with this text are given to agents. */
  starts_with?: string;
}

export interface KnowledgeDocument {
  source: string;
  /** The id in Linear, or the path in the service repository. */
  id: string;
  title: string;
  updated_at: string | null;
  sha256: string;
  text: string;
}

/** The product documents agents of an epic work from (FR-72): a snapshot a human has agreed to. */
export interface Knowledge {
  documents(): KnowledgeDocument[];
  /** The folder with the documents of a role and their index, or undefined if it gets none. */
  dirFor(roleId: string): string | undefined;
  /**
   * What a task of the role says about the documents: where the ones a ticket names are, or where the
   * index is. The documents themselves stay out of it (NFR-9). Undefined if the role gets none.
   */
  note(roleId: string, names: string[]): string | undefined;
  /** Those of the names that no document has. A name is the path of a file or the beginning of a title, such as ADR-0003. */
  missing(names: string[]): string[];
  /**
   * How the sources differ from the snapshot now, one line per document. Empty if they do not, or if
   * a human chose to keep the snapshot over exactly this difference. Throws if a source cannot be read.
   */
  changes(): Promise<string[]>;
}

export interface KnowledgeOptions {
  sources: KnowledgeSource[];
  /** Where the snapshot of the epic is kept. */
  dir: string;
  serviceDir: string;
  /** Called only if a source is in Linear. */
  linear: () => Pick<LinearClient, "documents">;
  /** A human's answer to a change: take the new versions, or go on with the snapshot. */
  decision?: "accept" | "keep";
  /** What git needs to read a private `repo`. */
  gitEnv?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

/** Enough to tell whether a document concerns a ticket. */
const GIST_CHARS = 200;

interface Snapshot {
  documents: KnowledgeDocument[];
  /** The fingerprint of the newer versions a human decided not to take. */
  kept?: string;
}

function checkSources(sources: KnowledgeSource[]): void {
  const seen = new Set<string>();
  for (const s of sources) {
    const fail = (why: string) => {
      throw new Error(`product.yaml, knowledge source ${s.id}: ${why}`);
    };
    if (!/^[\w-]+$/.test(s.id ?? "")) fail("the id must consist of letters, digits, - and _");
    if (seen.has(s.id)) fail("the id is used twice");
    seen.add(s.id);
    if (!Array.isArray(s.roles) || !s.roles.every((r) => /^[\w-]+$/.test(r)) || s.roles.length === 0) fail("roles must list role ids");
    if (s.repo && !s.files) fail("repo needs files");
    if (s.ref && !s.repo) fail("ref needs repo");
    if (Boolean(s.linear) === Boolean(s.files)) fail("needs either linear or files");
    if (s.files && /^([/\\]|\w:)|(^|[/\\])\.\.([/\\]|$)/.test(s.files)) fail(`files must stay inside the ${s.repo ? "" : "service "}repository`);
    if (s.linear && [s.linear.document, s.linear.project, s.linear.issue].filter(Boolean).length !== 1) {
      fail("linear needs exactly one of document, project, issue");
    }
  }
}

const key = (d: KnowledgeDocument) => `${d.source}\n${d.id}`;
const fingerprint = (docs: KnowledgeDocument[]) =>
  createHash("sha256").update(docs.map((d) => `${key(d)}\n${d.sha256}`).sort().join("\n\n")).digest("hex");

/** A document's path inside a role's folder. A file keeps its path; a Linear title becomes a file name on any system. */
function pathOf(doc: KnowledgeDocument, inLinear: boolean): string {
  if (!inLinear) return `${doc.source}/${doc.id}`;
  const name = doc.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 80);
  return `${doc.source}/${name}-${doc.id.slice(0, 8)}.md`;
}

const isNamed = (doc: KnowledgeDocument, name: string) =>
  doc.id === name || (doc.title.startsWith(name) && !/^[\p{L}\p{N}]/u.test(doc.title.slice(name.length)));

/**
 * What a Markdown document is about, in a line: its `**Summary:**`, or the beginning of its first
 * paragraph after headings, tables, code and lines such as `**Status:** accepted`.
 */
function gist(text: string): string | undefined {
  const summary = text.match(/^\*\*Summary:\*\*(.+)$/m)?.[1];
  const paragraph = text.replace(/^```.*?^```/gms, "").split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(#|\||---|\*\*[^*]+:\*\*)/.test(p));
  const line = (summary ?? paragraph)?.replace(/^\s*[*-] /gm, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  return line && line.length > GIST_CHARS ? line.slice(0, GIST_CHARS).replace(/\S*$/, "…") : line;
}

/**
 * Opens the knowledge base of an epic. The first time it reads the sources and saves the snapshot;
 * later it uses the snapshot, unless `decision` says otherwise.
 */
export async function openKnowledge(opts: KnowledgeOptions): Promise<Knowledge> {
  const { sources, dir } = opts;
  const log = opts.log ?? (() => {});
  checkSources(sources);
  const linear = sources.some((s) => s.linear) ? opts.linear() : undefined;

  async function read(source: KnowledgeSource): Promise<KnowledgeDocument[]> {
    const doc = (id: string, title: string, updated_at: string | null, text: string): KnowledgeDocument => ({
      source: source.id, id, title, updated_at, sha256: createHash("sha256").update(text).digest("hex"), text,
    });
    if (source.linear) {
      return (await linear!.documents(source.linear)).map((d) => doc(d.id, d.title, d.updatedAt, d.content ?? ""));
    }
    if (!source.repo) return files(opts.serviceDir);
    // Links are checked out as plain files: one must not lead to a file of this computer.
    const clone = await mkdtemp(join(tmpdir(), "forge-source-"));
    try {
      await execOk("git", ["-c", "core.autocrlf=false", "-c", "core.symlinks=false", "clone", "-c", "core.symlinks=false", "-q", "--depth", "1", ...(source.ref ? ["--branch", source.ref] : []), "--", source.repo, clone], { env: { ...process.env, ...opts.gitEnv } });
      return await files(clone);
    } finally {
      await rm(clone, { recursive: true, force: true });
    }

    async function files(root: string): Promise<KnowledgeDocument[]> {
      const docs: KnowledgeDocument[] = [];
      for await (const f of glob(source.files!, { cwd: root })) {
        const path = join(root, f);
        if (!(await stat(path)).isFile()) continue;
        const id = f.replaceAll("\\", "/");
        docs.push(doc(id, id, null, await readFile(path, "utf8")));
      }
      return docs;
    }
  }

  async function fetchAll(): Promise<{ documents: KnowledgeDocument[]; skipped: KnowledgeDocument[]; empty: string[] }> {
    const all = await Promise.all(sources.map(async (source) => ({ source, docs: await read(source) })));
    const given = ({ source, docs }: (typeof all)[number]) =>
      docs.filter((d) => !source.starts_with || d.text.trimStart().startsWith(source.starts_with));
    const documents = all.flatMap(given).sort((a, b) => a.source.localeCompare(b.source) || a.title.localeCompare(b.title));
    return {
      documents,
      skipped: all.flatMap((a) => a.docs.filter((d) => !given(a).includes(d))),
      empty: all.filter((a) => given(a).length === 0).map((a) => a.source.id),
    };
  }

  const path = join(dir, "snapshot.json");
  async function save(snapshot: Snapshot): Promise<Snapshot> {
    await mkdir(dir, { recursive: true });
    await writeFile(`${path}.tmp`, JSON.stringify(snapshot, null, 2));
    await rename(`${path}.tmp`, path);
    return snapshot;
  }

  let snapshot: Snapshot | undefined = existsSync(path) ? JSON.parse(await readFile(path, "utf8")) : undefined;
  if (!snapshot || opts.decision) {
    const now = await fetchAll();
    if (snapshot && opts.decision === "keep") {
      snapshot = await save({ ...snapshot, kept: fingerprint(now.documents) });
    } else {
      if (now.empty.length > 0) throw new Error(`No documents for the knowledge source ${now.empty.join(", ")}: check it in product.yaml`);
      for (const d of now.skipped) log(`not given to agents, it does not begin as its source requires: ${d.title}`);
      snapshot = await save({ documents: now.documents });
    }
  }
  const { documents, kept } = snapshot;

  // The folders of the roles follow from the snapshot and the profile, so they are written anew every time.
  const roleDir = (role: string) => join(dir, "roles", role);
  await rm(join(dir, "roles"), { recursive: true, force: true });
  const roles = new Map<string, { doc: KnowledgeDocument; file: string }[]>();
  for (const role of new Set(sources.flatMap((s) => s.roles))) {
    const own = sources.filter((s) => s.roles.includes(role));
    const index = ["# Product documents", ""];
    const given: { doc: KnowledgeDocument; file: string }[] = [];
    for (const doc of documents) {
      const source = own.find((s) => s.id === doc.source);
      if (!source) continue;
      const file = pathOf(doc, Boolean(source.linear));
      await mkdir(dirname(join(roleDir(role), file)), { recursive: true });
      await writeFile(join(roleDir(role), file), doc.text);
      given.push({ doc, file });
      index.push(`- ${source.id}: ${doc.title} — \`${file}\``);
      const about = file.endsWith(".md") ? gist(doc.text) : undefined;
      if (about) index.push(`  ${about}`);
    }
    if (given.length === 0) continue;
    await writeFile(join(roleDir(role), "index.md"), index.join("\n") + "\n");
    roles.set(role, given);
  }

  return {
    documents: () => documents,
    dirFor: (role) => (roles.has(role) ? roleDir(role) : undefined),
    note(role, names) {
      const given = roles.get(role);
      if (!given) return undefined;
      const where = `The product's documents (decisions, requirements, contracts) are in ${KNOWLEDGE_DIR}, read-only. `;
      const named = given.filter(({ doc }) => names.some((n) => isNamed(doc, n)));
      if (named.length === 0) return `${where}Read ${KNOWLEDGE_DIR}/index.md first, then every document that concerns this ticket, and follow them.`;
      return [
        `${where}Read these, which concern this ticket, and follow them:`,
        ...named.map(({ doc, file }) => `- ${doc.title} — ${KNOWLEDGE_DIR}/${file}`),
        `The rest are listed in ${KNOWLEDGE_DIR}/index.md; look there only if these leave a question open.`,
      ].join("\n");
    },
    missing: (names) => names.filter((n) => !documents.some((d) => isNamed(d, n))),
    async changes() {
      const now = (await fetchAll()).documents;
      if ([fingerprint(documents), kept].includes(fingerprint(now))) return [];
      const before = new Map(documents.map((d) => [key(d), d]));
      const after = new Map(now.map((d) => [key(d), d]));
      return [
        ...now.filter((d) => before.has(key(d)) && before.get(key(d))!.sha256 !== d.sha256).map((d) => `changed: ${d.title}`),
        ...now.filter((d) => !before.has(key(d))).map((d) => `added: ${d.title}`),
        ...documents.filter((d) => !after.has(key(d))).map((d) => `gone: ${d.title}`),
      ];
    },
  };
}
