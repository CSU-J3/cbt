// HO 846 — the cron watchdog's dead-man, run by .github/workflows/watchdog-alive.yml.
// /api/cron/watchdog reports every cron's failure but its own, so this reads
// /api/health from outside Vercel, at any status, and finds the watchdog's
// entry. It prints one line and exits 1 on a failed request, a body that isn't
// JSON, a missing watchdog entry or an unhealthy one. Node built-ins only.
//
//   node scripts/watchdog-alive.mjs https://congressional-terminal-chi-silk.vercel.app
const WATCHDOG = "/api/cron/watchdog";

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

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(`${url} answered ${res.status} with a body that isn't JSON (${res.headers.get("content-type") ?? "no content-type"}, ${text.length} bytes)`);
  }

  const entry = Array.isArray(body?.routes) ? body.routes.find((r) => r?.path === WATCHDOG) : undefined;
  if (!entry) {
    const why = typeof body?.error === "string" ? `; its error: ${body.error.slice(0, 200)}` : "";
    return fail(`${url} answered ${res.status} with no ${WATCHDOG} entry${why}`);
  }

  const line =
    `${url} answered ${res.status}; ${WATCHDOG} healthy ${entry.healthy}, last run ${entry.lastStatus ?? "never"} ` +
    `at ${entry.lastRunAt ?? "-"}, fresh at ${entry.freshAt ?? "-"}${entry.note ? ` (${entry.note})` : ""}`;
  if (entry.healthy !== true) return fail(line);
  console.log(`watchdog-alive: ok ${line}`);
}

await main();
