import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { openKeys } from "../src/env.ts";
import { execOk } from "../src/exec.ts";
import { openKnowledge, type KnowledgeOptions, type KnowledgeSource } from "../src/knowledge.ts";
import { linearClient, type LinearDocument, type LinearQuery } from "../src/linear.ts";
import { answer, fakeAdapter, fixture } from "./helpers.ts";

const ACCEPTED = "**Status:** accepted";
const adr = (n: number, text: string): LinearDocument => ({
  id: `0000000${n}-aaaa`, title: `ADR-000${n}: Decision/${n}`, content: text, updatedAt: "2026-12-23T00:00:00.000Z",
});
const ADRS: KnowledgeSource = { id: "adr", roles: ["executor", "verifier"], linear: { project: "p", title_prefix: "ADR-" }, starts_with: ACCEPTED };

/** A Linear the test edits: `docs` is what every query answers with; an Error makes Linear unreachable. */
async function base(sources: KnowledgeSource[], docs: LinearDocument[]) {
  const root = await mkdtemp(join(tmpdir(), "forge-knowledge-"));
  const linear = { docs: docs as LinearDocument[] | Error, queries: [] as LinearQuery[] };
  const client = {
    async documents(q: LinearQuery) {
      linear.queries.push(q);
      if (linear.docs instanceof Error) throw linear.docs;
      return linear.docs;
    },
  };
  const log: string[] = [];
  const open = (extra: Partial<KnowledgeOptions> = {}) =>
    openKnowledge({ sources, dir: join(root, "knowledge"), serviceDir: root, linear: () => client, log: (m) => log.push(m), ...extra });
  return { root, linear, log, open };
}

test("each role gets the documents of its sources and an index; a decision that is not accepted reaches nobody", async () => {
  const b = await base(
    [ADRS, { id: "contracts", roles: ["planner", "executor"], files: "contracts/**" }],
    [adr(1, `${ACCEPTED} 2026\n\nUse Postgres.`), adr(2, "**Status:** proposed\n\nUse Mongo.")],
  );
  await mkdir(join(b.root, "contracts", "v1"), { recursive: true });
  await writeFile(join(b.root, "contracts", "v1", "api.yaml"), "openapi: 3.1.0\n");
  const k = await b.open();

  assert.deepEqual(b.linear.queries, [ADRS.linear]);
  const index = await readFile(join(k.dirFor("executor")!, "index.md"), "utf8");
  const paths = [...index.matchAll(/`(.+?)`/g)].map((m) => m[1]!);
  assert.deepEqual(paths, ["adr/ADR-0001-Decision-1-00000001.md", "contracts/contracts/v1/api.yaml"]);
  assert.match(await readFile(join(k.dirFor("executor")!, paths[0]!), "utf8"), /Use Postgres/);
  assert.equal(await readFile(join(k.dirFor("executor")!, paths[1]!), "utf8"), "openapi: 3.1.0\n");

  assert.doesNotMatch(await readFile(join(k.dirFor("verifier")!, "index.md"), "utf8"), /contracts/);
  assert.doesNotMatch(await readFile(join(k.dirFor("planner")!, "index.md"), "utf8"), /ADR/);
  assert.equal(k.dirFor("qa"), undefined);
  assert.doesNotMatch(index, /ADR-0002/);
  assert.match(b.log.join("\n"), /ADR-0002/, "the log names what was left out");
});

test("the index says in a line what each document is about", async () => {
  const link = "[MOD-1](https://linear.app/x)";
  const b = await base([ADRS, { id: "contracts", roles: ["executor"], files: "contracts/**" }], [
    adr(1, `${ACCEPTED} (decision in ${link}).\n\n## Context\n\nThe api has no\nerror format, see ${link}.\n\nMore.`),
    adr(2, `${ACCEPTED}\n\n**Summary:** One format for errors.\n\n## Context\n\nLong story.`),
    adr(3, `${ACCEPTED}\n\n## Decision\n\n\`\`\`\ncode\n\`\`\`\n\n| a |\n| -- |\n\n* **Web:** ${"word ".repeat(100)}`),
    adr(4, ACCEPTED),
  ]);
  await mkdir(join(b.root, "contracts"));
  await writeFile(join(b.root, "contracts", "api.yaml"), "openapi: 3.1.0\n");
  const lines = (await readFile(join((await b.open()).dirFor("executor")!, "index.md"), "utf8")).trimEnd().split("\n").slice(2);

  assert.deepEqual(lines.slice(0, 4).filter((_, i) => i % 2), ["  The api has no error format, see MOD-1.", "  One format for errors."]);
  assert.match(lines[5]!, /^  \*\*Web:\*\* word .{100,190}word …$/);
  assert.match(lines[6]!, /ADR-0004/);
  assert.match(lines[7]!, /api\.yaml/, "nothing to say about a document without prose or a file that is not Markdown");
  assert.equal(lines.length, 8);
});

