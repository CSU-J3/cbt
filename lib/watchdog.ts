// HO 846 — the cron watchdog's rules: which cron_runs rows open an incident,
// how an incident maps to one GitHub issue, and what the issue says.
//
// Nothing here opens a store client or a socket. The route
// (app/api/cron/watchdog/route.ts) hands in the store client it reads through,
// /api/health's entries (computeCronHealth) and the issue listing, and a writer
// built on lib/github-issues.ts; scripts/check-watchdog.ts hands in an
// in-memory SQLite and stubs. Error cells go through redactSecrets, which reads
// the credential names' values from the environment.
//
// The three conditions (each run evaluates every route on CRON_ROUTES but its
// own). A route's settled rows are its rows in any status but `running`,
// newest first:
//   failing     the settled rows open with at least failuresToAlert (default 2)
//               rows in `error` or `orphaned`;
//   timing out  they open with at least 2 `timeout` rows, on any route;
//   stale       /api/health's entry is stale by lib/cron-health.ts's rule
//               (ageMs null or past maxStaleMs), and the route is neither.
// An incident starts at the first row of its run (a stale one at the entry's
// freshAt, or never), read across as many pages as the run fills.
//
// One issue per route and kind, opened by a trusted author (the repo's owner,
// whose token the watchdog writes with, a member or a collaborator). Its body's
// first line is the marker `<!-- watchdog route=<path> kind=<kind> -->`, and
// only that line is read:
//   1. an active condition with an open issue changes nothing;
//   2. one whose issue was closed as not planned at or after the incident's
//      start is muted (Corey's mute; a run's own closes are completed);
//   3. one with neither opens an issue;
//   4. an open issue whose condition isn't active, or whose route left
//      CRON_ROUTES, gets a comment naming what cleared it and a completed close.
// Self-test issues sit outside 1 to 4. A run makes at most 10 issue writes (an
// open is one, a close two), opens before closes, and defers the rest. HO 850:
// an open self-test issue by a trusted author, created more than 10 minutes
// before the run (ten times the self-test's maxDuration of 60 s), is one a
// failed self-test left open; the run comments on it and closes it as not
// planned, after its other closes and under the same cap.
//
// HO 848. GitHub's open listing showed an issue 13 s after its open on Dec 11,
// so a run that starts inside that lag can miss the issue the run before it
// opened, and two runs at once can each open one. A normal run first looks for
// another watchdog row started inside 2 minutes with a lower id
// (earlierWatchdogRun); a run that finds one yields to it and makes no GitHub
// request. The self-test (runSelftest) lists every 3 s, for up to 40 s after
// its open or 45 s after its start, and closes its own issue as not planned
// when the listing never shows it (a close that isn't completed; decide never
// reads a self-test issue for a mute, so it mutes nothing). A self-test that
// fails at another step leaves its issue open, and the first normal run more
// than 10 minutes after its open closes it (HO 850).
//
// HO 850. Each normal run ends on the daily digest (lib/watchdog-digest.ts),
// after its reconcile: FleetSources.digest, which the route supplies, so this
// file imports nothing from the digest's.
import type { Client } from "@libsql/client";
import type { CronRoute, CronRouteHealth } from "./cron-health";
import { redactSecrets } from "./redact";

export const WATCHDOG_PATH = "/api/cron/watchdog";
export const WATCHDOG_LABEL = "watchdog";

export type WatchdogKind = "failing" | "timing-out" | "stale";
export type MarkerKind = WatchdogKind | "selftest";
const MARKER_KINDS: readonly MarkerKind[] = ["failing", "timing-out", "stale", "selftest"];

export type WatchdogRules = { defaultFailuresToAlert: number; timeoutsToAlert: number };
export const WATCHDOG_RULES: WatchdogRules = { defaultFailuresToAlert: 2, timeoutsToAlert: 2 };

// Rows read per page while a run fills the page; issue writes per run; the
// closed issues listed (the 100 updated last); the table's rows and an error
// cell's length in an issue body.
export const ROW_PAGE = 25;
export const WRITE_CAP = 10;
export const CLOSED_LISTED = 100;
export const TABLE_ROWS = 5;
export const ERROR_CELL_MAX = 200;
// HO 850: a self-test issue still open this long after its open is stranded:
// ten times the route's maxDuration of 60 s.
export const STRANDED_AFTER_MS = 10 * 60_000;

// ── The rows ────────────────────────────────────────────────────────────────

// No payload: nothing from a row reaches GitHub past these fields.
export type RunRow = {
  id: number;
  started_at: string;
  ended_at: string | null;
  elapsed_ms: number | null;
  status: string;
  error_message: string | null;
};

type Store = Pick<Client, "execute">;

const COLUMNS = "id, started_at, ended_at, elapsed_ms, status, error_message";

function toRunRow(r: Record<string, unknown>): RunRow {
  return {
    id: Number(r.id),
    started_at: String(r.started_at),
    ended_at: r.ended_at == null ? null : String(r.ended_at),
    elapsed_ms: r.elapsed_ms == null ? null : Number(r.elapsed_ms),
    status: String(r.status),
    error_message: r.error_message == null ? null : String(r.error_message),
  };
}

