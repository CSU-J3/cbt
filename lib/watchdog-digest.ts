// HO 850 — the watchdog's daily digest: once a day, the first hourly run past
// 15:00 UTC writes what the fleet did since the last digest into the body of
// one standing issue, `watchdog: daily digest`.
//
// Why the body. The watchdog writes with Corey's token, so each of its writes
// is his own activity, which reaches no one (HO 849), and GitHub subscribes
// the account that opens an issue to it. A comment by github-actions[bot] on
// the standing issue would reach him with or without a mention, every morning,
// quiet ones included. So the run edits the body, and GitHub's `issues`
// `edited` event, which a personal token's write starts workflows on, runs
// .github/workflows/watchdog-digest.yml: on a morning whose digest counts at
// least one thing (or on the issue's open), scripts/watchdog-digest.mjs posts
// the digest as a comment by github-actions[bot] that opens on a mention of
// the repo's owner. A quiet morning's run prints its skip and writes nothing.
//
// The window. `to` is the run's start less 5 minutes, cut to the minute: every
// row started by then has settled, or been reaped at the top of this run.
// `from` is the `through` on the standing issue's marker, held to 7 days before
// `to`; a first digest reaches 24 hours back. The digest is due with no
// standing issue, or with a `through` earlier than the latest 15:00 UTC at or
// before `to`, so the 15:25 UTC run writes it (8:25 AM MST, 9:25 AM MDT), and a
// run that misses is picked up an hour later. A window is open at `from` and
// closed at `to`, on started_at, and windows meet end to end, so each row and
// each slot is judged once.
//
// Six kinds of thing count, in this order:
//   an open incident   each condition active after the reconcile, not muted;
//   a failed run       an `error`, `orphaned` or `timeout` row started in the
//                      window that no active condition holds;
//   a missed slot      a slot of the route's schedule in the window with no row
//                      started in the 5 minutes from it (the profile's latest
//                      start was 45.9 s in). Slots before the route's first row
//                      in the read don't count, nor do a stale incident's;
//   a slow route       the median elapsed_ms of its `success` rows in the
//                      window is at least twice the median over the 14 days
//                      before `from` (5 rows at least) and at least half its
//                      soft timeout, and either the 24 hours before `from`
//                      didn't pass the same test or (HO 852) the window's
//                      median is at least 0.8 of the soft timeout, a second
//                      day that *still takes*;
//   a new warning      a warning on a `success` row in the window whose name
//                      (its text before the first colon, each run of digits
//                      written `#`) is on none of the route's `success` rows in
//                      the 14 days before `from`;
//   a jumped warning   (HO 852) a known warning, its name on at least one of
//                      those rows, whose largest count on the window's rows
//                      naming it (warningCount) is at least 5 times the largest
//                      on those 14 days' rows naming it with a count, and at
//                      least 10. A name whose 14 days carry no count can't jump.
// Three kinds sit under a fold and out of the count: a warning seen in those
// 14 days that didn't jump (on at least half of the route's `success` rows
// there, a standing one that *warns on most runs*), a slow route that passed
// the test the day before with its median under 0.8 of its soft timeout, and a
// muted incident.
//
// Nothing here opens a store client or a socket: the route hands in the store
// client, the run's listing and conditions, and a writer built on
// lib/github-issues.ts. The one read is one query per route on
// idx_cron_runs_route_started, every row started past `from` less 15 days, no
// payload and no upper bound (the slot test reads the rows after `to`).
import type { Client } from "@libsql/client";
import type { CronRoute } from "./cron-health";
import {
  WATCHDOG_LABEL,
  cronValues,
  formatMT,
  isTrustedAuthor,
  spanCell,
  watchdogIssues,
  type Condition,
  type DigestContext,
  type DigestCounts,
  type DigestOutcome,
  type Done,
  type IssueListing,
  type IssueWriter,
  type Muted,
  type RunRow,
  type WatchdogKind,
} from "./watchdog";