test("a task names the documents of its ticket, and only the index if the ticket names none", async () => {
  const b = await base([{ ...ADRS, roles: ["executor"] }, { id: "contracts", roles: ["verifier"], files: "contracts/**" }], [adr(1, ACCEPTED), adr(2, ACCEPTED)]);
  await mkdir(join(b.root, "contracts"));
  await writeFile(join(b.root, "contracts", "api.yaml"), "openapi: 3.1.0\n");
  const k = await b.open();

  const named = k.note("executor", ["ADR-0002", "contracts/api.yaml"])!;
  assert.match(named, /ADR-0002: Decision\/2 — \/knowledge\/adr\/ADR-0002-Decision-2-00000002\.md/);
  assert.doesNotMatch(named, /ADR-0001|api\.yaml/, "neither the others nor what the role does not get");
  assert.match(k.note("verifier", ["ADR-0002", "contracts/api.yaml"])!, /\/knowledge\/contracts\/contracts\/api\.yaml/);
  assert.match(k.note("executor", [])!, /Read \/knowledge\/index\.md first/);
  assert.match(k.note("verifier", ["ADR-0002"])!, /Read \/knowledge\/index\.md first/);
  assert.equal(k.note("qa", ["ADR-0002"]), undefined);

  assert.deepEqual(k.missing(["ADR-0001", "contracts/api.yaml", "ADR-000", "ADR-0009"]), ["ADR-000", "ADR-0009"]);
});

test("agents keep the snapshot until a human accepts the new version, or keeps the old one", async () => {
  const b = await base([ADRS], [adr(1, `${ACCEPTED}\nold`), adr(2, `${ACCEPTED}\nstays`)]);
  assert.deepEqual(await (await b.open()).changes(), []);

  b.linear.docs = [{ ...adr(1, `${ACCEPTED}\nold`), updatedAt: "2027-01-01T00:00:00.000Z" }, adr(2, `${ACCEPTED}\nstays`)];
  assert.deepEqual(await (await b.open()).changes(), [], "a new date with the same text is not a change");

  b.linear.docs = [adr(1, `${ACCEPTED}\nnew`), adr(2, "**Status:** superseded"), adr(3, `${ACCEPTED}\nmore`)];
  const reopened = await b.open();
  assert.deepEqual(await reopened.changes(), ["changed: ADR-0001: Decision/1", "added: ADR-0003: Decision/3", "gone: ADR-0002: Decision/2"]);
  assert.match(reopened.documents()[0]!.text, /old/);

  const kept = await b.open({ decision: "keep" });
  assert.deepEqual(await kept.changes(), []);
  assert.match(kept.documents()[0]!.text, /old/);
  assert.deepEqual(await (await b.open()).changes(), [], "the answer survives a restart");
  b.linear.docs = [adr(1, `${ACCEPTED}\nnewer still`)];
  assert.equal((await (await b.open()).changes()).length, 2, "but covers only the change it was given for");

  const accepted = await b.open({ decision: "accept" });
  assert.deepEqual(await accepted.changes(), []);
  assert.deepEqual(accepted.documents().map((d) => d.text), [`${ACCEPTED}\nnewer still`]);
});

test("a source that cannot be read or gives nothing stops the first run; later the snapshot serves", async () => {
  const b = await base([ADRS], [adr(1, "**Status:** proposed")]);
  await assert.rejects(b.open(), /No documents for the knowledge source adr/);
  b.linear.docs = new Error("Linear is unreachable");
  await assert.rejects(b.open(), /unreachable/);
  b.linear.docs = [adr(1, ACCEPTED)];
  await b.open();
  b.linear.docs = new Error("Linear is unreachable");
  const later = await b.open();
  assert.equal(later.documents().length, 1);
  await assert.rejects(later.changes(), /unreachable/);
});

