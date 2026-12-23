// HO 851, a probe: why the Congress.gov crons slowed from Dec 17, and what the 106 nominations say. Read-only.
//
// The digest's mornings from Dec 18 on read the Congress.gov crons going slow or failing together. Three causes fit,
// each with a different fix: C, Congress.gov answers slower (a time per unit that rose); V, more to read (demand that
// rose under a flat time per unit); S, the store slower (the store controls rose too). This script reads cron_runs and
// times Congress.gov from the box, and reads the 119th's nominations against the disposition map. It fixes nothing.
//
// READ-ONLY on both sides:
//   - The store: SELECTs only. The script runs under HO 834's preload
//     (scripts/diagnostic/home-requests-834-preload.cjs), which carries HO 824's read rules and refuses any other
//     statement before it is sent. The script won't start unless the preload's log holds a line for its own pid, and
//     every phase ends on the guard's count of its own store requests. `profile` and `digest` read the rows file
//     alone and make none.
//   - api.congress.gov: GETs only, in the `congress` phase. At most 120 across the probe, at least 1.1 s apart start to
//     start, each pass started between :15 and :35 of an hour and none between 11:30 PM and 3:30 AM MT, the second
//     pass in a later hour than the first. The cap is a ledger at a fixed path
//     (docs/handoffs/851-artifacts/gets-851.jsonl), a line written before each GET is sent and one after it answers:
//     the kind, the path with its query cut, the status, ms to the headers and to the body's end, the bytes and the
//     X-RateLimit-Limit and X-RateLimit-Remaining headers. Each GET runs once under a 30 s abort, with no retry. The
//     key (CONGRESS_API_KEY) rides in the query each cron builds and reaches no line, log or artifact; a fetch that
//     throws is logged by its error's name and cause code alone.
//   - GitHub: `step0` reads issue #8 with `gh api` GETs.
// Every printed line goes through lib/redact.ts' redactSecrets.
//
//   set -a; . ./.env; set +a
//   HOME_PROBE_LOG=$PWD/docs/handoffs/851-artifacts/guard-851.jsonl \
//     node --require $PWD/scripts/diagnostic/home-requests-834-preload.cjs --import tsx \
//       scripts/diagnostic/congress-slowdown-851.ts <phase> [--pass 1|2]
//   (run from the repo root; outputs go to docs/handoffs/851-artifacts/, the probe's JSON to docs/probes/)
//
// Phases:
//   step0     STEP 0's claims 12 and 13: cron_runs rows per route since Oct 31 with the earliest; on the six routes,
//             the success rows carrying their payload's counts and those that don't, each route's newest payload's
//             fields; the nominations row nearest 2026-12-20T09:00Z; the 119th's nominations count; #8 now
//   rows      § 1: every cron_runs row started at or after 2026-10-31T00:00Z, one SELECT per route as readDigestRows
//             makes them, payload on the six, to 851-artifacts/cron-rows-851.json with the read's time
//   profile   § 2 from the rows file: per route and MT day from Nov 20, runs by status, elapsed_ms, demand and time
//             per unit with the payload's counts; the two sides (Dec 1 to 16, Dec 17 to the read), the verdicts, the
//             store control, recovery over the last 24 hours, and the sync's queue from Dec 15
//   congress  § 3: one pass of 50 GETs (--pass 1 or 2), round-robin across nine kinds, built as each cron builds them
//   census    § 4: every nominations row of the 119th against computeNominationDisposition, classed and grouped by
//             phrasing, and the Dec 20 run's rows
//   digest    § 5 from the rows file: composeDigest's items per morning as HO 850's leg-c-850.ts replayed it, and
//             the two rules' candidates (a slow route's second day by its share of the limit, a known warning's
//             count by its factor over the 14 days)
//   json      docs/probes/851-congress-slowdown.json from the phases' outputs
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const phase = argv[0] ?? "";
const opt = (k: string): string | undefined => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const PHASES = ["step0", "rows", "profile", "congress", "census", "digest", "json"];
if (!existsSync("package.json") || !existsSync("scripts/diagnostic/congress-slowdown-851.ts")) {
  console.log("refused: run from the repo root");
  process.exit(2);
}
if (!PHASES.includes(phase)) {
  console.log(`usage: congress-slowdown-851.ts ${PHASES.join("|")} [--pass 1|2]`);
  process.exit(2);
}
const OUT = "docs/handoffs/851-artifacts";
mkdirSync(OUT, { recursive: true });

// ---- the guard ------------------------------------------------------------------------------------------------
const GUARD_LOG = process.env.HOME_PROBE_LOG ?? "";
if (!GUARD_LOG) {
  console.log("refused: HOME_PROBE_LOG is not set, so the guard isn't loaded");
  process.exit(2);
}
type GuardLine = { kind: string; t: string; pid?: number; n?: number; status?: number };
const guardLines = (): GuardLine[] =>
  readFileSync(GUARD_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as GuardLine);
const startedAt = Date.now() - process.uptime() * 1000 - 1000;
if (!guardLines().some((l) => l.kind === "preload" && l.pid === process.pid && Date.parse(l.t) >= startedAt)) {
  console.log(`refused: the guard's log has no preload line for this process (pid ${process.pid})`);
  process.exit(2);
}
const { redactSecrets } = await import("../../lib/redact");
const say = (s: unknown = "") => console.log(redactSecrets(String(s)));
type Db = { execute: (q: string | { sql: string; args: (string | number)[] }) => Promise<{ rows: Record<string, unknown>[] }>; close?: () => void };
let dbHandle: Db | null = null;
const store = async (): Promise<Db> => {
  if (!dbHandle) {
    const { getDb } = await import("../../lib/db");
    dbHandle = getDb() as unknown as Db;
  }
  return dbHandle;
};
const q = async (sql: string, args: (string | number)[] = []) => (await (await store()).execute({ sql, args })).rows.map((r) => ({ ...r }));
function guardSummary(): void {
  // From this process's own preload line, which carries its pid: a store line carries none, and a phase run just
  // after another once counted the other's last request inside the start's 1 s slack.
  const lines = guardLines();
  const own = lines.filter((l) => l.kind === "preload" && l.pid === process.pid).map((l) => Date.parse(l.t));
  const from = own.length ? Math.min(...own) : startedAt;
  const mine = lines.filter((l) => Date.parse(l.t) >= from);
  const stores = mine.filter((l) => l.kind === "store");
  const refused = mine.filter((l) => l.kind === "refused").length;
  say(`\nguard: ${stores.length} store requests, ${stores.reduce((a, l) => a + (l.n ?? 0), 0)} statements, ${refused} refused, ${mine.filter((l) => l.kind === "store-error").length} store-error; HTTP ${[...new Set(stores.map((l) => l.status))].join(", ") || "-"}`);
  if (refused) process.exitCode = 2;
}

