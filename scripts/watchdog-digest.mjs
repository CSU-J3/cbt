// HO 850 — the daily digest's comment, run by .github/workflows/watchdog-digest.yml
// on each issue opened or edited in the repo whose body opens on the digest's
// marker. /api/cron/watchdog writes the digest into the standing issue's body
// each morning with WATCHDOG_GITHUB_TOKEN, a token on Corey's account, so the
// write is his own activity and reaches no one (HO 849). GitHub subscribes the
// account that opens an issue to it, so a comment there by github-actions[bot]
// reaches him with or without a mention; this comments only when the digest
// has something to report (and on the issue's open, which proves the path on
// day one), and a quiet morning's run prints its skip and writes nothing.
//
// The comment is the mention of the repo's owner, a comma, and the digest's
// text between its two marker lines, its first letter in lower case. It
// echoes a body only a trusted author's issue carries, which the watchdog
// composed with every error and warning inside a code span. The marker and
// its reading mirror lib/watchdog-digest.ts's DIGEST_MARKER_LINE, DIGEST_END
// and parseDigestMarker (the runner has no install to run its TypeScript), and
// scripts/check-watchdog.ts case 7 holds them equal. Node built-ins and the
// alert's exports only; main() runs only when this file is the entry point.
//
//   GITHUB_EVENT_PATH=<event.json> GITHUB_TOKEN=<token> node scripts/watchdog-digest.mjs
import { readFileSync } from "node:fs";
import { OWNER_NAME, REPO_NAME, TRUSTED_AUTHORS, isEntryPoint, postComment } from "./watchdog-alert.mjs";

// lib/watchdog-digest.ts's DIGEST_MARKER_LINE and DIGEST_END.
export const DIGEST_MARKER_LINE = /^<!-- watchdog-digest through=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})Z items=(\d+) -->$/;
export const DIGEST_END = "<!-- /watchdog-digest -->";

// lib/watchdog-digest.ts's parseDigestMarker: the body's first line alone,
// `through` as a whole ISO time, and a date that doesn't exist reads nothing.
export function readDigestMarker(body) {
  if (typeof body !== "string" || body === "") return null;
  const m = DIGEST_MARKER_LINE.exec(body.split(/\r?\n/, 1)[0].trimEnd());
  if (!m) return null;
  const through = `${m[1]}:00.000Z`;
  const ms = Date.parse(through);
  const items = Number(m[2]);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== through || !Number.isSafeInteger(items)) return null;
  return { through, items };
}

// The mention, a comma, and the text between the two marker lines.
export function digestComment(owner, body) {
  if (typeof owner !== "string" || !OWNER_NAME.test(owner)) throw new Error("digestComment: the owner isn't a GitHub login");
  if (readDigestMarker(body) == null) throw new Error("digestComment: the body doesn't open on the digest's marker");
  const lines = body.split(/\r?\n/);
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === DIGEST_END);
  if (end < 0) throw new Error("digestComment: the body holds no closing marker on a line of its own");
  const text = lines.slice(1, end).join("\n").trim();
  if (text === "") throw new Error("digestComment: the digest between its markers is empty");
  return `@${owner}, ${text[0].toLowerCase()}${text.slice(1)}`;
}

// What to do with one `issues` event: a comment, a skip with its reason, or a
// failure on a payload GitHub wrote that doesn't read as GitHub's.
export function decide(event) {
  const action = event?.action;
  const issue = event?.issue;
  const number = Number.isSafeInteger(issue?.number) && issue.number > 0 ? issue.number : null;
  if (action !== "opened" && action !== "edited") return { act: "skip", number, reason: `not opened or edited (${action})` };
  if (issue == null || typeof issue !== "object") return { act: "fail", why: "the event holds no issue" };
  if (issue.pull_request != null) return { act: "skip", number, reason: "a pull request" };
  const association = issue.author_association;
  if (!TRUSTED_AUTHORS.has(association)) return { act: "skip", number, reason: `author ${association ?? "missing"}` };
  const marker = readDigestMarker(issue.body);
  if (!marker) return { act: "skip", number, reason: "no digest marker on the first line" };
  if (action === "edited") {
    const from = event.changes?.body?.from;
    if (typeof from !== "string") return { act: "skip", number, reason: "the body didn't change" };
    if (readDigestMarker(from)?.through === marker.through) return { act: "skip", number, reason: "the same digest" };
    if (marker.items < 1) return { act: "skip", number, reason: "nothing to report" };
  }
  const owner = event.repository?.owner?.login;
  const repo = event.repository?.name;
  if (typeof owner !== "string" || !OWNER_NAME.test(owner)) return { act: "fail", why: "the event's repository owner isn't a GitHub login" };
  if (typeof repo !== "string" || !REPO_NAME.test(repo)) return { act: "fail", why: "the event's repository name isn't a GitHub repository name" };
  if (number == null) return { act: "fail", why: "the event's issue number isn't a positive integer" };
  let body;
  try {
    body = digestComment(owner, issue.body);
  } catch (e) {
    return { act: "fail", why: String(e?.message ?? e).replace(/^digestComment: /, "") };
  }
  return { act: "comment", owner, repo, number, through: marker.through, items: marker.items, body };
}

function errorName(e) {
  const name = e?.name;
  return typeof name === "string" && name !== "" ? name : "Error";
}

function fail(line) {
  console.log(`watchdog-digest: FAIL ${line}`);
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
    console.log(`watchdog-digest: skip #${d.number ?? "?"} (${d.reason})`);
    return;
  }
  try {
    await postComment({ base, owner: d.owner, repo: d.repo, number: d.number, body: d.body, token });
  } catch (e) {
    const message = e instanceof Error ? e.message : "";
    return fail(message.startsWith("GitHub POST ") ? message : `the comment failed (${errorName(e)})`);
  }
  console.log(`watchdog-digest: mentioned ${d.owner} on #${d.number} (${d.items} item${d.items === 1 ? "" : "s"} through ${d.through.slice(0, 16)}Z)`);
}

if (isEntryPoint(import.meta.url)) await main();