test("a mistake in the profile is explained", async () => {
  const open = async (s: object) => (await base([{ id: "x", roles: ["executor"], ...s } as KnowledgeSource], [])).open();
  await assert.rejects(open({}), /source x: needs either linear or files/);
  await assert.rejects(open({ linear: { title_prefix: "ADR-" } }), /exactly one of document, project, issue/);
  await assert.rejects(open({ files: "../other/**" }), /inside the service repository/);
  await assert.rejects(open({ files: "a", roles: [] }), /roles/);
});

test("Linear is asked page by page with the key, and errors do not show it", async () => {
  const seen: { auth?: string; variables: any }[] = [];
  let answerWith: { status: number; body: unknown } | undefined;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { variables } = JSON.parse(text);
    seen.push({ auth: req.headers.authorization, variables });
    const page = variables.after ? { nodes: [adr(2, "b")], pageInfo: { hasNextPage: false, endCursor: null } } : { nodes: [adr(1, "a")], pageInfo: { hasNextPage: true, endCursor: "c1" } };
    res.writeHead(answerWith?.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(answerWith?.body ?? { data: { documents: page } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = linearClient("lin_api_secret", url);
  try {
    const docs = await client.documents({ project: "p", title_prefix: "ADR-" });
    assert.deepEqual(docs.map((d) => d.content), ["a", "b"]);
    assert.deepEqual(seen.map((s) => [s.auth, s.variables.after]), [["lin_api_secret", null], ["lin_api_secret", "c1"]]);
    assert.deepEqual(seen[0]!.variables.filter, { project: { id: { eq: "p" } }, title: { startsWith: "ADR-" } });

    answerWith = { status: 200, body: { data: { issue: { identifier: "MOD-27", title: "Sign-in", description: null, url: "u", comments: { nodes: [
      { body: "too slow", createdAt: "2026-12-30T18:00:00.000Z" }, { body: "read all", createdAt: "2026-12-30T10:00:00.000Z" },
    ] } } } } };
    assert.deepEqual(await client.feature("MOD-27"), { id: "MOD-27", title: "Sign-in", description: "", url: "u", comments: ["read all", "too slow"] }, "the oldest first");

    const failure = async () => client.documents({ document: "d" }).then(() => assert.fail(), (e: Error) => e.message);
    answerWith = { status: 401, body: {} };
    assert.match(await failure(), /refused the key: check LINEAR_API_KEY/);
    answerWith = { status: 400, body: { errors: [{ message: "Entity not found" }] } };
    assert.match(await failure(), /\(400\): Entity not found/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
  await assert.rejects(client.documents({ document: "d" }), (e: Error) => /unreachable/.test(e.message) && !/secret/.test(e.message));
  // A name with two addresses, none of which answers.
  const nobody = linearClient("k", url.replace("127.0.0.1", "localhost"));
  await assert.rejects(nobody.documents({ document: "d" }), /unreachable: .*ECONNREFUSED/);
});

test("documents can come from another repository, at the version the profile names", async () => {
  const root = await mkdtemp(join(tmpdir(), "forge-knowledge-"));
  const other = join(root, "core");
  const git = (...args: string[]) => execOk("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: other });
  await mkdir(join(other, ".github"), { recursive: true });
  await writeFile(join(other, "README.md"), "First");
  await writeFile(join(other, ".github", "build.yml"), "build");
  await writeFile(join(other, "secret.txt"), "not asked for");
  await git("init", "-q");
  await git("add", "-A");
  await git("commit", "-q", "-m", "1");
  await git("tag", "v1");
  await writeFile(join(other, "README.md"), "Second");
  await git("commit", "-q", "-a", "-m", "2");
  let opened = 0; // each in its own folder: a kept copy would stand in for a source that cannot be read
  const open = (extra: object) => openKnowledge({
    sources: [{ id: "core", repo: other, files: "{README.md,.github/build.yml}", roles: ["planner"], ...extra }],
    dir: join(root, "knowledge", `${++opened}`), serviceDir: root, linear: () => { throw new Error("no Linear"); },
  });
  const pinned = await open({ ref: "v1" });
  assert.deepEqual(pinned.documents().map((d) => [d.title, d.text]), [[".github/build.yml", "build"], ["README.md", "First"]]);
  assert.deepEqual(await pinned.changes(), []);
  const newest = await open({});
  assert.equal(newest.documents().at(-1)!.text, "Second");
  await writeFile(join(other, "README.md"), "Third");
  await git("commit", "-q", "-a", "-m", "3");
  assert.deepEqual(await newest.changes(), ["changed: README.md"]);
  await assert.rejects(open({ ref: "v9" }), /v9/);
  await assert.rejects(open({ files: undefined }), /repo needs files/);
});

test("issues to choose from, comments, answers and statuses go through the Linear API", async () => {
  const sent: { query: string; variables: any }[] = [];
  const comments: any[] = [];
  const issues: any[] = [];
  const links: any[] = [];
  const node = (n: number, over: object) => ({
    identifier: `MOD-${n}`, title: "T", description: null, url: "u", priorityLabel: "High", project: null, assignee: null, labels: { nodes: [{ name: "Epic" }] },
    inverseRelations: { nodes: [] }, ...over,
  });
  const by = (n: number, type: string, state: string) => ({ type, issue: { id: `u${n}`, identifier: `MOD-${n}`, title: "B", description: null, labels: { nodes: [] }, state: { type: state, name: "Todo" } } });
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { query, variables } = JSON.parse(text);
    sent.push({ query, variables });
    const data = (): unknown => {
      if (query.includes("users(")) return { users: { nodes: variables.name === "artem" ? [{ id: "u-artem", url: "https://linear.app/x/profiles/artem" }] : [] } };
      if (query.includes("issueCreate")) return issues.push(variables.input), { issueCreate: { success: true } };
      if (query.includes("issueRelationCreate")) return links.push(variables.input), { issueRelationCreate: { success: true } };
      if (query.includes("issueLabels")) return { teams: { nodes: [{ id: "t1" }] }, issueLabels: { nodes: variables.label === "Customer" ? [{ id: "l1" }] : [] } };
      if (variables.ids) return { issues: { nodes: [
        { id: "q1", title: "Discount", description: "How much?", state: { type: "completed" }, comments: { nodes: [{ body: "5 percent", createdAt: "2026-12-28" }] } },
        { id: "q2", title: "Open", description: "", state: { type: "unstarted" }, comments: { nodes: [] } },
      ] } };
      if (query.includes("relations {")) return { issues: { nodes: issues.filter((i) => i.id === variables.id).map(() => ({ id: "x", relations: { nodes: links } })) } };
      if (query.includes("labelIds")) return { teams: { nodes: [{ id: "t1" }] }, issue: { labelIds: ["l7"], project: { id: "p7" } } };
      if (query.includes("{ id inverseRelations")) return { issues: { nodes: issues.filter((i) => i.id === variables.id).map(() => ({ id: "x", inverseRelations: { nodes: links } })) } };
      if (query.includes("commentCreate")) return comments.push(variables.input), { commentCreate: { success: true } };
      if (query.includes("issueUpdate")) return { issueUpdate: { success: true } };
      if (query.includes("parent:")) return { comments: { nodes: [
        { id: "2", body: "second", createdAt: "2026-12-28T02:00:00Z", user: { id: "x" } }, { id: "3", body: "a bot", createdAt: "2026-12-28T03:00:00Z", user: null },
        { id: "1", body: "first", createdAt: "2026-12-28T01:00:00Z", user: { id: "x" } },
      ] } };
      if (variables.issues) return { comments: { nodes: [["b", "02"], ["a", "01"]].map(([body, day]) => ({ body, createdAt: `2026-12-${day}`, issue: { id: variables.issues[0] } })) } };
      if (query.includes("comments(")) return { comments: { nodes: comments.filter((c) => c.id === variables.id) } };
      if (query.includes("states")) return { issue: { id: "uuid", team: { states: { nodes: [{ id: "s1", name: "In Progress" }] } } } };
      const nodes = variables.after
        ? [node(3, { assignee: { isMe: false } }), node(4, { assignee: { isMe: true } })]
        : [node(1, { inverseRelations: { nodes: [by(8, "blocks", "unstarted"), by(9, "blocks", "completed"), by(7, "related", "unstarted")] } })];
      return { issues: { nodes, pageInfo: { hasNextPage: !variables.after, endCursor: "c1" } } };
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: data() }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const client = linearClient("k", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    const found = await client.candidates("MOD");
    assert.deepEqual(found.map((c) => [c.id, c.blockedBy.map((b) => b.id), c.taken]), [["MOD-1", ["MOD-8"], false], ["MOD-3", [], true], ["MOD-4", [], false]]);
    assert.deepEqual(found[0]!.blockedBy, [{ id: "MOD-8", title: "B", description: "", labels: [], status: "Todo", comments: ["a", "b"] }]);
    await client.comment("MOD-1", "uuid-1", "Hello");
    await client.comment("MOD-1", "uuid-1", "Hello");
    assert.deepEqual(comments, [{ id: "uuid-1", issueId: "MOD-1", body: "Hello" }], "sent once");
    assert.deepEqual((await client.replies("uuid-1")).map((r) => r.body), ["first", "second"]);
    await client.comment("MOD-1", "uuid-2", "Look", ["artem", "artem"]);
    assert.equal(comments[1].body, "https://linear.app/x/profiles/artem\n\nLook");
    await assert.rejects(client.user("nobody"), /no user with the display name nobody/);
    const q = { id: "q", link: "r", team: "MOD", title: "T", description: "D", label: "Customer", owner: "artem", blocks: "MOD-1" };
    await client.ask(q);
    await client.ask(q);
    assert.deepEqual(issues, [{ id: "q", teamId: "t1", title: "T", description: "D", labelIds: ["l1"], assigneeId: "u-artem" }]);
    assert.deepEqual(links, [{ id: "r", type: "blocks", issueId: "q", relatedIssueId: "MOD-1" }]);
    await assert.rejects(client.ask({ ...q, id: "q9", label: "Nope" }), /no label Nope/);
    const next = { id: "f", link: "fl", team: "MOD", title: "Finish MOD-1: T", description: "D", after: "MOD-1" };
    await client.followUp(next);
    await client.followUp(next);
    assert.deepEqual(issues.slice(1), [{ id: "f", teamId: "t1", title: "Finish MOD-1: T", description: "D", labelIds: ["l7"], projectId: "p7" }]);
    assert.deepEqual(links.slice(1), [{ id: "fl", type: "blocks", issueId: "MOD-1", relatedIssueId: "f" }]);
    assert.deepEqual([...(await client.answers(["q1", "q2"]))], [["q1", "Question: Discount\nHow much?\nAnswer:\n5 percent"]]);
    assert.equal(await client.claim("MOD-1", "claim-1", "Taken by one", "one"), true);
    assert.equal(await client.claim("MOD-1", "claim-1", "Taken by one", "one"), true, "asked again after a crash");
    assert.equal(await client.claim("MOD-1", "claim-1", "Taken by two", "two"), false);
    assert.equal(comments.filter((c) => c.id === "claim-1").length, 1);
    await client.move("MOD-1", "In Progress");
    assert.deepEqual(sent.at(-1)!.variables, { id: "uuid", stateId: "s1" });
    await assert.rejects(client.move("MOD-1", "Review"), /no status Review/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("a key comes from the environment or from .env of the data folder, and a missing one is explained", async () => {
  const dir = await mkdtemp(join(tmpdir(), "forge-env-"));
  assert.throws(() => openKeys(dir, {}).get("LINEAR_API_KEY"), /LINEAR_API_KEY is not set: add a line .*\.env/);
  await writeFile(join(dir, ".env"), "# mine\nLINEAR_API_KEY=from-file\nEMPTY=\n", { mode: 0o600 });
  assert.equal(openKeys(dir, {}).get("LINEAR_API_KEY"), "from-file");
  assert.equal(openKeys(dir, { LINEAR_API_KEY: "from-env" }).get("LINEAR_API_KEY"), "from-env");
  assert.throws(() => openKeys(dir, {}).get("EMPTY"), /EMPTY is not set/);
  if (process.platform === "win32") return; // no permission bits there
  await chmod(join(dir, ".env"), 0o644);
  assert.throws(() => openKeys(dir, {}).get("LINEAR_API_KEY"), /Key file .* must have permissions 600/);
});

test("a run gives agents the documents of their role and records the versions it worked from", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const b = await base([{ ...ADRS, roles: ["executor"] }], [adr(1, `${ACCEPTED}\ntext`)]);
  const knowledge = await b.open();
  const agent = fakeAdapter(async (req) => {
    assert.match(await readFile(join(req.knowledge!, "index.md"), "utf8"), /ADR-0001/);
    await answer(req, "ok\n");
  });
  const orch = await fx.orchestrator(agent, {}, {}, { knowledge });

  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });

  assert.match(agent.requests[0]!.task, /\/knowledge\/index\.md/);
  assert.equal(agent.reviews[0]!.knowledge, undefined);
  assert.doesNotMatch(agent.reviews[0]!.task, /\/knowledge/, "a role without documents is not told about them");
  const [row, ...more] = fx.journal.knowledgeDocuments("test-run");
  assert.deepEqual([row!.title, row!.updated_at, row!.sha256.length, more.length], ["ADR-0001: Decision/1", "2026-12-23T00:00:00.000Z", 64, 0]);
});

test("a ticket gives both agents the documents it names; one that does not exist stops the run before any call", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer", labels: ["doc:ADR-0002"] }]);
  const agent = fakeAdapter((req) => answer(req, "ok\n"));
  const b = await base([ADRS], [adr(1, ACCEPTED)]);
  const only1 = await b.open();
  const id = fx.ids.a!;
  await assert.rejects((await fx.orchestrator(agent, {}, {}, { knowledge: only1 })).run(), new RegExp(`Ticket ${id}: no document ADR-0002`));
  await assert.rejects((await fx.orchestrator(agent)).run(), /no document ADR-0002/, "also when the product has no documents at all");
  assert.equal(agent.requests.length, 0);

  b.linear.docs = [adr(1, ACCEPTED), adr(2, ACCEPTED)];
  assert.equal((await (await fx.orchestrator(agent, {}, {}, { knowledge: only1 })).run()).stopped, "knowledge_changed", "it has just been added");
  const both = await b.open({ decision: "accept" });
  assert.equal((await (await fx.orchestrator(agent, {}, {}, { knowledge: both })).run()).closed, 1);
  for (const { task } of [agent.requests[0]!, agent.reviews[0]!]) {
    assert.match(task, /\/knowledge\/adr\/ADR-0002-/);
    assert.doesNotMatch(task, /ADR-0001/);
  }
});

test("documents that change during a run stop it before the next agent call or merge; after the answer it goes on", async () => {
  const fx = await fixture([{ key: "a", title: "First" }, { key: "b", title: "Second", blockedBy: ["a"] }]);
  const b = await base([ADRS], [adr(1, `${ACCEPTED}\nold`)]);
  const agent = fakeAdapter(async (req, call) => {
    if (call === 1) {
      b.linear.docs = [adr(1, `${ACCEPTED}\nnew`)];
      const before = b.linear.queries.length;
      for (let i = 0; i < 500 && b.linear.queries.length === before; i++) await sleep(20);
      assert.ok(b.linear.queries.length > before, "the run looked at the sources while the agent worked");
      await sleep(100); // and has seen the answer
    }
    await answer(req, `ok ${call}\n`);
  });
  const often = { check_minutes: 0.001 };

  assert.deepEqual(await (await fx.orchestrator(agent, {}, {}, { knowledge: await b.open() }, often)).run(), { closed: 0, blocked: 0, stopped: "knowledge_changed" });
  assert.equal(agent.reviews.length, 0);
  assert.equal((await fx.tracker.get(fx.ids.a!)).status, "in_review", "the finished work is kept");

  assert.equal((await (await fx.orchestrator(agent, {}, {}, { knowledge: await b.open() })).run()).stopped, "knowledge_changed", "without an answer nothing starts");
  assert.equal(agent.requests.length, 1);

  assert.deepEqual(await (await fx.orchestrator(agent, {}, {}, { knowledge: await b.open({ decision: "accept" }) })).run(), { closed: 2, blocked: 0, stopped: "idle" });
});

test("a run goes on with the saved documents while Linear is unreachable", async () => {
  const fx = await fixture([{ key: "a", title: "Write the answer" }]);
  const b = await base([ADRS], [adr(1, ACCEPTED)]);
  const knowledge = await b.open();
  b.linear.docs = new Error("Linear is unreachable");
  const orch = await fx.orchestrator(fakeAdapter((req) => answer(req, "ok\n")), {}, {}, { knowledge });
  assert.deepEqual(await orch.run(), { closed: 1, blocked: 0, stopped: "idle" });
});