type RunClass = "fail" | "timeout" | "other";
function runClass(status: string): RunClass {
  if (status === "error" || status === "orphaned") return "fail";
  return status === "timeout" ? "timeout" : "other";
}

// A route's settled rows, newest first, on idx_cron_runs_route_started: page 1,
// then the next page for as long as every row read so far belongs to the
// leading run, so the run's first row is read however long the run grows. Ties
// on started_at break on id, so a page boundary inside a tie loses no row.
export async function readRouteRows(db: Store, path: string, pageSize = ROW_PAGE): Promise<RunRow[]> {
  const out: RunRow[] = [];
  let cursor: RunRow | null = null;
  for (;;) {
    const res = await db.execute(
      cursor == null
        ? {
            sql: `SELECT ${COLUMNS} FROM cron_runs
                  WHERE route = ? AND status <> 'running'
                  ORDER BY started_at DESC, id DESC LIMIT ?`,
            args: [path, pageSize],
          }
        : {
            sql: `SELECT ${COLUMNS} FROM cron_runs
                  WHERE route = ? AND status <> 'running'
                    AND started_at <= ? AND (started_at < ? OR id < ?)
                  ORDER BY started_at DESC, id DESC LIMIT ?`,
            args: [path, cursor.started_at, cursor.started_at, cursor.id, pageSize],
          },
    );
    const page = res.rows.map((r) => toRunRow(r as unknown as Record<string, unknown>));
    out.push(...page);
    if (page.length < pageSize) return out;
    const cls = runClass(out[0]!.status);
    if (cls === "other" || out.some((r) => runClass(r.status) !== cls)) return out;
    cursor = page[page.length - 1]!;
  }
}

export function watchedRoutes(routes: readonly CronRoute[], ownPath = WATCHDOG_PATH): CronRoute[] {
  return routes.filter((r) => r.path !== ownPath);
}

// Every watched route's rows. The watchdog's own path is never read.
export async function readFleet(
  db: Store,
  routes: readonly CronRoute[],
  ownPath = WATCHDOG_PATH,
  pageSize = ROW_PAGE,
): Promise<Map<string, RunRow[]>> {
  const watched = watchedRoutes(routes, ownPath);
  const rows = await Promise.all(watched.map((r) => readRouteRows(db, r.path, pageSize)));
  return new Map(watched.map((r, i) => [r.path, rows[i]!]));
}

// ── The conditions ──────────────────────────────────────────────────────────

export type HealthEntry = Pick<CronRouteHealth, "path" | "ageMs" | "maxStaleMs" | "freshAt" | "note">;

export type Condition = {
  route: string;
  kind: WatchdogKind;
  // The incident's start: its run's first row, or a stale entry's freshAt
  // (null when the route never ran alive).
  since: string | null;
  // The incident's rows, newest first: the run, or for a stale route the
  // error or orphaned rows since freshAt.
  rows: RunRow[];
  threshold: number;
  note?: string;
};

export function failuresToAlertOf(route: CronRoute, rules: WatchdogRules = WATCHDOG_RULES): number {
  return route.failuresToAlert ?? rules.defaultFailuresToAlert;
}

export function leadingRun(rows: readonly RunRow[]): { cls: RunClass | null; run: RunRow[] } {
  const first = rows[0];
  if (!first) return { cls: null, run: [] };
  const cls = runClass(first.status);
  const run: RunRow[] = [];
  for (const r of rows) {
    if (runClass(r.status) !== cls) break;
    run.push(r);
  }
  return { cls, run };
}

// lib/cron-health.ts's stale rule (`ageMs == null || ageMs > route.maxStaleMs`).
export function isStale(entry: Pick<HealthEntry, "ageMs" | "maxStaleMs">): boolean {
  return entry.ageMs == null || entry.ageMs > entry.maxStaleMs;
}

export function evaluateRoute(
  route: CronRoute,
  rows: readonly RunRow[],
  entry: HealthEntry | null,
  rules: WatchdogRules = WATCHDOG_RULES,
): Condition | null {
  const { cls, run } = leadingRun(rows);
  const failures = failuresToAlertOf(route, rules);
  if (cls === "fail" && run.length >= failures) {
    return { route: route.path, kind: "failing", since: run[run.length - 1]!.started_at, rows: run, threshold: failures };
  }
  if (cls === "timeout" && run.length >= rules.timeoutsToAlert) {
    return { route: route.path, kind: "timing-out", since: run[run.length - 1]!.started_at, rows: run, threshold: rules.timeoutsToAlert };
  }
  if (entry && isStale(entry)) {
    return { route: route.path, kind: "stale", since: entry.freshAt, rows: cls === "fail" ? run : [], threshold: 0, note: entry.note };
  }
  return null;
}

