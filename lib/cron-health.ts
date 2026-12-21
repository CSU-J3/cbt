// HO 477 cron-health watchdog — the shared health module (single source of
// truth for both /api/health and scripts/diagnostic/cron-health-135.ts).
//
// The load-bearing insight (handoff): a cron that silently STOPS FIRING is
// invisible to Vercel's own monitoring — no invocation means no function error
// to alert on — so the only thing that catches it is an external "is the data
// fresh?" PULL against this module.
//
// Liveness rule (HO 477, refined against the HO 139/116 soft-timeout design):
// a `timeout` row PROVES the cron fired and executed — this codebase's
// time-budgeted routes hit the 55s soft cap AFTER the primary work commits (why
// /api/sync reads `timeout` with bills 1.1h fresh). So `timeout` == `success`
// == "fired and alive". A route is unhealthy iff:
//   (a) no success-or-timeout row within its window  → stopped firing / dark, OR
//   (b) its most-recent run is `error` / `orphaned`   → a hard throw / SIGKILL.
// `running` is in-flight (not counted as a failure; the prior alive row carries
// liveness). This deliberately does NOT flag a route that times out forever
// while committing nothing — cron_runs status can't distinguish that from a
// healthy-but-slow route; a general per-route data-freshness layer catches it
// and is BANKED, not this HO.
//
// Markets is the ONE exception. Its signal is `market_ticks` freshness, the
// literal "no market_ticks write in N hours" the backlog loop asked for: it reads
// whether ticks landed, which a `success` row can't, since a run that fails a
// symbol still logs `success`. If ticks keep landing it's healthy whatever the
// row's error_message says; if they stop, unhealthy regardless. A markets
// `error`/`orphaned` is still a hard failure. History: HO 477 chose it because
// `?source=fmp` and the bare run logged one route string, which ended at HO 806;
// from then the reason given was the POLY-SHUTDOWN chronicErr every bare run
// carried (a symbol that never ticked), which ended at HO 808.
import type { Client } from "@libsql/client";
import { getDb } from "@/lib/db";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export type CronSignal = "cron_runs" | "market_ticks";

export type CronRoute = {
  path: string;
  schedule: string;
  // ~2× cadence + ~1h grace for sub-daily; ~one-missed-fire + grace for daily;
  // a generous flat window for weekly (windowOnly). A route is stale when its
  // freshness signal exceeds this.
  maxStaleMs: number;
  // Weekly cadence — a flat age would false-alarm on the off-days, so the
  // window is generous (~9d MVP). Window-aware next-fire precision is banked.
  windowOnly?: boolean;
  // Freshness signal. Default "cron_runs" (success/timeout liveness). Markets
  // uses "market_ticks" (MAX(ticked_at) age) because it reads whether ticks
  // landed, which a `success` row can't (the exception paragraph above). The
  // shared fmp route string that forced it ended at HO 806, and the
  // POLY-SHUTDOWN chronicErr that kept it ended at HO 808.
  signal?: CronSignal;
  // HO 846: the `error` or `orphaned` runs in a row before the watchdog
  // (lib/watchdog.ts) opens an issue. A route firing once a day or less
  // carries 1, since one failure costs it a day; the rest take the default, 2,
  // since their next tick usually recovers.
  failuresToAlert?: number;
  // HO 850 (HO 848's flag 1): the watchdog's entry alone. A run that yields to
  // another watchdog row settles `success` within milliseconds, newer than the
  // row it yielded to, so both reads below skip a row whose payload holds
  // `$.payload.yielded`: a yielded `success` no longer hides the run it
  // yielded to, and a chain of yields goes stale.
  skipYields?: true;
  // HO 850: the soft timeout the route hands wrapCronRoute, when it isn't
  // lib/cron-log.ts's 55,000 ms default; the digest's slow test reads half of
  // it. scripts/check-watchdog.ts holds each equal to its route file's.
  softTimeoutMs?: number;
};