type Store = Pick<Client, "execute">;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const DIGEST_TITLE = "watchdog: daily digest";
export const DIGEST_HOUR_UTC = 15;
export const DIGEST_LAG_MS = 5 * MIN;
export const FIRST_WINDOW_MS = DAY;
export const MAX_WINDOW_MS = 7 * DAY;
export const SLOT_GRACE_MS = 5 * MIN;
export const LIST_MAX = 20;

// The composition's numbers, as WATCHDOG_RULES holds the conditions':
//   baselineMs         the slow test's two weeks before `from`;
//   warningBaselineMs  the two weeks a warning is looked for before `from`;
//   baselineRows       the success rows a baseline median needs;
//   slowFactor         the window's median against the baseline's;
//   limitShare         the window's median against the soft timeout;
//   dayBeforeMs        the span before `from` the second-day test reads;
//   standingShare      the share of earlier success rows a standing warning is on;
//   secondDayShare     (HO 852) the window's median against the soft timeout at
//                      which a slow route's second day counts;
//   jumpFactor         (HO 852) a known warning's largest count in the window
//                      against its largest in the two weeks before;
//   jumpFloor          (HO 852) the least largest count a jump needs.
export type DigestRules = {
  baselineMs: number;
  warningBaselineMs: number;
  baselineRows: number;
  slowFactor: number;
  limitShare: number;
  dayBeforeMs: number;
  standingShare: number;
  secondDayShare: number;
  jumpFactor: number;
  jumpFloor: number;
};
export const DIGEST_RULES: DigestRules = {
  baselineMs: 14 * DAY,
  warningBaselineMs: 14 * DAY,
  baselineRows: 5,
  slowFactor: 2,
  limitShare: 0.5,
  dayBeforeMs: DAY,
  standingShare: 0.5,
  secondDayShare: 0.8,
  jumpFactor: 5,
  jumpFloor: 10,
};
// The read reaches the baseline before the day-before span: 15 days.
export const READ_BACK_MS = DIGEST_RULES.baselineMs + DIGEST_RULES.dayBeforeMs;
// lib/cron-log.ts's DEFAULT_SOFT_TIMEOUT_MS and WARNING_SEPARATOR, written out
// so this file imports no store module; scripts/check-watchdog.ts holds them
// equal.
export const DEFAULT_SOFT_TIMEOUT_MS = 55_000;
export const WARNING_SEPARATOR = "; ";

// ── The marker ──────────────────────────────────────────────────────────────
// `<!-- watchdog-digest through=2026-12-06T15:20Z items=6 -->` on the body's
// first line, and `<!-- /watchdog-digest -->` on a line of its own after the
// digest. lib/watchdog.ts's incident marker doesn't match it, so the reconcile
// and the alert pass the standing issue by. scripts/watchdog-digest.mjs
// mirrors DIGEST_MARKER_LINE and parseDigestMarker.
export const DIGEST_MARKER_LINE = /^<!-- watchdog-digest through=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})Z items=(\d+) -->$/;
export const DIGEST_END = "<!-- /watchdog-digest -->";
export const DIGEST_FOOTER =
  "The watchdog rewrites this issue each morning, and a morning with something to report also gets a comment that mentions the repo's owner. Closing it as *not planned* stops the digest, and reopening it starts it again.";

const iso = (ms: number) => new Date(ms).toISOString();

export function digestMarker(to: string, items: number): string {
  return `<!-- watchdog-digest through=${to.slice(0, 16)}Z items=${items} -->`;
}

