// HO 846 — the cron watchdog, hourly at :25. It reads cron_runs and
// /api/health's entries, opens one GitHub issue per incident on CSU-J3/cbt and
// closes it on the route's recovery (the rules: lib/watchdog.ts; the client:
// lib/github-issues.ts). Its own death is the one it can't report, so
// .github/workflows/watchdog-alive.yml reads its health entry from outside.
//
// Three modes, all behind the route-local Bearer CRON_SECRET check:
//   (none)        the run, through wrapCronRoute, so it writes a cron_runs row.
//                 It first yields to another watchdog row started inside 2
//                 minutes with a lower id (HO 848), and a run that yields
//                 makes no GitHub request and answers `yielded` with that row.
//                 A run that doesn't yield ends on the daily digest
//                 (lib/watchdog-digest.ts, HO 850): the first past 15:00 UTC
//                 rewrites the standing issue's body, and a digest that throws
//                 fails the run after the reconcile's writes and its log line;
//   ?dry=1        the same evaluation and plan, GitHub read and never written,
//                 and the digest composed up to its own `to`, due or not, with
//                 its body; no cron_runs row;
//   ?selftest=1   lib/watchdog.ts's runSelftest (HO 848): opens `watchdog:
//                 self-test`, lists every 3 s until the listing shows it by its
//                 marker (40 s after the open at most, 45 s after the start),
//                 comments and closes it as completed, and answers
//                 listedAfterMs; no cron_runs row. A listing that never shows
//                 it gets a comment and a not-planned close and answers 500 at
//                 `list`; a failure at another step answers 500 naming it, and
//                 the issue it opened (if any) stays open until the first
//                 normal run more than 10 minutes after its open comments on
//                 it and closes it as not planned (HO 850).
// A missing WATCHDOG_GITHUB_TOKEN throws inside the run, so its row reads
// `error` and /api/health marks the watchdog unhealthy.
import { NextResponse } from "next/server";
import { CRON_ROUTES, computeCronHealth } from "@/lib/cron-health";
import { wrapCronRoute } from "@/lib/cron-log";
import { getDb } from "@/lib/db";
import { createGitHubClient, type GitHubClient } from "@/lib/github-issues";
import { redactSecrets, redactValue } from "@/lib/redact";
import {
  WATCHDOG_PATH,
  runSelftest,
  watchdogDry,
  watchdogRun,
  type FleetSources,
  type WatchdogPayload,
  type YieldPayload,
} from "@/lib/watchdog";
import { digestTick } from "@/lib/watchdog-digest";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorize(request: Request): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET is not configured on the server" }, { status: 500 });
  }
  const header = request.headers.get("authorization");
  if (header !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}

// HO 850: the digest is the route's to supply, so lib/watchdog.ts imports
// nothing from lib/watchdog-digest.ts.
const sources = (gh: GitHubClient): FleetSources => {
  const db = getDb();
  return {
    db,
    routes: CRON_ROUTES,
    health: () => computeCronHealth(db),
    gh,
    digest: (ctx) => digestTick({ ...ctx, db, routes: CRON_ROUTES, writer: ctx.write ? gh : null }),
  };
};

const messageOf = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e));

async function selftest(): Promise<NextResponse> {
  let gh: GitHubClient;
  try {
    gh = createGitHubClient();
  } catch (e) {
    return NextResponse.json({ selftest: "failed", step: "token", issue: null, error: messageOf(e) }, { status: 500 });
  }
  const result = await runSelftest(gh);
  return NextResponse.json(result, { status: result.selftest === "ok" ? 200 : 500 });
}

export async function GET(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;
  const query = new URL(request.url).searchParams;

  if (query.get("selftest") === "1") return selftest();

  if (query.get("dry") === "1") {
    try {
      const payload = await watchdogDry(sources(createGitHubClient()));
      return NextResponse.json(redactValue(payload));
    } catch (e) {
      return NextResponse.json({ dry: true, error: messageOf(e) }, { status: 500 });
    }
  }

  const result = await wrapCronRoute<WatchdogPayload | YieldPayload>(WATCHDOG_PATH, async ({ runId }) => {
    const { payload, chronicErr } = await watchdogRun(sources(createGitHubClient()), runId, {
      onReconciled: (p) => {
        const count = (op: "open" | "close") => p.actions.filter((a) => a.op === op).length;
        console.log(
          `[watchdog] watched ${p.watched}, active ${p.active.length}, ` +
            `opened ${count("open")}, closed ${count("close")}, deferred ${p.deferred.length}`,
        );
      },
    });
    if ("yielded" in payload) {
      console.log(`[watchdog] yielded to row ${payload.yielded.id}`);
      return { payload };
    }
    const d = payload.digest;
    if (d?.op === "muted") console.log(`[watchdog] digest due and muted by #${d.issue}`);
    else if (d && d.op !== "dry") console.log(`[watchdog] digest ${d.op} #${d.issue}, ${d.items} items through ${d.to}`);
    return { payload, chronicErr };
  });
  return NextResponse.json(result.body, { status: result.httpStatus });
}