type Store = Pick<Client, "execute">;

// The 19 watched route keys, one per vercel.json entry since HO 806 (19 until
// HO 834, 18 until HO 846); there were 20 entries over 19 route strings until the markets
// `?source=fmp` entry went. /api/cron/lda-rollup is watched since HO 737, which closes the gap HO
// 676 found while adding the roster route and filed rather than fixed.
// The count read 14 while listing 15 before HO 676; corrected with the addition
// rather than left to drift further, again with lda-rollup's (HO 737), again
// with general-ballot's (HO 749), and again with committee-meetings' (HO 754).
// The ratings route's entry left with its cron at HO 834, on Corey's ruling of
// Nov 25: 19 to 18. HO 846 adds the watchdog's own entry, so /api/health reads
// whether the watchdog runs and the dead-man workflow (watchdog-alive.yml) can
// read that: 18 to 19.
export const CRON_ROUTES: readonly CronRoute[] = [
  { path: "/api/cron/summarize", schedule: "*/10 * * * *", maxStaleMs: 30 * MIN }, // every 10m
  { path: "/api/cron/news", schedule: "*/30 * * * *", maxStaleMs: 70 * MIN }, // every 30m
  { path: "/api/cron/kalshi", schedule: "15 */2 * * *", maxStaleMs: 5 * HOUR }, // every 2h
  // Every 2h (HO 749). 2x cadence + 1h grace. A tick that meets the wall ends
  // on its first UNREAD and still finalizes a `success` row, so staleness here
  // means the route did not fire; the wall itself shows up as chronicErr.
  { path: "/api/cron/general-ballot", schedule: "20 */2 * * *", maxStaleMs: 5 * HOUR, softTimeoutMs: 290_000 }, // every 2h
  // Every 3h (HO 676). 2x cadence + 1h grace: a tick that hits its 240s deadline
  // still finalizes a cron_runs row, so a missing row means it did not fire.
  { path: "/api/cron/bill-rosters", schedule: "40 */3 * * *", maxStaleMs: 7 * HOUR, softTimeoutMs: 290_000 }, // every 3h
  { path: "/api/cron/markets", schedule: "0 */4 * * *", maxStaleMs: 9 * HOUR, signal: "market_ticks" }, // bare every 4h
  { path: "/api/sync", schedule: "0 */6 * * *", maxStaleMs: 13 * HOUR, softTimeoutMs: 290_000 }, // every 6h
  // HO 756: every 6h at :05, off the shared :00 minute. 2x cadence + 1h grace.
  { path: "/api/cron/committees", schedule: "5 */6 * * *", maxStaleMs: 13 * HOUR, softTimeoutMs: 290_000 }, // every 6h at :05
  // HO 754: the meetings step's own route, split from committees. 2x cadence + 1h grace.
  { path: "/api/cron/committee-meetings", schedule: "50 */12 * * *", maxStaleMs: 25 * HOUR, softTimeoutMs: 290_000 }, // every 12h
  { path: "/api/sync-votes", schedule: "0 10 * * *", maxStaleMs: 26 * HOUR, failuresToAlert: 1 }, // daily
  { path: "/api/cron/primaries", schedule: "0 0,12 * * *", maxStaleMs: 26 * HOUR }, // twice daily (HO 560 C3)
  { path: "/api/cron/rating-history", schedule: "0 15 * * *", maxStaleMs: 26 * HOUR, failuresToAlert: 1 }, // daily
  { path: "/api/cron/race-challengers", schedule: "30 12 * * *", maxStaleMs: 26 * HOUR, failuresToAlert: 1 }, // daily (HO 660)
  { path: "/api/cron/lda", schedule: "0 8 * * *", maxStaleMs: 26 * HOUR, failuresToAlert: 1, softTimeoutMs: 290_000 }, // daily
  // HO 737 — the gap HO 676 filed. This route writes the four /lobbying
  // dashboard_state blobs, so an unwatched silent stop is invisible: no
  // invocation means no function error for Vercel to alert on either. Watched
  // on cron_runs like every other daily (50 rows since 2026-07-31, 30/30
  // success in the 30 days before it landed), 26h = one cadence + 2h grace
  // (one missed fire, the daily rule above).
  { path: "/api/cron/lda-rollup", schedule: "0 22 * * *", maxStaleMs: 26 * HOUR, signal: "cron_runs", failuresToAlert: 1, softTimeoutMs: 290_000 }, // daily (HO 580)
  { path: "/api/cron/amendments", schedule: "0 7 * * *", maxStaleMs: 26 * HOUR, failuresToAlert: 1, softTimeoutMs: 290_000 }, // daily
  { path: "/api/cron/nominations", schedule: "0 9 * * *", maxStaleMs: 26 * HOUR, failuresToAlert: 1 }, // daily
  { path: "/api/cron/weekly-report", schedule: "30 9 * * 1", maxStaleMs: 9 * DAY, windowOnly: true, failuresToAlert: 1 }, // weekly
  // HO 846: the watchdog itself, hourly at :25, a minute no other cron uses.
  // 2x cadence + 1h grace. It never reads its own entry: the dead-man workflow
  // (.github/workflows/watchdog-alive.yml) reads it through /api/health.
  // HO 850: its yielded rows sit outside its health (skipYields).
  { path: "/api/cron/watchdog", schedule: "25 * * * *", maxStaleMs: 3 * HOUR, skipYields: true }, // hourly at :25
];