// The first line only. `through` comes back as a whole ISO time, and a date
// that doesn't exist (a 13th month, a 25th hour) reads nothing.
export function parseDigestMarker(body: string | null | undefined): { through: string; items: number } | null {
  if (typeof body !== "string" || body === "") return null;
  const m = DIGEST_MARKER_LINE.exec(body.split(/\r?\n/, 1)[0]!.trimEnd());
  if (!m) return null;
  const through = `${m[1]}:00.000Z`;
  const ms = Date.parse(through);
  const items = Number(m[2]);
  if (!Number.isFinite(ms) || iso(ms) !== through || !Number.isSafeInteger(items)) return null;
  return { through, items };
}

// ── The window and the due rule ─────────────────────────────────────────────

// The latest 15:00 UTC at or before `toMs`.
export function latestDigestHour(toMs: number): number {
  const d = new Date(toMs);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), DIGEST_HOUR_UTC);
  return today <= toMs ? today : today - DAY;
}

export function digestWindow(startedAt: string, through: string | null): { from: string; to: string; due: boolean } {
  const toMs = Math.floor((Date.parse(startedAt) - DIGEST_LAG_MS) / MIN) * MIN;
  if (through == null) return { from: iso(toMs - FIRST_WINDOW_MS), to: iso(toMs), due: true };
  const throughMs = Date.parse(through);
  return { from: iso(Math.max(throughMs, toMs - MAX_WINDOW_MS)), to: iso(toMs), due: throughMs < latestDigestHour(toMs) };
}

// ── The standing issue ──────────────────────────────────────────────────────

export type DigestIssue = {
  number: number;
  state: "open" | "closed";
  stateReason: string | null;
  closedAt: string | null;
  through: string;
  items: number;
};

// The digest's issues: no pull request, a trusted author, and the digest's
// marker on the body's first line.
export function digestIssues(listing: readonly IssueListing[]): DigestIssue[] {
  const out: DigestIssue[] = [];
  const seen = new Set<number>();
  for (const i of listing) {
    if (i.pull_request != null || seen.has(i.number) || !isTrustedAuthor(i.author_association)) continue;
    const m = parseDigestMarker(i.body);
    if (!m) continue;
    seen.add(i.number);
    out.push({ number: i.number, state: i.state === "open" ? "open" : "closed", stateReason: i.state_reason ?? null, closedAt: i.closed_at ?? null, through: m.through, items: m.items });
  }
  return out;
}

// The lowest-numbered open digest issue stands, and any other open one is an
// extra. With none open, a not-planned close on the last one closed mutes the
// digest until it's reopened; any other history opens a new one. (The closed
// listing holds the 100 updated last, so the mute lasts as an incident's does.)
export function standingIssue(listing: readonly IssueListing[]): { standing: DigestIssue | null; extras: DigestIssue[]; mutedBy: DigestIssue | null } {
  const all = digestIssues(listing);
  const open = all.filter((i) => i.state === "open").sort((a, b) => a.number - b.number);
  if (open.length > 0) return { standing: open[0]!, extras: open.slice(1), mutedBy: null };
  const last = all
    .filter((i) => i.state === "closed" && i.closedAt != null)
    .sort((a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!) || b.number - a.number)[0];
  return { standing: null, extras: [], mutedBy: last?.stateReason === "not_planned" ? last : null };
}

// ── The incidents ───────────────────────────────────────────────────────────

export type DigestIncident = {
  route: string;
  kind: WatchdogKind;
  since: string | null;
  rows: readonly RunRow[];
  issue: number | null;
  mutedBy: number | null;
};

// Each active condition with its issue: the open one in the run's listing, or
// the one the run opened; and the issue that mutes it.
export function incidentsOf(active: readonly Condition[], listing: readonly IssueListing[], muted: readonly Muted[], opened: readonly Done[]): DigestIncident[] {
  const open = watchdogIssues(listing).filter((i) => i.state === "open");
  return active.map((c) => {
    const listed = open.filter((i) => i.route === c.route && i.kind === c.kind).sort((a, b) => a.number - b.number)[0];
    const made = opened.find((a) => a.op === "open" && a.route === c.route && a.kind === c.kind && a.issue != null);
    const mute = muted.find((m) => m.route === c.route && m.kind === c.kind);
    return { route: c.route, kind: c.kind, since: c.since, rows: c.rows, issue: listed?.number ?? made?.issue ?? null, mutedBy: mute?.issue ?? null };
  });
}

