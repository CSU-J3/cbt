// HO 838 — the 120th-Congress rollover, the parts built before Jan 3, 2027,
// proven by setting the clock. Runs in CI with the other static checks: no
// network, no store and no secret. Case 5 runs SQL against an in-memory SQLite
// fixture.
//
// The rollover checklist (docs/backlog.md, HO 712) is dated 2027-01-03, when
// getCurrentCongress() (lib/congress.ts) returns 120 from 00:00Z. Each case
// calls the code the product runs, at set instants, and asserts:
//   1. the laws chart's pair: 119 against 118 at 2027-01-02T23:59:59Z, 120
//      against 119 at 2027-01-03T00:00:00Z and 121 against 120 at
//      2029-01-03T00:00:00Z; the table each Congress's laws come from; and the
//      week of session for a fixed enacted date in each (lib/congress.ts,
//      lawsComparisonPair, enactedLawsSource, weekOfSession);
//   2. the vote syncs' tail (backlog line 71): previousCongressTail is null at
//      2027-01-02T23:59:00Z, { 119, 2 } from 2027-01-03T00:00:00Z through
//      2027-01-09T23:59:59.999Z, and null from 2027-01-10T00:00:00Z;
//   3. Puerto Rico's resident commissioner (the HO 838 ruling 1): a 2025 start
//      gives 2029 / 2028, and so does a 2027 start, as a per-Congress split
//      would read it; a delegate and a state's representative are unchanged
//      (lib/derive-term.ts, houseTermEndForState);
//   4. the hub's election cell (the HO 838 ruling 2): the cycle year is 2026 at
//      2027-01-02T23:59:59Z and 2027 at 2027-01-03T00:00:00Z; a current member
//      with 2026 doesn't read Former member at 2027-01-01 or at 2027-01-03, and
//      a member who isn't current does at 2027-01-03 (lib/congress.ts,
//      cycleYear, electionCellFor);
//   5. the ideology strip and the polarization band (the HO 838 ruling 4): over
//      rows at 119 and 120 they read the 120 rows, and over rows all at 119
//      they read all of them (lib/congress.ts, SCORES_CONGRESS_SQL).
// HO 839 added (838-ff-go.md rulings 2 and 5):
//   6. the tail's window as an argument: previousCongressTail(now, 21), the
//      bills sync's, is { 119, 2 } through 2027-01-23T23:59:59.999Z and null
//      from 2027-01-24T00:00:00Z; with 7 days it reads as case 2;
//   7. the lobbying sync's filing years (lobbyingFilingYears): [2025, 2026]
//      today and through 2027-01-02, [2026, 2027, 2028] from
//      2027-01-03T00:00:00Z through 2027-02-15T23:59:59Z (Feb 15 inclusive, to
//      the end of the day UTC), and [2027, 2028] from 2027-02-16T00:00:00Z;
//   8. the bills tail's start frontier (billsTailStart): the lower of the
//      stored frontier and the switch less 48 hours, for a frontier before the
//      switch, one stuck days before it, and one already past it;
//   9. the label helpers for scope-table rows 5 to 9 (polarizationAxis,
//      productivityHeading): scores' Congress 119 gives GAP · 119TH, a line
//      ending at 118, a dot at 2025 and "the 118th"; 120 gives GAP · 120TH,
//      119, 2027 and "the 119th".
// HO 840 added:
//  10. the lobbying request (lib/lda-sync.ts, ldaPostedAfter): a frontier of
//      2026-10-20T14:32:07Z gives filing_dt_posted_after 2026-10-20T14:31:07Z,
//      with its Z, since lda.gov reads a timestamp without one as Eastern time
//      (HO 840 STEP 0, claim 5); the stored frontier's −04:00 form gives the
//      same instant in UTC; nothing stored gives no filter. And its dedup
//      (ldaAlreadyStored): a filing at the frontier's own second is new unless
//      its uuid is stored there (STEP 0's 11:23:18 pair);
//  11. the bills tail's daily look-back (lib/congress.ts,
//      billsTailLookBackDue): due once a UTC day inside the 21 days, not again
//      the same day, and never before the switch or from
//      2027-01-24T00:00:00Z;
//  12. the amendments tail (lib/amendments-sync.ts, amendmentsTail):
//      { 119, 2 } from 2027-01-03T00:00:00Z through 2027-01-09T23:59:59.999Z,
//      null from 2027-01-10T00:00:00Z and before the switch.
// HO 843 added:
//  13. the members sync flushes `members` after it writes, and /api/revalidate
//      accepts it: the route's set (lib/cache/revalidate-tags.ts) holds
//      `members` and every tag it held before; flushTagRemote
//      (lib/cache/flush-remote.ts) on a stub env and a stub fetch sends one
//      POST to ?tag=members with the Bearer header, and none on an empty env;
//      and scripts/sync-members.ts, read as text, calls it after its leftover
//      UPDATE.
// HO 844 added:
//  13, three more checks: flushTagRemote("a b&c") on the stub env sends one
//      POST to ?tag=a%20b%26c, and an env holding REVALIDATE_URL alone or
//      CRON_SECRET alone sends none;
//  14. every cached reader that reads the `members` table carries the
//      `members` tag: HO 843's claim-10 instrument, ported (the TypeScript
//      parser over every unstable_cache reader in app/ and lib/, through
//      same-file helpers and imports two hops deep), names none without it;
//  15. no script posts /api/revalidate by hand: no file under scripts/
//      outside scripts/diagnostic/ reads process.env.REVALIDATE_URL (or
//      through a name bound to process.env) or fetches a URL naming
//      api/revalidate (inline or in a same-file const), the seven that did
//      now call flushTagRemote, and every script that calls it imports it.
// HO 845 added:
//  16. a Congress.gov read rides out a slow or failing answer inside the
//      deadline: fetchCongressJson (lib/congress-fetch.ts), on real timers at
//      small caps against a stub fetch whose stall waits on the request's own
//      signal (a real TimeoutError), answers on attempt 2 after a stall or a
//      503 and on attempt 3 after a 502 and a 520, throws a 404 after one
//      request, keeps a 429's re-requests inside one attempt, throws after
//      three stalls naming three TimeoutError outcomes and no URL or key,
//      clamps a retry to the deadline and starts none it can't fit; its
//      constants read [15000, 30000, 30000], [2000, 5000] and 5000, and
//      nominations' 45 s budget fits two attempts, the second capped at 28 s;
//  17. both walks read Congress.gov through fetchCongressJson, and both tails
//      list first: the TypeScript parser finds each walk's list request on
//      it (and no fetchJson(listUrl(…))), the amendments tail's detail
//      request on it under stopOnDetailError and the current Congress's on
//      fetchJson, the tail's walk(t.congress, …) before walk(congress,
//      frontier, cur) in both syncs, and each route's chronicErr naming the
//      retries and the tail's error.
//
// THE CONTROLS (HO 838, guard 5: a clock-set case proves a boundary only if
// the old code fails it). Each case is also run against the code it replaces,
// copied below from 0aec365 (HO 837's head): case 1 against the laws reader's
// shape (the `118 | 119` pair, CONGRESS_START, the two literal tables), case 2
// against no helper (the route synced only the current Congress), case 3
// against houseTermEnd, case 4 against the hub's calendar-year comparison, and
// case 5 against the unfiltered queries; and (HO 839) case 6 against HO 838's
// fixed 7-day helper, case 7 against the years derived from the congress
// alone, case 8 against no tail (the bills sync listed the current Congress
// only), and case 9 against the constants (GAP · 119TH, 118, 2025 and the
// 118th heading); and (HO 840) case 10 against 4a5c283's day-before date and
// its `dtMs <= skipMs`, case 11 against no look-back (the tail kept only its
// own frontier), and case 12 against no tail (the amendments sync listed the
// current Congress only); and (HO 843) case 13 against `8ffd316`'s tag list and
// no flush; and (HO 844) case 13's three new checks against the same no-flush
// stub, case 14 against a copy of lib/queries.ts with `members` taken back out
// of the 29 readers' arrays (the copy must name exactly those 29), and case 15
// against `56eae70`'s count of seven scripts reading process.env.REVALIDATE_URL;
// and (HO 845) case 16 against a copy of 4c56c68's fetchJson
// (lib/amendments-sync.ts:165-181) at the case's first cap, one attempt, and
// case 17 against seven plants in 4c56c68's shape, each its own input: a bare
// fetchJson(listUrl(…)) in each walk, the tail's detail on fetchJson, the
// tail's walk after the current one in each sync, and each route's parts
// without the two (the parser must flag every plant).
// The check is red unless every case
// holds on the code AND fails on its old counterpart, so a control that stops
// firing turns CI red too.
//
//   npm run check:rollover
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import ts from "typescript";
import { amendmentsTail } from "../lib/amendments-sync";
import {
  CONGRESS_BACKOFF_MS,
  CONGRESS_CAPS_MS,
  CONGRESS_MIN_ATTEMPT_MS,
  congressAttemptCap,
  fetchCongressJson,
} from "../lib/congress-fetch";
import { flushTagRemote, type FlushRemoteOptions } from "../lib/cache/flush-remote";
import { REVALIDATE_TAGS } from "../lib/cache/revalidate-tags";
import {
  billsTailLookBackDue,
  billsTailStart,
  congressTermDates,
  cycleYear,
  electionCellFor,
  enactedLawsSource,
  getCurrentCongress,
  lawsComparisonPair,
  lobbyingFilingYears,
  ordinal,
  polarizationAxis,
  previousCongressTail,
  productivityHeading,
  SCORES_CONGRESS_SQL,
  weekOfSession,
} from "../lib/congress";
import { houseNextElection, houseTermEnd, houseTermEndForState } from "../lib/derive-term";
import { daysToElection } from "../lib/format";
import { ldaAlreadyStored, ldaPostedAfter } from "../lib/lda-sync";
import { fetchError } from "../lib/redact";

