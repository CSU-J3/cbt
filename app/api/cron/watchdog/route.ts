// HO 846 — the cron watchdog, hourly at :25. It reads cron_runs and
// /api/health's entries, opens one GitHub issue per incident on CSU-J3/cbt and
// closes it on the route's recovery (the rules: lib/watchdog.ts; the client:
// lib/github-issues.ts). Its own death is the one it can't report, so
// .github/workflows/watchdog-alive.yml reads its health entry from outside.
//
// Three modes, all behind the route-local Bearer CRON_SECRET check:
//   (none)        the run, through wrapCronRoute, so it writes a cron_runs row;
//   ?dry=1        the same evaluation and plan, GitHub read and never written,
//                 no cron_runs row;
//   ?selftest=1   opens `watchdog: self-test`, finds it in the open listing by
//                 its marker, comments and closes it as completed; no
//                 cron_runs row. A failed step answers 500 naming the step,
//                 and the issue it opened (if any) stays open for Corey.
// A missing WATCHDOG_GITHUB_TOKEN throws inside the run, so its row reads
// `error` and /api/health marks the watchdog unhealthy.
import { NextResponse } from "next/server";
import { CRON_ROUTES, computeCronHealth } from "@/lib/cron-health";
import { wrapCronRoute } from "@/lib/cron-log";
import { getDb } from "@/lib/db";
import { createGitHubClient, type GitHubClient } from "@/lib/github-issues";
import { redactSecrets, redactValue } from "@/lib/redact";
import {
  WATCHDOG_LABEL,
  WATCHDOG_PATH,
  formatMT,
  issueTitle,
  parseMarker,
  readFleet,
  selftestBody,
  watchdogTick,
} from "@/lib/watchdog";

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

async function tick(gh: GitHubClient, write: boolean) {
  const [rowsByPath, health, open, closed] = await Promise.all([
    readFleet(getDb(), CRON_ROUTES),
    computeCronHealth(),
    gh.listOpenIssues(),
    gh.listClosedIssues(),
  ]);
  return watchdogTick({
    routes: CRON_ROUTES,
    rowsByPath,
    entries: new Map(health.routes.map((e) => [e.path, e])),
    listing: [...open, ...closed],
    writer: write ? gh : null,
    at: new Date().toISOString(),
  });
}

const messageOf = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e));

async function selftest(): Promise<NextResponse> {
  let step = "token";
  let issue: number | null = null;
  try {
    const gh = createGitHubClient();
    step = "label";
    const labelLanded = await gh.ensureLabel();
    step = "open";
    issue = await gh.openIssue(issueTitle(WATCHDOG_PATH, "selftest"), selftestBody(new Date().toISOString()), labelLanded ? [WATCHDOG_LABEL] : []);
    step = "list";
    let found = false;
    for (let tries = 0; tries < 3 && !found; tries++) {
      if (tries > 0) await new Promise((r) => setTimeout(r, 1_000));
      const opened = (await gh.listOpenIssues()).find((i) => i.number === issue && i.pull_request == null);
      found = opened != null && parseMarker(opened.body)?.kind === "selftest";
    }
    if (!found) throw new Error(`issue ${issue} isn't in the open listing with the self-test marker`);
    step = "comment";
    await gh.comment(issue, `The self-test found this in the open listing by its marker at ${formatMT(new Date().toISOString())} and closes it as *completed*.`);
    step = "close";
    await gh.close(issue, "completed");
    return NextResponse.json({ selftest: "ok", issue, labelLanded });
  } catch (e) {
    return NextResponse.json({ selftest: "failed", step, issue, error: messageOf(e) }, { status: 500 });
  }
}

export async function GET(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;
  const query = new URL(request.url).searchParams;

  if (query.get("selftest") === "1") return selftest();

  if (query.get("dry") === "1") {
    try {
      const { payload } = await tick(createGitHubClient(), false);
      return NextResponse.json(redactValue(payload));
    } catch (e) {
      return NextResponse.json({ dry: true, error: messageOf(e) }, { status: 500 });
    }
  }

  const result = await wrapCronRoute(WATCHDOG_PATH, async () => {
    const { payload, chronicErr } = await tick(createGitHubClient(), true);
    const count = (op: "open" | "close") => payload.actions.filter((a) => a.op === op).length;
    console.log(
      `[watchdog] watched ${payload.watched}, active ${payload.active.length}, ` +
        `opened ${count("open")}, closed ${count("close")}, deferred ${payload.deferred.length}`,
    );
    return { payload, chronicErr };
  });
  return NextResponse.json(result.body, { status: result.httpStatus });
}