// ── The rules ───────────────────────────────────────────────────────────────

// A median of an even count is the mean of its middle two.
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

// A row's warnings: error_message split on `; `, an empty piece dropped.
export function warningsOf(message: string | null | undefined): string[] {
  if (message == null) return [];
  return message.split(WARNING_SEPARATOR).filter((w) => w.trim() !== "");
}

// A warning's name: its text before the first colon, each run of digits `#`.
export function warningName(warning: string): string {
  const at = warning.indexOf(":");
  return (at < 0 ? warning : warning.slice(0, at)).replace(/\d+/g, "#").trim();
}

// HO 852: a warning's count, read in this order: the whole number its text
// opens on after the first colon (HO 851's reading, a token of digits alone, so
// `119-hres-94` after `skips 1:` reads none); then the last whole number before
// the first colon, or in the whole text where there's no colon. With neither,
// there's no count. So `disposition residual: 114` reads 114, `bill-rosters
// empty-payload skips 12: 119-hres-94` reads 12, and `markets fetch failures:
// CPI=[CPI] fred HTTP 500 …` reads none.
export function warningCount(warning: string): number | null {
  const at = warning.indexOf(":");
  if (at >= 0) {
    const lead = /^\s*(\d+)(?![\w-])/.exec(warning.slice(at + 1));
    if (lead) return Number(lead[1]);
  }
  const before = (at < 0 ? warning : warning.slice(0, at)).match(/(?<![\w-])\d+(?![\w-])/g);
  return before ? Number(before[before.length - 1]) : null;
}

export function softTimeoutOf(route: CronRoute): number {
  return route.softTimeoutMs ?? DEFAULT_SOFT_TIMEOUT_MS;
}

// The slots of a five-field schedule (UTC; CRON_ROUTES leave day-of-month and
// month at `*`) in (fromMs, toMs], oldest first.
export function slotsIn(schedule: string, fromMs: number, toMs: number): number[] {
  const v = cronValues(schedule);
  const out: number[] = [];
  for (let day = Math.floor(fromMs / DAY) * DAY; day <= toMs; day += DAY) {
    if (v.weekdays != null && !v.weekdays.includes(new Date(day).getUTCDay())) continue;
    for (const h of v.hours) for (const m of v.minutes) {
      const s = day + h * HOUR + m * MIN;
      if (s > fromMs && s <= toMs) out.push(s);
    }
  }
  return out.sort((a, b) => a - b);
}

type Slow = { median: number; runs: number; baseline: number };
// The slow test on one window: its success rows' median at least twice the
// baseline's (5 rows at least) and at least half the limit.
export function slowTest(windowMs: readonly number[], baselineMs: readonly number[], limitMs: number, rules: DigestRules = DIGEST_RULES): Slow | null {
  const m = median(windowMs);
  const b = median(baselineMs);
  if (m == null || b == null || baselineMs.length < rules.baselineRows) return null;
  return m >= rules.slowFactor * b && m >= limitMs * rules.limitShare ? { median: m, runs: windowMs.length, baseline: b } : null;
}

// ── The text ────────────────────────────────────────────────────────────────

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

// Seconds rounded to a whole number, and under 10 with one decimal.
export function seconds(ms: number): string {
  const s = ms / 1000;
  return s < 9.95 ? s.toFixed(1) : String(Math.round(s));
}

const code = (route: string) => `\`${route}\``;

function list(bullets: readonly string[]): string[] {
  if (bullets.length <= LIST_MAX) return bullets.map((b) => `- ${b}`);
  return [...bullets.slice(0, LIST_MAX).map((b) => `- ${b}`), `- and ${bullets.length - LIST_MAX} more`];
}