const at = (iso: string) => new Date(iso);
const show = (v: unknown) => (v === undefined ? "undefined" : JSON.stringify(v));
type Check = { what: string; want: unknown; got: unknown; old: unknown };
type Case = { name: string; checks: Check[] };
const cases: Case[] = [];

// ── The old code, from 0aec365 ──────────────────────────────────────────────
// lib/queries.ts:1053-1123: the pair was the type `118 | 119`, each start came
// from CONGRESS_START, and the two reads named their tables literally.
const OLD_CONGRESS_START: Record<number, string> = { 118: "2023-01-03", 119: "2025-01-03" };
const OLD_SOURCE: Record<number, string> = { 118: "historical_laws", 119: "bills" };
const oldPair = (_now: Date) => ({ current: 119, previous: 118 });
const oldWeek = (day: string, congress: number) => {
  const start = Date.parse(`${OLD_CONGRESS_START[congress]}T00:00:00Z`);
  const t = Date.parse(`${day.slice(0, 10)}T00:00:00Z`);
  const w = Math.max(0, Math.floor((t - start) / (7 * 86_400_000)));
  return Number.isNaN(w) ? null : w;
};
// app/api/sync-votes/route.ts: no tail; each chamber synced getCurrentCongress() alone.
const oldTail = (_now: Date) => null;
// app/members/[bioguideId]/page.tsx:241-246 and :427: the calendar year.
const oldCycleYear = (d: Date) => d.getUTCFullYear();
const oldElectionCell = (year: number, _isCurrent: boolean, nowMs: number) => {
  const currentYear = new Date(nowMs).getUTCFullYear();
  if (year === currentYear && daysToElection(year, nowMs) < 0) return "result";
  return year >= currentYear ? "next" : "former";
};

// ── 1. The laws pair ────────────────────────────────────────────────────────
{
  const checks: Check[] = [];
  for (const [iso, cur, prev] of [
    ["2027-01-02T23:59:59Z", 119, 118],
    ["2027-01-03T00:00:00Z", 120, 119],
    ["2029-01-03T00:00:00Z", 121, 120],
  ] as const) {
    checks.push({ what: `getCurrentCongress at ${iso}`, want: cur, got: getCurrentCongress(at(iso)), old: getCurrentCongress(at(iso)) });
    checks.push({ what: `the pair at ${iso}`, want: { current: cur, previous: prev }, got: lawsComparisonPair(at(iso)), old: oldPair(at(iso)) });
  }
  for (const [c, src] of [[118, "historical_laws"], [119, "bills"], [120, "bills"], [121, "bills"]] as const) {
    checks.push({ what: `the source for the ${ordinal(c)}`, want: src, got: enactedLawsSource(c), old: OLD_SOURCE[c] ?? null });
  }
  for (const [day, c, w] of [
    ["2023-01-10", 118, 1],
    ["2025-03-14", 119, 10],
    ["2027-01-17", 120, 2],
    ["2029-02-01", 121, 4],
  ] as const) {
    checks.push({ what: `the week of ${day} in the ${ordinal(c)}`, want: w, got: weekOfSession(day, c), old: oldWeek(day, c) });
  }
  cases.push({ name: "1. the laws chart's pair, source and week of session", checks });
}

// ── 2. The vote syncs' tail ─────────────────────────────────────────────────
// The window is [2027-01-03T00:00:00Z, 2027-01-10T00:00:00Z): it opens at the
// switch and closes at the instant seven days on, when getCurrentCongress of
// the instant seven days back is the 120th's too.
{
  const T = { congress: 119, session: 2 };
  const checks: Check[] = [];
  for (const [iso, want] of [
    ["2027-01-02T23:59:00Z", null],
    ["2027-01-03T00:00:00Z", T],
    ["2027-01-09T23:59:00Z", T],
    ["2027-01-09T23:59:59.999Z", T],
    ["2027-01-10T00:00:00Z", null],
  ] as const) {
    checks.push({ what: `the tail at ${iso}`, want, got: previousCongressTail(at(iso)), old: oldTail(at(iso)) });
  }
  cases.push({ name: "2. the vote syncs' tail of 119/2, seven days after the switch", checks });
}

// ── 3. The resident commissioner ────────────────────────────────────────────
// The old code is houseTermEnd for every state. It reads a 2027 start right
// (2029, the coincidence that the 120th is the four-year term's second
// Congress) and the 2025 and 2029 starts wrong.
{
  const pair = (end: number) => ({ end, next: houseNextElection(end) });
  const checks: Check[] = [];
  for (const [who, state, start, end] of [
    ["PR (the resident commissioner), 2025 start", "PR", 2025, 2029],
    ["PR, 2027 start (a per-Congress split)", "PR", 2027, 2029],
    ["PR, 2029 start", "PR", 2029, 2033],
    ["GU (a delegate), 2025 start", "GU", 2025, 2027],
    ["DC (a delegate), 2025 start", "DC", 2025, 2027],
    ["TX (a state's representative), 2025 start", "TX", 2025, 2027],
    ["TX, 2026 start (a special election)", "TX", 2026, 2027],
  ] as const) {
    checks.push({ what: who, want: pair(end), got: pair(houseTermEndForState(state, start)), old: pair(houseTermEnd(start)) });
  }
  cases.push({ name: "3. Puerto Rico's resident commissioner serves four years; nobody else moves", checks });
}

// ── 4. The hub's election cell ──────────────────────────────────────────────
{
  const ms = (iso: string) => Date.parse(iso);
  const checks: Check[] = [];
  for (const [iso, y] of [["2027-01-02T23:59:59Z", 2026], ["2027-01-03T00:00:00Z", 2027]] as const) {
    checks.push({ what: `the cycle year at ${iso}`, want: y, got: cycleYear(at(iso)), old: oldCycleYear(at(iso)) });
  }
  for (const [what, year, cur, iso, want] of [
    ["a current member with 2026, at 2027-01-01T12:00Z", 2026, true, "2027-01-01T12:00:00Z", "result"],
    ["a current member with 2026, at 2027-01-03T00:00Z", 2026, true, "2027-01-03T00:00:00Z", "result"],
    ["a member who isn't current, with 2026, at 2027-01-03T00:00Z", 2026, false, "2027-01-03T00:00:00Z", "former"],
    ["today: a current member with 2026, at 2026-11-27", 2026, true, "2026-11-27T12:00:00Z", "result"],
    ["today: a current member with 2028, at 2026-11-27", 2028, true, "2026-11-27T12:00:00Z", "next"],
    ["a current member with 2028, at 2027-01-03T00:00Z", 2028, true, "2027-01-03T00:00:00Z", "next"],
  ] as const) {
    checks.push({ what, want, got: electionCellFor(year, cur, ms(iso)), old: oldElectionCell(year, cur, ms(iso)) });
  }
  cases.push({ name: "4. the hub's election cell reads the cycle year, and Former member only off the roster", checks });
}

// ── 5. The ideology strip and the band ──────────────────────────────────────
// The two statements' FROM, JOIN and WHERE as lib/queries.ts runs them, each
// selecting only the bioguide id, with and without the shared condition
// (without it, they're 0aec365's). This proves the condition's rows in SQLite.
// It doesn't read lib/queries.ts, so it can't see the condition dropped from
// there: HO 838's guarded read compared the product statements on prod
// (store-838d.log), base against tip, the same rows in the same order.
const STRIP = `SELECT mi.bioguide_id AS bioguideId
                 FROM member_ideology mi
                 JOIN members m ON m.bioguide_id = mi.bioguide_id
                WHERE mi.nominate_dim1 IS NOT NULL`;
const BAND = `SELECT mi.bioguide_id AS bioguideId
                FROM member_ideology mi
                JOIN members m ON m.bioguide_id = mi.bioguide_id`;
{
  const db = createClient({ url: ":memory:" });
  await db.batch(
    [
      "CREATE TABLE members (bioguide_id TEXT PRIMARY KEY, name TEXT, party TEXT, chamber TEXT, is_current INTEGER)",
      "CREATE TABLE member_ideology (bioguide_id TEXT PRIMARY KEY, congress INTEGER NOT NULL, chamber TEXT, nominate_dim1 REAL)",
    ],
    "write",
  );
  const ids = async (sql: string) =>
    (await db.execute(`${sql} ORDER BY mi.bioguide_id`)).rows.map((r) => String(r.bioguideId));
  const load = async (rows: Array<[string, number, number]>) => {
    await db.batch(["DELETE FROM member_ideology", "DELETE FROM members"], "write");
    for (const [id, congress, cur] of rows) {
      await db.execute({ sql: "INSERT INTO members VALUES (?, ?, 'D', 'house', ?)", args: [id, id, cur] });
      await db.execute({ sql: "INSERT INTO member_ideology VALUES (?, ?, 'House', -0.4)", args: [id, congress] });
    }
  };
  const checks: Check[] = [];
  // After HS120 lands: two sitting members moved to 120, one departed member left at 119.
  await load([["A000001", 120, 1], ["B000002", 120, 1], ["C000003", 119, 0]]);
  for (const [name, sql] of [["strip", STRIP], ["band", BAND]] as const) {
    const filtered = name === "strip" ? `${sql} AND ${SCORES_CONGRESS_SQL}` : `${sql} WHERE ${SCORES_CONGRESS_SQL}`;
    checks.push({ what: `the ${name} over rows at 119 and 120`, want: ["A000001", "B000002"], got: await ids(filtered), old: await ids(sql) });
  }
  // Today: every row the 119th's, one of them departed.
  await load([["A000001", 119, 1], ["B000002", 119, 1], ["C000003", 119, 0]]);
  for (const [name, sql] of [["strip", STRIP], ["band", BAND]] as const) {
    const filtered = name === "strip" ? `${sql} AND ${SCORES_CONGRESS_SQL}` : `${sql} WHERE ${SCORES_CONGRESS_SQL}`;
    checks.push({ what: `the ${name} over rows all at 119`, want: ["A000001", "B000002", "C000003"], got: await ids(filtered), old: await ids(sql) });
  }
  db.close();
  cases.push({ name: "5. the strip and the band read the scores' Congress only", checks });
}