// ---- time ---------------------------------------------------------------------------------------------------------
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MST = 7 * HOUR; // a fixed UTC-7
const mtDay = (ms: number) => new Date(ms - MST).toISOString().slice(0, 10);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const mt = (ms: number) => {
  const d = new Date(ms - MST);
  const h = d.getUTCHours();
  return `${MON[d.getUTCMonth()]} ${d.getUTCDate()} ${((h + 11) % 12) + 1}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"} MST`;
};
const mtStartOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`) + MST; // an MT day's first instant, in UTC
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- the routes and their counts ----------------------------------------------------------------------------------
const SINCE = "2026-10-31T00:00:00.000Z";
const SIX = ["/api/sync", "/api/cron/committees", "/api/cron/committee-meetings", "/api/cron/bill-rosters", "/api/cron/amendments", "/api/cron/nominations"] as const;
const WATCHDOG = "/api/cron/watchdog";
type FileRow = { id: number; route: string; started_at: string; ended_at: string | null; elapsed_ms: number | null; status: string; error_message: string | null; payload?: unknown };
type RowsFile = { readAt: string; since: string; routes: string[]; perRoute: Record<string, number>; rows: FileRow[] };
const ROWS_FILE = `${OUT}/cron-rows-851.json`;

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const get = (o: unknown, p: string): unknown => p.split(".").reduce<unknown>((a, k) => (a != null && typeof a === "object" ? (a as Record<string, unknown>)[k] : undefined), o);
// The route's own payload: the column holds the wrapper's { ok, elapsedMs, payload } (lib/cron-log.ts).
const routePayload = (r: FileRow): unknown => get(r.payload, "payload");

type Units = { demand: Record<string, number | null>; unit: Record<string, number | null>; counts: Record<string, number | boolean | string | null> };
// § 2's table, per route: the demand per run and the time per unit, and every count the payload carries for them
// under the payload's own names. `need` are the paths a row must carry as numbers to count as carrying its counts.
const SPEC: Record<string, { need: string[]; counts: string[]; units: (p: unknown, elapsed: number | null) => Pick<Units, "demand" | "unit"> }> = {
  "/api/sync": {
    need: ["sync.enqueued", "sync.queueBefore", "sync.queueAfter", "sync.upserted", "sync.failed", "timings.sync"],
    counts: ["sync.enqueued", "sync.queueBefore", "sync.queueAfter", "sync.upserted", "sync.failed", "sync.timedOut", "sync.seen", "sync.pages", "sync.wide", "sync.wideComplete", "sync.budgetStopped", "sync.listComplete", "timings.sync", "timings.reportCatchup", "timings.trades", "reportCatchup.generated"],
    units: (p) => {
      const drained = (num(get(p, "sync.upserted")) ?? 0) + (num(get(p, "sync.failed")) ?? 0);
      const t = num(get(p, "timings.sync"));
      // queueBefore and queueAfter ride beside enqueued (§ 2's table). Both sides' medians print; a before median of 0
      // gives no ratio, so the queue depth is context and moves no verdict.
      return {
        demand: { "sync.enqueued": num(get(p, "sync.enqueued")), "sync.queueBefore": num(get(p, "sync.queueBefore")), "sync.queueAfter": num(get(p, "sync.queueAfter")) },
        unit: { "timings.sync per drained bill": t != null && drained > 0 ? t / drained : null },
      };
    },
  },
  "/api/cron/committees": {
    need: ["bills.billsProcessed", "bills.remaining", "timings.bills"],
    counts: ["bills.billsProcessed", "bills.billsWalked", "bills.remaining", "bills.fetchErrors", "bills.deadlineHit", "bills.capHit", "bills.rateLimited", "timings.list", "timings.members", "timings.bills", "list.fetched", "list.pages"],
    units: (p) => {
      const processed = num(get(p, "bills.billsProcessed"));
      const remaining = num(get(p, "bills.remaining"));
      const t = num(get(p, "timings.bills"));
      return {
        demand: { "bills.billsProcessed+remaining": processed != null && remaining != null ? processed + remaining : null },
        unit: { "timings.bills per bill processed": t != null && processed != null && processed > 0 ? t / processed : null, "timings.list": num(get(p, "timings.list")) },
      };
    },
  },
  "/api/cron/committee-meetings": {
    need: ["pages.house", "pages.senate", "refreshed", "remaining"],
    counts: ["listCount.house", "listCount.senate", "listSize.house", "listSize.senate", "refreshed", "remaining", "unchanged", "pages.house", "pages.senate", "stopReason", "failed.count"],
    units: (p, elapsed) => {
      const h = num(get(p, "listCount.house"));
      const s = num(get(p, "listCount.senate"));
      const pages = (num(get(p, "pages.house")) ?? 0) + (num(get(p, "pages.senate")) ?? 0);
      const rr = (num(get(p, "refreshed")) ?? NaN) + (num(get(p, "remaining")) ?? NaN);
      return {
        demand: { "listCount.house+senate": h != null && s != null ? h + s : null, "refreshed+remaining": Number.isFinite(rr) ? rr : null },
        unit: { "elapsed_ms per list page": elapsed != null && pages > 0 ? elapsed / pages : null },
      };
    },
  },
  "/api/cron/bill-rosters": {
    need: ["selected", "requests"],
    counts: ["selected", "fetched", "requests", "changedBills", "deferred", "deadlineHit"],
    units: (p, elapsed) => {
      const req = num(get(p, "requests"));
      return { demand: { selected: num(get(p, "selected")) }, unit: { "elapsed_ms per request": elapsed != null && req != null && req > 0 ? elapsed / req : null } };
    },
  },
  "/api/cron/amendments": {
    need: ["upserted", "listPages"],
    counts: ["upserted", "listPages", "detailErrors", "retries", "throttled429", "deadlineHit", "apiTotal", "mode"],
    units: (p, elapsed) => {
      const pages = num(get(p, "listPages"));
      return { demand: { upserted: num(get(p, "upserted")) }, unit: { "elapsed_ms per list page": elapsed != null && pages != null && pages > 0 ? elapsed / pages : null } };
    },
  },
  "/api/cron/nominations": {
    need: ["upserted", "listPages"],
    counts: ["upserted", "listPages", "dispositionResidual", "retries", "throttled429", "deadlineHit", "apiTotal", "mode"],
    units: (p, elapsed) => {
      const pages = num(get(p, "listPages"));
      return { demand: { upserted: num(get(p, "upserted")) }, unit: { "elapsed_ms per list page": elapsed != null && pages != null && pages > 0 ? elapsed / pages : null } };
    },
  },
};
function unitsOf(r: FileRow): { u: Units | null; missing: string[] } {
  const spec = SPEC[r.route];
  if (!spec) return { u: null, missing: ["(not one of the six)"] };
  const p = routePayload(r);
  const missing = spec.need.filter((k) => num(get(p, k)) == null);
  if (missing.length) return { u: null, missing };
  const counts: Units["counts"] = {};
  for (const k of spec.counts) {
    const v = get(p, k);
    counts[k] = typeof v === "number" || typeof v === "boolean" || typeof v === "string" ? v : v == null ? null : JSON.stringify(v).slice(0, 60);
  }
  return { u: { ...spec.units(p, r.elapsed_ms), counts }, missing: [] };
}
function medianOf(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
const r1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);
const readRows = (): RowsFile => JSON.parse(readFileSync(ROWS_FILE, "utf8")) as RowsFile;

// ---- step0 -----------------------------------------------------------------------------------------------------
async function step0(): Promise<void> {
  const clock = String((await q("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS now"))[0]!.now);
  say(`store clock ${clock} (${mt(Date.parse(clock))})`);
  say(`--- claim 12: cron_runs rows per route started at or after ${SINCE}, by status, with the earliest`);
  const per = await q(
    `SELECT route, status, COUNT(*) AS n, MIN(started_at) AS earliest FROM cron_runs WHERE started_at >= ? GROUP BY route, status ORDER BY route, status`,
    [SINCE],
  );
  const routes = [...new Set(per.map((r) => String(r.route)))];
  let total = 0;
  for (const route of routes) {
    const mine = per.filter((r) => r.route === route);
    const n = mine.reduce((a, r) => a + Number(r.n), 0);
    total += n;
    const earliest = mine.map((r) => String(r.earliest)).sort()[0]!;
    say(`  ${route}: ${n} rows (${mine.map((r) => `${r.status} ${r.n}`).join(", ")}), earliest ${earliest} (${mt(Date.parse(earliest))})`);
  }
  say(`  ${routes.length} routes, ${total} rows`);
  say("--- claim 12: on the six routes, the success rows carrying their payload's counts, and those that don't");
  for (const route of SIX) {
    const rows = (await q(`SELECT id, started_at, elapsed_ms, payload FROM cron_runs WHERE route = ? AND status = 'success' AND started_at >= ? ORDER BY started_at, id`, [route, SINCE])).map((r) => ({
      id: Number(r.id), route, started_at: String(r.started_at), ended_at: null, elapsed_ms: r.elapsed_ms == null ? null : Number(r.elapsed_ms), status: "success", error_message: null,
      payload: r.payload == null ? null : (() => { try { return JSON.parse(String(r.payload)); } catch { return "(unparseable)"; } })(),
    })) as FileRow[];
    const without = rows.map((r) => ({ r, m: unitsOf(r).missing })).filter((x) => x.m.length);
    say(`  ${route}: ${rows.length} success rows, ${rows.length - without.length} carry ${SPEC[route]!.need.join(", ")}; ${without.length} don't${without.length ? ":" : ""}`);
    for (const x of without.slice(0, 12)) say(`    #${x.r.id} ${mt(Date.parse(x.r.started_at))} lacks ${x.m.join(", ")}`);
    if (without.length > 12) say(`    and ${without.length - 12} more`);
    const newest = rows[rows.length - 1];
    if (newest) {
      const p = routePayload(newest);
      const paths: string[] = [];
      const walk = (o: unknown, pre: string, depth: number) => {
        if (o == null || typeof o !== "object" || Array.isArray(o) || depth > 2) { paths.push(`${pre}:${Array.isArray(o) ? "array" : o === null ? "null" : typeof o}`); return; }
        for (const [k, v] of Object.entries(o as Record<string, unknown>)) walk(v, pre ? `${pre}.${k}` : k, depth + 1);
      };
      walk(p, "", 0);
      say(`    the newest, #${newest.id} ${mt(Date.parse(newest.started_at))}, its payload's fields: ${paths.join(" ")}`);
    }
  }
  say("--- claim 12: the /api/cron/nominations row nearest 2026-12-20T09:00Z");
  const nom = await q(
    `SELECT id, started_at, ended_at, elapsed_ms, status, error_message FROM cron_runs WHERE route = '/api/cron/nominations'
     ORDER BY ABS(julianday(started_at) - julianday('2026-12-20T09:00:00Z')), id LIMIT 1`,
  );
  const n0 = nom[0];
  if (n0) {
    say(`  #${n0.id} started ${n0.started_at} (${mt(Date.parse(String(n0.started_at)))}), ${n0.status}, ${n0.elapsed_ms} ms, error_message ${JSON.stringify(n0.error_message)}`);
    const want = n0.status === "success" && /(^|; )disposition residual: 106($|; )/.test(String(n0.error_message ?? ""));
    say(`  ${want ? "as expected" : "FLAG: not as expected"} (success with \`disposition residual: 106\`)`);
  } else say("  FLAG: no row");
  say("--- claim 12: the 119th's nominations rows");
  const cnt = await q("SELECT COUNT(*) AS n, COUNT(latest_action_text) AS texts FROM nominations WHERE congress = 119");
  say(`  ${cnt[0]!.n} rows, ${cnt[0]!.texts} with a latest_action_text`);
  say("--- claim 13: #8 now (gh api, read-only)");
  const gh = (p: string) => JSON.parse(execFileSync("gh", ["api", p], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  const issue = gh("repos/CSU-J3/cbt/issues/8");
  const comments = (gh("repos/CSU-J3/cbt/issues/8/comments?per_page=100") as { id: number; created_at: string; user?: { login?: string } }[]).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const newest = comments[comments.length - 1];
  say(`  #8 ${issue.state}${issue.state_reason ? ` (${issue.state_reason})` : ""}, titled ${JSON.stringify(issue.title)}, labels ${issue.labels.map((l: { name: string }) => l.name).join(",")}, ${comments.length} comments, the newest ${newest ? `${newest.id} by ${newest.user?.login} at ${newest.created_at} (${mt(Date.parse(newest.created_at))})` : "none"}; first line ${JSON.stringify(String(issue.body ?? "").split(/\r?\n/, 1)[0])}`);
}

// ---- rows (§ 1) --------------------------------------------------------------------------------------------------
async function rows(): Promise<void> {
  const readAt = String((await q("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS now"))[0]!.now);
  const routes = (await q("SELECT DISTINCT route FROM cron_runs WHERE started_at >= ? ORDER BY route", [SINCE])).map((r) => String(r.route));
  const out: FileRow[] = [];
  const perRoute: Record<string, number> = {};
  for (const route of routes) {
    const withPayload = (SIX as readonly string[]).includes(route);
    const got = await q(
      `SELECT id, started_at, ended_at, elapsed_ms, status, error_message${withPayload ? ", payload" : ""} FROM cron_runs
       WHERE route = ? AND started_at >= ? ORDER BY started_at, id`,
      [route, SINCE],
    );
    perRoute[route] = got.length;
    for (const x of got) {
      const row: FileRow = {
        id: Number(x.id), route, started_at: String(x.started_at), ended_at: x.ended_at == null ? null : String(x.ended_at),
        elapsed_ms: x.elapsed_ms == null ? null : Number(x.elapsed_ms), status: String(x.status), error_message: x.error_message == null ? null : String(x.error_message),
      };
      if (withPayload) row.payload = x.payload == null ? null : (() => { try { return JSON.parse(String(x.payload)); } catch { return null; } })();
      out.push(row);
    }
  }
  const file: RowsFile = { readAt, since: SINCE, routes, perRoute, rows: out };
  writeFileSync(ROWS_FILE, JSON.stringify(file));
  say(`read at ${readAt} (${mt(Date.parse(readAt))}): ${out.length} rows on ${routes.length} routes started at or after ${SINCE}, payload on the six`);
  for (const r of routes) say(`  ${r}: ${perRoute[r]}`);
  say(`wrote ${ROWS_FILE} (${readFileSync(ROWS_FILE).length} bytes)`);
}

// ---- profile (§ 2) -----------------------------------------------------------------------------------------------
type SideStat = { rows: number; demand: Record<string, number | null>; unit: Record<string, number | null> };
function sideOf(list: { u: Units }[]): SideStat {
  const keys = (pick: (u: Units) => Record<string, number | null>) => [...new Set(list.flatMap((x) => Object.keys(pick(x.u))))];
  const med = (pick: (u: Units) => Record<string, number | null>) =>
    Object.fromEntries(keys(pick).map((k) => [k, r1(medianOf(list.map((x) => pick(x.u)[k]).filter((v): v is number => v != null)))]));
  return { rows: list.length, demand: med((u) => u.demand), unit: med((u) => u.unit) };
}
function profile(): void {
  const f = readRows();
  const readMs = Date.parse(f.readAt);
  const DAY0 = "2026-11-20";
  const beforeLo = mtStartOf("2026-12-01");
  const beforeHi = mtStartOf("2026-12-17");
  const days: string[] = [];
  for (let d = mtStartOf(DAY0); d <= readMs; d += DAY) days.push(mtDay(d));
  const out: Record<string, unknown> = { readAt: f.readAt, before: "Dec 1 to Dec 16 MT", after: `Dec 17 MT to the read`, routes: {} as Record<string, unknown> };
  // The store control: sync's timings.reportCatchup on runs with no report generated, and the watchdog's elapsed_ms.
  const ctl = (lo: number, hi: number) => {
    const sync = f.rows.filter((r) => r.route === "/api/sync" && r.status === "success" && Date.parse(r.started_at) >= lo && Date.parse(r.started_at) < hi)
      .filter((r) => get(routePayload(r), "reportCatchup.generated") == null)
      .map((r) => num(get(routePayload(r), "timings.reportCatchup"))).filter((v): v is number => v != null);
    const wd = f.rows.filter((r) => r.route === WATCHDOG && r.status === "success" && r.elapsed_ms != null && Date.parse(r.started_at) >= lo && Date.parse(r.started_at) < hi).map((r) => r.elapsed_ms!);
    return { reportCatchup: { rows: sync.length, median: r1(medianOf(sync)) }, watchdog: { rows: wd.length, median: r1(medianOf(wd)) } };
  };
  const ctlBefore = ctl(beforeLo, beforeHi);
  const ctlAfter = ctl(beforeHi, readMs + 1);
  const ctlLast = ctl(readMs - DAY, readMs + 1);
  const ratio = (a: number | null | undefined, b: number | null | undefined) => (a != null && b != null && b > 0 ? Math.round((a / b) * 100) / 100 : null);
  const sRatios = { reportCatchup: ratio(ctlAfter.reportCatchup.median, ctlBefore.reportCatchup.median), watchdog: ratio(ctlAfter.watchdog.median, ctlBefore.watchdog.median) };
  const sRisen = Object.values(sRatios).some((x) => x != null && x >= 1.5);
  out.storeControl = { before: ctlBefore, after: ctlAfter, last24h: ctlLast, ratios: sRatios, risen: sRisen };
  say(`read at ${f.readAt} (${mt(readMs)}); before ${mt(beforeLo)} to ${mt(beforeHi)} (exclusive), after ${mt(beforeHi)} to the read`);
  say(`store control: reportCatchup (no report generated) before ${ctlBefore.reportCatchup.median} ms over ${ctlBefore.reportCatchup.rows}, after ${ctlAfter.reportCatchup.median} ms over ${ctlAfter.reportCatchup.rows} (x${sRatios.reportCatchup}); watchdog elapsed before ${ctlBefore.watchdog.median} ms over ${ctlBefore.watchdog.rows}, after ${ctlAfter.watchdog.median} ms over ${ctlAfter.watchdog.rows} (x${sRatios.watchdog}); last 24 h ${ctlLast.reportCatchup.median} and ${ctlLast.watchdog.median} ms; S ${sRisen ? "risen" : "not risen"}`);
  for (const route of SIX) {
    const all = f.rows.filter((r) => r.route === route);
    const succ = all.filter((r) => r.status === "success").map((r) => ({ r, ...unitsOf(r) })).filter((x): x is { r: FileRow; u: Units; missing: string[] } => x.u != null);
    const perDay = days.map((day) => {
      const lo = mtStartOf(day);
      const hi = lo + DAY;
      const dayRows = all.filter((r) => Date.parse(r.started_at) >= lo && Date.parse(r.started_at) < hi);
      const byStatus: Record<string, number> = {};
      for (const r of dayRows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      const ds = succ.filter((x) => Date.parse(x.r.started_at) >= lo && Date.parse(x.r.started_at) < hi);
      const el = dayRows.filter((r) => r.status === "success" && r.elapsed_ms != null).map((r) => r.elapsed_ms!);
      const side = sideOf(ds);
      const counts: Record<string, number | null> = {};
      for (const k of SPEC[route]!.counts) {
        const vals = ds.map((x) => x.u.counts[k]);
        if (vals.some((v) => typeof v === "number")) counts[k] = r1(medianOf(vals.filter((v): v is number => typeof v === "number")));
        else if (vals.some((v) => typeof v === "boolean")) counts[`${k} (true)`] = vals.filter((v) => v === true).length;
      }
      return { day, runs: dayRows.length, byStatus, elapsedMedian: r1(medianOf(el)), elapsedMax: el.length ? Math.max(...el) : null, demand: side.demand, unit: side.unit, counts };
    });
    const before = sideOf(succ.filter((x) => Date.parse(x.r.started_at) >= beforeLo && Date.parse(x.r.started_at) < beforeHi));
    const after = sideOf(succ.filter((x) => Date.parse(x.r.started_at) >= beforeHi));
    const last = sideOf(succ.filter((x) => Date.parse(x.r.started_at) > readMs - DAY));
    const dR = Object.fromEntries(Object.keys(before.demand).map((k) => [k, ratio(after.demand[k], before.demand[k])]));
    const uR = Object.fromEntries(Object.keys(before.unit).map((k) => [k, ratio(after.unit[k], before.unit[k])]));
    const dRisen = Object.entries(dR).filter(([, v]) => v != null && v >= 1.5).map(([k]) => k);
    const uRisen = Object.entries(uR).filter(([, v]) => v != null && v >= 1.5).map(([k]) => k);
    let verdict: string;
    let reason = "";
    if (before.rows < 3 || after.rows < 3) { verdict = "can't say"; reason = `a side holds fewer than 3 success rows (before ${before.rows}, after ${after.rows})`; }
    else if (uRisen.length && dRisen.length) verdict = "C+V";
    else if (uRisen.length) verdict = "C";
    else if (dRisen.length) verdict = "V";
    else { verdict = "can't say"; reason = "nothing risen by half"; }
    if (verdict !== "can't say" && sRisen) verdict += " (S beside)";
    const lR = { demand: Object.fromEntries(Object.keys(before.demand).map((k) => [k, ratio(last.demand[k], before.demand[k])])), unit: Object.fromEntries(Object.keys(before.unit).map((k) => [k, ratio(last.unit[k], before.unit[k])])) };
    const lVals = [...Object.values(lR.demand), ...Object.values(lR.unit)].filter((v): v is number => v != null);
    const recovered = last.rows > 0 && lVals.length > 0 && lVals.every((v) => v <= 1.25);
    (out.routes as Record<string, unknown>)[route] = { perDay, before, after, ratios: { demand: dR, unit: uR }, risen: { demand: dRisen, unit: uRisen }, verdict, reason, last24h: { ...last, ratios: lR }, recovered };
    say(`\n=== ${route}: verdict ${verdict}${reason ? ` (${reason})` : ""}; ${recovered ? "recovered" : "not recovered"} over the last 24 hours`);
    say(`  before (${before.rows} success rows): demand ${JSON.stringify(before.demand)} unit ${JSON.stringify(before.unit)}`);
    say(`  after  (${after.rows} success rows): demand ${JSON.stringify(after.demand)} unit ${JSON.stringify(after.unit)}`);
    say(`  ratios: demand ${JSON.stringify(dR)} unit ${JSON.stringify(uR)}`);
    say(`  last 24 h (${last.rows} success rows): demand ${JSON.stringify(last.demand)} unit ${JSON.stringify(last.unit)} ratios ${JSON.stringify(lR)}`);
    say("  per MT day: day runs {status} elapsed median/max | demand | unit");
    for (const d of perDay) if (d.runs) say(`    ${d.day} ${d.runs} ${JSON.stringify(d.byStatus)} ${d.elapsedMedian}/${d.elapsedMax} | ${JSON.stringify(d.demand)} | ${JSON.stringify(d.unit)}`);
  }
  // The sync's queue from Dec 15 MT.
  const qFrom = mtStartOf("2026-12-15");
  const queue = f.rows.filter((r) => r.route === "/api/sync" && Date.parse(r.started_at) >= qFrom).map((r) => {
    const p = routePayload(r);
    const up = num(get(p, "sync.upserted"));
    const fl = num(get(p, "sync.failed"));
    return { id: r.id, started: r.started_at, mt: mt(Date.parse(r.started_at)), status: r.status, elapsed_ms: r.elapsed_ms, queueBefore: num(get(p, "sync.queueBefore")), queueAfter: num(get(p, "sync.queueAfter")), enqueued: num(get(p, "sync.enqueued")), drained: up != null && fl != null ? up + fl : null, wide: get(p, "sync.wide") ?? null, budgetStopped: get(p, "sync.budgetStopped") ?? null };
  });
  out.queue = queue;
  say("\n=== /api/sync's queue from Dec 15 MT: id, start, status, elapsed, queueBefore → queueAfter, enqueued, drained, wide, budgetStopped");
  for (const x of queue) say(`  #${x.id} ${x.mt} ${x.status} ${x.elapsed_ms} ms ${x.queueBefore}→${x.queueAfter} enq ${x.enqueued} drained ${x.drained} wide ${x.wide} budgetStopped ${x.budgetStopped}`);
  writeFileSync(`${OUT}/profile-851.json`, JSON.stringify(out, null, 1));
  say(`\nwrote ${OUT}/profile-851.json`);
}

// ---- congress (§ 3) ----------------------------------------------------------------------------------------------
const LEDGER = `${OUT}/gets-851.jsonl`;
const CONGRESS_FILE = `${OUT}/congress-851.json`;
const MAX_GETS = 120;
type Get = { kind: string; url: string };
type LedgerLine = { kind: "sent" | "done"; n: number; at: string; pass: number; what: string; path: string; status?: number; msHeaders?: number; msBody?: number; bytes?: number; rlLimit?: string | null; rlRemaining?: string | null; err?: string; cache?: Record<string, string> };
const CACHE_HEADERS = ["age", "cache-control", "x-cache", "cf-cache-status", "via"];
const ledger = (): LedgerLine[] => (existsSync(LEDGER) ? readFileSync(LEDGER, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LedgerLine) : []);
function windowOk(ms: number): string | null {
  const d = new Date(ms - MST);
  const m = d.getUTCMinutes();
  const hm = d.getUTCHours() * 60 + m;
  if (hm >= 23 * 60 + 30 || hm < 3 * 60 + 30) return "11:30 PM to 3:30 AM MT holds no pass";
  if (m < 15 || m >= 35) return `a pass starts between :15 and :35 of an hour (it's :${String(m).padStart(2, "0")})`;
  return null;
}
async function congress(): Promise<void> {
  const pass = Number(opt("pass"));
  if (pass !== 1 && pass !== 2) { say("give --pass 1 or --pass 2"); process.exitCode = 2; return; }
  const key = (process.env.CONGRESS_API_KEY ?? "").trim();
  if (!key) { say("refused: CONGRESS_API_KEY is not set"); process.exitCode = 2; return; }
  const now = Date.now();
  const why = windowOk(now);
  if (why) { say(`refused: ${why}`); process.exitCode = 2; return; }
  const led = ledger();
  const sent = led.filter((l) => l.kind === "sent");
  if (sent.some((l) => l.pass === pass)) { say(`refused: pass ${pass} is in the ledger already`); process.exitCode = 2; return; }
  if (pass === 2) {
    const p1 = sent.filter((l) => l.pass === 1);
    if (p1.length === 0) { say("refused: pass 1 isn't in the ledger"); process.exitCode = 2; return; }
    const h1 = Math.floor(Date.parse(p1[0]!.at) / HOUR);
    if (Math.floor(now / HOUR) <= h1) { say("refused: pass 2 runs in a later hour than pass 1"); process.exitCode = 2; return; }
  }
  if (sent.length + 50 > MAX_GETS) { say(`refused: ${sent.length} GETs in the ledger, and 50 more pass the cap of ${MAX_GETS}`); process.exitCode = 2; return; }
  // The 10 bills: one guarded SELECT on pass 1, kept for pass 2.
  const saved = existsSync(CONGRESS_FILE) ? (JSON.parse(readFileSync(CONGRESS_FILE, "utf8")) as { bills: string[]; passes: unknown[] }) : null;
  let bills: string[];
  if (saved?.bills?.length === 10) bills = saved.bills;
  else {
    bills = (await q("SELECT id FROM bills WHERE congress = 119 ORDER BY update_date DESC, id LIMIT 10")).map((r) => String(r.id));
    say(`the 10 bills of the 119th with the newest update_date: ${bills.join(", ")}`);
  }
  if (bills.length !== 10) { say(`STOP: ${bills.length} bills`); process.exitCode = 1; return; }
  const BILL_BASE = process.env.CONGRESS_API_BASE ?? "https://api.congress.gov/v3"; // lib/sync.ts:52
  const BASE = "https://api.congress.gov/v3"; // the other five modules' API_BASE
  const noMs = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  const listParams = (fromDateTime: string) => new URLSearchParams({ fromDateTime, sort: "updateDate asc", limit: "250", offset: "0", format: "json", api_key: key }).toString();
  const kinds: [string, Get[]][] = [];
  const add = (kind: string, urls: string[]) => kinds.push([kind, urls.map((url) => ({ kind, url }))]);
  const split = bills.map((id) => id.split("-")); // drainOne (lib/sync.ts:625)
  add("bill list page", Array.from({ length: 5 }, () => `${BILL_BASE}/bill/119?${listParams(noMs(now - 6 * HOUR))}`)); // lib/sync.ts:230
  add("bill detail", split.map(([c, t, n]) => `${BILL_BASE}/bill/${Number(c)}/${String(t ?? "").toLowerCase()}/${n ?? ""}?${new URLSearchParams({ format: "json", api_key: key }).toString()}`)); // lib/sync.ts:242
  add("bill committees", split.slice(0, 5).map(([c, t, n]) => `${BASE}/bill/${c}/${t}/${n}/committees?api_key=${key}&format=json`)); // lib/committees-sync.ts:279
  add("bill cosponsors", split.slice(5).map(([c, t, n]) => `${BASE}/bill/${c}/${t}/${n}/cosponsors?format=json&api_key=${encodeURIComponent(key)}&limit=250&offset=0`)); // lib/bill-rosters-sync.ts:117, :129
  add("committee list", Array.from({ length: 5 }, () => `${BASE}/committee/119?api_key=${key}&format=json&limit=250&offset=0`)); // lib/committees-sync.ts:102
  add("meetings list, House", Array.from({ length: 5 }, () => `${BASE}/committee-meeting/119/house?api_key=${key}&format=json&limit=250&offset=0`)); // lib/meetings-sync.ts:176
  add("meetings list, Senate", Array.from({ length: 5 }, () => `${BASE}/committee-meeting/119/senate?api_key=${key}&format=json&limit=250&offset=0`));
  add("nominations list", Array.from({ length: 5 }, () => `${BASE}/nomination/119?${listParams(noMs(now - DAY))}`)); // lib/nominations-sync.ts:138-147
  add("amendments list", Array.from({ length: 5 }, () => `${BASE}/amendment/119?${listParams(noMs(now - DAY))}`)); // lib/amendments-sync.ts:194-203
  const order: Get[] = [];
  for (let i = 0; order.length < 50; i++) for (const [, list] of kinds) if (list[i]) order.push(list[i]!);
  say(`pass ${pass} at ${mt(now)}: ${order.length} GETs round-robin across ${kinds.length} kinds; the ledger holds ${sent.length} already`);
  const pathOf = (url: string) => new URL(url).pathname; // the query cut, so the key never reaches a line
  let n = sent.length;
  let lastAt = led.length ? Math.max(...led.filter((l) => l.kind === "sent").map((l) => Date.parse(l.at)), 0) : 0;
  const hold = setInterval(() => {}, 1000); // a ref'd handle: a pending fetch alone doesn't hold the loop (HO 845)
  const results: LedgerLine[] = [];
  try {
    for (const g of order) {
      if (n >= MAX_GETS) { say("STOP: the cap"); break; }
      const wait = lastAt + 1100 - Date.now();
      if (wait > 0) await sleep(wait);
      n++;
      const t0 = Date.now();
      lastAt = t0;
      const base: LedgerLine = { kind: "sent", n, at: new Date(t0).toISOString(), pass, what: g.kind, path: pathOf(g.url) };
      appendFileSync(LEDGER, JSON.stringify(base) + "\n");
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 30_000);
      const done: LedgerLine = { ...base, kind: "done" };
      try {
        const res = await fetch(g.url, { signal: ac.signal, headers: { Accept: "application/json" } });
        done.status = res.status;
        done.msHeaders = Date.now() - t0;
        done.rlLimit = res.headers.get("x-ratelimit-limit");
        done.rlRemaining = res.headers.get("x-ratelimit-remaining");
        // Added after pass 1, where each new list query took 4.5 to 8.1 s and its repeats about 50 ms: the response's
        // cache headers, to tell a cache's hit from the origin's answer. Fields only, no extra GET.
        const cache: Record<string, string> = {};
        for (const h of CACHE_HEADERS) { const v = res.headers.get(h); if (v != null) cache[h] = v.slice(0, 120); }
        done.cache = cache;
        const buf = await res.arrayBuffer();
        done.msBody = Date.now() - t0;
        done.bytes = buf.byteLength;
      } catch (e) {
        const err = e as { name?: string; cause?: { code?: string } };
        done.err = `${err?.name ?? "Error"}${err?.cause?.code ? ` ${err.cause.code}` : ""}`;
        done.msBody = Date.now() - t0;
      } finally {
        clearTimeout(timer);
      }
      done.at = new Date().toISOString();
      appendFileSync(LEDGER, JSON.stringify(done) + "\n");
      results.push(done);
      say(`  ${String(done.n).padStart(3)} ${done.what.padEnd(22)} ${String(done.status ?? "-").padEnd(3)} ${String(done.msHeaders ?? "-").padStart(6)} ms headers ${String(done.msBody).padStart(6)} ms body ${String(done.bytes ?? "-").padStart(8)} B rl ${done.rlRemaining ?? "-"}/${done.rlLimit ?? "-"}${done.err ? ` ${done.err}` : ""} ${done.path}${done.cache && Object.keys(done.cache).length ? ` ${JSON.stringify(done.cache)}` : ""}`);
    }
  } finally {
    clearInterval(hold);
  }
  const summary = kinds.map(([kind]) => {
    const mine = results.filter((r) => r.what === kind);
    const hs = mine.map((r) => r.msHeaders).filter((v): v is number => v != null);
    const bs = mine.filter((r) => r.status != null).map((r) => r.msBody!);
    const statuses: Record<string, number> = {};
    for (const r of mine) statuses[String(r.status ?? r.err)] = (statuses[String(r.status ?? r.err)] ?? 0) + 1;
    return { kind, gets: mine.length, statuses, headersMedian: medianOf(hs), headersMax: hs.length ? Math.max(...hs) : null, bodyMedian: medianOf(bs), bodyMax: bs.length ? Math.max(...bs) : null, bytesMedian: medianOf(mine.map((r) => r.bytes).filter((v): v is number => v != null)) };
  });
  say(`\npass ${pass}: kind, GETs, statuses, ms to headers median/max, ms to body median/max, bytes median`);
  for (const s of summary) say(`  ${s.kind.padEnd(22)} ${s.gets} ${JSON.stringify(s.statuses)} ${s.headersMedian}/${s.headersMax} ${s.bodyMedian}/${s.bodyMax} ${s.bytesMedian}`);
  const rl = results.map((r) => r.rlRemaining).filter(Boolean);
  say(`X-RateLimit-Remaining from ${rl[0] ?? "-"} to ${rl[rl.length - 1] ?? "-"} (limit ${results.find((r) => r.rlLimit)?.rlLimit ?? "-"}); the ledger now holds ${ledger().filter((l) => l.kind === "sent").length} GETs of ${MAX_GETS}`);
  const passes = [...((saved?.passes as unknown[]) ?? []), { pass, at: new Date(now).toISOString(), mt: mt(now), summary }];
  writeFileSync(CONGRESS_FILE, JSON.stringify({ bills, passes }, null, 1));
  say(`wrote ${CONGRESS_FILE}`);
}

// ---- census (§ 4) ------------------------------------------------------------------------------------------------
async function census(): Promise<void> {
  const { computeNominationDisposition, isDispositionResidual } = await import("../../lib/nominations-sync");
  const rowsF = readRows();
  const got = await q("SELECT id, disposition, latest_action_text, latest_action_date, ingested_at FROM nominations WHERE congress = 119 ORDER BY id");
  type C = { id: string; stored: string; computed: string; text: string | null; date: string | null; ingested: string | null; cls: string; phrasing: string };
  const OUTCOME = /withdraw|return|confirm|reject|discharg|cloture|vote|consent/i;
  const phrase = (t: string | null) => (t == null ? "(no text)" : t.replace(/(Committee on )([^.,]*)/g, "$1…").replace(/\d+/g, "#"));
  const rows: C[] = got.map((r) => {
    const text = r.latest_action_text == null ? null : String(r.latest_action_text);
    const computed = computeNominationDisposition(text);
    // HO 855: a `received` row is a residual by the map's own test, the one the sync counts, where the census had
    // its own /received|referred/i and called "Referred to the Senate Committee on Finance." a lead. The counts in
    // docs/probes/851-congress-slowdown.md § D (and its .json) are the old class's, read Dec 20.
    const cls = text == null || text === "" ? "none" : computed !== "received" ? "mapped" : isDispositionResidual(computed, text) ? "residual" : "lead";
    return { id: String(r.id), stored: String(r.disposition), computed, text, date: r.latest_action_date == null ? null : String(r.latest_action_date), ingested: r.ingested_at == null ? null : String(r.ingested_at), cls, phrasing: phrase(text) };
  });
  const classes: Record<string, number> = {};
  for (const r of rows) classes[r.cls] = (classes[r.cls] ?? 0) + 1;
  say(`${rows.length} nominations rows of the 119th; classes ${JSON.stringify(classes)}`);
  const differ = rows.filter((r) => r.stored !== r.computed);
  const dPairs: Record<string, number> = {};
  for (const r of differ) dPairs[`${r.stored} → ${r.computed}`] = (dPairs[`${r.stored} → ${r.computed}`] ?? 0) + 1;
  say(`stored ≠ computed: ${differ.length} rows ${JSON.stringify(dPairs)}`);
  for (const r of differ.slice(0, 40)) say(`  ${r.id} stored ${r.stored} computed ${r.computed} ${r.date} ${JSON.stringify(r.text)}`);
  if (differ.length > 40) say(`  and ${differ.length - 40} more`);
  type G = { phrasing: string; cls: string; count: number; stored: Record<string, number>; computed: string; newest: string | null; example: string; flagged: boolean; ids: string[] };
  const group = (list: C[]): G[] => {
    const m = new Map<string, G>();
    for (const r of list) {
      const k = `${r.cls}\u0000${r.phrasing}`;
      const g = m.get(k) ?? { phrasing: r.phrasing, cls: r.cls, count: 0, stored: {}, computed: r.computed, newest: null, example: r.id, flagged: false, ids: [] };
      g.count++;
      g.stored[r.stored] = (g.stored[r.stored] ?? 0) + 1;
      if (r.date && (!g.newest || r.date > g.newest)) g.newest = r.date;
      g.ids.push(r.id);
      m.set(k, g);
    }
    const gs = [...m.values()];
    for (const g of gs) g.flagged = (g.cls === "lead" || g.cls === "residual") && OUTCOME.test(g.phrasing);
    return gs.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.count - a.count || a.phrasing.localeCompare(b.phrasing));
  };
  const groups = group(rows);
  // A flagged group is listed whole, every id; another listed group's ids stop at 60.
  const show = (g: G, whole: boolean) => say(`  ${g.flagged ? "FLAGGED " : ""}[${g.cls}] ${g.count} × ${JSON.stringify(g.phrasing)} stored ${JSON.stringify(g.stored)} computed ${g.computed} newest ${g.newest} e.g. ${g.example}${whole ? ` ids ${(g.flagged ? g.ids : g.ids.slice(0, 60)).join(",")}${!g.flagged && g.ids.length > 60 ? `,… (${g.ids.length})` : ""}` : ""}`);
  say(`\n${groups.length} groups by phrasing; flagged groups first, whole:`);
  for (const g of groups.filter((g) => g.flagged)) show(g, true);
  say("\nresidual groups:");
  for (const g of groups.filter((g) => g.cls === "residual" && !g.flagged)) show(g, true);
  say("\nlead, mapped and none groups, the 25 largest:");
  for (const g of groups.filter((g) => g.cls !== "residual" && !g.flagged).slice(0, 25)) show(g, false);
  // The Dec 20 run: the nominations row nearest 2026-12-20T09:00Z in the rows file, its stamp the ingested_at inside it.
  const nomRows = rowsF.rows.filter((r) => r.route === "/api/cron/nominations");
  const target = [...nomRows].sort((a, b) => Math.abs(Date.parse(a.started_at) - Date.parse("2026-12-20T09:00:00Z")) - Math.abs(Date.parse(b.started_at) - Date.parse("2026-12-20T09:00:00Z")))[0];
  let dec20: unknown = null;
  if (target) {
    const lo = Date.parse(target.started_at);
    const hi = target.ended_at ? Date.parse(target.ended_at) : lo + HOUR;
    const stamps: Record<string, number> = {};
    for (const r of rows) if (r.ingested && Date.parse(r.ingested) >= lo && Date.parse(r.ingested) <= hi) stamps[r.ingested] = (stamps[r.ingested] ?? 0) + 1;
    const runResidual = num(get(routePayload(target), "dispositionResidual"));
    const runUpserted = num(get(routePayload(target), "upserted"));
    say(`\nthe Dec 20 run: #${target.id} started ${mt(lo)}, ${target.status}, upserted ${runUpserted}, dispositionResidual ${runResidual}, error_message ${JSON.stringify(target.error_message)}; ingested_at stamps inside it ${JSON.stringify(stamps)}`);
    const stamp = Object.keys(stamps).sort((a, b) => stamps[b]! - stamps[a]!)[0];
    const mine = stamp ? rows.filter((r) => r.ingested === stamp) : [];
    const resNow = mine.filter((r) => r.cls === "residual").length;
    const later = rows.filter((r) => r.ingested && Date.parse(r.ingested) > hi).length;
    say(`  rows carrying its stamp ${stamp}: ${mine.length}, residual now ${resNow} against the run's ${runResidual}; rows stamped by a later run ${later}`);
    const g20 = group(mine);
    for (const g of g20) show(g, g.cls === "residual" || g.flagged);
    dec20 = { row: target.id, started: target.started_at, upserted: runUpserted, dispositionResidual: runResidual, stamp, rows: mine.length, residualNow: resNow, laterStamped: later, groups: g20 };
  }
  writeFileSync(`${OUT}/census-851.json`, JSON.stringify({ rows: rows.length, classes, differ: { count: differ.length, pairs: dPairs, rows: differ.map(({ id, stored, computed, date, phrasing }) => ({ id, stored, computed, date, phrasing })) }, groups, dec20 }, null, 1));
  say(`\nwrote ${OUT}/census-851.json`);
}

