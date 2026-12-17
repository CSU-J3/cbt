// HO 849 — the watchdog's alert, run by .github/workflows/watchdog-alert.yml on
// every issue opened in the repo. /api/cron/watchdog opens, comments on and
// closes its issues with WATCHDOG_GITHUB_TOKEN, a token on Corey's account, so
// GitHub counts each of those writes as his own activity, which it emails only
// with *Include your own updates* checked. The self-test passed on prod on #5
// (Dec 13) and #6 (Dec 14) and reached him neither time, and the first real
// incident, #4, reached no one. So this comments on each new watchdog issue as
// github-actions[bot] with an @mention of the repo's owner: the comment is no
// one's own activity, so the mention reaches his GitHub inbox as any mention
// does. A comment that fails fails the run, and GitHub reports a failed run to
// the account that triggered it, the issue's opener. Node built-ins only.
//
// The comment is one sentence built from the marker's route and kind alone:
// its one `@` is the owner's, the route sits in one code span, and nothing
// comes from the issue's title or body. MARKER_LINE, MARKER_KINDS and
// TRUSTED_AUTHORS mirror lib/watchdog.ts's (the runner has no install to run
// its TypeScript), and scripts/check-watchdog.ts case 6 holds them equal.
// main() runs only when this file is the entry point.
//
//   GITHUB_EVENT_PATH=<event.json> GITHUB_TOKEN=<token> node scripts/watchdog-alert.mjs
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// lib/watchdog.ts:256, :53 and :283.
export const MARKER_LINE = /^<!-- watchdog route=(\/[A-Za-z0-9/_-]+) kind=([a-z-]+) -->$/;
export const MARKER_KINDS = ["failing", "timing-out", "stale", "selftest"];
export const TRUSTED_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

// GitHub's own limits on a login and a repository name (exported for
// scripts/watchdog-digest.mjs, HO 850).
export const OWNER_NAME = /^[A-Za-z0-9-]{1,39}$/;
export const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
// The marker's route group, alone.
const ROUTE = /^\/[A-Za-z0-9/_-]+$/;

const TIMEOUT_MS = 8_000;
const RETRY_DELAY_MS = 2_000;

// lib/watchdog.ts's parseMarker: the body's first line alone.
function readMarker(body) {
  if (typeof body !== "string" || body === "") return null;
  const m = MARKER_LINE.exec(body.split(/\r?\n/, 1)[0].trimEnd());
  if (!m || !MARKER_KINDS.includes(m[2])) return null;
  return { route: m[1], kind: m[2] };
}

// The one sentence for each kind.
export function alertBody(owner, route, kind) {
  if (typeof owner !== "string" || !OWNER_NAME.test(owner)) throw new Error("alertBody: the owner isn't a GitHub login");
  if (typeof route !== "string" || !ROUTE.test(route)) throw new Error("alertBody: the route isn't a marker's route");
  if (kind === "failing") return `@${owner}, \`${route}\` is failing, and the watchdog opened this issue for it.`;
  if (kind === "timing-out") return `@${owner}, \`${route}\` keeps timing out, and the watchdog opened this issue for it.`;
  if (kind === "stale") return `@${owner}, \`${route}\` has gone stale, and the watchdog opened this issue for it.`;
  if (kind === "selftest") return `@${owner}, the watchdog's self-test opened this issue, and this mention is the alert it tests.`;
  throw new Error("alertBody: the kind isn't a marker's kind");
}

// What to do with one `issues` event: a comment, a skip with its reason, or a
// failure on a payload GitHub wrote that doesn't read as GitHub's.
export function decide(event) {
  const action = event?.action;
  const issue = event?.issue;
  const number = Number.isSafeInteger(issue?.number) && issue.number > 0 ? issue.number : null;
  if (action !== "opened") return { act: "skip", number, reason: `not opened (${action})` };
  if (issue == null || typeof issue !== "object") return { act: "fail", why: "the event holds no issue" };
  if (issue.pull_request != null) return { act: "skip", number, reason: "a pull request" };
  const association = issue.author_association;
  if (!TRUSTED_AUTHORS.has(association)) return { act: "skip", number, reason: `author ${association ?? "missing"}` };
  const marker = readMarker(issue.body);
  if (!marker) return { act: "skip", number, reason: "no marker on the first line" };
  const owner = event.repository?.owner?.login;
  const repo = event.repository?.name;
  if (typeof owner !== "string" || !OWNER_NAME.test(owner)) return { act: "fail", why: "the event's repository owner isn't a GitHub login" };
  if (typeof repo !== "string" || !REPO_NAME.test(repo)) return { act: "fail", why: "the event's repository name isn't a GitHub repository name" };
  if (number == null) return { act: "fail", why: "the event's issue number isn't a positive integer" };
  return { act: "comment", owner, repo, number, route: marker.route, kind: marker.kind, body: alertBody(owner, marker.route, marker.kind) };
}