// ── The old code HO 839 replaced, from 01e515c ──────────────────────────────
// lib/congress.ts: HO 838's previousCongressTail, the window fixed at 7 days.
const oldTail7 = (now: Date) => {
  const current = getCurrentCongress(now);
  if (getCurrentCongress(new Date(now.getTime() - 7 * 86_400_000)) === current) return null;
  return { congress: current - 1, session: 2 };
};
// lib/lda-sync.ts:427-430: the years from the congress alone.
const oldLobbyingYears = (now: Date) => {
  const firstYear = 2025 + (getCurrentCongress(now) - 119) * 2;
  return [firstYear, firstYear + 1];
};
// lib/sync.ts: no tail; the listing named getCurrentCongress() alone.
const oldBillsTailStart = (_frontier: string, _switchMs: number): string | null => null;
// components/PolarizationOverTime.tsx:30-37 and :258, app/reports/page.tsx:69: constants.
const oldAxis = (_scores: number) => ({ gapLabel: "GAP · 119TH", lineEndCongress: 118, dotYear: 2025 });
const oldHeading = (_previous: number) => "Productivity vs. the 118th";

// ── 6. The tail's window ────────────────────────────────────────────────────
// [2027-01-03T00:00:00Z, 2027-01-24T00:00:00Z) for 21 days; the 7-day window
// is case 2's.
{
  const T = { congress: 119, session: 2 };
  const checks: Check[] = [];
  for (const [iso, days, want] of [
    ["2027-01-02T23:59:59Z", 21, null],
    ["2027-01-03T00:00:00Z", 21, T],
    ["2027-01-10T00:00:00Z", 21, T],
    ["2027-01-23T23:59:00Z", 21, T],
    ["2027-01-23T23:59:59.999Z", 21, T],
    ["2027-01-24T00:00:00Z", 21, null],
    ["2027-01-09T23:59:59.999Z", 7, T],
    ["2027-01-10T00:00:00Z", 7, null],
  ] as const) {
    checks.push({ what: `the ${days}-day tail at ${iso}`, want, got: previousCongressTail(at(iso), days), old: oldTail7(at(iso)) });
  }
  cases.push({ name: "6. the tail's window is an argument: 21 days for the bills sync, 7 for the votes and nominations", checks });
}

// ── 7. The lobbying sync's filing years ─────────────────────────────────────
{
  const checks: Check[] = [];
  for (const [iso, want] of [
    ["2026-11-27T12:00:00Z", [2025, 2026]],
    ["2027-01-02T23:59:59Z", [2025, 2026]],
    ["2027-01-03T00:00:00Z", [2026, 2027, 2028]],
    ["2027-02-15T23:59:00Z", [2026, 2027, 2028]],
    ["2027-02-15T23:59:59.999Z", [2026, 2027, 2028]],
    ["2027-02-16T00:00:00Z", [2027, 2028]],
    ["2029-01-03T00:00:00Z", [2028, 2029, 2030]],
  ] as const) {
    checks.push({ what: `the filing years at ${iso}`, want, got: lobbyingFilingYears(at(iso)).years, old: oldLobbyingYears(at(iso)) });
  }
  cases.push({ name: "7. the lobbying sync keeps the previous filing year through Feb 15", checks });
}

// ── 8. The bills tail's start frontier ──────────────────────────────────────
{
  const sw = congressTermDates(120).start.getTime(); // 2027-01-03T00:00:00Z
  const checks: Check[] = [];
  for (const [what, frontier, want] of [
    ["a frontier six hours before the switch", "2027-01-02T18:00:00Z", "2027-01-01T00:00:00Z"],
    ["a frontier stuck three days before it", "2026-12-31T00:00:00Z", "2026-12-31T00:00:00Z"],
    ["a frontier already past it (the tail's first tick came late)", "2027-01-05T06:00:00Z", "2027-01-01T00:00:00Z"],
  ] as const) {
    checks.push({ what, want, got: billsTailStart(frontier, sw), old: oldBillsTailStart(frontier, sw) });
  }
  cases.push({ name: "8. the bills tail starts at the frontier or 48 hours before the switch, the lower", checks });
}

// ── 9. The label helpers, rows 5 to 9 ───────────────────────────────────────
{
  const checks: Check[] = [];
  for (const [n, gap, end, year] of [
    [119, "GAP · 119TH", 118, 2025],
    [120, "GAP · 120TH", 119, 2027],
  ] as const) {
    checks.push({ what: `the polarization axis for scores' Congress ${n}`, want: { gapLabel: gap, lineEndCongress: end, dotYear: year }, got: polarizationAxis(n), old: oldAxis(n) });
  }
  for (const [iso, want] of [
    ["2026-11-27T12:00:00Z", "Productivity vs. the 118th"],
    ["2027-01-03T00:00:00Z", "Productivity vs. the 119th"],
  ] as const) {
    const previous = lawsComparisonPair(at(iso)).previous;
    checks.push({ what: `/reports' heading at ${iso}`, want, got: productivityHeading(previous), old: oldHeading(previous) });
  }
  cases.push({ name: "9. the polarization chart's axis and /reports' heading follow their data's Congress", checks });
}

// ── The old code HO 840 replaced, from 4a5c283 ──────────────────────────────
// lib/lda-sync.ts:505-508: the day before the frontier, a date (HO 434 read the filter as date-granular).
const oldMs = (dt: string | null) => { const t = dt ? Date.parse(dt) : Number.NaN; return Number.isNaN(t) ? 0 : t; };
const oldPostedAfter = (maxDt: string | null) =>
  maxDt != null ? new Date(oldMs(maxDt) - 86_400_000).toISOString().slice(0, 10) : null;
// :546: a filing at or before the frontier's second read as stored, whatever its uuid.
const oldAlreadyStored = (dtMs: number, skipMs: number, _uuid: string, _at: ReadonlySet<string>) => dtMs <= skipMs;
// lib/sync.ts: no look-back; the tail kept only its own frontier.
const oldLookBackDue = (_now: Date, _stampedAt: string | null) => false;
// lib/amendments-sync.ts:258: no tail; the listing named getCurrentCongress() alone.
const oldAmendmentsTail = (_now: Date) => null;

// ── 10. The lobbying request and its dedup ──────────────────────────────────
{
  const checks: Check[] = [];
  for (const [what, frontier, want] of [
    ["a frontier of 2026-10-20T14:32:07Z", "2026-10-20T14:32:07Z", "2026-10-20T14:31:07Z"],
    ["2026 Q3's stored frontier, in its −04:00 form", "2026-10-20T11:23:18-04:00", "2026-10-20T15:22:18Z"],
    ["nothing stored", null, null],
  ] as const) {
    checks.push({ what: `filing_dt_posted_after for ${what}`, want, got: ldaPostedAfter(frontier), old: oldPostedAfter(frontier) });
  }
  // The frontier's own second holds two filings in the API, one of them stored (HO 840 STEP 0, #6).
  const skip = Date.parse("2026-10-20T11:23:18-04:00");
  const stored = new Set(["25ab6811-stored"]);
  for (const [what, dt, uuid, want] of [
    ["the stored filing at the frontier's second", skip, "25ab6811-stored", true],
    ["the second filing at that second, not stored", skip, "0b5a4a3b-not-stored", false],
    ["a filing one second before the frontier", skip - 1000, "earlier", true],
    ["a filing one second after it", skip + 1000, "later", false],
  ] as const) {
    checks.push({ what: `already stored: ${what}`, want, got: ldaAlreadyStored(dt, skip, uuid, stored), old: oldAlreadyStored(dt, skip, uuid, stored) });
  }
  cases.push({ name: "10. the lobbying request starts a minute before the frontier, to the second, and keeps a filing sharing its second", checks });
}

// ── 11. The bills tail's daily look-back ────────────────────────────────────
{
  const checks: Check[] = [];
  for (const [what, iso, stamp, want] of [
    ["today, before any switch", "2026-11-27T12:00:00Z", null, false],
    ["the last instant before the switch", "2027-01-02T23:59:59Z", null, false],
    ["the window's first tick, never stamped", "2027-01-03T06:00:00Z", null, true],
    ["the same UTC day, stamped at 06:05Z", "2027-01-03T18:00:00Z", "2027-01-03T06:05:00.000Z", false],
    ["the next UTC day", "2027-01-04T00:00:00Z", "2027-01-03T06:05:00.000Z", true],
    ["the window's last instant, stamped the day before", "2027-01-23T23:59:59.999Z", "2027-01-22T06:00:00.000Z", true],
    ["the window closed, stamped the day before", "2027-01-24T00:00:00Z", "2027-01-23T06:00:00.000Z", false],
  ] as const) {
    checks.push({ what: `look-back due: ${what} (${iso})`, want, got: billsTailLookBackDue(at(iso), stamp), old: oldLookBackDue(at(iso), stamp) });
  }
  cases.push({ name: "11. the bills tail's look-back runs once a UTC day inside the 21 days, never outside them", checks });
}

