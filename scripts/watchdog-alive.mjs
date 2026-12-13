// HO 846 — the cron watchdog's dead-man, run by .github/workflows/watchdog-alive.yml.
// /api/cron/watchdog reports every cron's failure but its own, so this reads
// /api/health from outside Vercel, at any status, and finds the watchdog's
// entry. It prints one line and exits 1 on a failed request, a body that isn't
// JSON, a missing watchdog entry, an unhealthy one, or (HO 848) one whose last
// run isn't `success`: /api/health counts a `timeout` alive, so a watchdog that
// times out every hour would pass on `healthy` alone. Node built-ins only.
//
// The judgement is judge(status, text), a pure function the check imports
// (scripts/check-watchdog.ts case 5); main() runs only when this file is the
// entry point.
//
//   node scripts/watchdog-alive.mjs https://congressional-terminal-chi-silk.vercel.app
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const WATCHDOG = "/api/cron/watchdog";

// One verdict on /api/health's answer: `ok` and the line to print after the URL.
export function judge(status, text, contentType = null) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, line: `answered ${status} with a body that isn't JSON (${contentType ?? "no content-type"}, ${text.length} bytes)` };
  }

  const entry = Array.isArray(body?.routes) ? body.routes.find((r) => r?.path === WATCHDOG) : undefined;
  if (!entry) {
    // /api/health's catch path answers the store's error message, which can
    // span lines; the verdict stays one line.
    const why = typeof body?.error === "string" ? `; its error: ${body.error.slice(0, 200).replace(/\s+/g, " ")}` : "";
    return { ok: false, line: `answered ${status} with no ${WATCHDOG} entry${why}` };
  }

  const line =
    `answered ${status}; ${WATCHDOG} healthy ${entry.healthy}, last run ${entry.lastStatus ?? "never"} ` +
    `at ${entry.lastRunAt ?? "-"}, fresh at ${entry.freshAt ?? "-"}${entry.note ? ` (${entry.note})` : ""}`;
  return { ok: entry.healthy === true && entry.lastStatus === "success", line };
}

function fail(line) {
  console.log(`watchdog-alive: FAIL ${line}`);
  process.exitCode = 1;
}

async function main() {
  const base = (process.argv[2] ?? "").replace(/\/+$/, "");
  if (!base) return fail("no base URL given");
  const url = `${base}/api/health`;

  let res;
  let text;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    text = await res.text();
  } catch (e) {
    // The error's name and cause code only: a message can carry more than it should.
    const code = e?.cause?.code ? `, ${e.cause.code}` : "";
    return fail(`${url} request failed (${e?.name ?? "Error"}${code})`);
  }

  const verdict = judge(res.status, text, res.headers.get("content-type"));
  if (!verdict.ok) return fail(`${url} ${verdict.line}`);
  console.log(`watchdog-alive: ok ${url} ${verdict.line}`);
}

// Whether this file is the entry point: Node's loader names the main module
// through realpath, or as given under --preserve-symlinks-main, so either URL
// counts. An argv[1] that isn't a file (`node -e`, an importer's own argument)
// matches neither.
function isEntryPoint() {
  const given = process.argv[1];
  if (!given) return false;
  const urls = [pathToFileURL(given).href];
  try {
    urls.push(pathToFileURL(realpathSync(given)).href);
  } catch {
    // not a file
  }
  return urls.includes(import.meta.url);
}
if (isEntryPoint()) await main();