export function evaluateFleet(
  routes: readonly CronRoute[],
  rowsByPath: ReadonlyMap<string, readonly RunRow[]>,
  entries: ReadonlyMap<string, HealthEntry>,
  ownPath = WATCHDOG_PATH,
  rules: WatchdogRules = WATCHDOG_RULES,
): Condition[] {
  const out: Condition[] = [];
  for (const r of watchedRoutes(routes, ownPath)) {
    const c = evaluateRoute(r, rowsByPath.get(r.path) ?? [], entries.get(r.path) ?? null, rules);
    if (c) out.push(c);
  }
  return out;
}

// How often a five-field cron schedule fires per day: minute × hour values,
// scaled by the weekdays it names. CRON_ROUTES' schedules leave day-of-month
// and month at `*`. HO 850: the parser gives a field's values as well as their
// count, so the digest's slots (cronValues) read the same parse.
function fieldValues(field: string, lo: number, hi: number): number[] {
  const out: number[] = [];
  for (const part of field.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    let a = lo;
    let b = hi;
    if (range !== "*") {
      const [x, y] = range!.split("-");
      a = Number(x);
      b = y === undefined ? (stepText ? hi : a) : Number(y);
    }
    for (let v = a; v <= b; v += step) out.push(v);
  }
  return out;
}
const fieldCount = (field: string, lo: number, hi: number): number => fieldValues(field, lo, hi).length;

export function cronFiresPerDay(schedule: string): number {
  const [minute = "*", hour = "*", , , dow = "*"] = schedule.trim().split(/\s+/);
  const perDay = fieldCount(minute, 0, 59) * fieldCount(hour, 0, 23);
  return dow === "*" ? perDay : (perDay * fieldCount(dow, 0, 6)) / 7;
}

// The minutes, hours and weekdays (null for `*`) a schedule names, each once
// and in order (HO 850).
export function cronValues(schedule: string): { minutes: number[]; hours: number[]; weekdays: number[] | null } {
  const [minute = "*", hour = "*", , , dow = "*"] = schedule.trim().split(/\s+/);
  const set = (v: number[]) => [...new Set(v)].sort((a, b) => a - b);
  return { minutes: set(fieldValues(minute, 0, 59)), hours: set(fieldValues(hour, 0, 23)), weekdays: dow === "*" ? null : set(fieldValues(dow, 0, 6)) };
}

// ── The issues ──────────────────────────────────────────────────────────────

export function marker(route: string, kind: MarkerKind): string {
  return `<!-- watchdog route=${route} kind=${kind} -->`;
}

// A route is path characters only (every CRON_ROUTES path is), so a marker's
// route can't carry a backtick, `@` or `#` into a comment that echoes it.
const MARKER_LINE = /^<!-- watchdog route=(\/[A-Za-z0-9/_-]+) kind=([a-z-]+) -->$/;

// The first line only, so a marker anywhere else in a body (an error cell
// included) reads nothing.
export function parseMarker(body: string | null | undefined): { route: string; kind: MarkerKind } | null {
  if (!body) return null;
  const first = body.split(/\r?\n/, 1)[0]!.trimEnd();
  const m = MARKER_LINE.exec(first);
  if (!m || !MARKER_KINDS.includes(m[2] as MarkerKind)) return null;
  return { route: m[1]!, kind: m[2] as MarkerKind };
}

// The fields of GitHub's issue listing the watchdog reads.
export type IssueListing = {
  number: number;
  state: string;
  state_reason?: string | null;
  closed_at?: string | null;
  body?: string | null;
  pull_request?: unknown;
  author_association?: string;
  created_at?: string | null; // HO 850: the stranded self-test's age
};

// CSU-J3/cbt is public, so anyone can open an issue whose first line is a
// marker. Only an issue opened by the repo's owner (whose token the watchdog
// writes with), a member or a collaborator counts as the watchdog's: a
// stranger's copy can't hold path 1, mute an incident or spend the cap.
const TRUSTED_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const isTrustedAuthor = (association: string | null | undefined): boolean => TRUSTED_AUTHORS.has(association ?? "");

export type WatchdogIssue = {
  number: number;
  state: "open" | "closed";
  stateReason: string | null;
  closedAt: string | null;
  createdAt: string | null;
  route: string;
  kind: MarkerKind;
};

// The watchdog's issues: no pull request, a trusted author, and a marker on
// the body's first line.
export function watchdogIssues(listing: readonly IssueListing[]): WatchdogIssue[] {
  const out: WatchdogIssue[] = [];
  const seen = new Set<number>();
  for (const i of listing) {
    if (i.pull_request != null || seen.has(i.number)) continue;
    if (!TRUSTED_AUTHORS.has(i.author_association ?? "")) continue;
    const m = parseMarker(i.body);
    if (!m) continue;
    seen.add(i.number);
    out.push({
      number: i.number,
      state: i.state === "open" ? "open" : "closed",
      stateReason: i.state_reason ?? null,
      closedAt: i.closed_at ?? null,
      createdAt: i.created_at ?? null,
      route: m.route,
      kind: m.kind,
    });
  }
  return out;
}

export type OpenAction = { op: "open"; route: string; kind: WatchdogKind; condition: Condition };
// HO 850: a stranded close is a self-test issue's, as not planned, and carries
// its open's time.
export type CloseAction = { op: "close"; route: string; kind: MarkerKind; issue: number; why: "cleared" | "unlisted" | "stranded"; createdAt?: string };
export type Action = OpenAction | CloseAction;
export type Muted = { route: string; kind: WatchdogKind; issue: number };

