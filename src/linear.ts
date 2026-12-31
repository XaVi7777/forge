/** Which documents of Linear a knowledge source takes: one document, or those of a project or an issue. */
export interface LinearQuery {
  document?: string;
  project?: string;
  issue?: string;
  title_prefix?: string;
}

export interface LinearDocument {
  id: string;
  title: string;
  /** Markdown. */
  content: string | null;
  updatedAt: string;
}

/** What a human asks for: a Linear issue (FR-6). */
export interface Feature {
  /** The identifier people use, such as MOD-27. */
  id: string;
  title: string;
  /** Markdown. */
  description: string;
  url: string;
  /** What was written under it, the oldest first; Forge's own comments too. */
  comments?: string[];
}

/** An unfinished issue that blocks another; `comments`: the latest ones, the oldest first. */
export interface Blocker {
  id: string;
  title: string;
  description: string;
  labels: string[];
  /** The name of its status. */
  status: string;
  comments: string[];
}

/** An issue nobody has started. */
export interface Candidate extends Feature {
  priority: string;
  project: string | null;
  labels: string[];
  /** Assigned to somebody other than the owner of the key. */
  taken: boolean;
  /** Issues that block it and are not finished. */
  blockedBy: Blocker[];
}

export interface Reply {
  id: string;
  body: string;
  createdAt: string;
}

/** A question to the customer, as an issue of its own that blocks the one it is about. */
export interface Question {
  /** UUIDs of the caller's for the issue and for the link, so that a repeated call creates nothing twice. */
  id: string;
  link: string;
  team: string;
  title: string;
  description: string;
  label: string;
  /** The display name of who gets it. */
  owner: string;
  /** The issue it blocks. */
  blocks: string;
}

/** An issue with what a finished feature left to do. It gets the project and the labels of that feature. */
export interface FollowUp {
  /** UUIDs of the issue and of its relation, chosen by the caller, so that a repeated call creates nothing twice. */
  id: string;
  link: string;
  team: string;
  title: string;
  description: string;
  /** The finished feature. It blocks the new issue until it is done. */
  after: string;
}

export interface LinearClient {
  /** Throws if nobody has this display name. */
  user(name: string): Promise<{ id: string; url: string }>;
  ask(question: Question): Promise<void>;
  followUp(issue: FollowUp): Promise<void>;
  /**
   * Takes an issue for one of several Forges on the same team: the first comment with this `id` wins.
   * `key` is the part of `body` that tells whose it is. True if the issue is ours, also when asked again.
   */
  claim(issue: string, id: string, body: string, key: string): Promise<boolean>;
  /** What was answered to questions, by the UUID of the issue; a question that is still open is not there. */
  answers(ids: string[]): Promise<Map<string, string>>;
  /** The issues of a team (by its key, such as MOD) that nobody has started. */
  candidates(team: string): Promise<Candidate[]>;
  /** Comments on an issue. `id` is a UUID of the caller's, so that a repeated call does not repeat the comment. `tags`: display names. */
  comment(issue: string, id: string, body: string, tags?: string[]): Promise<void>;
  /** What people answered in the thread of a comment, the oldest first. */
  replies(comment: string): Promise<Reply[]>;
  /** Moves an issue to the status with this name. */
  move(issue: string, status: string): Promise<void>;
  feature(id: string): Promise<Feature>;
  documents(query: LinearQuery): Promise<LinearDocument[]>;
}

const DOCUMENTS = `query ($filter: DocumentFilter!, $after: String) {
  documents(filter: $filter, first: 50, after: $after) {
    nodes { id title content updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}`;