// ── 12. The amendments tail ─────────────────────────────────────────────────
{
  const T = { congress: 119, session: 2 };
  const checks: Check[] = [];
  for (const [iso, want] of [
    ["2026-11-27T12:00:00Z", null],
    ["2027-01-02T23:59:59Z", null],
    ["2027-01-03T00:00:00Z", T],
    ["2027-01-09T23:59:59.999Z", T],
    ["2027-01-10T00:00:00Z", null],
  ] as const) {
    checks.push({ what: `the amendments tail at ${iso}`, want, got: amendmentsTail(at(iso)), old: oldAmendmentsTail(at(iso)) });
  }
  cases.push({ name: "12. the amendments sync keeps the previous Congress's tail for seven days", checks });
}

// ── The old code HO 843 replaced, from 8ffd316 ──────────────────────────────
// app/api/revalidate/route.ts:21-59: the route's own set, 14 tags, no `members`.
const OLD_REVALIDATE_TAGS: ReadonlySet<string> = new Set([
  "bills", "reports", "races", "race-ratings", "news-breaking", "race-news", "member-news",
  "member-trades", "member-fundraising", "lda", "votes", "meetings", "general-ballot", "palestine",
]);
// No flush: nothing posted a tag after `sync:members` wrote.
const oldFlushTagRemote = async (_tag: string, _opts: FlushRemoteOptions) => {};
// scripts/sync-members.ts:458-465, the end of the write phase. The file held no
// flushTagRemote, and no flush of any kind, anywhere.
const OLD_SYNC_MEMBERS_END = [
  "  const rosterList = [...rosterIds];",
  "  const placeholders = rosterList.map(() => \"?\").join(\", \");",
  "  const leftover = await db.execute({",
  "    sql: `UPDATE members SET is_current = 0",
  "            WHERE bioguide_id NOT IN (${placeholders})`,",
  "    args: rosterList,",
  "  });",
  "  const leftoverInactivated = Number(leftover.rowsAffected ?? 0);",
].join("\n");

// ── 13. The members flush ───────────────────────────────────────────────────
{
  const checks: Check[] = [];
  checks.push({ what: "/api/revalidate's set holds `members`", want: true, got: REVALIDATE_TAGS.has("members"), old: OLD_REVALIDATE_TAGS.has("members") });
  checks.push({
    what: `every tag the old set held is still held (${OLD_REVALIDATE_TAGS.size})`,
    want: true,
    got: [...OLD_REVALIDATE_TAGS].every((t) => REVALIDATE_TAGS.has(t)),
    old: [...OLD_REVALIDATE_TAGS].every((t) => OLD_REVALIDATE_TAGS.has(t)),
  });
  // Each flush runs on a stub fetch that records what it was asked to send, and answers 200.
  type Flush = (tag: string, opts: FlushRemoteOptions) => Promise<unknown>;
  const requestsOf = async (flush: Flush, env: Record<string, string | undefined>, tag = "members") => {
    const sent: Array<{ method: string; url: string; authorization: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ method: init?.method ?? "GET", url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ ok: true, tag: "members" }), { status: 200 });
    }) as typeof fetch;
    await flush(tag, { env, fetchImpl, log: () => {} });
    return sent.length === 0 ? null : sent;
  };
  const STUB_ENV = { REVALIDATE_URL: "https://stub.invalid/api/revalidate", CRON_SECRET: "stub-secret" };
  checks.push({
    what: "flushTagRemote(\"members\") on the stub env sends one request",
    want: [{ method: "POST", url: "https://stub.invalid/api/revalidate?tag=members", authorization: "Bearer stub-secret" }],
    got: await requestsOf(flushTagRemote, STUB_ENV),
    old: await requestsOf(oldFlushTagRemote, STUB_ENV),
  });
  checks.push({ what: "on an empty env it sends none", want: null, got: await requestsOf(flushTagRemote, {}), old: await requestsOf(oldFlushTagRemote, {}) });
  // Read as text: the UPDATE and the call both present, the call after the UPDATE.
  const flushAfterUpdate = (text: string) => {
    const update = text.indexOf("UPDATE members SET is_current = 0");
    const call = text.indexOf("flushTagRemote(\"members\"");
    return update >= 0 && call > update;
  };
  checks.push({
    what: "scripts/sync-members.ts calls flushTagRemote(\"members\") after its leftover UPDATE",
    want: true,
    got: flushAfterUpdate(readFileSync("scripts/sync-members.ts", "utf8")),
    old: flushAfterUpdate(OLD_SYNC_MEMBERS_END),
  });
  // HO 844: a tag that needs escaping, and an env holding only one of the two values.
  checks.push({
    what: "flushTagRemote(\"a b&c\") on the stub env sends one request, the tag escaped",
    want: [{ method: "POST", url: "https://stub.invalid/api/revalidate?tag=a%20b%26c", authorization: "Bearer stub-secret" }],
    got: await requestsOf(flushTagRemote, STUB_ENV, "a b&c"),
    old: await requestsOf(oldFlushTagRemote, STUB_ENV, "a b&c"),
  });
  const URL_ONLY = { REVALIDATE_URL: STUB_ENV.REVALIDATE_URL };
  const SECRET_ONLY = { CRON_SECRET: STUB_ENV.CRON_SECRET };
  checks.push({ what: "an env holding REVALIDATE_URL alone sends none", want: null, got: await requestsOf(flushTagRemote, URL_ONLY), old: await requestsOf(oldFlushTagRemote, URL_ONLY) });
  checks.push({ what: "an env holding CRON_SECRET alone sends none", want: null, got: await requestsOf(flushTagRemote, SECRET_ONLY), old: await requestsOf(oldFlushTagRemote, SECRET_ONLY) });
  cases.push({ name: "13. the members sync flushes `members` after it writes, and /api/revalidate accepts it", checks });
}

// ── The old code HO 844 replaced, from 56eae70 ──────────────────────────────
// lib/queries.ts: the 29 cached readers whose SQL read the `members` table
// without carrying the tag (HO 843 STEP 0 claim 10; HO 844 STEP 0 claim 4), in
// source order. Case 14's control takes `members` back out of these arrays.
const OLD_UNTAGGED_MEMBERS_READERS = [
  "getNewBillsThisWeek", "getRaceResult", "getGeneralBallots", "getRaceResults", "getIncumbentOnBallot",
  "getIncumbentQualifiers", "getMostCompetitiveRaces", "getRacesIndex", "getBattlefieldSeats", "getSeatOutlook",
  "getBillAmendments", "getBillAmendmentVotes", "getAmendmentsSummary", "getAmendments", "getSenateAmendmentMotions",
  "getMemberFundraising", "getMemberIdeology", "getPolarizationBand", "getIdeologyStrip", "getParticipationStrip",
  "absenceWatchCached", "getNewsMemberRailCountsCached", "getFeedBills", "getStaleBills", "getCommitteeRoster",
  "getStageChanges", "getChamberParticipationContext", "getCommitteeMembers", "getBillCosponsors",
];
// scripts/: the seven that read process.env.REVALIDATE_URL and posted the
// route themselves, each catch printing the error (HO 844 STEP 0 claim 6).
const OLD_HAND_FLUSH_SCRIPTS = [
  "scripts/backfill-clusters.ts", "scripts/backfill-report-counts.ts", "scripts/classify-ceremonial.ts",
  "scripts/reconcile-cosponsor-count-677.ts", "scripts/sync-fec.ts", "scripts/sync-pac-ie.ts", "scripts/sync-race-ratings.ts",
];