const key = (route: string, kind: string) => `${route} ${kind}`;

// HO 850: the open self-test issues created more than STRANDED_AFTER_MS before
// `at`, oldest number first. One with no created_at is left alone.
export function strandedSelftests(issues: readonly WatchdogIssue[], at: string): CloseAction[] {
  const cut = Date.parse(at) - STRANDED_AFTER_MS;
  return issues
    .filter((i) => i.state === "open" && i.kind === "selftest" && i.createdAt != null && Date.parse(i.createdAt) < cut)
    .sort((a, b) => a.number - b.number)
    .map((i) => ({ op: "close", route: i.route, kind: i.kind, issue: i.number, why: "stranded", createdAt: i.createdAt! }));
}

// Paths 1 to 4 for every route and kind. `listed` is CRON_ROUTES' paths. With
// the run's `at`, also the stranded self-test issues (HO 850).
export function decide(
  active: readonly Condition[],
  issues: readonly WatchdogIssue[],
  listed: ReadonlySet<string>,
  at?: string,
): { opens: OpenAction[]; closes: CloseAction[]; muted: Muted[]; stranded: CloseAction[] } {
  const open = issues.filter((i) => i.state === "open" && i.kind !== "selftest");
  const closed = issues.filter((i) => i.state === "closed" && i.kind !== "selftest");
  const activeKeys = new Set(active.map((c) => key(c.route, c.kind)));
  const opens: OpenAction[] = [];
  const muted: Muted[] = [];
  for (const c of active) {
    if (open.some((i) => i.route === c.route && i.kind === c.kind)) continue; // 1
    const since = c.since == null ? null : Date.parse(c.since);
    const mute = closed.find(
      (i) =>
        i.route === c.route &&
        i.kind === c.kind &&
        i.stateReason === "not_planned" &&
        i.closedAt != null &&
        (since == null || Date.parse(i.closedAt) >= since),
    );
    if (mute) {
      muted.push({ route: c.route, kind: c.kind, issue: mute.number }); // 2
      continue;
    }
    opens.push({ op: "open", route: c.route, kind: c.kind, condition: c }); // 3
  }
  const closes: CloseAction[] = open
    .filter((i) => !listed.has(i.route) || !activeKeys.has(key(i.route, i.kind))) // 4
    .sort((a, b) => a.number - b.number)
    .map((i) => ({ op: "close", route: i.route, kind: i.kind, issue: i.number, why: listed.has(i.route) ? "cleared" : "unlisted" }));
  return { opens, closes, muted, stranded: at == null ? [] : strandedSelftests(issues, at) };
}

export const writesOf = (a: Action): number => (a.op === "open" ? 1 : 2);

// Opens, then closes, while the writes fit; the first that doesn't fit and
// everything after it wait for the next run.
export function applyCap(
  first: readonly Action[],
  then: readonly Action[],
  cap = WRITE_CAP,
): { run: Action[]; deferred: Action[] } {
  const run: Action[] = [];
  const deferred: Action[] = [];
  let left = cap;
  for (const a of [...first, ...then]) {
    if (deferred.length === 0 && writesOf(a) <= left) {
      run.push(a);
      left -= writesOf(a);
    } else deferred.push(a);
  }
  return { run, deferred };
}

export type Plan = { run: Action[]; deferred: Action[]; muted: Muted[] };

// The stranded self-test closes come after the run's other closes, under the
// same cap (HO 850).
export function planReconcile(
  active: readonly Condition[],
  issues: readonly WatchdogIssue[],
  listed: ReadonlySet<string>,
  cap = WRITE_CAP,
  at?: string,
): Plan {
  const d = decide(active, issues, listed, at);
  return { ...applyCap(d.opens, [...d.closes, ...d.stranded], cap), muted: d.muted };
}

// ── What reaches GitHub ─────────────────────────────────────────────────────
// Route paths, statuses, ids, times and counts, plus each row's error inside a
// code span. No payload. Row ids go out bare, never as `#N`, which GitHub would
// link to an issue of that number. No `@` sits outside a code span.

const MT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Denver",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

// `Dec 6, 12:00 AM MT`. Some ICU builds put U+202F before AM/PM.
export function formatMT(iso: string): string {
  return `${MT.format(new Date(iso)).replace(/[\u202f\u00a0]/g, " ")} MT`;
}