function incidentSentence(i: DigestIncident): string {
  const r = code(i.route);
  const n = i.rows.length;
  const tag = i.mutedBy != null ? `, muted by #${i.mutedBy}` : i.issue != null ? ` (#${i.issue})` : "";
  let first: string;
  if (i.kind === "stale") {
    first = i.since != null ? `${r} is stale, its last success or timeout at ${formatMT(i.since)}${tag}.` : `${r} has no success or timeout on record${tag}.`;
  } else {
    const verb = i.kind === "failing" ? "failed" : "timed out on";
    first =
      n === 1
        ? `${r} ${verb} its last run, at ${formatMT(i.rows[0]!.started_at)}${tag}.`
        : `${r} has ${verb} its last ${n} runs, since ${formatMT(i.since ?? i.rows[n - 1]!.started_at)}${tag}.`;
  }
  const newest = i.rows[0];
  return newest && newest.error_message != null && newest.error_message.trim() !== ""
    ? `${first} Row ${newest.id}, the newest, reads ${spanCell(newest.error_message)}.`
    : first;
}

type RouteView = {
  route: CronRoute;
  all: RunRow[]; // oldest first
  window: RunRow[];
};

const isFailure = (s: string) => s === "error" || s === "orphaned" || s === "timeout";

function failedLine(v: RouteView, held: ReadonlySet<number>): string | null {
  const failed = v.window.filter((r) => isFailure(r.status) && !held.has(r.id));
  if (failed.length === 0) return null;
  const k = failed.length;
  const m = v.window.length;
  const timeouts = failed.filter((r) => r.status === "timeout").length;
  const newest = failed[failed.length - 1]!;
  const r = code(v.route.path);
  const at = `row ${newest.id} at ${formatMT(newest.started_at)}`;
  let line: string;
  if (m === 1) line = `${r} ${timeouts === 1 ? "timed out on" : "failed"} its one run, ${at}`;
  else {
    const verb = timeouts === k ? "timed out on" : timeouts === 0 ? "failed" : "failed or timed out on";
    line = `${r} ${verb} ${k} of its ${m} runs, ${k === 1 ? at : `the newest ${at}`}`;
  }
  const idx = v.all.indexOf(newest);
  const next = v.all[idx + 1];
  if (next == null) line += ", its newest run";
  else if (next.status === "success") line += ", and its next run succeeded";
  line += ".";
  if (newest.error_message != null && newest.error_message.trim() !== "") line += ` It reads ${spanCell(newest.error_message)}.`;
  return line;
}

function missedLine(v: RouteView, fromMs: number, toMs: number): string | null {
  const first = v.all[0];
  if (!first) return null;
  const firstMs = Date.parse(first.started_at);
  const slots = slotsIn(v.route.schedule, fromMs, toMs).filter((s) => s >= firstMs);
  if (slots.length === 0) return null;
  const starts = v.all.map((r) => Date.parse(r.started_at)); // oldest first
  const missed = slots.filter((s) => {
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid]! < s) lo = mid + 1;
      else hi = mid;
    }
    return !(lo < starts.length && starts[lo]! < s + SLOT_GRACE_MS);
  });
  if (missed.length === 0) return null;
  const r = code(v.route.path);
  const at = (ms: number) => formatMT(iso(ms));
  if (slots.length === 1) return `${r} has no run for its one slot, at ${at(missed[0]!)}.`;
  if (missed.length === 1) return `${r} has no run for 1 of its ${slots.length} slots, at ${at(missed[0]!)}.`;
  return `${r} has no run for ${missed.length} of its ${slots.length} slots, the first at ${at(missed[0]!)} and the last at ${at(missed[missed.length - 1]!)}.`;
}