// Source reading for cases 14 and 15: the TypeScript parser alone (no type
// check, no import of the code read). Paths are repo-relative with forward
// slashes; `overrides` stands a text in for a file's.
const relPath = (p: string) => path.relative(".", p).replace(/\\/g, "/");
function walkSource(dir: string, keep: (rel: string) => boolean, acc: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e !== "node_modules" && !e.startsWith(".")) walkSource(p, keep, acc);
    } else if (keep(relPath(p))) acc.push(relPath(p));
  }
  return acc;
}
const scriptKindOf = (file: string) =>
  file.endsWith(".tsx") ? ts.ScriptKind.TSX : /\.(mjs|js|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
const parseText = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file));
// An unstable_cache call's name: the variable it initializes, else the named
// function that returns it.
function cacheReaderName(call: ts.CallExpression): string {
  let p: ts.Node | undefined = call.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  while (p && !(ts.isFunctionDeclaration(p) && p.name)) p = p.parent;
  return p && ts.isFunctionDeclaration(p) && p.name ? p.name.text : "(anonymous)";
}
const isCacheCall = (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "unstable_cache";
function tagsArrayOf(call: ts.CallExpression): ts.ArrayLiteralExpression | null {
  const opts = call.arguments[2];
  if (!opts || !ts.isObjectLiteralExpression(opts)) return null;
  for (const pr of opts.properties) {
    if (ts.isPropertyAssignment(pr) && ts.isIdentifier(pr.name) && pr.name.text === "tags" && ts.isArrayLiteralExpression(pr.initializer)) return pr.initializer;
  }
  return null;
}

// Case 14's instrument, HO 843's claim-10 reader (843-artifacts/step0-readers-843.mjs)
// ported: a reader reads `members` when the SQL test matches the string and
// template text it reaches (SQL comments dropped, JS comments never read):
// through its own callback, every same-file function or constant it names, and
// imported repo functions two hops deep.
const SQL_MEMBERS = /\b(FROM|JOIN)\s+members\b/i;
type CacheReader = { file: string; name: string; tags: string[]; readsMembers: boolean };
function cacheReaders(files: string[], overrides: Map<string, string> = new Map()): CacheReader[] {
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string) => {
    let sf = parsed.get(file);
    if (!sf) {
      sf = parseText(file, overrides.get(file) ?? readFileSync(file, "utf8"));
      parsed.set(file, sf);
    }
    return sf;
  };
  const literalText = (node: ts.Node) => {
    const out: string[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
      else if (ts.isTemplateExpression(n)) {
        out.push(n.head.text);
        for (const s of n.templateSpans) out.push(s.literal.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out.join("\n").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
  };
  const namedIds = (node: ts.Node) => {
    const out = new Set<string>();
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        const isPropName = (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n);
        if (!isPropName) out.add(n.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out;
  };
  type Decls = { decls: Map<string, ts.Node>; imports: Map<string, { file: string; orig: string }> };
  const declsCache = new Map<string, Decls>();
  const declsOf = (file: string): Decls => {
    const hit = declsCache.get(file);
    if (hit) return hit;
    const decls = new Map<string, ts.Node>();
    const imports = new Map<string, { file: string; orig: string }>();
    for (const st of parse(file).statements) {
      if (ts.isFunctionDeclaration(st) && st.name) decls.set(st.name.text, st);
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) decls.set(d.name.text, d.initializer);
      } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings)) {
        const spec = st.moduleSpecifier.text;
        const base = spec.startsWith("@/") ? spec.slice(2) : spec.startsWith(".") ? path.posix.join(path.posix.dirname(file), spec) : null;
        if (!base) continue;
        const target = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((p) => overrides.has(p) || existsSync(p));
        if (!target) continue;
        for (const el of st.importClause.namedBindings.elements) imports.set(el.name.text, { file: target, orig: (el.propertyName ?? el.name).text });
      }
    }
    const r = { decls, imports };
    declsCache.set(file, r);
    return r;
  };
  const reaches = (file: string, node: ts.Node, seen: Set<string>, hops: number): boolean => {
    if (SQL_MEMBERS.test(literalText(node))) return true;
    const { decls, imports } = declsOf(file);
    for (const id of namedIds(node)) {
      const key = `${file}#${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const local = decls.get(id);
      if (local) {
        if (reaches(file, local, seen, hops)) return true;
        continue;
      }
      const imp = imports.get(id);
      if (imp && hops > 0) {
        const target = declsOf(imp.file).decls.get(imp.orig);
        if (target && reaches(imp.file, target, seen, hops - 1)) return true;
      }
    }
    return false;
  };
  const out: CacheReader[] = [];
  for (const file of files) {
    const sf = parse(file);
    const visit = (n: ts.Node) => {
      if (isCacheCall(n)) {
        const name = cacheReaderName(n);
        const arr = tagsArrayOf(n);
        const tags = arr ? arr.elements.map((e) => (ts.isStringLiteral(e) ? e.text : `<${e.getText(sf)}>`)) : [];
        const fn = n.arguments[0];
        out.push({ file, name, tags, readsMembers: fn ? reaches(file, fn, new Set([`${file}#${name}`]), 2) : false });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}
// The control's copy: the text with "members" taken out of the named readers' tags arrays.
function withoutMembersTag(file: string, text: string, names: Set<string>): string {
  const sf = parseText(file, text);
  const cuts: Array<[number, number]> = [];
  const visit = (n: ts.Node) => {
    const arr = isCacheCall(n) && names.has(cacheReaderName(n)) ? tagsArrayOf(n) : null;
    if (arr) {
      const els = arr.elements;
      const i = els.findIndex((e) => ts.isStringLiteral(e) && e.text === "members");
      const [at, prev, next] = [els[i], els[i - 1], els[i + 1]];
      if (at && prev) cuts.push([prev.getEnd(), at.getEnd()]);
      else if (at) cuts.push([at.getStart(sf), next ? next.getStart(sf) : at.getEnd()]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  let out = text;
  for (const [a, b] of cuts.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + out.slice(b);
  return out;
}

// ── 14. Every reader of the members table carries `members` ─────────────────
{
  const checks: Check[] = [];
  const isSource = (rel: string) => /\.(ts|tsx)$/.test(rel) && !rel.endsWith(".d.ts");
  const files = [...walkSource("app", isSource), ...walkSource("lib", isSource)];
  const cacheFiles = (overrides: Map<string, string>) => files.filter((f) => (overrides.get(f) ?? readFileSync(f, "utf8")).includes("unstable_cache"));
  const untagged = (rs: CacheReader[]) => rs.filter((r) => r.readsMembers && !r.tags.includes("members")).map((r) => r.name).sort();
  const here = cacheReaders(cacheFiles(new Map()));
  const copy = new Map([["lib/queries.ts", withoutMembersTag("lib/queries.ts", readFileSync("lib/queries.ts", "utf8"), new Set(OLD_UNTAGGED_MEMBERS_READERS))]]);
  const copyUntagged = untagged(cacheReaders(cacheFiles(copy), copy));
  const readingMembers = here.filter((r) => r.readsMembers).length;
  checks.push({
    what: `every cached reader in app/ and lib/ whose SQL reads the members table carries \`members\` (${here.length} readers, ${readingMembers} read the table)`,
    want: [],
    got: untagged(here),
    old: copyUntagged,
  });
  checks.push({
    what: `the copy with \`members\` taken out of the ${OLD_UNTAGGED_MEMBERS_READERS.length} readers' arrays names exactly those ${OLD_UNTAGGED_MEMBERS_READERS.length}`,
    want: [...OLD_UNTAGGED_MEMBERS_READERS].sort(),
    got: copyUntagged,
    old: copyUntagged,
  });
  // The instrument's own controls, one input each.
  const plant = (body: string) => {
    const f = "lib/__plant-844.ts";
    const rs = cacheReaders([f], new Map([[f, body]]));
    const only = rs.length === 1 ? rs[0] : undefined;
    return only ? only.readsMembers : `found ${rs.length} readers`;
  };
  const viaHelper = plant("function helper(db) { return db.execute(`SELECT x FROM member_ideology mi JOIN members m ON m.bioguide_id = mi.bioguide_id`); }\nexport const r = unstable_cache(async () => helper(getDb()), ['a'], { revalidate: 60, tags: ['plant'] });");
  const sqlComment = plant("export const r = unstable_cache(async () => getDb().execute(`SELECT * FROM member_ideology /* FROM members */`), ['b'], { revalidate: 60, tags: ['plant'] });");
  const jsComment = plant("export const r = unstable_cache(async () => { /* SELECT * FROM members */ return 1; }, ['c'], { revalidate: 60, tags: ['plant'] });");
  checks.push({ what: "a planted reader that JOINs members through a same-file helper reads it", want: true, got: viaHelper, old: viaHelper });
  checks.push({ what: "a planted reader of member_ideology, FROM members inside an SQL comment, doesn't", want: false, got: sqlComment, old: sqlComment });
  checks.push({ what: "a planted reader with FROM members in a JS comment only doesn't", want: false, got: jsComment, old: jsComment });
  cases.push({ name: "14. every cached reader that reads the members table carries the members tag", checks });
}

// ── 15. No script posts /api/revalidate by hand ─────────────────────────────
{
  const checks: Check[] = [];
  const inScope = (rel: string) => rel.startsWith("scripts/") && !rel.startsWith("scripts/diagnostic/") && /\.(ts|mts|mjs|js|cjs)$/.test(rel);
  // Casts, parentheses and `!` don't change what an expression reads.
  const unwrap = (e: ts.Expression): ts.Expression => {
    let x = e;
    while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isTypeAssertionExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
    return x;
  };
  const isProcessEnv = (e: ts.Expression) => {
    const x = unwrap(e);
    return ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "process" && x.name.text === "env";
  };
  // An env read is REVALIDATE_URL taken from process.env or a name bound to it in the file (`const env = process.env`,
  // `import { env } from "node:process"`), by dot, by a string key or by destructuring. A computed key
  // (`process.env[name]`, classify-ceremonial's scrub) isn't one. A route fetch is a call of `fetch` or `<x>.fetch`
  // whose URL argument names api/revalidate in its own text or in the initializer of the same-file const it names.
  const scan = (file: string, text: string) => {
    const sf = parseText(file, text);
    const r = { readsEnv: false, fetchesRoute: false, callsHelper: false, importsHelper: false };
    const envNames = new Set<string>();
    const inits = new Map<string, ts.Expression>();
    const bind = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        inits.set(n.name.text, n.initializer);
        if (isProcessEnv(n.initializer)) envNames.add(n.name.text);
      }
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^(node:)?process$/.test(n.moduleSpecifier.text)) {
        const nb = n.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) if ((el.propertyName ?? el.name).text === "env") envNames.add(el.name.text);
      }
      ts.forEachChild(n, bind);
    };
    bind(sf);
    const isEnv = (e: ts.Expression) => {
      const x = unwrap(e);
      return isProcessEnv(x) || (ts.isIdentifier(x) && envNames.has(x.text));
    };
    const namesRoute = (e: ts.Expression) => {
      if (e.getText(sf).includes("api/revalidate")) return true;
      const x = unwrap(e);
      const init = ts.isIdentifier(x) ? inits.get(x.text) : undefined;
      return !!init && init.getText(sf).includes("api/revalidate");
    };
    const visit = (n: ts.Node) => {
      if (ts.isPropertyAccessExpression(n) && isEnv(n.expression) && n.name.text === "REVALIDATE_URL") r.readsEnv = true;
      if (ts.isElementAccessExpression(n) && isEnv(n.expression) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "REVALIDATE_URL") r.readsEnv = true;
      if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && isEnv(n.initializer)) {
        for (const el of n.name.elements) {
          const key = el.propertyName ?? el.name;
          if (ts.isIdentifier(key) && key.text === "REVALIDATE_URL") r.readsEnv = true;
        }
      }
      if (ts.isCallExpression(n)) {
        const callee = unwrap(n.expression);
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
        const url = n.arguments[0];
        if (name === "fetch" && url && namesRoute(url)) r.fetchesRoute = true;
        if (name === "flushTagRemote") r.callsHelper = true;
      }
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /(^|\/)lib\/cache\/flush-remote$/.test(n.moduleSpecifier.text)) {
        const nb = n.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb) && nb.elements.some((el) => (el.propertyName ?? el.name).text === "flushTagRemote")) r.importsHelper = true;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return r;
  };
  const scanned = walkSource("scripts", inScope).map((f) => ({ file: f, ...scan(f, readFileSync(f, "utf8")) }));
  const envReaders = scanned.filter((s) => s.readsEnv).map((s) => s.file);
  const sevenOnHelper = OLD_HAND_FLUSH_SCRIPTS.every((f) => scanned.some((s) => s.file === f && s.callsHelper && s.importsHelper));
  checks.push({
    what: `scripts outside scripts/diagnostic/ that read process.env.REVALIDATE_URL (of ${scanned.length} scanned: ${envReaders.join(", ") || "none"})`,
    want: 0,
    got: envReaders.length,
    old: OLD_HAND_FLUSH_SCRIPTS.length,
  });
  checks.push({ what: "each of the seven calls flushTagRemote, imported from lib/cache/flush-remote", want: true, got: sevenOnHelper, old: false });
  const callersWithoutImport = scanned.filter((s) => s.callsHelper && !s.importsHelper).map((s) => s.file);
  checks.push({ what: "every script that calls flushTagRemote imports it", want: [], got: callersWithoutImport, old: [] });
  const literalPosts = scanned.filter((s) => s.fetchesRoute).map((s) => s.file);
  checks.push({ what: "no script fetches a URL naming api/revalidate", want: [], got: literalPosts, old: [] });
  // The scanner's own controls, one input shape each.
  const p = (body: string) => scan("scripts/__plant-844.ts", body);
  const dot = p("const u = process.env.REVALIDATE_URL;").readsEnv;
  const bracket = p("const u = process.env[\"REVALIDATE_URL\"];").readsEnv;
  const destructured = p("const { REVALIDATE_URL: u } = process.env;").readsEnv;
  const commentOnly = p("// process.env.REVALIDATE_URL\nconst s = \"process.env.REVALIDATE_URL\";").readsEnv;
  const routeLiteral = p("await fetch(`${base}/api/revalidate?tag=x`, { method: \"POST\" });").fetchesRoute;
  const alias = p("const env = process.env;\nconst u = env.REVALIDATE_URL;").readsEnv;
  const cast = p("const u = (process.env as Record<string, string>).REVALIDATE_URL;").readsEnv;
  const imported = p("import { env } from \"node:process\";\nconst u = env.REVALIDATE_URL;").readsEnv;
  const computed = p("for (const name of [\"REVALIDATE_URL\"] as const) { const v = process.env[name]; }").readsEnv;
  const otherObject = p("const stub = { REVALIDATE_URL: \"https://stub.invalid\" };\nconst u = stub.REVALIDATE_URL;").readsEnv;
  const constUrl = p("const URL_ = \"https://x.invalid/api/revalidate?tag=races\";\nawait fetch(URL_, { method: \"POST\" });").fetchesRoute;
  const globalFetch = p("await globalThis.fetch(`${base}/api/revalidate?tag=x`, { method: \"POST\" });").fetchesRoute;
  const scope = [inScope("scripts/sync-x.ts"), inScope("scripts/diagnostic/x.ts"), inScope("scripts/x.mjs")];
  checks.push({ what: "the scanner reads process.env.REVALIDATE_URL", want: true, got: dot, old: dot });
  checks.push({ what: "the scanner reads process.env[\"REVALIDATE_URL\"]", want: true, got: bracket, old: bracket });
  checks.push({ what: "the scanner reads a destructured REVALIDATE_URL", want: true, got: destructured, old: destructured });
  checks.push({ what: "the scanner reads it through `const env = process.env`", want: true, got: alias, old: alias });
  checks.push({ what: "the scanner reads it through a cast of process.env", want: true, got: cast, old: cast });
  checks.push({ what: "the scanner reads it through `env` imported from node:process", want: true, got: imported, old: imported });
  checks.push({ what: "the scanner leaves a computed key alone (classify-ceremonial's scrub)", want: false, got: computed, old: computed });
  checks.push({ what: "the scanner leaves another object's REVALIDATE_URL alone (case 13's stub env)", want: false, got: otherObject, old: otherObject });
  checks.push({ what: "the scanner skips the name in a comment and a string", want: false, got: commentOnly, old: commentOnly });
  checks.push({ what: "the scanner reads a fetch of a URL naming api/revalidate", want: true, got: routeLiteral, old: routeLiteral });
  checks.push({ what: "the scanner reads a fetch of a const holding that URL (HO 773's flush shape)", want: true, got: constUrl, old: constUrl });
  checks.push({ what: "the scanner reads globalThis.fetch", want: true, got: globalFetch, old: globalFetch });
  checks.push({ what: "the scope takes scripts/, leaves scripts/diagnostic/, and reads .mjs", want: [true, false, true], got: scope, old: scope });
  cases.push({ name: "15. no script posts /api/revalidate by hand: every flush goes through flushTagRemote", checks });
}

// ── The old code HO 845 replaced, from 4c56c68 ──────────────────────────────
// lib/amendments-sync.ts:165-181 (nominations' :113-129 the same): one attempt
// under a 15 s abort, a 429 re-requested after 2, 4 and 6 s, any other non-2xx
// thrown. Copied with its fetch, its abort and its 429 waits as arguments (and
// its 429 log line dropped), so case 16 runs it at the case's first cap.
async function oldFetchJson<T>(url: string, fetchImpl: typeof fetch, capMs: number, throttleMs: readonly number[], attempt = 0): Promise<T> {
  const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(capMs) });
  const wait = throttleMs[attempt];
  if (res.status === 429 && attempt < 3 && wait !== undefined) {
    await new Promise((r) => setTimeout(r, wait));
    return oldFetchJson<T>(url, fetchImpl, capMs, throttleMs, attempt + 1);
  }
  if (!res.ok) {
    const body = await res.text();
    throw fetchError(url, res.status, body);
  }
  return (await res.json()) as T;
}
// Case 17's controls: the four shapes at 4c56c68, each its own input. The
// statements are copied from lib/amendments-sync.ts:331-413,
// lib/nominations-sync.ts:262-322 and the two routes' parts (:115-122, :71-75),
// inside the function each sat in.
const OLD_AMENDMENTS_LIST = `export async function syncAmendments() {
  const walk = async (listCongress: number, from: string, acc: WalkCounts, stopOnDetailError = false): Promise<void> => {
    let page: ListResponse;
    try {
      page = await fetchJson<ListResponse>(listUrl(listCongress, from, offset, apiKey));
    } catch (e) {
      await flush();
      throw e;
    }
  };
}`;
const OLD_NOMINATIONS_LIST = `export async function syncNominations() {
  const walk = async (listCongress: number, from: string, acc: WalkCounts): Promise<void> => {
    let page: ListResponse;
    try {
      page = await fetchJson<ListResponse>(listUrl(listCongress, from, offset, apiKey));
    } catch (e) {
      if ((e as Error).message.includes("429")) throttled429++;
      await flush();
      throw e;
    }
  };
}`;
const OLD_AMENDMENTS_DETAIL = `export async function syncAmendments() {
  const walk = async (listCongress: number, from: string, acc: WalkCounts, stopOnDetailError = false): Promise<void> => {
    let detail: AmendmentDetail | undefined;
    try {
      detail = (await fetchJson<{ amendment?: AmendmentDetail }>(detailUrl(it.congress, it.type, it.number, apiKey)))
        .amendment;
    } catch (e) {
      acc.detailErrors++;
    }
  };
}`;
const OLD_AMENDMENTS_ORDER = `export async function syncAmendments() {
  const walk = async (listCongress: number, from: string, acc: WalkCounts, stopOnDetailError = false): Promise<void> => {};
  const cur = fresh();
  await walk(congress, frontier, cur);
  const t = amendmentsTail(now);
  if (t) {
    try {
      await walk(t.congress, tailFrontier, acc, true);
    } catch (e) {}
  }
}`;
const OLD_NOMINATIONS_ORDER = `export async function syncNominations() {
  const walk = async (listCongress: number, from: string, acc: WalkCounts): Promise<void> => {};
  const cur: WalkCounts = { upserted: 0, listPages: 0, deadlineHit: false, apiTotal: -1 };
  await walk(congress, frontier, cur);
  const t = previousCongressTail(now, 7);
  if (t) {
    try {
      await walk(t.congress, tailFrontier, acc);
    } catch (e) {}
  }
}`;
const OLD_AMENDMENTS_PARTS = `async function handle() {
  const parts: string[] = [];
  if (r.detailErrors > 0) parts.push(\`amendments detail errors: \${r.detailErrors}\`);
  if (r.deadlineHit) parts.push(\`deadline hit (resumes from DB frontier next run)\`);
  if (senateMat && senateMat.unmatchedQuestions > 0)
    parts.push(\`senate amendment-vote unmatched questions: \${senateMat.unmatchedQuestions}\`);
  if (senateErr) parts.push(senateErr);
  if (walk && walk.fetchErrors > 0) parts.push(\`amendment-vote walk fetch errors: \${walk.fetchErrors}\`);
  if (walkErr) parts.push(walkErr);
}`;
const OLD_NOMINATIONS_PARTS = `async function handle() {
  const parts: string[] = [];
  if (r.deadlineHit) parts.push(\`deadline hit (resumes from DB frontier next run)\`);
  if (r.dispositionResidual > 0) parts.push(\`disposition residual: \${r.dispositionResidual}\`);
  if (h.deadlineHit) parts.push(\`hydrate deadline hit (remaining \${h.remaining})\`);
  if (h.unresolved > 0) parts.push(\`hydrate unresolved: \${h.unresolved}\`);
}`;