// Redacted, whitespace collapsed, backticks made `'`, cut to 200 characters
// with `…`.
function cellText(message: string): string {
  let s = redactSecrets(message).replace(/\s+/g, " ").trim().replace(/`/g, "'");
  const chars = [...s];
  if (chars.length > ERROR_CELL_MAX) s = `${chars.slice(0, ERROR_CELL_MAX - 1).join("")}…`;
  return s;
}

// The cell's text with pipes escaped for the table, inside one code span.
export function errorCell(message: string | null | undefined): string {
  if (message == null || message.trim() === "") return "-";
  return `\`${cellText(message).replace(/\|/g, "\\|")}\``;
}

// HO 850: the same steps without the pipe escape, which a table cell alone
// needs, for the digest's lines.
export function spanCell(message: string): string {
  return `\`${cellText(message)}\``;
}

export function issueTitle(route: string, kind: MarkerKind): string {
  if (kind === "selftest") return "watchdog: self-test";
  return `watchdog: ${route} ${kind === "timing-out" ? "timing out" : kind}`;
}

export function openSentence(c: Condition, route: CronRoute | undefined): string {
  const p = `\`${c.route}\``;
  const n = c.rows.length;
  if (c.kind === "failing") {
    if (n === 1) {
      const weekly = route != null && cronFiresPerDay(route.schedule) < 1;
      return `${p} failed its last run, and a ${weekly ? "weekly" : "daily"} route alerts on its first failure.`;
    }
    return `${p} failed its last ${n} runs.`;
  }
  if (c.kind === "timing-out") return `${p} timed out on its last ${n} runs.`;
  return `${p} is stale: ${c.note ?? "no success or timeout row in its window"}.`;
}

function rowsTable(rows: readonly RunRow[]): string[] {
  const shown = rows.slice(0, TABLE_ROWS);
  if (shown.length === 0) return [];
  return [
    "| row | started | status | elapsed (s) | error |",
    "|---:|---|---|---:|---|",
    ...shown.map(
      (r) =>
        `| ${r.id} | ${formatMT(r.started_at)} | \`${r.status}\` | ${r.elapsed_ms == null ? "-" : (r.elapsed_ms / 1000).toFixed(1)} | ${errorCell(r.error_message)} |`,
    ),
    "",
  ];
}

export function openBody(c: Condition, route: CronRoute | undefined, at: string): string {
  const more = c.rows.length > TABLE_ROWS ? ` The table shows the newest ${TABLE_ROWS} of ${c.rows.length}.` : "";
  return [
    marker(c.route, c.kind),
    "",
    `${openSentence(c, route)}${more}`,
    "",
    ...rowsTable(c.rows),
    `The watchdog opened this at ${formatMT(at)}. The route's next run outside the incident closes it, and a close as *not planned* mutes it until then.`,
  ].join("\n");
}

export type CloseContext = {
  rows: readonly RunRow[] | undefined; // the route's settled rows, newest first
  entry: HealthEntry | undefined;
  now: Condition | undefined; // the route's active condition, of another kind
  threshold: number; // the closed kind's rows in a row: failuresToAlert, or 2 for timeouts
  at: string;
};

// The row that cleared a failing or timing-out incident: the one just newer
// than the newest run of the incident's class that reached its threshold. A
// sub-hourly route can land a lone failure after its recovery and before the
// next :25, so the newest row isn't always it. Null when that run is older
// than the rows read.
export function clearingRow(rows: readonly RunRow[], kind: "failing" | "timing-out", threshold: number): RunRow | null {
  const want: RunClass = kind === "failing" ? "fail" : "timeout";
  for (let i = 0; i < rows.length; ) {
    if (runClass(rows[i]!.status) !== want) {
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && runClass(rows[j]!.status) === want) j++;
    if (j - i >= threshold) return i > 0 ? rows[i - 1]! : null;
    i = j;
  }
  return null;
}

export function closeComment(a: CloseAction, ctx: CloseContext): string {
  const p = `\`${a.route}\``;
  const tail = ` The watchdog closed this at ${formatMT(ctx.at)}.`;
  if (a.why === "stranded") {
    const opened = a.createdAt ? ` at ${formatMT(a.createdAt)}` : "";
    return `The self-test that opened this${opened} didn't close it, so the watchdog closes it as *not planned* at ${formatMT(ctx.at)}.`;
  }
  if (a.why === "unlisted") return `${p} left \`CRON_ROUTES\`, so the watchdog no longer reads it.${tail}`;
  if (a.kind === "stale") {
    if (ctx.now) return `${p} is ${ctx.now.kind === "timing-out" ? "timing out" : ctx.now.kind} now, which replaces stale.${tail}`;
    const fresh = ctx.entry?.freshAt;
    const row = fresh ? ctx.rows?.find((r) => r.started_at === fresh) : undefined;
    if (!fresh) return `${p} no longer reads stale.${tail}`;
    return `${p} is fresh again, its last success or timeout ${row ? `row ${row.id}, ` : ""}started ${formatMT(fresh)}.${tail}`;
  }
  const r = a.kind === "selftest" ? null : clearingRow(ctx.rows ?? [], a.kind, ctx.threshold);
  if (!r) return `${p} no longer reads ${a.kind === "timing-out" ? "timing out" : a.kind}.${tail}`;
  return `Cleared by row ${r.id}, \`${r.status}\`, started ${formatMT(r.started_at)}.${tail}`;
}

export function selftestBody(at: string): string {
  return [
    marker(WATCHDOG_PATH, "selftest"),
    "",
    `The watchdog's self-test opened this at ${formatMT(at)}. The same request finds it in the open listing by its marker, comments and closes it as *completed*.`,
  ].join("\n");
}

// ── A run ───────────────────────────────────────────────────────────────────

export type IssueWriter = {
  ensureLabel(): Promise<boolean>;
  openIssue(title: string, body: string, labels: string[]): Promise<number>;
  comment(issue: number, body: string): Promise<void>;
  // A run's closes are completed; the self-test closes its own issue as not
  // planned when the listing never shows it (HO 848).
  close(issue: number, reason: "completed" | "not_planned"): Promise<void>;
};

export type Done = { op: "open" | "close"; route: string; kind: MarkerKind; issue: number | null };
const brief = (a: Action, issue: number | null = a.op === "close" ? a.issue : null): Done => ({ op: a.op, route: a.route, kind: a.kind, issue });

// HO 850: the digest's counts, and what a run did with it. HO 852 adds `jumped`.
export type DigestCounts = { runs: number; items: number; open: number; failed: number; missed: number; slow: number; fresh: number; jumped: number; known: number };
export type DigestOutcome =
  | ({ op: "opened" | "edited"; issue: number; from: string; to: string } & DigestCounts)
  | { op: "muted"; issue: number }
  | ({ op: "dry"; due: boolean; issue: number | null; mutedBy: number | null; from: string; to: string; body: string } & DigestCounts);

export type WatchdogPayload = {
  watched: number;
  active: { route: string; kind: WatchdogKind; since: string | null; rows: number }[];
  actions: Done[];
  muted: Muted[];
  deferred: Done[];
  dry?: true;
  digest?: DigestOutcome;
};

// The plan's writes, in its order: the label before the first open, then each
// open, then each close as a comment and a completed close (a stranded
// self-test's as not planned, HO 850).
export async function executePlan(
  plan: Plan,
  writer: IssueWriter,
  ctx: {
    routes: readonly CronRoute[];
    rowsByPath: ReadonlyMap<string, readonly RunRow[]>;
    entries: ReadonlyMap<string, HealthEntry>;
    active: readonly Condition[];
    at: string;
  },
): Promise<{ actions: Done[]; labelLanded: boolean | null }> {
  const actions: Done[] = [];
  let labelLanded: boolean | null = null;
  for (const a of plan.run) {
    if (a.op === "open") {
      if (labelLanded === null) labelLanded = await writer.ensureLabel();
      const route = ctx.routes.find((r) => r.path === a.route);
      const issue = await writer.openIssue(
        issueTitle(a.route, a.kind),
        openBody(a.condition, route, ctx.at),
        labelLanded ? [WATCHDOG_LABEL] : [],
      );
      actions.push(brief(a, issue));
    } else {
      const now = ctx.active.find((c) => c.route === a.route && c.kind !== a.kind);
      const route = ctx.routes.find((r) => r.path === a.route);
      const threshold = a.kind === "timing-out" ? WATCHDOG_RULES.timeoutsToAlert : route ? failuresToAlertOf(route) : WATCHDOG_RULES.defaultFailuresToAlert;
      await writer.comment(
        a.issue,
        closeComment(a, { rows: ctx.rowsByPath.get(a.route), entry: ctx.entries.get(a.route), now, threshold, at: ctx.at }),
      );
      await writer.close(a.issue, a.why === "stranded" ? "not_planned" : "completed");
      actions.push(brief(a));
    }
  }
  return { actions, labelLanded };
}

// One run: evaluate, plan, and (with a writer) write. Without a writer it's
// the dry run: the same plan, nothing written, `actions` the planned ones.
export async function watchdogTick(args: {
  routes: readonly CronRoute[];
  rowsByPath: ReadonlyMap<string, readonly RunRow[]>;
  entries: ReadonlyMap<string, HealthEntry>;
  listing: readonly IssueListing[];
  writer: IssueWriter | null;
  at: string;
  ownPath?: string;
  cap?: number;
}): Promise<{ payload: WatchdogPayload; chronicErr?: string; plan: Plan; active: Condition[] }> {
  const ownPath = args.ownPath ?? WATCHDOG_PATH;
  const watched = watchedRoutes(args.routes, ownPath);
  const active = evaluateFleet(args.routes, args.rowsByPath, args.entries, ownPath);
  const plan = planReconcile(active, watchdogIssues(args.listing), new Set(args.routes.map((r) => r.path)), args.cap, args.at);
  const done = args.writer
    ? await executePlan(plan, args.writer, { ...args, active })
    : { actions: plan.run.map((a) => brief(a)), labelLanded: null };
  const actions = done.actions;
  const parts: string[] = [];
  const n = plan.deferred.length;
  if (n > 0) parts.push(`watchdog: ${n} action${n === 1 ? "" : "s"} deferred`);
  if (done.labelLanded === false) parts.push("label unavailable");
  return {
    plan,
    active,
    chronicErr: parts.length > 0 ? parts.join("; ") : undefined,
    payload: {
      watched: watched.length,
      active: active.map((c) => ({ route: c.route, kind: c.kind, since: c.since, rows: c.rows.length })),
      actions,
      muted: plan.muted,
      deferred: plan.deferred.map((a) => brief(a)),
      ...(args.writer ? {} : { dry: true as const }),
    },
  };
}

// ── The yield (HO 848) ──────────────────────────────────────────────────────
// Another watchdog row, in any status, started inside WATCHDOG_YIELD_MS with an
// id below `runId`: HO 778's runInFlight (lib/general-ballot.ts) on this route,
// elapsed time by julianday against the wall clock that wrote started_at. Ids
// order the runs, so of two at once the later yields, and the earlier, which
// reads only ids below its own, never sees it. The listing lagged 13 s and the
// HO 846 review's two runs started 300 ms apart, so 120 s covers both with
// room. The started_at bound keeps the read to the window on
// idx_cron_runs_route_started (every started_at is a toISOString), where the
// julianday clause alone reads every watchdog row the route has written.
// A row that shares the run's own started_at is the run's own twin: lib/db.ts's
// boundedFetch re-sends an INSERT whose answer stalled past 10 s, and
// startCronRun's started_at is fixed before the send, so a write that landed
// twice leaves two `running` rows to the millisecond. Two distinct runs don't
// start in the same millisecond (HO 846's review's were 300 ms apart).
export const WATCHDOG_YIELD_MS = 120_000;

export type YieldedTo = { id: number; startedAt: string; status: string };

export async function earlierWatchdogRun(db: Store, runId: number): Promise<YieldedTo | null> {
  const at = new Date().toISOString();
  const rs = await db.execute({
    sql: `SELECT id, started_at, status FROM cron_runs
          WHERE route = ? AND id < ? AND started_at > ?
            AND (julianday(?) - julianday(started_at)) * 86400000 < ?
            AND started_at <> (SELECT started_at FROM cron_runs WHERE id = ?)
          ORDER BY id LIMIT 1`,
    args: [WATCHDOG_PATH, runId, new Date(Date.parse(at) - WATCHDOG_YIELD_MS).toISOString(), at, WATCHDOG_YIELD_MS, runId],
  });
  const row = rs.rows[0];
  return row ? { id: Number(row.id), startedAt: String(row.started_at), status: String(row.status) } : null;
}

// ── A run, read and written (HO 848) ────────────────────────────────────────

export type IssueReader = {
  listOpenIssues(): Promise<IssueListing[]>;
  listClosedIssues(): Promise<IssueListing[]>;
};

// HO 850: what the digest is handed after the reconcile: the run's listing,
// its active conditions, its mutes, the issues it opened (with their numbers),
// the run's start, whether it writes (false for ?dry=1), and where it names a
// non-fatal miss (a label that didn't land), which joins the run's chronicErr.
export type DigestContext = {
  listing: readonly IssueListing[];
  active: readonly Condition[];
  muted: readonly Muted[];
  opened: readonly Done[];
  startedAt: string;
  write: boolean;
  warn?(warning: string): void;
};

// What a run reads: the store client, CRON_ROUTES, /api/health's entries
// (computeCronHealth) and a GitHub client that lists and writes; and (HO 850)
// the digest, which the route supplies (lib/watchdog-digest.ts's digestTick).
export type FleetSources = {
  db: Store;
  routes: readonly CronRoute[];
  health(): Promise<{ routes: readonly HealthEntry[] }>;
  gh: IssueReader & IssueWriter;
  digest?(ctx: DigestContext): Promise<DigestOutcome | null>;
};

// One read of every source and one tick: writing for the normal run, and
// without a writer for ?dry=1. The listing comes back for the digest.
export async function readAndTick(src: FleetSources, write: boolean) {
  const [rowsByPath, health, open, closed] = await Promise.all([
    readFleet(src.db, src.routes),
    src.health(),
    src.gh.listOpenIssues(),
    src.gh.listClosedIssues(),
  ]);
  const listing = [...open, ...closed];
  const tick = await watchdogTick({
    routes: src.routes,
    rowsByPath,
    entries: new Map(health.routes.map((e) => [e.path, e])),
    listing,
    writer: write ? src.gh : null,
    at: new Date().toISOString(),
  });
  return { ...tick, listing };
}

export type YieldPayload = { yielded: YieldedTo };

async function digestAfter(src: FleetSources, tick: Awaited<ReturnType<typeof readAndTick>>, startedAt: string, write: boolean, warn?: (w: string) => void) {
  if (!src.digest) return null;
  const opened = tick.payload.actions.filter((a) => a.op === "open");
  return src.digest({ listing: tick.listing, active: tick.active, muted: tick.plan.muted, opened, startedAt, write, ...(warn ? { warn } : {}) });
}

// The normal run: the yield, and only without one a GitHub request; then the
// reconcile, `onReconciled` (the route's log line), and the digest last. A
// digest that throws fails the run after the reconcile's writes have landed
// and its line has printed.
export async function watchdogRun(
  src: FleetSources,
  runId: number,
  hooks: { onReconciled?(payload: WatchdogPayload): void } = {},
): Promise<{ payload: WatchdogPayload | YieldPayload; chronicErr?: string }> {
  const startedAt = new Date().toISOString();
  const earlier = await earlierWatchdogRun(src.db, runId);
  if (earlier) return { payload: { yielded: earlier } };
  const tick = await readAndTick(src, true);
  hooks.onReconciled?.(tick.payload);
  const warnings: string[] = [];
  const digest = await digestAfter(src, tick, startedAt, true, (w) => warnings.push(w));
  const chronicErr = [tick.chronicErr, ...warnings].filter((w): w is string => w != null && w !== "").join("; ") || undefined;
  return { payload: digest ? { ...tick.payload, digest } : tick.payload, chronicErr };
}

// ?dry=1: the same reads and plan, GitHub never written, and the digest
// composed up to its own `to`, due or not, with its body (HO 850).
export async function watchdogDry(src: FleetSources): Promise<WatchdogPayload> {
  const startedAt = new Date().toISOString();
  const tick = await readAndTick(src, false);
  const digest = await digestAfter(src, tick, startedAt, false);
  return digest ? { ...tick.payload, digest } : tick.payload;
}

// ── The self-test (HO 848) ──────────────────────────────────────────────────
// It opens `watchdog: self-test`, lists the open issues every 3 s from the
// open until the listing shows it with the self-test marker, then comments
// and closes it as completed. The poll ends 40 s after the open (three times
// the 13 s GitHub took on Dec 11) or 45 s after the self-test began, whichever
// comes first, which leaves the comment and the close at least 15 s inside the
// route's maxDuration of 60 while each request answers on its first attempt.
// The lists keep to the 3 s slots after the open, so one slow list is followed
// by the next slot's, not a burst. A list that throws counts as one that didn't
// show the issue. A poll that ends without the issue comments on it, closes it
// as not planned and answers a failure at `list`, naming how many lists threw
// and the most recent one's error; a failure at any other step names that step
// and leaves its issue (if any) open, and the first normal run more than 10
// minutes after its open closes it as not planned (HO 850).
export const SELFTEST_POLL_MS = 3_000;
export const SELFTEST_AFTER_OPEN_MS = 40_000;
export const SELFTEST_AFTER_START_MS = 45_000;

export type SelftestOpts = {
  pollMs?: number;
  afterOpenMs?: number;
  afterStartMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type SelftestResult =
  | { selftest: "ok"; issue: number; labelLanded: boolean; listedAfterMs: number }
  | { selftest: "failed"; step: string; issue: number | null; error: string };

const messageOf = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e));