const CANDIDATES = `query ($team: String!, $after: String) {
  issues(filter: { team: { key: { eq: $team } }, state: { type: { in: ["backlog", "unstarted"] } } }, first: 50, after: $after) {
    nodes {
      identifier title description url priorityLabel project { name } assignee { isMe } labels(first: 20) { nodes { name } }
      inverseRelations(first: 50) { nodes { type issue { id identifier title description labels(first: 10) { nodes { name } } state { type name } } } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
const DISCUSSIONS = `query ($issues: [ID!]!) {
  comments(filter: { issue: { id: { in: $issues } } }, first: 200) { nodes { body createdAt issue { id } } }
}`;
const FINISHED = ["completed", "canceled", "duplicate"];

const FEATURE = `query ($id: String!) { issue(id: $id) { identifier title description url comments(first: 100) { nodes { body createdAt } } } }`;

/** Linear over its GraphQL API with a personal API key. Errors never contain the key (NFR-6). */
export function linearClient(apiKey: string, url = "https://api.linear.app/graphql"): LinearClient {
  async function request(query: string, variables: object): Promise<any> {
    let status = 0;
    let body: any;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: apiKey },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
      status = res.status;
      body = await res.json().catch(() => undefined);
    } catch (e) {
      const { message, cause } = e as Error;
      // Several addresses that all failed leave an empty message and a code.
      const why = cause instanceof Error ? cause.message || (cause as NodeJS.ErrnoException).code : undefined;
      throw new Error(`Linear is unreachable: ${why || message}`);
    }
    if (status === 401) throw new Error("Linear refused the key: check LINEAR_API_KEY");
    if (status !== 200 || body?.errors || !body?.data) {
      const why = body?.errors?.map((e: { message?: string }) => e.message).join("; ") || "no data";
      throw new Error(`Linear answered with an error (${status}): ${why}`);
    }
    return body.data;
  }

  async function user(name: string): Promise<{ id: string; url: string }> {
    const { nodes } = (await request(`query ($name: String!) { users(filter: { displayName: { eqIgnoreCase: $name } }) { nodes { id url } } }`, { name })).users;
    if (!nodes[0]) throw new Error(`Linear has no user with the display name ${name}: correct owners.yaml`);
    return nodes[0];
  }

  return {
    async feature(id) {
      const { identifier, title, description, url, comments } = (await request(FEATURE, { id })).issue;
      const said = comments.nodes.sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt)).map((c: any) => c.body);
      return { id: identifier, title, description: description ?? "", url, comments: said };
    },
    async candidates(team) {
      const found: Candidate[] = [];
      const blockers = new Map<string, Blocker>();
      const blocker = ({ id, identifier, title, description, labels, state }: any): Blocker => {
        if (!blockers.has(id)) blockers.set(id, { id: identifier, title, description: description ?? "", labels: labels.nodes.map((l: any) => l.name), status: state.name, comments: [] });
        return blockers.get(id)!;
      };
      let after: string | null = null;
      for (;;) {
        const { nodes, pageInfo }: { nodes: any[]; pageInfo: { hasNextPage: boolean; endCursor: string } } = (await request(CANDIDATES, { team, after })).issues;
        found.push(...nodes.map((n) => ({
          id: n.identifier, title: n.title, description: n.description ?? "", url: n.url, priority: n.priorityLabel, project: n.project?.name ?? null,
          labels: n.labels.nodes.map((l: any) => l.name), taken: n.assignee ? !n.assignee.isMe : false,
          blockedBy: n.inverseRelations.nodes.filter((r: any) => r.type === "blocks" && !FINISHED.includes(r.issue.state.type))
            .map((r: any) => blocker(r.issue)),
        })));
        if (!pageInfo.hasNextPage) break;
        after = pageInfo.endCursor;
      }
      if (blockers.size > 0) {
        const { nodes }: { nodes: any[] } = (await request(DISCUSSIONS, { issues: [...blockers.keys()] })).comments;
        nodes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        for (const n of nodes) blockers.get(n.issue.id)?.comments.push(n.body);
      }
      return found;
    },
    user,
    async ask(q) {
      const { nodes } = (await request(`query ($id: ID!) { issues(filter: { id: { eq: $id } }) { nodes { id inverseRelations { nodes { id } } relations { nodes { id } } } } }`, { id: q.id })).issues;
      if (nodes.length === 0) {
        const found = await request(
          `query ($team: String!, $label: String!) { teams(filter: { key: { eq: $team } }) { nodes { id } } issueLabels(filter: { name: { eq: $label }, or: [{ team: { key: { eq: $team } } }, { team: { null: true } }] }) { nodes { id } } }`,
          { team: q.team, label: q.label },
        );
        const label = found.issueLabels.nodes[0];
        if (!label) throw new Error(`Linear has no label ${q.label}: name it in product.yaml, linear.customer_label`);
        const assigneeId = (await user(q.owner)).id;
        await request(`mutation ($input: IssueCreateInput!) { issueCreate(input: $input) { success } }`, {
          input: { id: q.id, teamId: found.teams.nodes[0].id, title: q.title, description: q.description, labelIds: [label.id], assigneeId },
        });
      }
      if (nodes[0]?.relations.nodes.length > 0) return;
      await request(`mutation ($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }`, {
        input: { id: q.link, type: "blocks", issueId: q.id, relatedIssueId: q.blocks },
      });
    },
    async followUp(f) {
      const { nodes } = (await request(`query ($id: ID!) { issues(filter: { id: { eq: $id } }) { nodes { id inverseRelations { nodes { id } } } } }`, { id: f.id })).issues;
      if (nodes.length === 0) {
        const found = await request(
          `query ($team: String!, $after: String!) { teams(filter: { key: { eq: $team } }) { nodes { id } } issue(id: $after) { labelIds project { id } } }`,
          { team: f.team, after: f.after },
        );
        await request(`mutation ($input: IssueCreateInput!) { issueCreate(input: $input) { success } }`, {
          input: { id: f.id, teamId: found.teams.nodes[0].id, title: f.title, description: f.description, labelIds: found.issue.labelIds, ...(found.issue.project ? { projectId: found.issue.project.id } : {}) },
        });
      }
      if (nodes[0]?.inverseRelations.nodes.length > 0) return;
      await request(`mutation ($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }`, {
        input: { id: f.link, type: "blocks", issueId: f.after, relatedIssueId: f.id },
      });
    },
    async answers(ids) {
      const { nodes } = (await request(
        `query ($ids: [ID!]!) { issues(filter: { id: { in: $ids } }, first: 50) { nodes { id title description state { type } comments(first: 50) { nodes { body createdAt } } } } }`, { ids },
      )).issues;
      return new Map(nodes.filter((n: any) => FINISHED.includes(n.state.type)).map((n: any) => {
        const said = n.comments.nodes.sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt)).map((c: any) => c.body);
        return [n.id, [`Question: ${n.title}`, n.description, "Answer:", ...(said.length > 0 ? said : ["closed without a comment: go on as recommended"])].join("\n")];
      }));
    },
    async claim(issue, id, body, key) {
      const read = async () => (await request(`query ($id: ID!) { comments(filter: { id: { eq: $id } }) { nodes { id body } } }`, { id })).comments.nodes[0];
      let failed: unknown;
      if (!(await read())) {
        // Linear refuses a second comment with the same id; who was first is read below.
        await request(`mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, { input: { id, issueId: issue, body } }).catch((e) => (failed = e));
      }
      const comment = await read();
      if (!comment) throw failed ?? new Error(`Linear did not keep the comment that takes ${issue}`);
      return comment.body.includes(key);
    },
    async comment(issue, id, body, tags = []) {
      // A list, because asking for one comment that does not exist is an error.
      if ((await request(`query ($id: ID!) { comments(filter: { id: { eq: $id } }) { nodes { id } } }`, { id })).comments.nodes.length > 0) return;
      // Linear turns the address of a profile into a mention.
      const urls = tags.length > 0 ? [(await Promise.all([...new Set(tags)].map(user))).map((u) => u.url).join(" ")] : [];
      await request(`mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, { input: { id, issueId: issue, body: [...urls, body].join("\n\n") } });
    },
    async replies(comment) {
      const { nodes } = (await request(`query ($id: ID!) { comments(filter: { parent: { id: { eq: $id } } }, first: 100) { nodes { id body createdAt user { id } } } }`, { id: comment })).comments;
      return nodes.filter((n: any) => n.user).map(({ id, body, createdAt }: any) => ({ id, body, createdAt }))
        .sort((a: Reply, b: Reply) => a.createdAt.localeCompare(b.createdAt));
    },
    async move(issue, status) {
      const { id, team } = (await request(`query ($issue: String!) { issue(id: $issue) { id team { states { nodes { id name } } } } }`, { issue })).issue;
      const state = team.states.nodes.find((s: any) => s.name === status);
      if (!state) throw new Error(`The team of ${issue} has no status ${status}: name it in product.yaml, linear.statuses`);
      await request(`mutation ($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`, { id, stateId: state.id });
    },
    async documents(q) {
      const filter = {
        ...(q.document ? { id: { eq: q.document } } : {}),
        ...(q.project ? { project: { id: { eq: q.project } } } : {}),
        ...(q.issue ? { issue: { id: { eq: q.issue } } } : {}),
        ...(q.title_prefix ? { title: { startsWith: q.title_prefix } } : {}),
      };
      const found: LinearDocument[] = [];
      let after: string | null = null;
      for (;;) {
        const { nodes, pageInfo }: { nodes: LinearDocument[]; pageInfo: { hasNextPage: boolean; endCursor: string } } =
          (await request(DOCUMENTS, { filter, after })).documents;
        found.push(...nodes);
        if (!pageInfo.hasNextPage) return found;
        after = pageInfo.endCursor;
      }
    },
  };
}