// ── 16. A Congress.gov read rides out a slow or failing answer ──────────────
// Real timers at small caps. The stub fetch plays one step per request (the
// last repeats): a status answers at once, and a stall waits on the request's
// own signal and rejects with its reason, so its abort is a real TimeoutError.
// AbortSignal.timeout's timer is unref'd, so a stall holds a ref'd one until the
// abort, as a real request's socket would; without it Node exits mid-await.
{
  const checks: Check[] = [];
  const SMALL = { capsMs: [250, 500, 500], backoffMs: [50, 100], minAttemptMs: 100, throttleMs: [20, 40, 60] } as const;
  const SLACK_MS = 120;
  const STUB_KEY = "stub-key-845";
  const STUB_URL = `https://stub.invalid/v3/amendment/119?offset=0&format=json&api_key=${STUB_KEY}`;
  type Step = "stall" | number;
  const scripted = (steps: readonly Step[]) => {
    const t0 = Date.now();
    const reqs: Array<{ at: number; end: number | null }> = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const step = steps[Math.min(reqs.length, steps.length - 1)] ?? "stall";
      const rec = { at: Date.now() - t0, end: null as number | null };
      reqs.push(rec);
      const signal = init?.signal;
      if (step === "stall") {
        return await new Promise<Response>((_resolve, reject) => {
          const hold = setInterval(() => {}, 1_000);
          const fail = () => {
            clearInterval(hold);
            rec.end = Date.now() - t0;
            reject(signal?.reason);
          };
          if (!signal) return; // every request here carries one
          if (signal.aborted) fail();
          else signal.addEventListener("abort", fail, { once: true });
        });
      }
      rec.end = Date.now() - t0;
      const body = step === 200 ? JSON.stringify({ amendments: [], pagination: { count: 0 } }) : "stub";
      return new Response(body, { status: step });
    }) as typeof fetch;
    return { fetchImpl, reqs, t0 };
  };
  // A throw reads as its HTTP status (fetchError's `-> NNN`), its attempt count (`failed after N`) or its name.
  const threwAs = (e: unknown) => {
    const m = (e as Error).message ?? "";
    const status = /-> (\d{3})/.exec(m);
    const after = /failed after (\d+) attempts?/.exec(m);
    return status ? `HTTP ${status[1]}` : after ? `failed after ${after[1]}` : (e as Error).name;
  };
  type Summary = { result: "data" | "threw"; attempts?: number; threw?: string; requests: number };
  const lines: string[] = [];
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const [warn, log] = [console.warn, console.log];
    console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    console.log = console.warn;
    try {
      return await fn();
    } finally {
      [console.warn, console.log] = [warn, log];
    }
  };
  const runNew = (steps: readonly Step[], deadlineMs?: number) =>
    quiet(async () => {
      const s = scripted(steps);
      try {
        const r = await fetchCongressJson(STUB_URL, { label: "case 16", ...SMALL, fetchImpl: s.fetchImpl, deadlineMs: deadlineMs === undefined ? undefined : s.t0 + deadlineMs });
        return { sum: { result: "data", attempts: r.attempts, requests: s.reqs.length } as Summary, err: null as unknown, s };
      } catch (e) {
        return { sum: { result: "threw", threw: threwAs(e), requests: s.reqs.length } as Summary, err: e, s };
      }
    });
  const runOld = (steps: readonly Step[]) =>
    quiet(async () => {
      const s = scripted(steps);
      try {
        await oldFetchJson(STUB_URL, s.fetchImpl, SMALL.capsMs[0], SMALL.throttleMs);
        return { sum: { result: "data", attempts: 1, requests: s.reqs.length } as Summary, err: null as unknown, s };
      } catch (e) {
        return { sum: { result: "threw", threw: threwAs(e), requests: s.reqs.length } as Summary, err: e, s };
      }
    });
  for (const [what, steps, want] of [
    ["1. a stall past the first cap, then a 200, answers on attempt 2", ["stall", 200], { result: "data", attempts: 2, requests: 2 }],
    ["2. a 503, then a 200, answers on attempt 2", [503, 200], { result: "data", attempts: 2, requests: 2 }],
    ["3. a 502, a 520 and a 200 answer on attempt 3", [502, 520, 200], { result: "data", attempts: 3, requests: 3 }],
    ["4. a 404 throws after one request", [404], { result: "threw", threw: "HTTP 404", requests: 1 }],
    ["5. a 429, a 429 and a 200 answer inside one attempt", [429, 429, 200], { result: "data", attempts: 1, requests: 3 }],
  ] as const) {
    checks.push({ what, want, got: (await runNew(steps)).sum, old: (await runOld(steps)).sum });
  }
  // 6. Every attempt stalls: the message names three TimeoutError outcomes and neither the URL nor the key.
  const allFail = (r: Awaited<ReturnType<typeof runNew>>) => {
    const m = r.err ? (r.err as Error).message : "";
    return { ...r.sum, timeouts: (m.match(/TimeoutError after/g) ?? []).length, urlFree: !m.includes("stub.invalid") && !m.includes(STUB_KEY) };
  };
  const stallNew = await runNew(["stall"]);
  checks.push({
    what: "6. a stall on every attempt throws after three requests, naming three TimeoutError outcomes and no URL or key",
    want: { result: "threw", threw: "failed after 3", requests: 3, timeouts: 3, urlFree: true },
    got: allFail(stallNew),
    old: allFail(await runOld(["stall"])),
  });
  // 7. A deadline 600 ms on: attempt 1 times out at 250, attempt 2 starts at ~300 with ~300 left (its planned
  // cap 500), and a third would need 100 of backoff and 100 of time after it.
  const DEADLINE = 600;
  const clamp = (r: Awaited<ReturnType<typeof runNew>>) => {
    const second = r.s.reqs[1];
    const last = r.s.reqs[r.s.reqs.length - 1];
    // Clamped, it ends at the deadline; at its planned 500 it would end near 800.
    const secondClamped = !!second && second.end !== null && Math.abs(second.end - DEADLINE) <= SLACK_MS;
    return { requests: r.s.reqs.length, secondClamped, insideDeadline: !!last && last.end !== null && last.end <= DEADLINE + SLACK_MS };
  };
  const clampNew = await runNew(["stall"], DEADLINE);
  checks.push({
    what: `7. a deadline ${DEADLINE} ms on clamps attempt 2's cap to the time left and starts no third (slack ${SLACK_MS} ms)`,
    want: { requests: 2, secondClamped: true, insideDeadline: true },
    got: clamp(clampNew),
    old: clamp(await runOld(["stall"])),
  });
  // 8. The constants, and the attempts each budget fits when every attempt runs to its cap. The budgets are read
  // from the routes' SYNC_BUDGET_MS.
  const budgetOf = (route: string) => {
    const m = /const SYNC_BUDGET_MS = ([\d_]+);/.exec(readFileSync(route, "utf8"));
    return m && m[1] ? Number(m[1].replace(/_/g, "")) : Number.NaN;
  };
  const worstCase = (budgetMs: number | undefined) => {
    const caps: number[] = [];
    let now = 0;
    for (let i = 0; ; i++) {
      const cap = congressAttemptCap(i, now, { deadlineMs: budgetMs });
      if (cap === null) break;
      now += (i > 0 ? (CONGRESS_BACKOFF_MS[i - 1] ?? 0) : 0) + cap;
      caps.push(cap);
    }
    return caps;
  };
  checks.push({
    what: "8. the constants: each attempt's cap, the backoffs and the least time a retry needs",
    want: { caps: [15000, 30000, 30000], backoff: [2000, 5000], minAttempt: 5000 },
    got: { caps: CONGRESS_CAPS_MS, backoff: CONGRESS_BACKOFF_MS, minAttempt: CONGRESS_MIN_ATTEMPT_MS },
    old: { caps: [15000], backoff: [], minAttempt: null },
  });
  const nominationsBudget = budgetOf("app/api/cron/nominations/route.ts");
  const amendmentsBudget = budgetOf("app/api/cron/amendments/route.ts");
  checks.push({
    what: `8. the attempts' caps when every one stalls: nominations' ${nominationsBudget} ms budget, amendments' ${amendmentsBudget} ms, and no deadline (the CLI)`,
    want: { nominations: [15000, 28000], amendments: [15000, 30000, 30000], none: [15000, 30000, 30000] },
    got: { nominations: worstCase(nominationsBudget), amendments: worstCase(amendmentsBudget), none: worstCase(undefined) },
    old: { nominations: [15000], amendments: [15000], none: [15000] },
  });
  const leaky = lines.filter((l) => l.includes("stub.invalid") || l.includes(STUB_KEY));
  checks.push({ what: `no log line names the URL or the key (${lines.length} lines)`, want: [], got: leaky, old: leaky });
  cases.push({ name: "16. a Congress.gov read rides out a slow or failing answer inside the deadline", checks });
}