export async function runSelftest(
  gh: IssueWriter & Pick<IssueReader, "listOpenIssues">,
  opts: SelftestOpts = {},
): Promise<SelftestResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = opts.pollMs ?? SELFTEST_POLL_MS;
  const began = now();
  let step = "label";
  let issue: number | null = null;
  try {
    const labelLanded = await gh.ensureLabel();
    step = "open";
    issue = await gh.openIssue(
      issueTitle(WATCHDOG_PATH, "selftest"),
      selftestBody(new Date(now()).toISOString()),
      labelLanded ? [WATCHDOG_LABEL] : [],
    );
    step = "list";
    const opened = now();
    const until = Math.min(opened + (opts.afterOpenMs ?? SELFTEST_AFTER_OPEN_MS), began + (opts.afterStartMs ?? SELFTEST_AFTER_START_MS));
    let listedAfterMs: number | null = null;
    let lists = 0;
    const failed: string[] = [];
    for (;;) {
      lists++;
      let listing: IssueListing[] = [];
      try {
        listing = await gh.listOpenIssues();
      } catch (e) {
        failed.push(messageOf(e));
      }
      const shown = listing.find((i) => i.number === issue && i.pull_request == null);
      if (shown != null && parseMarker(shown.body)?.kind === "selftest") {
        listedAfterMs = now() - opened;
        break;
      }
      const t = now();
      if (t >= until) break;
      const next = Math.min(opened + (Math.floor((t - opened) / pollMs) + 1) * pollMs, until);
      await sleep(next - t);
    }
    if (listedAfterMs == null) {
      const waited = Math.round((now() - opened) / 1000);
      const threw = failed.length > 0 ? ` (${failed.length} of ${lists} lists failed, the last: ${failed[failed.length - 1]})` : "";
      const missing = `issue ${issue} isn't in the open listing with the self-test marker ${waited} s after its open${threw}`;
      let cleanup = "comment";
      try {
        await gh.comment(issue, `The self-test didn't find this in the open listing within ${waited} s of its open.`);
        cleanup = "close";
        await gh.close(issue, "not_planned");
      } catch (e) {
        return { selftest: "failed", step, issue, error: `${missing}, and its cleanup failed at ${cleanup} (${messageOf(e)}), so it stays open` };
      }
      return { selftest: "failed", step, issue, error: `${missing}; closed as not planned` };
    }
    step = "comment";
    await gh.comment(issue, `The self-test found this in the open listing by its marker at ${formatMT(new Date(now()).toISOString())} and closes it as *completed*.`);
    step = "close";
    await gh.close(issue, "completed");
    return { selftest: "ok", issue, labelLanded, listedAfterMs };
  } catch (e) {
    return { selftest: "failed", step, issue, error: messageOf(e) };
  }
}