export type CronRouteHealth = {
  path: string;
  schedule: string;
  signal: CronSignal;
  maxStaleMs: number;
  windowOnly: boolean;
  lastRunAt: string | null; // most-recent cron_runs row, any status
  lastStatus: string | null;
  freshAt: string | null; // liveness timestamp: last success/timeout, or last tick for markets
  ageMs: number | null; // age of freshAt
  healthy: boolean;
  note?: string;
};

export type CronHealth = {
  healthy: boolean;
  checkedAt: string;
  unhealthy: string[];
  routes: CronRouteHealth[];
};

const HARD_FAIL = new Set(["error", "orphaned"]);
const ALIVE = new Set(["success", "timeout"]);

function ageHours(ms: number | null): string {
  return ms == null ? "never" : `${(ms / HOUR).toFixed(1)}h`;
}

// HO 850: a row whose payload holds $.payload.yielded, for a skipYields entry.
// json_extract reads a row's payload only where json_valid passes, so a
// payload that isn't JSON (none is; finishCronRun writes JSON.stringify) can't
// fail the read; a NULL payload (a running row) reads as not yielded.
const NOT_YIELDED = `AND (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.payload.yielded') END) IS NULL`;

async function evalCronRunsRoute(route: CronRoute, now: number, db: Store): Promise<CronRouteHealth> {
  const skip = route.skipYields ? ` ${NOT_YIELDED}` : "";
  const [lastRunRes, aliveRes] = await Promise.all([
    db.execute({
      sql: `SELECT started_at, status FROM cron_runs
            WHERE route = ?${skip} ORDER BY started_at DESC LIMIT 1`,
      args: [route.path],
    }),
    db.execute({
      sql: `SELECT started_at FROM cron_runs
            WHERE route = ? AND status IN ('success','timeout')${skip}
            ORDER BY started_at DESC LIMIT 1`,
      args: [route.path],
    }),
  ]);
  const lastRun = lastRunRes.rows[0];
  const alive = aliveRes.rows[0];
  const lastRunAt = lastRun ? String(lastRun.started_at) : null;
  const lastStatus = lastRun ? String(lastRun.status) : null;
  const freshAt = alive ? String(alive.started_at) : null;
  const ageMs = freshAt ? now - Date.parse(freshAt) : null;

  const stale = ageMs == null || ageMs > route.maxStaleMs;
  const hardFail = lastStatus != null && HARD_FAIL.has(lastStatus);
  const healthy = !stale && !hardFail;

  let note: string | undefined;
  if (hardFail) note = `last run ${lastStatus}`;
  else if (stale)
    note = freshAt
      ? `no success/timeout in ${ageHours(ageMs)} (> ${ageHours(route.maxStaleMs)})`
      : `no cron_runs row ever`;

  return {
    path: route.path,
    schedule: route.schedule,
    signal: "cron_runs",
    maxStaleMs: route.maxStaleMs,
    windowOnly: route.windowOnly ?? false,
    lastRunAt,
    lastStatus,
    freshAt,
    ageMs,
    healthy,
    note,
  };
}