// ── 17. Both walks read through fetchCongressJson, and both tails list first ─
{
  const checks: Check[] = [];
  const calleeName = (c: ts.CallExpression) => {
    const x = c.expression;
    return ts.isIdentifier(x) ? x.text : ts.isPropertyAccessExpression(x) ? x.name.text : x.getText();
  };
  const callsIn = (node: ts.Node) => {
    const out: ts.CallExpression[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) out.push(n);
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out;
  };
  // The sync function, and the `walk` arrow inside it.
  const syncParts = (file: string, text: string, fn: string) => {
    const sf = parseText(file, text);
    const decl = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === fn);
    let walk: ts.ArrowFunction | undefined;
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "walk" && n.initializer && ts.isArrowFunction(n.initializer)) walk = n.initializer;
      ts.forEachChild(n, visit);
    };
    if (decl) visit(decl);
    return { decl, walk };
  };
  const firstArgCalls = (c: ts.CallExpression, name: string) => {
    const a = c.arguments[0];
    return !!a && ts.isCallExpression(a) && ts.isIdentifier(a.expression) && a.expression.text === name;
  };
  // 1. Every list request in the walk calls fetchCongressJson.
  const listFindings = (file: string, text: string, fn: string) => {
    const { walk } = syncParts(file, text, fn);
    if (!walk) return [`${fn}: no walk`];
    const lists = callsIn(walk).filter((c) => firstArgCalls(c, "listUrl"));
    if (!lists.length) return [`${fn}: the walk makes no list request`];
    return lists.filter((c) => calleeName(c) !== "fetchCongressJson").map((c) => `${fn}: the walk's list request calls ${calleeName(c)}`);
  };
  // 2. Under stopOnDetailError the detail request calls fetchCongressJson; outside it, fetchJson.
  const branchOf = (call: ts.Node, stop: ts.Node): "tail" | "current" | "both" => {
    for (let n: ts.Node = call; n.parent && n !== stop; n = n.parent) {
      const p = n.parent;
      if (ts.isIfStatement(p) && ts.isIdentifier(p.expression) && p.expression.text === "stopOnDetailError") return p.thenStatement === n ? "tail" : p.elseStatement === n ? "current" : "both";
      if (ts.isConditionalExpression(p) && ts.isIdentifier(p.condition) && p.condition.text === "stopOnDetailError") return p.whenTrue === n ? "tail" : p.whenFalse === n ? "current" : "both";
    }
    return "both";
  };
  const detailFindings = (file: string, text: string) => {
    const { walk } = syncParts(file, text, "syncAmendments");
    if (!walk) return ["syncAmendments: no walk"];
    const details = callsIn(walk).filter((c) => firstArgCalls(c, "detailUrl")).map((c) => ({ name: calleeName(c), branch: branchOf(c, walk) }));
    const out: string[] = [];
    const tail = details.filter((d) => d.branch !== "current");
    const current = details.filter((d) => d.branch !== "tail");
    if (!tail.length || tail.some((d) => d.name !== "fetchCongressJson")) out.push(`the tail's detail request calls ${tail.map((d) => d.name).join(", ") || "nothing"}`);
    if (!current.length || current.some((d) => d.name !== "fetchJson")) out.push(`the current Congress's detail request calls ${current.map((d) => d.name).join(", ") || "nothing"}`);
    return out;
  };
  // 3. The tail's walk(t.congress, …) comes before walk(congress, frontier, cur), both outside the walk itself.
  const orderFindings = (file: string, text: string, fn: string) => {
    const { decl, walk } = syncParts(file, text, fn);
    if (!decl || !walk) return [`${fn}: no function or no walk`];
    const calls = callsIn(decl).filter((c) => calleeName(c) === "walk" && !(c.pos >= walk.pos && c.end <= walk.end));
    const tail = calls.find((c) => c.arguments[0]?.getText() === "t.congress");
    const cur = calls.find((c) => c.arguments[0]?.getText() === "congress");
    if (!tail || !cur) return [`${fn}: ${tail ? "" : "no tail walk "}${cur ? "" : "no current walk"}`.trim()];
    return tail.pos < cur.pos ? [] : [`${fn}: the tail's walk comes after the current one`];
  };
  // 4. The route's chronicErr parts name the retries and the tail's error.
  const partsFindings = (file: string, text: string) => {
    const sf = parseText(file, text);
    const pushes = callsIn(sf).filter((c) => ts.isPropertyAccessExpression(c.expression) && c.expression.name.text === "push" && c.expression.expression.getText() === "parts");
    const names = (n: ts.Node, test: (p: ts.PropertyAccessExpression) => boolean) => {
      let hit = false;
      const visit = (x: ts.Node) => {
        if (ts.isPropertyAccessExpression(x) && test(x)) hit = true;
        ts.forEachChild(x, visit);
      };
      visit(n);
      return hit;
    };
    const retries = pushes.some((c) => c.getText().includes("Congress.gov retries") && names(c, (p) => p.name.text === "retries"));
    const tailError = pushes.some((c) => names(c, (p) => p.name.text === "error" && ts.isPropertyAccessExpression(p.expression) && p.expression.name.text === "tail"));
    return [...(retries ? [] : ["no part names the retries"]), ...(tailError ? [] : ["no part names the tail's error"])];
  };
  const AM = "lib/amendments-sync.ts";
  const NOM = "lib/nominations-sync.ts";
  const AM_ROUTE = "app/api/cron/amendments/route.ts";
  const NOM_ROUTE = "app/api/cron/nominations/route.ts";
  const read = (f: string) => readFileSync(f, "utf8");
  checks.push({ what: "1. the amendments walk's list request calls fetchCongressJson", want: [], got: listFindings(AM, read(AM), "syncAmendments"), old: listFindings(AM, OLD_AMENDMENTS_LIST, "syncAmendments") });
  checks.push({ what: "1. the nominations walk's list request calls fetchCongressJson", want: [], got: listFindings(NOM, read(NOM), "syncNominations"), old: listFindings(NOM, OLD_NOMINATIONS_LIST, "syncNominations") });
  checks.push({ what: "2. the amendments tail's detail request (stopOnDetailError) calls fetchCongressJson, the current Congress's fetchJson", want: [], got: detailFindings(AM, read(AM)), old: detailFindings(AM, OLD_AMENDMENTS_DETAIL) });
  checks.push({ what: "3. syncAmendments walks the tail before the current Congress", want: [], got: orderFindings(AM, read(AM), "syncAmendments"), old: orderFindings(AM, OLD_AMENDMENTS_ORDER, "syncAmendments") });
  checks.push({ what: "3. syncNominations walks the tail before the current Congress", want: [], got: orderFindings(NOM, read(NOM), "syncNominations"), old: orderFindings(NOM, OLD_NOMINATIONS_ORDER, "syncNominations") });
  checks.push({ what: "4. the amendments route's chronicErr names the retries and the tail's error", want: [], got: partsFindings(AM_ROUTE, read(AM_ROUTE)), old: partsFindings(AM_ROUTE, OLD_AMENDMENTS_PARTS) });
  checks.push({ what: "4. the nominations route's chronicErr names the retries and the tail's error", want: [], got: partsFindings(NOM_ROUTE, read(NOM_ROUTE)), old: partsFindings(NOM_ROUTE, OLD_NOMINATIONS_PARTS) });
  // The plants are the case's control: each one is flagged, or the case is red.
  const plants = checks.length;
  const flagged = checks.filter((k) => Array.isArray(k.old) && k.old.length > 0).length;
  checks.push({ what: `the parser flags each of the ${plants} plants in 4c56c68's shape`, want: plants, got: flagged, old: flagged });
  cases.push({ name: "17. both walks read Congress.gov through fetchCongressJson, and both tails list first", checks });
}

// ── Report ──────────────────────────────────────────────────────────────────
let red = 0;
const eq = (a: unknown, b: unknown) => show(a) === show(b);
for (const c of cases) {
  const failing = c.checks.filter((k) => !eq(k.got, k.want));
  const oldFailing = c.checks.filter((k) => !eq(k.old, k.want));
  const holds = failing.length === 0;
  const controlFires = oldFailing.length > 0;
  if (!holds || !controlFires) red++;
  console.log(`${holds && controlFires ? "ok  " : "RED "} ${c.name}`);
  for (const k of c.checks) {
    const mark = eq(k.got, k.want) ? "ok " : "RED";
    const oldMark = eq(k.old, k.want) ? "old reads it too" : `old reads ${show(k.old)}`;
    console.log(`       ${mark} ${k.what}: ${show(k.got)}${eq(k.got, k.want) ? "" : ` (want ${show(k.want)})`} · ${oldMark}`);
  }
  console.log(`       control: the old code fails ${oldFailing.length} of ${c.checks.length}${controlFires ? "" : " — RED, the case can't tell the old code from the new"}`);
}
console.log(red ? `${red} of ${cases.length} red` : `OK, ${cases.length} cases, every control firing`);
process.exit(red ? 1 : 0);
