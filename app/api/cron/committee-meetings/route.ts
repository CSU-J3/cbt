// Committee meetings (hearings) cron (HO 754). Split out of /api/cron/committees,
// where the meetings step ran after the bills step and got whatever the bills step
// left of the 50s (HO 752 read 29 of 43 success ticks hitting the bills deadline), and
// ran not at all when that route errored before it.
//
// One operation: `syncMeetings` (lib/meetings-sync.ts) reads each chamber's whole
// committee-meeting list, refreshes every event with no stored row or an older stored
// update_date, oldest first, and marks a stored row the list no longer carries
// `absent_upstream_at` (kept, never deleted, hidden by the meeting queries). No new
// detail, page or retry starts past 240s of the route's lifetime; an attempt in flight
// is cut 3s after, inside the route's 290s soft timeout (HO 852; 50s and 55s before).
// Events not reached stay owed.
// A detail gets two tries; both failing on their own clock charges it, and five running
// set it aside, so one detail that never answers cannot hold the queue. A run that reads
// no list page at all records `error`. `npm run sync:meetings` runs the same function with
// no deadline.
// HO 856: a chamber whose list read short with no list error on this run and on the last
// `success` run too (shortTwice, lib/meetings-sync.ts) adds a warning, `meetings list short
// on two runs running: house (1673 of 1674)`. One short read stays silent: 9 of 171 runs
// read one, and no two ran in a row.
//
// Schedule: `50 */12 * * *` (vercel.json), 45 minutes after the committees route's
// 00:05 and 12:05 runs (it runs every 6h at :05 since HO 756).
import { expireTag } from "@/lib/cache/expire-tag";
import { NextResponse } from "next/server";
import { wrapCronRoute } from "@/lib/cron-log";
import { getDb } from "@/lib/db";
import { GIVE_UP_AT, shortTwice, syncMeetings, type ListReading } from "@/lib/meetings-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// HO 852: both chambers' list pages at today's latency. HO 851 read the list page at a
// median 3,349 ms from Dec 17 against 1,503 ms before, and the Senate's list stopped at
// the 50s deadline on both of Dec 20's runs. Layering, as committees' route carries it:
// 240s budget (+3s cap) < 290s soft timeout < 300s maxDuration.
const MEETINGS_BUDGET_MS = 240_000;
const SOFT_TIMEOUT_MS = 290_000;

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

  const result = await wrapCronRoute("/api/cron/committee-meetings", async () => {
    const routeStart = Date.now();
    // HO 856: the last `success` run's lists, read before this run's, on
    // idx_cron_runs_route_started. This run's own row reads `running` until it ends. A
    // failed read logs a warning and adds nothing. So does a row whose `listErrors` isn't a
    // list of strings, since shortTwice throws on one outside this try and every later run
    // reads the same row (HO 856's review).
    let previous: ListReading = null;
    try {
      const rs = await getDb().execute({
        sql: `SELECT json_extract(payload, '$.payload.pages') AS pages,
                     json_extract(payload, '$.payload.listComplete') AS list_complete,
                     json_extract(payload, '$.payload.listErrors') AS list_errors
              FROM cron_runs INDEXED BY idx_cron_runs_route_started
              WHERE route = ? AND status = 'success'
              ORDER BY started_at DESC LIMIT 1`,
        args: ["/api/cron/committee-meetings"],
      });
      const row = rs.rows[0];
      if (row) {
        const parse = (v: unknown) => (v == null ? undefined : JSON.parse(String(v)));
        const listErrors = parse(row.list_errors);
        if (listErrors !== undefined && !(Array.isArray(listErrors) && listErrors.every((e) => typeof e === "string"))) {
          throw new Error("its listErrors isn't a list of strings");
        }
        previous = { pages: parse(row.pages), listComplete: parse(row.list_complete), listErrors };
      }
    } catch (err) {
      console.warn("[meetings] the last run's lists could not be read (non-fatal):", err instanceof Error ? err.message : err);
    }
    const meetings = await syncMeetings({ deadlineMs: routeStart + MEETINGS_BUDGET_MS });

    console.log(
      `[meetings] stop=${meetings.stopReason} pages=house:${meetings.pages.house},senate:${meetings.pages.senate} list=house:${meetings.listSize.house}/${meetings.listCount.house},senate:${meetings.listSize.senate}/${meetings.listCount.senate} refreshed=${meetings.refreshed} unchanged=${meetings.unchanged} remaining=${meetings.remaining} failed=${meetings.failed.count}${meetings.failed.ids.length ? ` (${meetings.failed.ids.join(",")})` : ""} gaveUp=${meetings.gaveUp.count} absent=+${meetings.absent.stamped}/-${meetings.absent.cleared} documents_stored=${meetings.documentsStored} recorded_vote_docs=${meetings.recordedVoteDocs}`,
    );

    expireTag("meetings");

    // Chronic-err pattern (HO 139): non-fatal conditions surface in
    // cron_runs.error_message on success rows.
    const parts: string[] = [];
    if (meetings.failed.count > 0) {
      parts.push(`meeting detail failures: ${meetings.failed.count} (e.g. ${meetings.failed.ids.slice(0, 3).join(", ")})`);
    }
    if (meetings.gaveUp.count > 0) {
      parts.push(`meetings set aside after ${GIVE_UP_AT} failed details: ${meetings.gaveUp.count} (e.g. ${meetings.gaveUp.ids.slice(0, 3).join(", ")})`);
    }
    if (meetings.listErrors.length > 0) {
      parts.push(`meetings list read failed: ${meetings.listErrors.join("; ")}`);
    }
    const twice = shortTwice(previous, meetings);
    if (twice.length > 0) {
      parts.push(`meetings list short on two runs running: ${twice.map((c) => `${c} (${meetings.listSize[c]} of ${meetings.listCount[c] ?? "?"})`).join(", ")}`);
    }
    if (meetings.absent.refused.length > 0) {
      parts.push(`absent stamp refused: ${meetings.absent.refused.join("; ")}`);
    }
    if (meetings.stopReason === "rate-limited") {
      parts.push("meetings walk ended on a 429");
    }
    // Review: a stop at the deadline with owed events left is visible here, not only in
    // the payload; the next run picks them up.
    if (meetings.stopReason === "deadline" && meetings.remaining > 0) {
      parts.push(`meetings walk stopped at the deadline with ${meetings.remaining} owed events not reached`);
    }
    // HO 850: one warning each; the wrapper (lib/cron-log.ts) joins them, and an empty list stores null.
    const chronicErr = parts;

    return { payload: meetings, chronicErr };
  }, { softTimeoutMs: SOFT_TIMEOUT_MS });

  return NextResponse.json(result.body, { status: result.httpStatus });
}

export async function POST(request: Request) {
  return handle(request);
}

export async function GET(request: Request) {
  return handle(request);
}