async function evalMarketTicksRoute(route: CronRoute, now: number, db: Store): Promise<CronRouteHealth> {
  // market_ticks is a small table (54 rows a day over the 7 days to Nov 7, 2026,
  // 8,267 in all, read for HO 807 after HO 806 deleted FMP's ticks) so an unfiltered
  // MAX(ticked_at) is cheap even without a ticked_at-only index. Plus the
  // status side: a markets error/orphaned is a hard failure even if ticks are
  // fresh (a run that fails a symbol is not: it stays status='success', as the
  // POLY-SHUTDOWN ghost's did until HO 808).
  const [ticksRes, lastRunRes] = await Promise.all([
    db.execute(`SELECT MAX(ticked_at) AS latest FROM market_ticks`),
    db.execute({
      sql: `SELECT started_at, status FROM cron_runs
            WHERE route = ? ORDER BY started_at DESC LIMIT 1`,
      args: [route.path],
    }),
  ]);
  const latest = ticksRes.rows[0]?.latest;
  const freshAt = latest != null ? String(latest) : null;
  const ageMs = freshAt ? now - Date.parse(freshAt) : null;
  const lastRun = lastRunRes.rows[0];
  const lastRunAt = lastRun ? String(lastRun.started_at) : null;
  const lastStatus = lastRun ? String(lastRun.status) : null;

  const stale = ageMs == null || ageMs > route.maxStaleMs;
  const hardFail = lastStatus != null && HARD_FAIL.has(lastStatus);
  const healthy = !stale && !hardFail;

  let note: string | undefined;
  if (hardFail) note = `last run ${lastStatus}`;
  else if (stale)
    note = freshAt
      ? `no market_ticks write in ${ageHours(ageMs)} (> ${ageHours(route.maxStaleMs)})`
      : `market_ticks empty`;
  else note = `market_ticks ${ageHours(ageMs)} fresh`;

  return {
    path: route.path,
    schedule: route.schedule,
    signal: "market_ticks",
    maxStaleMs: route.maxStaleMs,
    windowOnly: route.windowOnly ?? false,
    lastRunAt,
    lastStatus,
    freshAt,
    ageMs,
    healthy,
    note,
  };
}

// Read the fleet's health from cron_runs (+ market_ticks for markets). All reads
// ride existing indexes (idx_cron_runs_route_started; market_ticks is tiny), so
// this is cheap enough to serve on every /api/health poll. HO 850: the store is
// an argument, getDb() by default, so scripts/check-watchdog.ts can hand it an
// in-memory one.
export async function computeCronHealth(db: Store = getDb()): Promise<CronHealth> {
  const now = Date.now();
  const routes = await Promise.all(
    CRON_ROUTES.map((r) =>
      (r.signal === "market_ticks" ? evalMarketTicksRoute : evalCronRunsRoute)(r, now, db),
    ),
  );
  const unhealthy = routes.filter((r) => !r.healthy).map((r) => r.path);
  return {
    healthy: unhealthy.length === 0,
    checkedAt: new Date(now).toISOString(),
    unhealthy,
    routes,
  };
}

// Exported for the diagnostic's unused-import guard / potential reuse.
export { ALIVE, HARD_FAIL };
