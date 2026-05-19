// Thin Jira Cloud REST API v3 client.
//
// Uses native fetch + Basic auth (email + API token). No external HTTP dep.
// Exposes the few endpoints Phase 1 needs:
//
//   client.myself()                    -> GET /rest/api/3/myself
//   client.searchJql({ jql, fields })  -> POST /rest/api/3/search/jql (paginates)
//
// Later phases extend this with:
//   client.transitions(issueKey), client.transition(issueKey, transitionId)
//   client.comment(issueKey, adf)
//   client.issue(issueKey)

const API_BASE = "/rest/api/3";
const AGILE_BASE = "/rest/agile/1.0";

class JiraClientError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "JiraClientError";
    this.status = status;
    this.body = body;
  }
}

export function createClient({ host, email, token, fetch: fetchImpl = fetch } = {}) {
  if (!host) throw new Error("Jira client: host is required (e.g. 'myorg.atlassian.net')");
  if (!email) throw new Error("Jira client: email is required");
  if (!token) throw new Error("Jira client: token is required (API token from id.atlassian.com)");

  const baseUrl = `https://${host}${API_BASE}`;
  const agileBaseUrl = `https://${host}${AGILE_BASE}`;
  const authHeader = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;

  async function rawRequest(targetBase, method, path, { body, query } = {}) {
    const url = new URL(`${targetBase}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    const response = await fetchImpl(url.toString(), {
      method,
      headers: {
        Accept: "application/json",
        Authorization: authHeader,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      let errorBody = null;
      try {
        errorBody = await response.json();
      } catch {
        errorBody = await response.text().catch(() => null);
      }
      const message = errorBodySummary(errorBody) ?? response.statusText;
      throw new JiraClientError(
        `Jira ${method} ${path} failed: ${response.status} ${message}`,
        response.status,
        errorBody,
      );
    }

    if (response.status === 204) return null;
    return response.json();
  }

  async function request(method, path, opts) {
    return rawRequest(baseUrl, method, path, opts);
  }

  async function requestAgile(method, path, opts) {
    return rawRequest(agileBaseUrl, method, path, opts);
  }

  return {
    /** Confirm credentials are valid. Returns the authenticated user. */
    myself() {
      return request("GET", "/myself");
    },

    /**
     * Paginate through JQL search results. Returns an async iterator yielding
     * issues. Uses POST /search/jql with nextPageToken cursor pagination.
     *
     * @param {{ jql: string, fields?: string[], maxResults?: number, fieldsByKeys?: boolean }} opts
     */
    async *searchJql({ jql, fields, maxResults = 50, fieldsByKeys = false }) {
      if (!jql) throw new Error("searchJql requires a `jql` string");
      let nextPageToken;
      while (true) {
        const payload = {
          jql,
          maxResults,
          fieldsByKeys,
          ...(fields ? { fields } : {}),
          ...(nextPageToken ? { nextPageToken } : {}),
        };
        const page = await request("POST", "/search/jql", { body: payload });
        for (const issue of page.issues ?? []) {
          yield issue;
        }
        if (page.isLast || !page.nextPageToken) break;
        nextPageToken = page.nextPageToken;
      }
    },

    /**
     * Convenience wrapper: collect all paginated results into an array.
     */
    async searchJqlAll(opts) {
      const out = [];
      for await (const issue of this.searchJql(opts)) out.push(issue);
      return out;
    },

    /**
     * Get a single issue by key or id, including its full description (which
     * search responses don't return). Used by materialize().
     *
     * @param {string} issueKeyOrId
     * @param {{ fields?: string[], expand?: string }} opts
     */
    getIssue(issueKeyOrId, { fields, expand } = {}) {
      const query = {};
      if (Array.isArray(fields) && fields.length > 0) query.fields = fields.join(",");
      if (expand) query.expand = expand;
      return request("GET", `/issue/${encodeURIComponent(issueKeyOrId)}`, { query });
    },

    /**
     * List available transitions for an issue at its current status. Used by
     * markStatus() to resolve a destination status name to a transition id.
     */
    async getTransitions(issueKeyOrId) {
      const body = await request(
        "GET",
        `/issue/${encodeURIComponent(issueKeyOrId)}/transitions`,
      );
      return body?.transitions ?? [];
    },

    /**
     * Perform a transition by id. Returns null on 204 success.
     */
    transition(issueKeyOrId, transitionId, { fields, update } = {}) {
      return request(
        "POST",
        `/issue/${encodeURIComponent(issueKeyOrId)}/transitions`,
        {
          body: {
            transition: { id: String(transitionId) },
            ...(fields ? { fields } : {}),
            ...(update ? { update } : {}),
          },
        },
      );
    },

    /**
     * Post a comment on an issue. Body must be ADF (Atlassian Document
     * Format); use adfParagraph() from src/index.mjs for short messages.
     */
    comment(issueKeyOrId, adfBody) {
      return request(
        "POST",
        `/issue/${encodeURIComponent(issueKeyOrId)}/comment`,
        { body: { body: adfBody } },
      );
    },

    /**
     * List all custom + standard fields. Used by field mapping
     * auto-detection (Phase 5) to find "Story Points" / "Epic Link".
     */
    fields() {
      return request("GET", "/field");
    },

    /**
     * List all statuses defined in the Jira instance. Used by
     * healthcheck() (Phase 5) to validate the configured status_mapping
     * resolves to real Jira statuses.
     */
    statuses() {
      return request("GET", "/status");
    },

    /**
     * List statuses for a specific project, grouped by issue type.
     * Much narrower than /status — only returns statuses actually
     * configured for this project's workflows.
     *
     * Response shape: Array<{ id, name, statuses: StatusObject[] }>
     * where each StatusObject has { id, name, statusCategory: { name } }.
     *
     * @param {string} projectKeyOrId
     */
    projectStatuses(projectKeyOrId) {
      return request(
        "GET",
        `/project/${encodeURIComponent(projectKeyOrId)}/statuses`,
      );
    },

    /**
     * List projects the authenticated user can see. Used by the init
     * wizard to offer a project picker.
     *
     * @param {{ recent?: number }} opts — Jira returns a "recent" set if
     *   asked; default behaviour is server-paginated full list.
     */
    projects({ recent } = {}) {
      const query = {};
      if (recent !== undefined) query.recent = recent;
      return request("GET", "/project", { query });
    },

    /**
     * List Scrum boards visible to the user, optionally scoped to a
     * project. Lives on the Agile API ({@code /rest/agile/1.0}), which is
     * a sibling of the REST API. Used by the init wizard to detect
     * sprint-driven projects.
     *
     * Throws if the user lacks Agile access (403); callers should handle
     * gracefully (a project without boards is still a valid project).
     *
     * @param {{ projectKeyOrId?: string, type?: "scrum"|"kanban" }} opts
     */
    boards({ projectKeyOrId, type } = {}) {
      const query = {};
      if (projectKeyOrId) query.projectKeyOrId = projectKeyOrId;
      if (type) query.type = type;
      // Agile API is at a different base — bypass API_BASE.
      return requestAgile("GET", "/board", { query });
    },

    /**
     * List sprints for a board. Use {@code state: "active"} for current
     * sprints, "future" for planned, "closed" for past.
     *
     * @param {number|string} boardId
     * @param {{ state?: "active"|"future"|"closed" }} opts
     */
    sprintsForBoard(boardId, { state } = {}) {
      const query = {};
      if (state) query.state = state;
      return requestAgile(
        "GET",
        `/board/${encodeURIComponent(boardId)}/sprint`,
        { query },
      );
    },

    /**
     * Assign an issue to a specific Atlassian account. Pass null/empty
     * accountId to unassign. Used by the loop's "0 candidates" fallback
     * when the user picks an unassigned ticket to claim.
     *
     * @param {string} issueKeyOrId
     * @param {string|null} accountId
     */
    assignIssue(issueKeyOrId, accountId) {
      return request(
        "PUT",
        `/issue/${encodeURIComponent(issueKeyOrId)}/assignee`,
        { body: { accountId: accountId ?? null } },
      );
    },

    /**
     * Low-level escape hatch. Useful for tests and for endpoints not yet
     * added to this client.
     */
    request,
  };
}

function errorBodySummary(body) {
  if (!body) return null;
  if (typeof body === "string") return body.slice(0, 200);
  // Jira error shapes:
  //   { errorMessages: ["..."], errors: { field: "..." } }
  //   { message: "...", warningMessages: [...] }
  if (Array.isArray(body.errorMessages) && body.errorMessages.length > 0) {
    return body.errorMessages.join("; ");
  }
  if (body.errors && typeof body.errors === "object") {
    return Object.entries(body.errors)
      .map(([field, msg]) => `${field}: ${msg}`)
      .join("; ");
  }
  if (body.message) return body.message;
  return JSON.stringify(body).slice(0, 200);
}

export { JiraClientError };
