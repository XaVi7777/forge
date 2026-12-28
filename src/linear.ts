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

export interface LinearClient {
  feature(id: string): Promise<Feature>;
  documents(query: LinearQuery): Promise<LinearDocument[]>;
}

const DOCUMENTS = `query ($filter: DocumentFilter!, $after: String) {
  documents(filter: $filter, first: 50, after: $after) {
    nodes { id title content updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}`;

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
