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
}

/** An unfinished issue that blocks another; `comments`: the latest ones, the oldest first. */
export interface Blocker {
  id: string;
  title: string;
  description: string;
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

export interface LinearClient {
  /** The issues of a team (by its key, such as MOD) that nobody has started. */
  candidates(team: string): Promise<Candidate[]>;
  /** Comments on an issue. `id` is a UUID of the caller's, so that a repeated call does not repeat the comment. */
  comment(issue: string, id: string, body: string): Promise<void>;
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
      inverseRelations(first: 50) { nodes { type issue { id identifier title description state { type } } } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
const DISCUSSIONS = `query ($issues: [ID!]!) {
  comments(filter: { issue: { id: { in: $issues } } }, first: 200) { nodes { body createdAt issue { id } } }
}`;
const FINISHED = ["completed", "canceled", "duplicate"];

const FEATURE = `query ($id: String!) { issue(id: $id) { identifier title description url } }`;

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
      throw new Error(`Linear is unreachable: ${cause instanceof Error ? cause.message : message}`);
    }
    if (status === 401) throw new Error("Linear refused the key: check LINEAR_API_KEY");
    if (status !== 200 || body?.errors || !body?.data) {
      const why = body?.errors?.map((e: { message?: string }) => e.message).join("; ") || "no data";
      throw new Error(`Linear answered with an error (${status}): ${why}`);
    }
    return body.data;
  }

  return {
    async feature(id) {
      const { identifier, title, description, url } = (await request(FEATURE, { id })).issue;
      return { id: identifier, title, description: description ?? "", url };
    },
    async candidates(team) {
      const found: Candidate[] = [];
      const blockers = new Map<string, Blocker>();
      const blocker = ({ id, identifier, title, description }: any): Blocker => {
        if (!blockers.has(id)) blockers.set(id, { id: identifier, title, description: description ?? "", comments: [] });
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
    async comment(issue, id, body) {
      // A list, because asking for one comment that does not exist is an error.
      if ((await request(`query ($id: ID!) { comments(filter: { id: { eq: $id } }) { nodes { id } } }`, { id })).comments.nodes.length > 0) return;
      await request(`mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, { input: { id, issueId: issue, body } });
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