function errorName(e) {
  const name = e?.name;
  return typeof name === "string" && name !== "" ? name : "Error";
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One comment, POSTed as lib/github-issues.ts posts: its Accept, API version
// and Content-Type, the token as a Bearer, an 8 s timeout, and one retry after
// 2 s on a 5xx, a timeout or a network failure (never on a 2xx or a 4xx, so a
// landed comment is never posted twice). A failure throws `GitHub POST <path>
// answered <status>` or `GitHub POST <path> failed (<error name>)`: never a
// body, a header, the token or an error's own message, since Node's fetch puts
// a header value holding CR, LF or NUL, `Bearer <token>` whole, in its message.
export async function postComment({ base, owner, repo, number, body, token, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, retryDelayMs = RETRY_DELAY_MS }) {
  const path = `/repos/${owner}/${repo}/issues/${number}/comments`;
  for (let attempt = 1; ; attempt++) {
    let res = null;
    let failed = null;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "cbt-watchdog-alert",
        },
        body: JSON.stringify({ body }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      failed = errorName(e);
    }
    // The answer's body is never read: a 2xx is all a comment needs, and an error's body stays out of the line.
    if (res) await res.body?.cancel().catch(() => {});
    const retryable = failed != null || (res != null && res.status >= 500);
    if (retryable && attempt === 1) {
      await sleep(retryDelayMs);
      continue;
    }
    if (failed != null || res == null) throw new Error(`GitHub POST ${path} failed (${failed ?? "Error"})`);
    if (res.status >= 200 && res.status < 300) return res.status;
    throw new Error(`GitHub POST ${path} answered ${res.status}`);
  }
}

function fail(line) {
  console.log(`watchdog-alert: FAIL ${line}`);
  process.exitCode = 1;
}

async function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const token = process.env.GITHUB_TOKEN;
  if (!eventPath) return fail("GITHUB_EVENT_PATH is not set");
  if (!token) return fail("GITHUB_TOKEN is not set");
  let event;
  try {
    event = JSON.parse(readFileSync(eventPath, "utf8"));
  } catch (e) {
    return fail(`the event file didn't read as JSON (${e?.code ?? errorName(e)})`);
  }
  const base = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");

  const d = decide(event);
  if (d.act === "fail") return fail(d.why);
  if (d.act === "skip") {
    console.log(`watchdog-alert: skip #${d.number ?? "?"} (${d.reason})`);
    return;
  }
  try {
    await postComment({ base, owner: d.owner, repo: d.repo, number: d.number, body: d.body, token });
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    return fail(message.startsWith("GitHub POST ") ? message : `the comment failed (${errorName(e)})`);
  }
  console.log(`watchdog-alert: mentioned ${d.owner} on #${d.number} (${d.kind} ${d.route})`);
}

// Whether a module is the entry point, as scripts/watchdog-alive.mjs reads it:
// Node's loader names the main module through realpath, or as given under
// --preserve-symlinks-main, so either URL counts. An argv[1] that isn't a file
// (`node -e`, an importer's own argument) matches neither. HO 850: exported,
// and it reads the caller's import.meta.url (this file's by default), so
// scripts/watchdog-digest.mjs asks it about itself.
export function isEntryPoint(url = import.meta.url) {
  const given = process.argv[1];
  if (!given) return false;
  const urls = [pathToFileURL(given).href];
  try {
    urls.push(pathToFileURL(realpathSync(given)).href);
  } catch {
    // not a file
  }
  return urls.includes(url);
}
if (isEntryPoint()) await main();
