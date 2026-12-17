// LDA lobbying sync cron (handoff 435). Runs the SAME syncLda() the local
// `npm run sync:lda` CLI runs — here in incremental mode. There is NO stored
// cursor: syncLda derives its resume frontier straight from the DB (MAX(dt_posted)
// per filing_year/filing_type), so the tick just fetches everything posted past
// that frontier. The full historical backfill is a manual/local run (thousands of
// paced requests); after it, each tick faces only the incremental delta.
//
// Deadline backstop: if a delta can't fully drain inside the budget, the tick
// stops cleanly at the current DB frontier and the NEXT tick re-derives that
// frontier and continues — no gap, no cursor to advance (upserts are idempotent).
//
// Sizing (HO 435): maxDuration 300 (Fluid) + DAILY cadence. A weekly-60s tick
// (~875 filings) diverges on a quarterly filing burst (~21k landing near a
// deadline, ~1.5k/day peak); daily-300s (~4k/tick, ~4k/day headroom) absorbs the
// burst in a couple ticks and otherwise sits idle at the frontier. The historical
// backfill keeps the frontier current, so the cron only ever sees the delta.
//
// Schedule: 08:00 UTC daily (`0 8 * * *`, vercel.json). The minute is shared:
// summarize (`*/10`), news (`*/30`) and the bare markets (`0 */4`) also fire
// at 08:00. Auth mirrors the other cron routes (Bearer CRON_SECRET).
import { NextResponse } from "next/server";
import { wrapCronRoute } from "@/lib/cron-log";
import { syncLda } from "@/lib/lda-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Stop starting new pages at 280s, leaving ~20s for the final upsert + cron-log
// writes under the 300s ceiling. HO 580 removed the rollup precompute from this
// route (it now lives in /api/cron/lda-rollup on its own schedule), so the sync
// owns its full page budget instead of reserving ~220s the rollup could never
// actually get on a day with new filings. HO 842: inside that budget the forward
// walk stops at 220s (LDA_GAP_RESERVE_MS, 60s, less), and the gap lister runs
// from wherever the walk stopped to 280s, at most LDA_GAP_MAX_GETS GETs.
const LDA_BUDGET_MS = 280_000;

function authorize(request: Request): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "CRON_SECRET is not configured on the server" },
      { status: 500 },
    );
  }
  const header = request.headers.get("authorization");
  if (header !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}

async function handle(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;

  // softTimeoutMs raised to 290s (5s under the 300s ceiling) so the wrapper's
  // default 55s race doesn't kill the handler before it can use the Fluid budget.
  // Layering: LDA_BUDGET_MS 280s (stop starting pages) < soft timeout 290s < 300s.
  const result = await wrapCronRoute(
    "/api/cron/lda",
    async () => {
      const routeStart = Date.now();
      const r = await syncLda({ deadlineMs: routeStart + LDA_BUDGET_MS });
      console.log(
        `[lda] mode=${r.mode} filings=${r.filingsUpserted} activities=${r.activitiesUpserted} ` +
          `billLinks=${r.billLinksUpserted} pages=${r.pagesFetched} errors=${r.fetchErrors} ` +
          `throttled429=${r.throttled429} deadlineHit=${r.deadlineHit} namesUnreachable=${r.namesUnreachable}`,
      );

      // HO 580 — the /lobbying rollup precompute moved to /api/cron/lda-rollup.
      // This route now only syncs; the rollup no longer competes for its budget.

      // Chronic-err pattern (HO 139): non-fatal conditions surface in
      // cron_runs.error_message on success rows.
      const parts: string[] = [];
      if (r.fetchErrors > 0) parts.push(`lda fetch errors: ${r.fetchErrors}`);
      if (r.deadlineHit) parts.push(`deadline hit (resumes from DB frontier next run)`);
      // HO 598 — a CORRECTNESS gap, not a perf note, so it rides chronicErr into
      // cron_runs.error_message where a status-level audit sees it without parsing
      // payload JSON (the `report-catchup-failed:` precedent). A filing missing its
      // lda_names row is INVISIBLE to /lobbying search and renders as a confident
      // "No filings match" — the exact wrong answer this arc removed. Expected 0.
      if (r.namesUnreachable > 0) {
        parts.push(`names-unreachable: ${r.namesUnreachable} filing(s) invisible to search`);
      }
      // HO 842 — the gap lister's findings. A fill is news (the forward walk
      // leaked); a store-only uuid is a filing lda.gov no longer lists, never
      // deleted here; an unresolved window is a shortfall the tick couldn't
      // fill, which the next tick re-counts.
      if (r.gaps) {
        if (r.gaps.inserted > 0) parts.push(`lda gaps: ${r.gaps.inserted} inserted`);
        if (r.gaps.storeOnly.length > 0) parts.push(`lda store-only: ${r.gaps.storeOnly.join(", ")}`);
        if (r.gaps.unresolved > 0) parts.push(`lda gaps unresolved: ${r.gaps.unresolved}`);
        if (r.gaps.error) parts.push(`lda gaps error: ${r.gaps.error}`);
      }
      // HO 850: one warning each; the wrapper (lib/cron-log.ts) joins them, and an empty list stores null.
      const chronicErr = parts;
      return { payload: { ...r }, chronicErr };
    },
    { softTimeoutMs: 290_000 },
  );

  return NextResponse.json(result.body, { status: result.httpStatus });
}

export async function POST(request: Request) {
  return handle(request);
}

export async function GET(request: Request) {
  return handle(request);
}