// ---- digest (§ 5) ------------------------------------------------------------------------------------------------
async function digest(): Promise<void> {
  const { CRON_ROUTES } = await import("../../lib/cron-health");
  const { WATCHDOG_PATH, watchdogTick } = await import("../../lib/watchdog");
  const wd = await import("../../lib/watchdog-digest");
  const { READ_BACK_MS, composeDigest, incidentsOf, slowTest, softTimeoutOf, warningsOf, warningName, DIGEST_RULES, median } = wd;
  type RunRow = { id: number; started_at: string; ended_at: string | null; elapsed_ms: number | null; status: string; error_message: string | null };
  const f = readRows();
  const readMs = Date.parse(f.readAt);
  // HO 850's leg-c-850.ts, its file and its span changed: the view at tick t, watchdogTick at :25 of every hour
  // against an in-memory issue store, and at each 15:25 UTC tick the digest over the 24 hours to 15:20 UTC.
  type Row = FileRow & { s: number; e: number | null };
  const byRoute = new Map(CRON_ROUTES.map((r) => [r.path, [] as Row[]]));
  for (const r of f.rows) byRoute.get(r.route)?.push({ ...r, s: Date.parse(r.started_at), e: r.ended_at == null ? null : Date.parse(r.ended_at) });
  for (const list of byRoute.values()) list.sort((a, b) => b.s - a.s || b.id - a.id);
  const all = [...byRoute.values()].flat();
  const first = Math.min(...all.map((r) => r.s));
  const ticks: number[] = [];
  for (let t = Math.floor(first / HOUR) * HOUR + 25 * MIN; t <= readMs; t += HOUR) if (t >= first) ticks.push(t);
  const watched = CRON_ROUTES.filter((r) => r.path !== WATCHDOG_PATH);
  type Issue = { number: number; title: string; body: string; state: string; state_reason: string | null; closed_at: string | null; updated_at: string; created_at: string; comments: string[]; author_association: string };
  const issues: Issue[] = [];
  let tickAt = "";
  const writer = {
    async ensureLabel() { return true; },
    async openIssue(title: string, body: string) { const number = issues.length + 1; issues.push({ number, title, body, state: "open", state_reason: null, closed_at: null, updated_at: tickAt, created_at: tickAt, comments: [], author_association: "OWNER" }); return number; },
    async comment(n: number, body: string) { issues.find((i) => i.number === n)!.comments.push(body); },
    async close(n: number, reason: string) { Object.assign(issues.find((i) => i.number === n)!, { state: "closed", state_reason: reason, closed_at: tickAt, updated_at: tickAt }); },
  };
  const listing = () => [...issues.filter((i) => i.state === "open"), ...issues.filter((i) => i.state === "closed").sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, 100)];
  const view = (r: Row, t: number): RunRow => ({ id: r.id, started_at: r.started_at, ended_at: r.e != null && r.e <= t ? r.ended_at : null, elapsed_ms: r.e != null && r.e <= t ? r.elapsed_ms : null, status: r.e != null && r.e <= t ? r.status : "running", error_message: r.e != null && r.e <= t ? r.error_message : null });
  const ageHours = (ms: number | null) => (ms == null ? "never" : `${(ms / HOUR).toFixed(1)}h`);
  const from15 = Date.parse("2026-11-15T00:00:00.000Z");
  type Second = { route: string; median: number; limit: number; share: number };
  type Known = { route: string; name: string; windowMax: number; baseMax: number; factor: number };
  const mornings: { day: string; to: string; items: number; counts: Record<string, number>; lines: string[]; second: Second[]; known: Known[] }[] = [];
  const succMs = (rows: readonly RunRow[], lo: number, hi: number) => rows.filter((r) => r.status === "success" && r.elapsed_ms != null && Date.parse(r.started_at) > lo && Date.parse(r.started_at) <= hi).map((r) => r.elapsed_ms!);
  // The whole number the text after the first colon opens on: a token of digits alone, so `119-hres-94` (a bill id
  // after `skips 1:`) reads none.
  const lead = (w: string): number | null => { const at = w.indexOf(":"); if (at < 0) return null; const m = /^\s*(\d+)(?![\w-])/.exec(w.slice(at + 1)); return m ? Number(m[1]) : null; };
  for (const t of ticks) {
    tickAt = new Date(t).toISOString();
    const rowsByPath = new Map<string, RunRow[]>();
    const entries = new Map<string, { path: string; ageMs: number | null; maxStaleMs: number; freshAt: string | null; note?: string }>();
    for (const r of watched) {
      const list = byRoute.get(r.path)!;
      if (list.length === 0 || list[list.length - 1]!.s > t) continue;
      const started = list.filter((x) => x.s <= t);
      const settled = started.filter((x) => x.e != null && x.e <= t);
      rowsByPath.set(r.path, settled.map(({ id, started_at, ended_at, elapsed_ms, status, error_message }) => ({ id, started_at, ended_at, elapsed_ms, status, error_message })));
      if (r.signal === "market_ticks") continue;
      const alive = settled.find((x) => x.status === "success" || x.status === "timeout");
      const lastRun = started[0]!;
      const lastStatus = lastRun.e != null && lastRun.e <= t ? lastRun.status : "running";
      const freshAt = alive ? alive.started_at : null;
      const ageMs = alive ? t - alive.s : null;
      const stale = ageMs == null || ageMs > r.maxStaleMs;
      const hardFail = lastStatus === "error" || lastStatus === "orphaned";
      const note = hardFail ? `last run ${lastStatus}` : stale ? (freshAt ? `no success/timeout in ${ageHours(ageMs)} (> ${ageHours(r.maxStaleMs)})` : "no cron_runs row ever") : undefined;
      entries.set(r.path, { path: r.path, ageMs, maxStaleMs: r.maxStaleMs, freshAt, note });
    }
    const before = listing();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await watchdogTick({ routes: CRON_ROUTES, rowsByPath, entries, listing: before, writer, at: tickAt } as any);
    if (new Date(t).getUTCHours() !== 15 || t < from15) continue;
    const to = t - 5 * MIN;
    const from = to - DAY;
    const read = new Map<string, RunRow[]>();
    for (const r of CRON_ROUTES) read.set(r.path, (byRoute.get(r.path) ?? []).filter((x) => x.s <= t && x.s > from - READ_BACK_MS).reverse().map((x) => view(x, t)));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const incidents = incidentsOf((res as any).active, before as any, (res as any).plan.muted, (res as any).payload.actions.filter((a: { op: string }) => a.op === "open"));
    const d = composeDigest({ routes: CRON_ROUTES, rowsByPath: read, incidents, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    // (a) a slow route's second day, as slowLine tests it.
    const second: Second[] = [];
    const known: Known[] = [];
    for (const route of CRON_ROUTES) {
      const rows = read.get(route.path) ?? [];
      const limit = softTimeoutOf(route);
      const today = slowTest(succMs(rows, from, to), succMs(rows, from - DIGEST_RULES.baselineMs, from), limit);
      const b4 = from - DIGEST_RULES.dayBeforeMs;
      const yesterday = slowTest(succMs(rows, b4, from), succMs(rows, b4 - DIGEST_RULES.baselineMs, b4), limit);
      // The share unrounded: the thresholds test it, and only the print rounds it.
      if (today && yesterday) second.push({ route: route.path, median: today.median, limit, share: today.median / limit });
      // (b) a known warning whose text after its first colon opens on a whole number.
      const win = rows.filter((r) => r.status === "success" && Date.parse(r.started_at) > from && Date.parse(r.started_at) <= to);
      const base = rows.filter((r) => r.status === "success" && Date.parse(r.started_at) > from - DIGEST_RULES.warningBaselineMs && Date.parse(r.started_at) <= from);
      const byName = (list: RunRow[]) => {
        const m = new Map<string, number[]>();
        for (const r of list) for (const w of warningsOf(r.error_message)) { const nm = warningName(w); const v = lead(w); if (!m.has(nm)) m.set(nm, []); if (v != null) m.get(nm)!.push(v); }
        return m;
      };
      const wN = byName(win);
      const bN = byName(base);
      for (const [nm, vals] of wN) {
        if (!bN.has(nm) || vals.length === 0) continue; // not known, or not a number
        const bv = bN.get(nm)!;
        if (bv.length === 0) continue;
        const windowMax = Math.max(...vals);
        const baseMax = Math.max(...bv);
        known.push({ route: route.path, name: nm, windowMax, baseMax, factor: baseMax > 0 ? Math.round((windowMax / baseMax) * 100) / 100 : Infinity });
      }
    }
    // The counted lines, above the fold (leg-c-850.ts's `above`).
    const lines = d.digest.split("<details>")[0]!.split("\n").filter((l) => l.startsWith("- "));
    mornings.push({ day: mtDay(to), to: new Date(to).toISOString(), items: d.counts.items, counts: d.counts as unknown as Record<string, number>, lines, second, known });
  }
  void median;
  say(`replayed ${ticks.length} ticks at :25, ${mt(ticks[0]!)} to ${mt(ticks[ticks.length - 1]!)}; ${mornings.length} mornings at 15:25 UTC from Nov 15; ${all.length} rows`);
  say("\nthe shipped digest's items per morning:");
  say("  " + mornings.map((m) => `${m.day.slice(5)} ${m.items}`).join(", "));
  const quiet = mornings.filter((m) => m.items === 0).length;
  say(`  ${quiet} quiet mornings of ${mornings.length}`);
  for (const m of mornings) if (m.items) say(`  ${m.day}: ${m.lines.map((l) => l.slice(2, 110)).join(" | ")}`);
  const tableA = [0.75, 0.8, 0.9].map((share) => {
    const gains = mornings.map((m) => ({ m, g: m.second.filter((s) => s.share >= share) })).filter((x) => x.g.length);
    return { share, items: gains.reduce((a, x) => a + x.g.length, 0), mornings: gains.length, quietToPing: gains.filter((x) => x.m.items === 0).length, list: gains.map((x) => ({ day: x.m.day, shipped: x.m.items, gained: x.g })) };
  });
  say("\n(a) a slow route's second day: per morning, every second-day route with its window median, limit and share");
  for (const m of mornings) if (m.second.length) say(`  ${m.day} (shipped ${m.items}): ${m.second.map((s) => `${s.route} ${Math.round(s.median / 100) / 10} s of ${s.limit / 1000} s (${s.share.toFixed(4)})`).join("; ")}`);
  say("  share | items gained | mornings gaining | quiet mornings turned into pings");
  for (const r of tableA) say(`  ${r.share} | ${r.items} | ${r.mornings} | ${r.quietToPing}`);
  for (const r of tableA) for (const x of r.list) say(`    at ${r.share}: ${x.day} (shipped ${x.shipped}) gains ${x.gained.map((s) => `${s.route} (${s.share.toFixed(4)})`).join(", ")}`);
  const tableB = [3, 5, 10].map((factor) => {
    const gains = mornings.map((m) => ({ m, g: m.known.filter((k) => k.windowMax >= factor * k.baseMax && k.windowMax >= 10) })).filter((x) => x.g.length);
    return { factor, items: gains.reduce((a, x) => a + x.g.length, 0), mornings: gains.length, quietToPing: gains.filter((x) => x.m.items === 0).length, list: gains.map((x) => ({ day: x.m.day, shipped: x.m.items, gained: x.g })) };
  });
  say("\n(b) a known warning's count: per morning, every known numeric warning with its window's largest and the 14 days' largest");
  for (const m of mornings) if (m.known.length) say(`  ${m.day} (shipped ${m.items}): ${m.known.map((k) => `${k.route} ${JSON.stringify(k.name)} ${k.windowMax} vs ${k.baseMax}`).join("; ")}`);
  say("  factor | items gained | mornings gaining | quiet mornings turned into pings");
  for (const r of tableB) say(`  ${r.factor} | ${r.items} | ${r.mornings} | ${r.quietToPing}`);
  for (const r of tableB) for (const x of r.list) say(`    at ${r.factor}: ${x.day} (shipped ${x.shipped}) gains ${x.gained.map((k) => `${k.route} ${JSON.stringify(k.name)} ${k.windowMax} vs ${k.baseMax}`).join(", ")}`);
  writeFileSync(`${OUT}/digest-851.json`, JSON.stringify({ readAt: f.readAt, mornings, tableA, tableB }, null, 1));
  say(`\nwrote ${OUT}/digest-851.json`);
}

// ---- json ----------------------------------------------------------------------------------------------------------
function json(): void {
  const prof = JSON.parse(readFileSync(`${OUT}/profile-851.json`, "utf8"));
  const cong = JSON.parse(readFileSync(CONGRESS_FILE, "utf8"));
  const cen = JSON.parse(readFileSync(`${OUT}/census-851.json`, "utf8"));
  const dig = JSON.parse(readFileSync(`${OUT}/digest-851.json`, "utf8"));
  const gets = ledger().filter((l) => l.kind === "done").map(({ n, at, pass, what, path, status, msHeaders, msBody, bytes, rlLimit, rlRemaining, err, cache }) => ({ n, at, pass, kind: what, path, status: status ?? null, msHeaders: msHeaders ?? null, msBody: msBody ?? null, bytes: bytes ?? null, rlLimit: rlLimit ?? null, rlRemaining: rlRemaining ?? null, err: err ?? null, cache: cache ?? null }));
  // #8's four comments, as HO 850's morning read logged them: a warning name #8 shows is one of their texts' substrings.
  const issueLog = readFileSync("docs/handoffs/850-artifacts/ff/issue-850-morning.log", "utf8").split(/\r?\n/).filter((l) => l.startsWith('{"id"')).map((l) => String((JSON.parse(l) as { body: string }).body)).join("\n");
  const shown = (name: string) => {
    const re = new RegExp(name.split("#").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\d+"));
    return re.test(issueLog);
  };
  const out = {
    probe: "HO 851, why the Congress.gov crons slowed from Dec 17, and what the 106 nominations say",
    readAt: prof.readAt,
    s2: { before: prof.before, after: prof.after, storeControl: prof.storeControl, routes: prof.routes, queue: prof.queue },
    s3: { bills: cong.bills, passes: cong.passes, gets },
    s4: { rows: cen.rows, classes: cen.classes, differ: { count: cen.differ.count, pairs: cen.differ.pairs }, groups: cen.groups.map((g: { ids: string[]; flagged: boolean }) => ({ ...g, ids: !g.flagged && g.ids.length > 60 ? [...g.ids.slice(0, 60), `… (${g.ids.length})`] : g.ids })), dec20: cen.dec20 },
    // The committed file carries no error text: the mornings' counted lines stay in 851-artifacts/digest-851.json,
    // and a known warning keeps its name only where #8's comments show it (850-artifacts/ff/issue-850-morning.log).
    s5: {
      mornings: dig.mornings.map((m: { lines?: unknown; known: { name: string }[] }) => ({ ...m, lines: undefined, known: m.known.map((k) => ({ ...k, name: shown(k.name) ? k.name : null })) })),
      tableA: dig.tableA.map((r: { list: unknown }) => ({ ...r, list: undefined })),
      tableB: dig.tableB.map((r: { list: unknown }) => ({ ...r, list: undefined })),
    },
  };
  const hidden = [...new Set(dig.mornings.flatMap((m: { known: { name: string }[] }) => m.known.map((k) => k.name)).filter((n: string) => !shown(n)))];
  say(`known warning names #8 doesn't show, kept out of the file: ${hidden.length} (${hidden.map((n) => JSON.stringify(n)).join(", ")})`);
  writeFileSync("docs/probes/851-congress-slowdown.json", JSON.stringify(out, null, 1) + "\n");
  say(`wrote docs/probes/851-congress-slowdown.json (${readFileSync("docs/probes/851-congress-slowdown.json").length} bytes)`);
}

const run: Record<string, () => Promise<void> | void> = { step0, rows, profile, congress, census, digest, json };
try {
  await run[phase]!();
} finally {
  guardSummary();
  (dbHandle as Db | null)?.close?.(); // assigned inside store(), which the narrowing can't see
}