const successMs = (rows: readonly RunRow[], lo: number, hi: number) =>
  rows.filter((r) => r.status === "success" && r.elapsed_ms != null && Date.parse(r.started_at) > lo && Date.parse(r.started_at) <= hi).map((r) => r.elapsed_ms!);

// A slow route's line, and whether it counts: a first day does, and (HO 852) a
// second day at 0.8 of its soft timeout or more.
function slowLine(v: RouteView, fromMs: number, toMs: number, rules: DigestRules): { line: string; secondDay: boolean; counts: boolean } | null {
  const limit = softTimeoutOf(v.route);
  const today = slowTest(successMs(v.all, fromMs, toMs), successMs(v.all, fromMs - rules.baselineMs, fromMs), limit, rules);
  if (!today) return null;
  const before = fromMs - rules.dayBeforeMs;
  const yesterday = slowTest(successMs(v.all, before, fromMs), successMs(v.all, before - rules.baselineMs, before), limit, rules);
  const tail = `a median ${seconds(today.median)} s over ${today.runs} ${plural(today.runs, "run", "runs")}, against a two-week median of ${seconds(today.baseline)} s and a limit of ${seconds(limit)} s.`;
  return yesterday
    ? { line: `${code(v.route.path)} still takes ${tail}`, secondDay: true, counts: today.median >= limit * rules.secondDayShare }
    : { line: `${code(v.route.path)} took ${tail}`, secondDay: false, counts: true };
}

function warningLines(v: RouteView, fromMs: number, rules: DigestRules): { fresh: string[]; known: string[]; jumped: string[] } {
  const win = v.window.filter((r) => r.status === "success");
  const base = v.all.filter((r) => r.status === "success" && Date.parse(r.started_at) > fromMs - rules.warningBaselineMs && Date.parse(r.started_at) <= fromMs);
  const namesOf = (r: RunRow) => new Set(warningsOf(r.error_message).map(warningName));
  const order: { name: string; text: string }[] = [];
  for (const r of [...win].reverse()) {
    for (const w of warningsOf(r.error_message)) {
      const name = warningName(w);
      if (!order.some((o) => o.name === name)) order.push({ name, text: w });
    }
  }
  const fresh: string[] = [];
  const known: string[] = [];
  const jumped: string[] = [];
  // HO 852: each warning naming `name` with a count, newest row first.
  const countsOf = (rows: readonly RunRow[], name: string) =>
    [...rows]
      .reverse()
      .flatMap((r) => warningsOf(r.error_message))
      .filter((w) => warningName(w) === name)
      .map((w) => ({ w, n: warningCount(w) }))
      .filter((x): x is { w: string; n: number } => x.n != null);
  const winNames = win.map(namesOf);
  const baseNames = base.map(namesOf);
  const r = code(v.route.path);
  for (const o of order) {
    const k = winNames.filter((s) => s.has(o.name)).length;
    const kb = baseNames.filter((s) => s.has(o.name)).length;
    const here = win.length === 1 ? "its one run" : `${k} of its ${win.length} runs`;
    const w = spanCell(o.text);
    if (kb === 0) {
      fresh.push(`${r} warned on ${here}, with ${w}.`);
      continue;
    }
    const winCounts = countsOf(win, o.name);
    const baseCounts = countsOf(base, o.name);
    if (winCounts.length > 0 && baseCounts.length > 0) {
      const top = Math.max(...winCounts.map((x) => x.n));
      const was = Math.max(...baseCounts.map((x) => x.n));
      if (top >= rules.jumpFactor * was && top >= rules.jumpFloor) {
        // The text shown is the newest one carrying the window's largest count.
        const shown = spanCell(winCounts.find((x) => x.n === top)!.w);
        jumped.push(`${r} warned on ${here}, with ${shown}, a count of ${top} against at most ${was} in the two weeks before.`);
        continue;
      }
    }
    if (kb >= base.length * rules.standingShare) known.push(`${r} warns on most runs, ${k} of ${win.length} here and ${kb} of ${base.length} in the two weeks before, with ${w}.`);
    else known.push(`${r} warned on ${here}, and on ${kb} of ${base.length} in the two weeks before, with ${w}.`);
  }
  return { fresh, known, jumped };
}

