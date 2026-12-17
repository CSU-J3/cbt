// HO 846 — the cron watchdog's GitHub client, for CSU-J3/cbt's issues only.
//
// It lists the open issues across pages and the closed ones by `sort=updated`,
// opens, comments, closes with a state_reason, edits an issue's body (HO 850,
// the daily digest), and ensures the `watchdog` label (read, then create). Each request carries the token as a Bearer under
// an 8 s timeout; a 5xx, a timeout or a network failure gets one retry after
// 2 s, and anything else that isn't 2xx throws at once. Once a 2xx is in hand
// the write has landed, so a body that then fails to read or parse throws
// without a second request (a retried POST would open a second issue).
//
// A failure throws `GitHub <METHOD> <path> answered <status>` or
// `GitHub <METHOD> <path> failed (<error name>)`: never a body, a header, the
// token or an error's own message, since Node's fetch rejects a header value
// holding CR, LF or NUL with the whole `Bearer <token>` in its message (found
// at HO 843's review).
//
// WATCHDOG_GITHUB_API replaces the base off production only, so the HO 846
// legs point the client at a stub on 127.0.0.1 and production can't be
// pointed anywhere but api.github.com.
import { WATCHDOG_LABEL, type IssueListing, type IssueWriter } from "./watchdog";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_REPO = "CSU-J3/cbt";
export const GITHUB_TIMEOUT_MS = 8_000;
export const GITHUB_RETRY_DELAY_MS = 2_000;
const PER_PAGE = 100;
const MAX_OPEN_PAGES = 30;

type Env = Record<string, string | undefined>;

export function githubBase(env: Env = process.env): string {
  const override = env.WATCHDOG_GITHUB_API;
  if (override && env.VERCEL_ENV !== "production") return override.replace(/\/+$/, "");
  return GITHUB_API;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export type GitHubIssue = IssueListing & { title: string; updated_at: string };

export type GitHubClient = IssueWriter & {
  listOpenIssues(): Promise<GitHubIssue[]>;
  listClosedIssues(): Promise<GitHubIssue[]>;
  editBody(issue: number, body: string): Promise<void>;
};

function errorName(e: unknown): string {
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === "string" && name !== "" ? name : "Error";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createGitHubClient(
  opts: {
    env?: Env;
    fetchImpl?: typeof fetch;
    retryDelayMs?: number;
    timeoutMs?: number;
  } = {},
): GitHubClient {
  const env = opts.env ?? process.env;
  const token = env.WATCHDOG_GITHUB_TOKEN;
  if (!token) throw new Error("WATCHDOG_GITHUB_TOKEN is not set");
  const base = githubBase(env);
  const doFetch = opts.fetchImpl ?? fetch;
  const retryDelayMs = opts.retryDelayMs ?? GITHUB_RETRY_DELAY_MS;
  const timeoutMs = opts.timeoutMs ?? GITHUB_TIMEOUT_MS;
  const repo = `/repos/${GITHUB_REPO}`;

  async function request(
    method: string,
    path: string,
    body?: unknown,
    allow: readonly number[] = [],
  ): Promise<{ status: number; data: unknown }> {
    const where = path.split("?")[0];
    for (let attempt = 1; ; attempt++) {
      let res: Response | null = null;
      let failed: string | null = null;
      try {
        res = await doFetch(`${base}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "cbt-watchdog",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        failed = errorName(e);
      }
      if (res && !res.ok) await res.body?.cancel().catch(() => {});
      const retryable = failed != null || (res != null && res.status >= 500);
      if (retryable && attempt === 1) {
        await sleep(retryDelayMs);
        continue;
      }
      if (failed != null || res == null) throw new GitHubError(`GitHub ${method} ${where} failed (${failed ?? "Error"})`, null);
      const status = res.status;
      if (status >= 200 && status < 300) {
        try {
          const text = await res.text();
          return { status, data: text === "" ? null : JSON.parse(text) };
        } catch (e) {
          throw new GitHubError(`GitHub ${method} ${where} answered ${status} with an unreadable body (${errorName(e)})`, status);
        }
      }
      if (allow.includes(status)) return { status, data: null };
      throw new GitHubError(`GitHub ${method} ${where} answered ${status}`, status);
    }
  }

  return {
    async listOpenIssues() {
      const out: GitHubIssue[] = [];
      for (let page = 1; page <= MAX_OPEN_PAGES; page++) {
        const { data } = await request("GET", `${repo}/issues?state=open&per_page=${PER_PAGE}&page=${page}`);
        const list = (data ?? []) as GitHubIssue[];
        out.push(...list);
        if (list.length < PER_PAGE) return out;
      }
      throw new GitHubError(`GitHub GET ${repo}/issues listed more than ${MAX_OPEN_PAGES} pages of open issues`, null);
    },
    async listClosedIssues() {
      const { data } = await request("GET", `${repo}/issues?state=closed&sort=updated&direction=desc&per_page=${PER_PAGE}`);
      return (data ?? []) as GitHubIssue[];
    },
    // True once the label exists. A refusal (or a failed read) leaves the
    // run's issues unlabeled; the route names `label unavailable`.
    async ensureLabel() {
      try {
        const read = await request("GET", `${repo}/labels/${WATCHDOG_LABEL}`, undefined, [404]);
        if (read.status === 200) return true;
        const made = await request(
          "POST",
          `${repo}/labels`,
          { name: WATCHDOG_LABEL, color: "b60205", description: "Opened and closed by /api/cron/watchdog (HO 846)" },
          [422],
        );
        if (made.status !== 422) return true;
        // 422: made in between by another run, or refused. Read again.
        return (await request("GET", `${repo}/labels/${WATCHDOG_LABEL}`, undefined, [404])).status === 200;
      } catch (e) {
        if (e instanceof GitHubError) return false;
        throw e;
      }
    },
    async openIssue(title, body, labels) {
      const { data } = await request("POST", `${repo}/issues`, { title, body, ...(labels.length > 0 ? { labels } : {}) });
      const n = Number((data as { number?: unknown } | null)?.number);
      if (!Number.isInteger(n) || n <= 0) throw new GitHubError(`GitHub POST ${repo}/issues answered no issue number`, null);
      return n;
    },
    async comment(issue, body) {
      await request("POST", `${repo}/issues/${issue}/comments`, { body });
    },
    async close(issue, reason) {
      await request("PATCH", `${repo}/issues/${issue}`, { state: "closed", state_reason: reason });
    },
    // HO 850: a PATCH of the body alone, under the same timeout and retry. The
    // edit is the token's own activity, so it notifies no one; its `issues`
    // `edited` event runs .github/workflows/watchdog-digest.yml.
    async editBody(issue, body) {
      await request("PATCH", `${repo}/issues/${issue}`, { body });
    },
  };
}