export type ComposedDigest = { digest: string; body: string; counts: DigestCounts };

// The digest: its marker, headline, the six parts in order, the fold, the
// closing marker; `body` adds the footer below it, which the comment never
// carries. Error and warning text goes through spanCell (lib/watchdog.ts's
// errorCell steps without its pipe escape), so no `@` sits outside a code span.
export function composeDigest(
  input: {
    routes: readonly CronRoute[];
    rowsByPath: ReadonlyMap<string, readonly RunRow[]>;
    incidents: readonly DigestIncident[];
    from: string;
    to: string;
  },
  rules: DigestRules = DIGEST_RULES,
): ComposedDigest {
  const fromMs = Date.parse(input.from);
  const toMs = Date.parse(input.to);
  const views: RouteView[] = input.routes.map((route) => {
    const all = [...(input.rowsByPath.get(route.path) ?? [])].sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : a.id - b.id));
    return { route, all, window: all.filter((r) => Date.parse(r.started_at) > fromMs && Date.parse(r.started_at) <= toMs) };
  });
  const runs = views.reduce((a, v) => a + v.window.length, 0);

  const openIncidents = input.incidents.filter((i) => i.mutedBy == null).map(incidentSentence);
  const mutedIncidents = input.incidents.filter((i) => i.mutedBy != null).map(incidentSentence);
  const failed: string[] = [];
  const missed: string[] = [];
  const slow: string[] = [];
  const fresh: string[] = [];
  const jumped: string[] = [];
  const known: string[] = [...mutedIncidents];
  for (const v of views) {
    const held = new Set(input.incidents.filter((i) => i.route === v.route.path).flatMap((i) => i.rows.map((r) => r.id)));
    const f = failedLine(v, held);
    if (f) failed.push(f);
    if (!input.incidents.some((i) => i.route === v.route.path && i.kind === "stale")) {
      const m = missedLine(v, fromMs, toMs);
      if (m) missed.push(m);
    }
    const s = slowLine(v, fromMs, toMs, rules);
    if (s && s.counts) slow.push(s.line);
    if (s && !s.counts) known.push(s.line);
    const w = warningLines(v, fromMs, rules);
    fresh.push(...w.fresh);
    jumped.push(...w.jumped);
    known.push(...w.known);
  }

  const items = openIncidents.length + failed.length + missed.length + slow.length + fresh.length + jumped.length;
  const counts: DigestCounts = { runs, items, open: openIncidents.length, failed: failed.length, missed: missed.length, slow: slow.length, fresh: fresh.length, jumped: jumped.length, known: known.length };
  const headline = `${items === 0 ? "Nothing" : `${items} ${plural(items, "thing", "things")}`} to report from ${formatMT(input.from)} to ${formatMT(input.to)}, across ${runs} ${plural(runs, "run", "runs")}.`;
  const parts: [number, string, string[]][] = [
    [openIncidents.length, `${openIncidents.length} ${plural(openIncidents.length, "incident is", "incidents are")} open`, openIncidents],
    [failed.length, `${failed.length} ${plural(failed.length, "route had", "routes had")} a run fail or time out`, failed],
    [missed.length, `${missed.length} ${plural(missed.length, "route", "routes")} missed a slot`, missed],
    [slow.length, `${slow.length} ${plural(slow.length, "route takes twice as long as it did", "routes take twice as long as they did")}`, slow],
    [fresh.length, `${fresh.length} ${plural(fresh.length, "warning is", "warnings are")} new`, fresh],
    [jumped.length, `${jumped.length} known ${plural(jumped.length, "warning", "warnings")} jumped`, jumped],
  ];
  const lines = [digestMarker(input.to, items), "", headline];
  for (const [n, heading, bullets] of parts) if (n > 0) lines.push("", `### ${heading}`, "", ...list(bullets));
  if (known.length > 0) lines.push("", "<details>", `<summary>${known.length} already known</summary>`, "", ...list(known), "", "</details>");
  lines.push("", DIGEST_END);
  const digest = lines.join("\n");
  return { digest, body: `${digest}\n\n${DIGEST_FOOTER}`, counts };
}

// ── The read and the tick ───────────────────────────────────────────────────

// One query per route on idx_cron_runs_route_started: every row started past
// `from` less 15 days, oldest first, no payload and no upper bound.
export async function readDigestRows(db: Store, routes: readonly CronRoute[], from: string): Promise<Map<string, RunRow[]>> {
  const since = iso(Date.parse(from) - READ_BACK_MS);
  const read = await Promise.all(
    routes.map((r) =>
      db.execute({
        sql: `SELECT id, started_at, ended_at, elapsed_ms, status, error_message FROM cron_runs
              WHERE route = ? AND started_at > ? ORDER BY started_at, id`,
        args: [r.path, since],
      }),
    ),
  );
  return new Map(
    routes.map((r, k) => [
      r.path,
      read[k]!.rows.map((x) => ({
        id: Number(x.id),
        started_at: String(x.started_at),
        ended_at: x.ended_at == null ? null : String(x.ended_at),
        elapsed_ms: x.elapsed_ms == null ? null : Number(x.elapsed_ms),
        status: String(x.status),
        error_message: x.error_message == null ? null : String(x.error_message),
      })),
    ]),
  );
}

export type DigestWriter = IssueWriter & { editBody(issue: number, body: string): Promise<void> };

// The digest after the reconcile. A normal run (`write`) that isn't due, or a
// yielded one, never gets here with a due digest and makes no digest read; one
// on which it was due and off answers `muted`. A run that writes edits the
// standing issue's body (or opens it, labeled), then comments on and closes
// each extra open digest issue as completed. ?dry=1 composes the digest up to
// its own `to`, due or not, writes nothing, and answers it with its body.
export async function digestTick(args: DigestContext & { db: Store; routes: readonly CronRoute[]; writer: DigestWriter | null }): Promise<DigestOutcome | null> {
  const st = standingIssue(args.listing);
  const w = digestWindow(args.startedAt, st.standing?.through ?? null);
  const write = args.write && args.writer != null;
  if (write && !w.due) return null;
  if (write && st.standing == null && st.mutedBy != null) return { op: "muted", issue: st.mutedBy.number };
  const rowsByPath = await readDigestRows(args.db, args.routes, w.from);
  const composed = composeDigest({ routes: args.routes, rowsByPath, incidents: incidentsOf(args.active, args.listing, args.muted, args.opened), from: w.from, to: w.to });
  const span = { from: w.from, to: w.to, ...composed.counts };
  if (!write) return { op: "dry", due: w.due, issue: st.standing?.number ?? null, mutedBy: st.mutedBy?.number ?? null, ...span, body: composed.body };
  const writer = args.writer!;
  let issue: number;
  let op: "opened" | "edited";
  if (st.standing) {
    issue = st.standing.number;
    await writer.editBody(issue, composed.body);
    op = "edited";
  } else {
    const labelLanded = await writer.ensureLabel();
    issue = await writer.openIssue(DIGEST_TITLE, composed.body, labelLanded ? [WATCHDOG_LABEL] : []);
    op = "opened";
    // As the reconcile's opens name `label unavailable` (the review's finding).
    if (!labelLanded) args.warn?.("digest label unavailable");
  }
  for (const x of st.extras) {
    await writer.comment(x.number, `The watchdog's digest lives on #${issue}, so it closes this one as *completed*.`);
    await writer.close(x.number, "completed");
  }
  return { op, issue, ...span };
}
