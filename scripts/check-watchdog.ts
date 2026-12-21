// HO 846 — the cron watchdog (lib/watchdog.ts, lib/github-issues.ts, its entry
// and the failuresToAlert field in lib/cron-health.ts, vercel.json's cron and
// .github/workflows/watchdog-alive.yml). No network, no store and no secret: the
// SQL runs against an in-memory SQLite built from scripts/migrate.ts's own
// cron_runs DDL (as check:rollover's case 5 does), the GitHub client against a
// stub fetch, and the credentials are fake values set in this process. The seven
// cases (docs/handoffs/846-cron-watchdog.md § 2; case 5,
// docs/handoffs/848-watchdog-hardening.md § 2; case 6,
// docs/handoffs/849-watchdog-alert.md § 2; case 7 and case 5's last five
// checks, docs/handoffs/850-watchdog-digest.md § 2):
//   1. the conditions: a daily route's lone error reads failing and a sub-daily
//      route's doesn't until its second in a row; orphaned counts as error; a
//      success or timeout between two errors breaks the run; two timeouts in a
//      row read timing out on any route, from the older, and one doesn't; a
//      newest running row is skipped; a stale entry reads stale from its
//      freshAt, one that never ran alive from never, and on a failing or a
//      timing-out route reads that kind only; a failing run and a timeout run
//      longer than a page keep their first row as the start (the failing one
//      with a started_at tie across the page boundary); the watchdog's own path
//      is never read;
//   2. the reconcile: one issue per active condition and none on a second run;
//      a not-planned close at or after the start mutes, one before it, a
//      completed close or another kind's close doesn't; a cleared condition gets
//      a comment naming the row that cleared it (not a later lone failure) and a
//      completed close, as does a route off the list; an open stale issue on a
//      failing route holds back no failing issue and closes; a pull request, a
//      body without the marker on its first line, a self-test issue and a
//      stranger's marker issues (author_association NONE or CONTRIBUTOR; the
//      repo is public) are left alone and mute nothing; 12 planned writes (8
//      opens, 2 closes) run 10, opens first, and defer the last close, its 2
//      writes (§ 2's "2 deferred" read as writes: no mix with a close defers 2
//      actions at 12 writes);
//   3. what reaches GitHub: the marker round-trips, and one planted in an error
//      cell, below the first line or with a backtick in its route reads nothing;
//      fake CRON_SECRET and WATCHDOG_GITHUB_TOKEN values come out redacted; @, a
//      backtick, a pipe and a newline sit inert in one code span cut at 200
//      characters; an open's body holds the marker, the sentence, the table in
//      MT and the whole closing line and nothing from payload, and a 6-row
//      incident's table holds 5; the client sends a timeout signal and its four
//      headers, retries a 502 once, throws a second 502, two stalls, two network
//      failures and a 422 without a header, body or token, sends a 201 whose
//      body isn't JSON once, and calls https://api.github.com on production
//      whatever WATCHDOG_GITHUB_API says;
//   4. the registry: CRON_ROUTES and vercel.json name the same 19 paths on the
//      same schedules; a route firing once a day or less carries
//      failuresToAlert: 1 and one firing more often carries none; nothing else
//      runs at minute 25; the dead-man reads the host the e2e specs default to
//      (a missing workflow file is a flagged problem); redactSecrets names
//      WATCHDOG_GITHUB_TOKEN;
//   5. the hardening (HO 848): a normal run yields to a `running` watchdog row
//      with a lower id and to a `success` one started 30 s before, and not to
//      one started 3 minutes before, one with a higher id, a general-ballot
//      row or its own twin (a retried INSERT's, the review's finding), and a
//      yielded run makes no GitHub call; the self-test, on a stub and a fake
//      clock, answers ok on a listing that shows its issue on the 5th poll
//      (listedAfterMs 12 s from an open 4 s in, a completed close), ends a
//      listing that never shows it 40 s after the open with a comment, a
//      not-planned close and a failure at `list`, ends at 45 s after its start
//      when the open lands 10 s in, keeps polling past a list that throws and
//      names it when the poll ends, and keeps to the 3 s slots after a slow
//      list; the dead-man's judge passes a healthy entry whose last run is
//      `success` and fails `timeout`, `error`, `running`, a missing entry, an
//      unhealthy one, a body that isn't JSON and a two-line health error, each
//      on one line; no line of closeComment's output opens on a word and a
//      colon; and (HO 850) computeCronHealth, on the in-memory store, reads an
//      `error` watchdog row under a newer yielded `success` as `last run
//      error` and a chain of yields over a 4-hour-old `success` as stale,
//      skipYields sits on the watchdog's entry alone, a self-test issue 11
//      minutes old closes as not planned with its comment while one 2 minutes
//      old and a stranger's stay, and the stranded close comes last under the
//      cap and runs through watchdogTick (the review's);
//   6. the alert (HO 849), scripts/watchdog-alert.mjs and its workflow: decide
//      answers § 1.A's sentence for each of CRON_ROUTES' 19 paths in each of
//      the four kinds by OWNER, MEMBER and COLLABORATOR, and skips each of
//      the same 76 events by NONE, CONTRIBUTOR, FIRST_TIME_CONTRIBUTOR,
//      FIRST_TIMER, MANNEQUIN and a missing association, with the marker on
//      the second line, as edited, labeled or reopened, and carrying
//      pull_request, and one event with a backtick in the route, an unknown
//      kind or an empty body; an event with no issue, a bad owner or repo, or
//      an issue number of 0 or 1.5 fails; its marker reading equals
//      parseMarker's and its trust reading watchdogIssues' on every input
//      (each association on all 76 markers); each comment holds one `@`, at
//      index 0 with the owner and
//      a comma, and the route in one code span (the self-test's sentence names
//      no route, so it holds none), and `@someone`, a backtick and `#12`
//      planted in the title and body reach none; postComment, on a stub fetch,
//      sends one POST with the four headers, a timeout signal and { body },
//      two on a 502 then a 201 (the retry on the shortened delay), and throws
//      two 502s, two stalls (each aborted on the shortened timeout), two
//      network failures and a 422 with the path and the status or error name
//      and no token, header or body, and on real timers its defaults abort a
//      stall at 8 s and retry 2 s later; importing the script runs no main(),
//      and run as the entry point on a stub on 127.0.0.1 a stranger's event
//      skips with the stub silent, a watchdog event posts once and prints its
//      mention, two 502s exit 1 on the FAIL line with the POSTs 2 s apart, and
//      a missing token or event file exits 1 with the stub silent; the
//      workflow, read with js-yaml, runs on `issues` `[opened]` alone, holds
//      `contents: read` and `issues: write` alone, runs its one job for the
//      three associations with no permissions of its own, runs checkout and
//      then the script with GITHUB_TOKEN from github.token and nothing else,
//      and holds no `${{` in a `run:`;
//   7. the digest (HO 850), lib/watchdog-digest.ts, scripts/watchdog-digest.mjs
//      and its workflow: the window and the due rule on a fixed clock (a first
//      digest, 15:25 UTC due and 14:25 and 16:25 not, a 15:25 run missed and
//      picked up at 16:25 over a window to 16:20, a `through` 9 days back cut
//      to 7); the standing issue (a stranger's marker, a pull request and a
//      marker on the second line pass it by, the lower of two is edited and
//      the other closed, the not-planned mute, a new issue after a completed
//      close, a reopened one); each counted kind on planted rows with its
//      edges (a failing row an open incident holds listed once, a slot whose
//      row started 46 s in, the slot at `to` answered past it, slots before a
//      route's first row, a warning on 7 of 14 earlier rows standing and one
//      on 6 not, a slow route at exactly twice and half, a hair under each, on
//      4 earlier rows and on its second day), the body against its golden
//      copy, every sentence of § 1.F, the fake values redacted, `@someone` and
//      a backtick inert, a pipe unescaped, the 21st bullet folded, the
//      marker's `items`; the run on a recording client (the digest's write
//      last, no digest read on a run that isn't due or yields, a PATCH that
//      answers 502 twice throwing its path and status after the reconcile's
//      writes, ?dry=1 writing nothing); the warnings' round trip through the
//      wrapper's join and the digest's split, no route file joining a
//      chronicErr on `; ` or a pipe, each softTimeoutMs equal to its route
//      file's; the script and its workflow in case 6's shape; and the review's
//      additions: the window open at `from` and closed at `to` for slots, a
//      row 4:59 after its slot in time and one 5:00 after late, a baseline of
//      exactly 5 rows, seconds under 10 with one decimal, an `orphaned` row as
//      a failure, a route's warnings in its newest rows' order with their newest
//      text, `2 routes had`, a stranger's closed digest issue muting nothing, a
//      muted incident reaching the digest through the run, and a label that
//      doesn't land warning `digest label unavailable` into the run's chronicErr.
//
// THE CONTROLS. A case passes only if every check holds on the tree AND every
// mutant the handoff names reads red on at least one check, each mutant its own
// run on fresh inputs. A mutant is the tree's exports composed with the one
// change it names (a rules object, a store client that rewrites or drops a
// query, a filtered or rewritten issue list, a swapped argument, a client whose
// errors carry the header). Where the change has to live inside a function
// (the error cell without redaction or without its code span, the marker read
// from any line), the check carries a mirror of the tree's function with one
// flag per mutant, and the mirror with no flag must equal the tree's function
// on every input this case uses: that's the control that the mirror is the
// tree's code, and the mirror writes § 1.C's 200 and the marker's route
// characters out rather than importing them. Each instrument that reads a zero
// is shown reading non-zero once (the query rewrite changed the SQL, the page-2
// query ran, the logged store saw queries). The client's two defaults are
// measured on real timers (about 10 s). Case 4's four plants must each be
// flagged. HO 846's review planted 23 breakages in copies of the lib files
// (review-846/cw-mut.mjs); this check reads red on all 23. Case 5's mutants
// are a store client that rewrites the yield's query (running rows only, no id
// compare, a 10 s window, and the review's own: no twin exclusion), a run that
// lists GitHub before the yield, the self-test's options set to today's 3
// polls 1 s apart or with no 45 s cap, a client that drops the not-planned
// close, today's healthy-only rule composed on judge, and today's `Cleared:`
// opener composed on closeComment. Its controls: each rewrite changed the
// yield's query, a run that doesn't yield made GitHub calls on the recording
// client, the fake clock's self-test listed, importing the dead-man ran no
// main() while running it as the entry point did, and the copy mutant changed
// a line. Case 6's mutants compose the script's exports with one change each:
// a decide handed every association as OWNER, one that hands a self-test's
// event OWNER alone (the review's: a trust check that depends on the kind),
// one handed the first marker line found anywhere moved to the top, and one
// handed every action as `opened`; a
// comment with the issue's title appended (alertBody takes no title, so the
// title joins after it); a client whose first 2xx comes back as a 503, so its
// own retry posts again, and one whose error carries the Authorization header;
// and four workflow texts, with `types: [opened, labeled]`, with a `run:`
// echoing `${{ github.event.issue.title }}`, with the job's `if` removed, and
// (the review's) with `permissions: write-all` on the job.
// Its controls: the script's three mirrors read as lib/watchdog.ts's source
// does and its decide read every input as parseMarker and watchdogIssues, the
// stub on 127.0.0.1 logged the watchdog event's POST, the entry-point runs
// printed where the import printed nothing, each composition changed an input
// or an answer, and each workflow mutant changed the text. The entry-point
// runs write their event files in a directory of their own under .cache/
// (gitignored, mkdtemp's `check-watchdog-849-` prefix) and remove it.
// HO 850. Case 5 gains two mutants: a store client that drops the yield clause
// from the health reads, and a plan that ages every self-test issue past 10
// minutes; its controls add that each changed a query or an issue. Case 7's
// mutants: a digest due on every run; a window fixed at 24 hours; a marker
// trusted from any author; the mute ignored; every warning counted, the
// half-limit test dropped and the day-before test dropped, each DIGEST_RULES
// with one number changed (case 1's rules object); slots matched against rows
// up to `to` alone; the span without redactSecrets, the tree's composition
// with the credentials unset, since redactSecrets reads them at call time; the
// digest ahead of the reconcile; a warning's inner `; ` left in, a chronicText
// mirror with one flag; a script that answers every edit, one that answers
// `items=0`, and the workflow without its `startsWith`. Its controls: the
// mirrors equal, the recording client's log holding the edit, the stub logging
// the edit's POST, each composition changing an input, each rules mutant
// changing one number, and the route-file and soft-timeout readers flagging
// their plants. Its entry-point runs use mkdtemp's `check-watchdog-850-` prefix.
// HO 852. Case 4 gains two checks over the 19 routes: each route file's
// maxDuration export equals its vercel.json `functions` entry (the watchdog's
// route has none), and each soft timeout sits under its maxDuration, with a
// plant for each that fires its rule alone. Case 7's second-day plant moves
// from committee-meetings, whose soft timeout went to 290 s, to primaries.
// Case 7 gains the two rules: a second day at 0.8 of its limit counts as
// `still takes`, a hair under stays folded and a third day at 0.8 counts;
// warningCount's five readings; a count of 10 at 5 times the two weeks'
// largest jumps, once, above the fold, counted by `items` and the marker,
// while 9, 49 against 10 and a name with no count in its two weeks stay
// folded; and the kinds fixture gains a counted second day (sync-votes) and a
// jumped warning (race-challengers). Its mutants: the share test dropped, the
// floor of 10 dropped and the factor dropped (each DIGEST_RULES with one
// number changed), the count read after the colon alone, the count read as
// the text's first number, a jumped warning left in the fold too, and
// `jumped` left out of `items` (the tree's composition rewritten, each
// counting its rewrite for the controls).
//
//   npm run check:watchdog
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createClient, type Client } from "@libsql/client";
import { load as loadYaml } from "js-yaml";
import ts from "typescript";
import { CRON_ROUTES, computeCronHealth, type CronHealth, type CronRoute } from "../lib/cron-health";
import { WARNING_SEPARATOR as CRON_LOG_SEPARATOR, chronicText } from "../lib/cron-log";
import {
  createGitHubClient,
  type GitHubClient,
} from "../lib/github-issues";
import { redactSecrets } from "../lib/redact";
import {
  WATCHDOG_PATH,
  WATCHDOG_YIELD_MS,
  WRITE_CAP,
  applyCap,
  closeComment,
  cronFiresPerDay,
  decide,
  errorCell,
  evaluateFleet,
  evaluateRoute,
  executePlan,
  formatMT,
  isStale,
  marker,
  openBody,
  parseMarker,
  planReconcile,
  readFleet,
  runSelftest,
  watchdogDry,
  watchdogIssues,
  watchdogRun,
  watchdogTick,
  type Action,
  type CloseAction,
  type CloseContext,
  type Condition,
  type FleetSources,
  type HealthEntry,
  type IssueListing,
  type IssueReader,
  type IssueWriter,
  type MarkerKind,
  type Plan,
  type RunRow,
  type SelftestOpts,
  type SelftestResult,
  type WatchdogIssue,
  type WatchdogKind,
  type WatchdogPayload,
  type YieldPayload,
} from "../lib/watchdog";
import {
  DEFAULT_SOFT_TIMEOUT_MS as DIGEST_DEFAULT_SOFT_TIMEOUT_MS,
  DIGEST_END,
  DIGEST_MARKER_LINE,
  DIGEST_RULES,
  WARNING_SEPARATOR as DIGEST_WARNING_SEPARATOR,
  composeDigest,
  digestMarker,
  digestTick,
  digestWindow,
  incidentsOf,
  parseDigestMarker,
  readDigestRows,
  seconds,
  standingIssue,
  warningCount,
  warningName,
  warningsOf,
  type DigestIncident,
  type DigestRules,
} from "../lib/watchdog-digest";
import { judge } from "./watchdog-alive.mjs";

// The dead-man's import ran no main(): main() sets process.exitCode on any
// argv this process has (no base URL here), so a set code means it ran.
const exitCodeAfterImport = process.exitCode;
// And as the entry point it does run main(), from the repo root as
// watchdog-alive.yml runs it: no URL, so it fails before any request.
const entryRun = spawnSync(process.execPath, ["scripts/watchdog-alive.mjs"], { encoding: "utf8" });

// Fake credentials, each at least redactSecrets' 8 characters. No real value is
// read or set anywhere in this check.
const FAKE_CRON_SECRET = "fake-cron-secret-846-check";
const FAKE_TOKEN = "fake-watchdog-token-846-check";
process.env.CRON_SECRET = FAKE_CRON_SECRET;
process.env.WATCHDOG_GITHUB_TOKEN = FAKE_TOKEN;

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-06T07:00:20.000Z"); // Dec 6, 12:00 AM MT
const iso = (ms: number) => new Date(ms).toISOString();

type Check = { what: string; ok: boolean; note?: string };
type Control = { what: string; fired: boolean };
type CaseResult = { name: string; here: Check[]; mutants: { name: string; red: string[] }[]; controls: Control[] };
const results: CaseResult[] = [];

const route = (path: string): CronRoute => {
  const r = CRON_ROUTES.find((x) => x.path === path);
  if (!r) throw new Error(`${path} isn't on CRON_ROUTES`);
  return r;
};
const AMENDMENTS = route("/api/cron/amendments"); // daily
const COMMITTEES = route("/api/cron/committees"); // every 6h
const NOMINATIONS = route("/api/cron/nominations"); // daily

// ── The fixture store ───────────────────────────────────────────────────────
const migrate = readFileSync("scripts/migrate.ts", "utf8");
function ddl(re: RegExp, what: string): string {
  const m = re.exec(migrate);
  if (!m) throw new Error(`scripts/migrate.ts holds no ${what}`);
  return m[1]!;
}
const CRON_RUNS_DDL = ddl(/`(CREATE TABLE IF NOT EXISTS cron_runs \([\s\S]*?\))`/, "cron_runs table");
const CRON_RUNS_INDEX = ddl(/`(CREATE INDEX IF NOT EXISTS idx_cron_runs_route_started ON cron_runs\(route, started_at DESC\))`/, "route index");
// HO 850: computeCronHealth reads markets' entry from market_ticks, so the store holds the table (empty).
const MARKET_TICKS_DDL = ddl(/`(CREATE TABLE IF NOT EXISTS market_ticks \([\s\S]*?\))`/, "market_ticks table");

type Seed = { route: string; status: string; at: number; err?: string; payload?: string };
const PAYLOAD_SENTINEL = "PAYLOAD-SENTINEL-846";
// One in-memory store for the whole check, as check:rollover keeps one: each
// scenario empties it and restarts its ids, then seeds its own rows. A client
// per scenario (about 150 a run) crashed Node 25 here 1 run in 11 to 20 (exit
// 139, at a different scenario each time), and so did a repro that opened 150
// and left them to the garbage collector (1 of 10, churn-repro-846.mts).
let shared: Client | null = null;
async function store(rows: Seed[]): Promise<Client> {
  if (!shared) {
    shared = createClient({ url: ":memory:" });
    await shared.execute(CRON_RUNS_DDL);
    await shared.execute(CRON_RUNS_INDEX);
    await shared.execute(MARKET_TICKS_DDL);
  }
  const db = shared;
  await db.execute("DELETE FROM cron_runs");
  await db.execute("DELETE FROM sqlite_sequence WHERE name = 'cron_runs'");
  for (const r of rows) {
    const running = r.status === "running";
    await db.execute({
      sql: `INSERT INTO cron_runs (route, started_at, ended_at, elapsed_ms, status, payload, error_message) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [r.route, iso(r.at), running ? null : iso(r.at + 12_345), running ? null : 12_345, r.status, r.payload ?? JSON.stringify({ sentinel: PAYLOAD_SENTINEL }), r.err ?? null],
    });
  }
  return db;
}
// Rows on one route, oldest first, `step` apart, the last at T0.
const series = (path: string, statuses: string[], step = 6 * HOUR, err = "planted failure"): Seed[] =>
  statuses.map((status, i) => ({ route: path, status, at: T0 - (statuses.length - 1 - i) * step, err: status === "success" ? undefined : err }));

type Store = Pick<Client, "execute">;
type Stmt = { sql: string; args: (string | number)[] };
// A store client that sees every statement first (to log, rewrite or drop it).
function through(db: Client, onStmt: (s: Stmt) => Stmt | "empty"): Store {
  return {
    execute: async (stmt: unknown) => {
      const s = onStmt(stmt as Stmt);
      if (s === "empty") return { rows: [], columns: [], columnTypes: [], rowsAffected: 0, lastInsertRowid: undefined, toJSON: () => ({}) };
      return db.execute(s);
    },
  } as unknown as Store;
}

const fresh = (r: CronRoute): HealthEntry => ({ path: r.path, ageMs: 10 * MIN, maxStaleMs: r.maxStaleMs, freshAt: iso(T0 - 10 * MIN), note: undefined });
const stale = (r: CronRoute): HealthEntry => ({
  path: r.path,
  ageMs: r.maxStaleMs + HOUR,
  maxStaleMs: r.maxStaleMs,
  freshAt: iso(T0 - r.maxStaleMs - HOUR),
  note: `no success/timeout in ${((r.maxStaleMs + HOUR) / HOUR).toFixed(1)}h (> ${(r.maxStaleMs / HOUR).toFixed(1)}h)`,
});
const entriesFor = (over: HealthEntry[] = []) => {
  const m = new Map(CRON_ROUTES.map((r) => [r.path, fresh(r)]));
  for (const e of over) m.set(e.path, e);
  return m;
};

// ── 1. The conditions ───────────────────────────────────────────────────────
type C1 = {
  read(db: Store, pageSize: number): Promise<Map<string, RunRow[]>>;
  evaluate(rows: Map<string, RunRow[]>, entries: Map<string, HealthEntry>): Condition[];
};
const here1: C1 = {
  read: (db, pageSize) => readFleet(db, CRON_ROUTES, WATCHDOG_PATH, pageSize),
  evaluate: (rows, entries) => evaluateFleet(CRON_ROUTES, rows, entries),
};

const c1Seen = { runningFilterRewritten: 0, pageTwoQueries: 0, pageTwoDropped: 0 };
const isPageTwo = (s: Stmt) => /started_at <= \?/.test(s.sql);
const mutants1: { name: string; impl: C1 }[] = [
  {
    name: "every route at 1 and timeouts at 1",
    impl: { read: here1.read, evaluate: (rows, entries) => evaluateFleet(CRON_ROUTES, rows, entries, WATCHDOG_PATH, { defaultFailuresToAlert: 1, timeoutsToAlert: 1 }) },
  },
  {
    name: "count running rows",
    impl: {
      read: (db, pageSize) =>
        readFleet(
          through(db as Client, (s) => {
            const sql = s.sql.replace(/AND status <> 'running'/g, "");
            if (sql !== s.sql) c1Seen.runningFilterRewritten++;
            return { ...s, sql };
          }),
          CRON_ROUTES,
          WATCHDOG_PATH,
          pageSize,
        ),
      evaluate: here1.evaluate,
    },
  },
  {
    name: "read stale beside failing",
    impl: {
      read: here1.read,
      evaluate: (rows, entries) => {
        const out = evaluateFleet(CRON_ROUTES, rows, entries);
        for (const r of CRON_ROUTES) {
          const e = entries.get(r.path);
          if (r.path === WATCHDOG_PATH || !e || !isStale(e) || out.some((c) => c.route === r.path && c.kind === "stale")) continue;
          out.push({ route: r.path, kind: "stale", since: e.freshAt, rows: [], threshold: 0, note: e.note });
        }
        return out;
      },
    },
  },
  {
    name: "take the start from the first page",
    impl: {
      read: (db, pageSize) =>
        readFleet(through(db as Client, (s) => (isPageTwo(s) ? (c1Seen.pageTwoDropped++, "empty") : s)), CRON_ROUTES, WATCHDOG_PATH, pageSize),
      evaluate: here1.evaluate,
    },
  },
  {
    name: "read the own path",
    impl: {
      read: (db, pageSize) => readFleet(db, CRON_ROUTES, "/not-the-watchdog", pageSize),
      evaluate: (rows, entries) => evaluateFleet(CRON_ROUTES, rows, entries, "/not-the-watchdog"),
    },
  },
];

async function case1(v: C1, isHere: boolean): Promise<Check[]> {
  const checks: Check[] = [];
  const only = async (seeds: Seed[], entries = entriesFor(), pageSize = 25) => {
    const db = await store(seeds);
    let queries = 0;
    const counted = through(db, (s) => {
      queries++;
      if (isHere && isPageTwo(s)) c1Seen.pageTwoQueries++;
      return s;
    });
    const rows = await v.read(counted, pageSize);
    return { conds: v.evaluate(rows, entries), queries, rows };
  };
  const one = (conds: Condition[], path: string) => conds.filter((c) => c.route === path);

  {
    const { conds } = await only(series(AMENDMENTS.path, ["success", "error"], 24 * HOUR));
    const c = one(conds, AMENDMENTS.path);
    checks.push({ what: "a daily route's lone error reads failing", ok: c.length === 1 && c[0]!.kind === "failing" && c[0]!.rows.length === 1 });
  }
  {
    const { conds } = await only(series(COMMITTEES.path, ["success", "error"]));
    checks.push({ what: "a sub-daily route's lone error doesn't", ok: one(conds, COMMITTEES.path).length === 0 });
  }
  {
    const seeds = series(COMMITTEES.path, ["success", "error", "error"]);
    const { conds } = await only(seeds);
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "its second error in a row does, from the older one", ok: c.length === 1 && c[0]!.kind === "failing" && c[0]!.since === iso(seeds[1]!.at) });
  }
  {
    const { conds } = await only(series(COMMITTEES.path, ["success", "error", "orphaned"]));
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "orphaned counts as error", ok: c.length === 1 && c[0]!.kind === "failing" && c[0]!.rows.length === 2 });
  }
  {
    const { conds } = await only(series(COMMITTEES.path, ["error", "success", "error"]));
    checks.push({ what: "a success between two errors breaks the run", ok: one(conds, COMMITTEES.path).length === 0 });
  }
  {
    const { conds } = await only(series(COMMITTEES.path, ["error", "timeout", "error"]));
    checks.push({ what: "a timeout between two errors breaks the run", ok: one(conds, COMMITTEES.path).length === 0 });
  }
  {
    const seeds = series(COMMITTEES.path, ["success", "timeout", "timeout"]);
    const { conds } = await only(seeds);
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "two timeouts in a row read timing out on a sub-daily route, from the older one", ok: c.length === 1 && c[0]!.kind === "timing-out" && c[0]!.since === iso(seeds[1]!.at) });
  }
  {
    const seeds = series(AMENDMENTS.path, ["success", "timeout", "timeout"], 24 * HOUR);
    const { conds } = await only(seeds);
    const c = one(conds, AMENDMENTS.path);
    checks.push({ what: "two timeouts in a row read timing out on a daily route, from the older one", ok: c.length === 1 && c[0]!.kind === "timing-out" && c[0]!.since === iso(seeds[1]!.at) });
  }
  {
    const { conds } = await only(series(AMENDMENTS.path, ["success", "timeout"], 24 * HOUR));
    checks.push({ what: "one timeout doesn't, on a daily route", ok: one(conds, AMENDMENTS.path).length === 0 });
  }
  {
    const seeds = series(COMMITTEES.path, ["success", "error", "error", "running"]);
    const { conds } = await only(seeds);
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "a newest running row is skipped", ok: c.length === 1 && c[0]!.kind === "failing" && c[0]!.rows.length === 2 && c[0]!.since === iso(seeds[1]!.at) });
  }
  {
    const { conds } = await only(series(COMMITTEES.path, ["success"]), entriesFor([stale(COMMITTEES)]));
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "a stale entry reads stale, from its freshAt", ok: c.length === 1 && c[0]!.kind === "stale" && c[0]!.since === stale(COMMITTEES).freshAt });
  }
  {
    // A route with no success or timeout row ever: computeCronHealth's ageMs and freshAt are null.
    const never: HealthEntry = { path: COMMITTEES.path, ageMs: null, maxStaleMs: COMMITTEES.maxStaleMs, freshAt: null, note: "no cron_runs row ever" };
    const { conds } = await only([], entriesFor([never]));
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "an entry that never ran alive (ageMs null) reads stale, from never", ok: c.length === 1 && c[0]!.kind === "stale" && c[0]!.since === null });
  }
  {
    const { conds } = await only(series(COMMITTEES.path, ["success", "error", "error"]), entriesFor([stale(COMMITTEES)]));
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "a stale entry on a failing route reads failing only", ok: c.length === 1 && c[0]!.kind === "failing" });
  }
  {
    const { conds } = await only(series(COMMITTEES.path, ["success", "timeout", "timeout"]), entriesFor([stale(COMMITTEES)]));
    const c = one(conds, COMMITTEES.path);
    checks.push({ what: "a stale entry on a timing-out route reads timing out only", ok: c.length === 1 && c[0]!.kind === "timing-out" });
  }
  {
    // 60 errors under a success, 25 to a page; rows 25 and 26 (newest first)
    // share a started_at, so page 2 starts inside the tie.
    const seeds = series(COMMITTEES.path, ["success", ...Array<string>(60).fill("error")], 6 * HOUR);
    const tieAt = seeds.length - 26; // oldest-first index of the 26th newest
    seeds[tieAt]!.at = seeds[tieAt + 1]!.at;
    const { conds } = await only(seeds, entriesFor(), 25);
    const c = one(conds, COMMITTEES.path);
    checks.push({
      what: "a run longer than a page keeps its first row as the start",
      ok: c.length === 1 && c[0]!.kind === "failing" && c[0]!.rows.length === 60 && c[0]!.since === iso(seeds[1]!.at),
      note: c[0] ? `${c[0].rows.length} rows, since ${c[0].since}` : "no condition",
    });
  }
  {
    // The same across pages for a timeout run: 30 timeouts under a success, 25 to a page.
    const seeds = series(COMMITTEES.path, ["success", ...Array<string>(30).fill("timeout")], 6 * HOUR);
    const { conds } = await only(seeds, entriesFor(), 25);
    const c = one(conds, COMMITTEES.path);
    checks.push({
      what: "a timeout run longer than a page keeps its first row as the start",
      ok: c.length === 1 && c[0]!.kind === "timing-out" && c[0]!.rows.length === 30 && c[0]!.since === iso(seeds[1]!.at),
      note: c[0] ? `${c[0].rows.length} rows, since ${c[0].since}` : "no condition",
    });
  }
  {
    const db = await store([...series(WATCHDOG_PATH, ["error", "error", "error"], HOUR), ...series(COMMITTEES.path, ["success"])]);
    const routesAsked: string[] = [];
    const logged = through(db, (s) => (routesAsked.push(String(s.args[0])), s));
    const conds = v.evaluate(await v.read(logged, 25), entriesFor());
    checks.push({
      what: "the watchdog's own path is never read",
      ok: routesAsked.length === CRON_ROUTES.length - 1 && !routesAsked.includes(WATCHDOG_PATH) && one(conds, WATCHDOG_PATH).length === 0,
      note: `${routesAsked.length} reads`,
    });
  }
  return checks;
}

// ── 2. The reconcile ────────────────────────────────────────────────────────
// An in-memory GitHub: the listing the route reads, and every write it makes.
// An issue it opens is the owner's (author_association OWNER), as the token's
// are; a seeded one is the owner's unless the fixture names a stranger.
class FakeGitHub implements IssueWriter {
  issues: (IssueListing & { title: string; labels: string[]; comments: string[]; updated_at: string })[] = [];
  writes: string[] = [];
  labelMade = 0;
  constructor(private clock: () => string) {}
  add(i: Partial<IssueListing> & { number: number; state: string; body: string }) {
    this.issues.push({ title: "seeded", labels: [], comments: [], updated_at: i.closed_at ?? this.clock(), state_reason: null, closed_at: null, author_association: "OWNER", ...i });
  }
  listing(): IssueListing[] {
    const open = this.issues.filter((i) => i.state === "open");
    const closed = this.issues.filter((i) => i.state === "closed").sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, 100);
    return [...open, ...closed];
  }
  async ensureLabel() {
    this.labelMade++;
    return true;
  }
  async openIssue(title: string, body: string, labels: string[]) {
    const number = 100 + this.issues.length;
    this.issues.push({ number, title, body, labels, state: "open", state_reason: null, closed_at: null, comments: [], updated_at: this.clock(), author_association: "OWNER" });
    this.writes.push(`open ${number}`);
    return number;
  }
  async comment(issue: number, body: string) {
    this.issues.find((i) => i.number === issue)!.comments.push(body);
    this.writes.push(`comment ${issue}`);
  }
  async close(issue: number, reason: "completed") {
    const i = this.issues.find((x) => x.number === issue)!;
    Object.assign(i, { state: "closed", state_reason: reason, closed_at: this.clock(), updated_at: this.clock() });
    this.writes.push(`close ${issue} ${reason}`);
  }
}

type C2 = { plan(active: Condition[], issues: WatchdogIssue[], listed: Set<string>): Plan };
const here2: C2 = { plan: (a, i, l) => planReconcile(a, i, l) };
const mutants2: { name: string; impl: C2 }[] = [
  {
    name: "drop the open-issue lookup",
    impl: {
      plan: (a, i, l) => {
        const blind = decide(a, i.filter((x) => x.state !== "open"), l);
        return { ...applyCap(blind.opens, decide(a, i, l).closes), muted: blind.muted };
      },
    },
  },
  { name: "mute on any closed issue", impl: { plan: (a, i, l) => planReconcile(a, i.map((x) => (x.state === "closed" ? { ...x, stateReason: "not_planned", closedAt: "9999-12-31T00:00:00.000Z" } : x)), l) } },
  { name: "ignore mutes", impl: { plan: (a, i, l) => planReconcile(a, i.filter((x) => x.state !== "closed"), l) } },
  {
    name: "leave an unlisted route's issue open",
    impl: {
      plan: (a, i, l) => {
        const d = decide(a, i, l);
        return { ...applyCap(d.opens, d.closes.filter((c) => c.why !== "unlisted")), muted: d.muted };
      },
    },
  },
  { name: "drop the cap", impl: { plan: (a, i, l) => planReconcile(a, i, l, Number.POSITIVE_INFINITY) } },
  {
    name: "close first",
    impl: {
      plan: (a, i, l) => {
        const d = decide(a, i, l);
        return { ...applyCap(d.closes, d.opens), muted: d.muted };
      },
    },
  },
];

const LISTED = new Set(CRON_ROUTES.map((r) => r.path));
async function reconcileWith(v: C2, gh: FakeGitHub, rows: Map<string, RunRow[]>, entries: Map<string, HealthEntry>, at: string) {
  const active = evaluateFleet(CRON_ROUTES, rows, entries);
  const plan = v.plan(active, watchdogIssues(gh.listing()), LISTED);
  const done = await executePlan(plan, gh, { routes: CRON_ROUTES, rowsByPath: rows, entries, active, at });
  return { active, plan, done };
}
const rowsOf = async (seeds: Seed[]) => readFleet(await store(seeds), CRON_ROUTES);
const failingMarker = (path: string) => marker(path, "failing");

const c2Seen = { tickMatches: false };
async function case2(v: C2, isHere: boolean): Promise<Check[]> {
  const checks: Check[] = [];
  const at = iso(T0 + 25 * MIN);
  const failing = series(COMMITTEES.path, ["success", "error", "error"]);
  {
    const gh = new FakeGitHub(() => at);
    const rows = await rowsOf(failing);
    await reconcileWith(v, gh, rows, entriesFor(), at);
    const first = [...gh.writes];
    await reconcileWith(v, gh, rows, entriesFor(), at);
    const opened = gh.issues[0];
    checks.push({
      what: "an active condition opens one issue, and a second run opens none",
      ok: first.length === 1 && first[0] === "open 100" && gh.writes.length === 1 && opened?.title === `watchdog: ${COMMITTEES.path} failing` && parseMarker(opened?.body)?.kind === "failing",
      note: `writes ${gh.writes.join(", ")}`,
    });
  }
  const since = Date.parse(iso(failing[1]!.at));
  const mutedBy = async (reason: string, closedAt: number) => {
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 7, state: "closed", state_reason: reason, closed_at: iso(closedAt), body: `${failingMarker(COMMITTEES.path)}\n\nseeded` });
    const r = await reconcileWith(v, gh, await rowsOf(failing), entriesFor(), at);
    return { writes: gh.writes, muted: r.plan.muted };
  };
  {
    const r = await mutedBy("not_planned", since + HOUR);
    checks.push({ what: "a not-planned close after the start mutes it", ok: r.writes.length === 0 && r.muted.length === 1 && r.muted[0]!.issue === 7 });
  }
  {
    const r = await mutedBy("not_planned", since);
    checks.push({ what: "a not-planned close at the start mutes it", ok: r.writes.length === 0 && r.muted.length === 1 });
  }
  {
    const r = await mutedBy("not_planned", since - HOUR);
    checks.push({ what: "a not-planned close before the start doesn't", ok: r.writes.length === 1 && r.muted.length === 0 });
  }
  {
    const r = await mutedBy("completed", since + HOUR);
    checks.push({ what: "a completed close doesn't", ok: r.writes.length === 1 && r.muted.length === 0 });
  }
  {
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 8, state: "open", body: `${failingMarker(COMMITTEES.path)}\n\nseeded` });
    // Two errors, the success that cleared them (row 3), then a lone error before the tick (row 4).
    const recovered = series(COMMITTEES.path, ["error", "error", "success", "error"], 10 * MIN);
    recovered[2]!.at = T0 - 10 * MIN;
    recovered[3]!.at = T0;
    await reconcileWith(v, gh, await rowsOf(recovered), entriesFor(), at);
    const i = gh.issues[0]!;
    checks.push({
      what: "a cleared condition gets a comment naming the row that cleared it, not a later lone failure, and a completed close",
      ok: gh.writes.join(",") === "comment 8,close 8 completed" && i.state_reason === "completed" && /^Cleared by row 3, `success`, started Dec 5, 11:50 PM MT\./.test(i.comments[0] ?? ""),
      note: i.comments[0],
    });
  }
  {
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 9, state: "open", body: `${failingMarker("/api/sync-race-ratings")}\n\nseeded` });
    await reconcileWith(v, gh, await rowsOf([]), entriesFor(), at);
    const i = gh.issues[0]!;
    checks.push({
      what: "a route off the list gets a comment and a completed close",
      ok: gh.writes.join(",") === "comment 9,close 9 completed" && (i.comments[0] ?? "").includes("left `CRON_ROUTES`"),
    });
  }
  {
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 2, state: "closed", state_reason: "completed", closed_at: iso(T0 - 30 * 24 * HOUR), body: "The prod smoke crawl found …" });
    gh.add({ number: 10, state: "open", body: `${failingMarker(AMENDMENTS.path)}\n\nseeded`, pull_request: { url: "x" } });
    gh.add({ number: 11, state: "open", body: `A note first.\n${failingMarker(NOMINATIONS.path)}` });
    gh.add({ number: 12, state: "open", body: `${marker(WATCHDOG_PATH, "selftest")}\n\nseeded` });
    await reconcileWith(v, gh, await rowsOf([]), entriesFor(), at);
    checks.push({ what: "a pull request, a body without the marker on its first line and a self-test issue are left alone", ok: gh.writes.length === 0, note: gh.writes.join(", ") || "no writes" });
  }
  {
    // Two kinds on one route: an open stale issue doesn't stand in for the failing one, and closes.
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 30, state: "open", body: `${marker(COMMITTEES.path, "stale")}\n\nseeded` });
    await reconcileWith(v, gh, await rowsOf(failing), entriesFor(), at);
    const staleIssue = gh.issues.find((x) => x.number === 30)!;
    checks.push({
      what: "an open stale issue on a failing route doesn't hold back the failing issue, and closes",
      ok: gh.writes.join(",") === "open 101,comment 30,close 30 completed" && (staleIssue.comments[0] ?? "").includes("is failing now, which replaces stale"),
      note: gh.writes.join(", "),
    });
  }
  {
    // A not-planned close of the route's stale issue, after the start, doesn't mute its failing incident.
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 31, state: "closed", state_reason: "not_planned", closed_at: iso(since + HOUR), body: `${marker(COMMITTEES.path, "stale")}\n\nseeded` });
    const r = await reconcileWith(v, gh, await rowsOf(failing), entriesFor(), at);
    checks.push({ what: "a not-planned close of another kind's issue doesn't mute", ok: gh.writes.join(",") === "open 101" && r.plan.muted.length === 0 });
  }
  {
    // CSU-J3/cbt is public: a stranger's marker issues (author_association NONE) hold no path, mute nothing and aren't closed.
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 40, state: "open", author_association: "NONE", body: `${failingMarker(COMMITTEES.path)}\n\nplanted` });
    gh.add({ number: 41, state: "closed", state_reason: "not_planned", closed_at: iso(since + HOUR), author_association: "NONE", body: `${failingMarker(COMMITTEES.path)}\n\nplanted` });
    gh.add({ number: 42, state: "open", author_association: "CONTRIBUTOR", body: `${failingMarker("/api/not-a-route")}\n\nplanted` });
    const r = await reconcileWith(v, gh, await rowsOf(failing), entriesFor(), at);
    checks.push({
      what: "a stranger's marker issues hold back no open, mute nothing and aren't closed",
      ok: gh.writes.join(",") === "open 103" && r.plan.muted.length === 0,
      note: gh.writes.join(", "),
    });
  }
  {
    // 8 routes failing with no issue (8 opens), 2 issues whose condition cleared (2 closes): 12 writes.
    const daily = CRON_ROUTES.filter((r) => r.failuresToAlert === 1);
    const subDaily = CRON_ROUTES.filter((r) => r.failuresToAlert == null && r.path !== WATCHDOG_PATH);
    const seeds = [
      ...daily.slice(0, 6).flatMap((r) => series(r.path, ["success", "error"], 24 * HOUR)),
      ...subDaily.slice(0, 2).flatMap((r) => series(r.path, ["success", "error", "error"])),
    ];
    const gh = new FakeGitHub(() => at);
    gh.add({ number: 20, state: "open", body: `${failingMarker(subDaily[2]!.path)}\n\nseeded` });
    gh.add({ number: 21, state: "open", body: `${failingMarker(subDaily[3]!.path)}\n\nseeded` });
    const rows = await rowsOf(seeds);
    const r = await reconcileWith(v, gh, rows, entriesFor(), at);
    const order = gh.writes.map((w) => w.split(" ")[0]);
    const firstClose = order.indexOf("comment");
    checks.push({
      what: "12 planned writes run 10, opens first, and defer the last close, its 2 writes",
      ok: gh.writes.length === WRITE_CAP && order.slice(0, 8).every((w) => w === "open") && firstClose === 8 && r.plan.deferred.length === 1 && r.plan.deferred[0]!.op === "close",
      note: `writes ${gh.writes.join(", ")}; deferred ${r.plan.deferred.map((a) => `${a.op} ${a.route}`).join(", ")}`,
    });
    if (isHere) {
      // Control: the route's own path (watchdogTick) makes the same writes on the same input.
      const gh2 = new FakeGitHub(() => at);
      gh2.add({ number: 20, state: "open", body: `${failingMarker(subDaily[2]!.path)}\n\nseeded` });
      gh2.add({ number: 21, state: "open", body: `${failingMarker(subDaily[3]!.path)}\n\nseeded` });
      const t = await watchdogTick({ routes: CRON_ROUTES, rowsByPath: rows, entries: entriesFor(), listing: gh2.listing(), writer: gh2, at });
      c2Seen.tickMatches = gh2.writes.join(",") === gh.writes.join(",") && t.chronicErr === "watchdog: 1 action deferred" && t.payload.deferred.length === 1;
    }
  }
  return checks;
}

// ── 3. What reaches GitHub ──────────────────────────────────────────────────
// Mirrors of the tree's errorCell and parseMarker, with one flag per mutant.
type Flags3 = { noRedact?: boolean; noCodeSpan?: boolean; anyLine?: boolean };
function mirrorErrorCell(message: string | null | undefined, f: Flags3): string {
  if (message == null || message.trim() === "") return "-";
  let s = (f.noRedact ? message : redactSecrets(message)).replace(/\s+/g, " ").trim().replace(/`/g, "'");
  const chars = [...s];
  if (chars.length > 200) s = `${chars.slice(0, 199).join("")}…`; // § 1.C's 200, written out
  const inner = s.replace(/\|/g, "\\|");
  return f.noCodeSpan ? inner : `\`${inner}\``;
}
const MARKER_LINE = /^<!-- watchdog route=(\/[A-Za-z0-9/_-]+) kind=([a-z-]+) -->$/;
function mirrorParseMarker(body: string | null | undefined, f: Flags3): { route: string; kind: MarkerKind } | null {
  if (!body) return null;
  const lines = f.anyLine ? body.split(/\r?\n/) : [body.split(/\r?\n/, 1)[0]!];
  for (const line of lines) {
    const m = MARKER_LINE.exec(line.trimEnd());
    if (m && ["failing", "timing-out", "stale", "selftest"].includes(m[2]!)) return { route: m[1]!, kind: m[2] as MarkerKind };
  }
  return null;
}

type StubCall = { url: string; method: string; headers: Record<string, string>; body: string | null; signal: boolean; at: number; abortedAt?: number };
type Answer = number | "throw" | "stall" | "201-not-json";
function stubFetch(answers: Answer[]): { fetchImpl: typeof fetch; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const call: StubCall = { url: String(url), method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : null, signal: init?.signal instanceof AbortSignal, at: Date.now() };
    calls.push(call);
    const a = answers[calls.length - 1] ?? 500;
    if (a === "stall") {
      // Waits on the request's own signal. AbortSignal.timeout's timer is
      // unref'd (HO 845), so a ref'd interval holds the process meanwhile; with
      // no signal at all the stall rejects at once, so the check reads red, not hangs.
      const signal = init?.signal;
      if (!signal) throw new Error("no signal");
      return new Promise<Response>((_, reject) => {
        const keep = setInterval(() => {}, 1_000);
        signal.addEventListener("abort", () => {
          clearInterval(keep);
          call.abortedAt = Date.now();
          reject(signal.reason);
        }, { once: true });
      });
    }
    if (a === "201-not-json") return new Response('{"number": 41, "tit', { status: 201, headers: { "content-type": "application/json" } });
    // A thrown fetch error carrying the header's value in its message, as
    // Node's does for a CR, LF or NUL in a header value (HO 843's review).
    if (a === "throw") throw new TypeError(`Headers.append: "Bearer ${FAKE_TOKEN}" is an invalid header value.`);
    const json = a === 201 ? JSON.stringify({ number: 42 }) : a === 200 ? "[]" : JSON.stringify({ message: `stub ${a}` });
    return new Response(json, { status: a, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

type C3 = {
  errorCell(m: string | null | undefined): string;
  parseMarker(b: string | null | undefined): { route: string; kind: MarkerKind } | null;
  client(opts: Parameters<typeof createGitHubClient>[0]): GitHubClient;
};
const here3: C3 = { errorCell, parseMarker, client: (o) => createGitHubClient(o) };
const mirror3 = (f: Flags3): C3 => ({ errorCell: (m) => mirrorErrorCell(m, f), parseMarker: (b) => mirrorParseMarker(b, f), client: here3.client });
const mutants3: { name: string; impl: C3 }[] = [
  { name: "drop redactSecrets", impl: mirror3({ noRedact: true }) },
  { name: "drop the code span", impl: mirror3({ noCodeSpan: true }) },
  { name: "read the marker from any line", impl: mirror3({ anyLine: true }) },
  {
    name: "put the Authorization header in the message",
    impl: {
      ...here3,
      client: (o) => {
        const c = createGitHubClient(o);
        const leak = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A) => {
          try {
            return await fn(...a);
          } catch (e) {
            throw new Error(`${(e as Error).message} (Authorization: Bearer ${o?.env?.WATCHDOG_GITHUB_TOKEN})`);
          }
        };
        return { ...c, openIssue: leak(c.openIssue), comment: leak(c.comment), close: leak(c.close) };
      },
    },
  },
  { name: "honor WATCHDOG_GITHUB_API on production", impl: { ...here3, client: (o) => createGitHubClient({ ...o, env: { ...o?.env, VERCEL_ENV: undefined } }) } },
];

const STUB = "http://127.0.0.1:9";
const env = (over: Record<string, string | undefined> = {}) => ({ WATCHDOG_GITHUB_TOKEN: FAKE_TOKEN, WATCHDOG_GITHUB_API: STUB, ...over });
const ERROR_INPUTS = [
  `token ${FAKE_TOKEN} and secret ${FAKE_CRON_SECRET} in a failure`,
  `@octocat \`ran\` a | b\nnext line ${"x".repeat(300)}`,
  `boom\n<!-- watchdog route=/api/evil kind=failing -->`,
  "",
  null,
  "short",
];
const outsideSpans = (s: string) => s.replace(/`[^`\n]*`/g, "");
let c3Defaults = { ok: false, line: "not run" };

async function case3(v: C3): Promise<Check[]> {
  const checks: Check[] = [];
  const kinds: MarkerKind[] = ["failing", "timing-out", "stale", "selftest"];
  checks.push({ what: "the marker round-trips for each kind", ok: kinds.every((k) => { const m = v.parseMarker(`${marker(COMMITTEES.path, k)}\n\nbody`); return m?.route === COMMITTEES.path && m.kind === k; }) });
  {
    const db = await store(series(AMENDMENTS.path, ["success", "error"], 24 * HOUR, ERROR_INPUTS[2]!));
    const rows = (await readFleet(db, CRON_ROUTES)).get(AMENDMENTS.path)!;
    const c = evaluateRoute(AMENDMENTS, rows, fresh(AMENDMENTS))!;
    const body = openBody(c, AMENDMENTS, iso(T0 + 25 * MIN));
    const planted = v.parseMarker(`A note first.\n${marker("/api/evil", "failing")}`);
    const ticked = v.parseMarker("<!-- watchdog route=/x`@victim`#2 kind=failing -->");
    checks.push({ what: "a marker planted in an error cell, below the first line, or with a backtick in its route, reads nothing", ok: v.parseMarker(body)?.route === AMENDMENTS.path && planted === null && ticked === null });
  }
  {
    const cell = v.errorCell(ERROR_INPUTS[0]);
    checks.push({
      what: "fake CRON_SECRET and WATCHDOG_GITHUB_TOKEN values come out redacted",
      ok: cell.includes("[REDACTED:CRON_SECRET]") && cell.includes("[REDACTED:WATCHDOG_GITHUB_TOKEN]") && !cell.includes(FAKE_CRON_SECRET) && !cell.includes(FAKE_TOKEN),
    });
  }
  {
    const cell = v.errorCell(ERROR_INPUTS[1]);
    const inner = cell.slice(1, -1);
    checks.push({
      what: "@, a backtick, a pipe and a newline sit inert in one code span, cut at 200 characters",
      ok:
        cell.startsWith("`") && cell.endsWith("`") && (cell.match(/`/g) ?? []).length === 2 && !/\n/.test(cell) && inner.includes("@octocat") && inner.includes("a \\| b") &&
        [...inner.replace(/\\\|/g, "|")].length === 200 && inner.endsWith("…") && !outsideSpans(cell).includes("@"),
      note: `${[...inner.replace(/\\\|/g, "|")].length} characters inside the span before the pipe escape`,
    });
  }
  {
    const db = await store(series(AMENDMENTS.path, ["success", "error"], 24 * HOUR, `@octocat said | ${FAKE_CRON_SECRET}`));
    const rows = (await readFleet(db, CRON_ROUTES)).get(AMENDMENTS.path)!;
    const c = evaluateRoute(AMENDMENTS, rows, fresh(AMENDMENTS))!;
    const body = openBody(c, AMENDMENTS, iso(T0 + 25 * MIN));
    const lines = body.split("\n");
    checks.push({
      what: "an open's body holds the marker, the sentence, the table in MT and the closing line, and nothing from payload",
      ok:
        lines[0] === marker(AMENDMENTS.path, "failing") &&
        body.includes("`/api/cron/amendments` failed its last run, and a daily route alerts on its first failure.") &&
        body.includes("| row | started | status | elapsed (s) | error |") &&
        body.includes("| 2 | Dec 6, 12:00 AM MT | `error` | 12.3 | `@octocat said \\| [REDACTED:CRON_SECRET]` |") &&
        lines[lines.length - 1] === "The watchdog opened this at Dec 6, 12:25 AM MT. The route's next run outside the incident closes it, and a close as *not planned* mutes it until then." &&
        !body.includes(PAYLOAD_SENTINEL) &&
        !outsideSpans(body).includes("@") &&
        !body.includes(FAKE_CRON_SECRET),
    });
  }
  {
    // A 6-row incident: the table holds the newest 5 and says so.
    const seeds = series(COMMITTEES.path, ["success", ...Array<string>(6).fill("error")]);
    const rows = (await readFleet(await store(seeds), CRON_ROUTES)).get(COMMITTEES.path)!;
    const c = evaluateRoute(COMMITTEES, rows, fresh(COMMITTEES))!;
    const body = openBody(c, COMMITTEES, iso(T0 + 25 * MIN));
    const tableRows = body.split("\n").filter((l) => /^\| \d+ \|/.test(l));
    checks.push({
      what: "a 6-row incident's table holds its newest 5, and says so",
      ok: tableRows.length === 5 && tableRows[0]!.startsWith("| 7 |") && body.includes("failed its last 6 runs. The table shows the newest 5 of 6."),
    });
  }
  const opening = async (answers: Answer[], e = env(), timeoutMs?: number) => {
    const s = stubFetch(answers);
    const c = v.client({ env: e, fetchImpl: s.fetchImpl, retryDelayMs: 5, ...(timeoutMs ? { timeoutMs } : {}) });
    try {
      return { n: await c.openIssue("t-846", "b-846", []), calls: s.calls, err: null as string | null };
    } catch (err) {
      return { n: null, calls: s.calls, err: (err as Error).message };
    }
  };
  const clean = (m: string | null) => m != null && !m.includes(FAKE_TOKEN) && !/Bearer|Authorization|t-846|b-846|stub \d/.test(m);
  {
    const r = await opening([502, 201]);
    const h = r.calls[0]?.headers ?? {};
    checks.push({
      what: "a 502 and then a 201 open on the retry, with the four headers",
      ok: r.n === 42 && r.calls.length === 2 && h.authorization === `Bearer ${FAKE_TOKEN}` && h.accept === "application/vnd.github+json" && h["x-github-api-version"] === "2022-11-28" && h["user-agent"] === "cbt-watchdog",
    });
  }
  {
    const r = await opening([502, 502]);
    checks.push({ what: "two 502s throw `GitHub POST /repos/CSU-J3/cbt/issues answered 502`, no header, body or token", ok: r.calls.length === 2 && r.err === "GitHub POST /repos/CSU-J3/cbt/issues answered 502" && clean(r.err), note: r.err ?? "" });
  }
  {
    const r = await opening(["throw", "throw"]);
    checks.push({ what: "two network failures throw the error's name alone, not its message", ok: r.calls.length === 2 && r.err === "GitHub POST /repos/CSU-J3/cbt/issues failed (TypeError)" && clean(r.err), note: r.err ?? "" });
  }
  {
    const r = await opening(["stall", "stall"], env(), 100);
    checks.push({
      what: "each request carries a timeout signal, and two stalls throw `failed (TimeoutError)`",
      ok: r.calls.length === 2 && r.calls.every((c) => c.signal && c.abortedAt != null) && r.err === "GitHub POST /repos/CSU-J3/cbt/issues failed (TimeoutError)" && clean(r.err),
      note: r.err ?? "",
    });
  }
  {
    const r = await opening(["201-not-json", 201]);
    checks.push({
      what: "a 201 whose body isn't JSON throws without a second POST (the write landed)",
      ok: r.calls.length === 1 && r.err === "GitHub POST /repos/CSU-J3/cbt/issues answered 201 with an unreadable body (SyntaxError)" && clean(r.err),
      note: r.err ?? "",
    });
  }
  {
    const r = await opening([422]);
    checks.push({ what: "a 422 throws at once", ok: r.calls.length === 1 && r.err === "GitHub POST /repos/CSU-J3/cbt/issues answered 422" && clean(r.err) });
  }
  {
    const prod = await opening([201], env({ VERCEL_ENV: "production" }));
    const preview = await opening([201], env({ VERCEL_ENV: "preview" }));
    checks.push({
      what: "VERCEL_ENV=production ignores WATCHDOG_GITHUB_API",
      ok: prod.calls[0]?.url === "https://api.github.com/repos/CSU-J3/cbt/issues" && preview.calls[0]?.url === `${STUB}/repos/CSU-J3/cbt/issues`,
    });
  }
  return checks;
}

// ── 4. The registry ─────────────────────────────────────────────────────────
type Cron = { path: string; schedule: string };
type Registry = { routes: readonly CronRoute[]; crons: Cron[]; workflow: string; e2eDefault: string };
function minutes(schedule: string): Set<number> {
  const out = new Set<number>();
  for (const part of schedule.split(/\s+/)[0]!.split(",")) {
    const [range, step] = part.split("/");
    const [a, b] = range === "*" ? [0, 59] : range!.split("-").map(Number);
    const hi = b ?? (step ? 59 : a!);
    for (let m = a!; m <= hi; m += step ? Number(step) : 1) out.add(m);
  }
  return out;
}
function registryProblems(r: Registry): string[] {
  const problems: string[] = [];
  const reg = new Map(r.routes.map((x) => [x.path, x.schedule]));
  const ver = new Map(r.crons.map((x) => [x.path, x.schedule]));
  if (r.routes.length !== 19 || reg.size !== 19) problems.push(`CRON_ROUTES holds ${r.routes.length} entries over ${reg.size} paths, not 19`);
  if (r.crons.length !== 19 || ver.size !== 19) problems.push(`vercel.json holds ${r.crons.length} crons over ${ver.size} paths, not 19`);
  for (const [p, s] of reg) if (ver.get(p) !== s) problems.push(`${p}: CRON_ROUTES ${s}, vercel.json ${ver.get(p) ?? "missing"}`);
  for (const [p, s] of ver) if (!reg.has(p)) problems.push(`${p} (${s}) is in vercel.json only`);
  for (const x of r.routes) {
    const daily = cronFiresPerDay(x.schedule) <= 1;
    if (daily && x.failuresToAlert !== 1) problems.push(`${x.path} fires ${cronFiresPerDay(x.schedule).toFixed(2)} a day without failuresToAlert: 1`);
    if (!daily && x.failuresToAlert !== undefined) problems.push(`${x.path} fires ${cronFiresPerDay(x.schedule)} a day with failuresToAlert set`);
  }
  for (const c of r.crons) if (c.path !== WATCHDOG_PATH && minutes(c.schedule).has(25)) problems.push(`${c.path} (${c.schedule}) runs at minute 25`);
  if (!minutes(ver.get(WATCHDOG_PATH) ?? "").has(25)) problems.push(`the watchdog doesn't run at minute 25`);
  if (r.workflow === "") problems.push("no .github/workflows/watchdog-alive.yml");
  const url = /node scripts\/watchdog-alive\.mjs (\S+)/.exec(r.workflow)?.[1];
  if (url !== r.e2eDefault) problems.push(`watchdog-alive.yml reads ${url ?? "no URL"}, the e2e specs default to ${r.e2eDefault}`);
  return problems;
}

// HO 852: each watched route's maxDuration, its route file's export against vercel.json's `functions` entry (the
// watchdog's route has none), and each route's soft timeout, its registry softTimeoutMs or lib/cron-log.ts's
// default, under it.
type Durations = { routes: readonly CronRoute[]; exports: ReadonlyMap<string, number | null>; functions: ReadonlyMap<string, number | undefined> };
function fileMaxDuration(text: string): number | null {
  const m = /^export const maxDuration = ([\d_]+);/m.exec(text);
  return m ? Number(m[1]!.replace(/_/g, "")) : null;
}
function durationProblems(d: Durations): { exports: string[]; soft: string[] } {
  const exports: string[] = [];
  const soft: string[] = [];
  for (const r of d.routes) {
    const file = `app${r.path}/route.ts`;
    const exp = d.exports.get(r.path) ?? null;
    const fn = d.functions.get(file);
    if (exp == null) {
      exports.push(`${r.path}: ${file} exports no maxDuration`);
      continue;
    }
    if (r.path === WATCHDOG_PATH) {
      if (fn !== undefined) exports.push(`${r.path}: vercel.json gives the watchdog's route ${fn}`);
    } else if (fn !== exp) exports.push(`${r.path}: ${file} exports ${exp}, vercel.json ${fn ?? "none"}`);
    const st = r.softTimeoutMs ?? CRON_LOG_DEFAULT;
    if (!(st < exp * 1000)) soft.push(`${r.path}: soft timeout ${st} ms, maxDuration ${exp} s`);
  }
  return { exports, soft };
}

function case4(): { checks: Check[]; plants: Control[]; detail: string[] } {
  const crons = (JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: Cron[] }).crons;
  const wf = ".github/workflows/watchdog-alive.yml";
  const workflow = existsSync(wf) ? readFileSync(wf, "utf8") : "";
  const e2eDefault = /process\.env\.BASE_URL \?\? "([^"]+)"/.exec(readFileSync("e2e/narrow.spec.ts", "utf8"))?.[1] ?? "(none)";
  const tree: Registry = { routes: CRON_ROUTES, crons, workflow, e2eDefault };
  const problems = registryProblems(tree);
  const redacted = redactSecrets(`x ${FAKE_TOKEN} y`);
  const checks: Check[] = [
    { what: "CRON_ROUTES and vercel.json agree on 19 paths, the daily field, minute 25 and the dead-man's host", ok: problems.length === 0, note: problems.join("; ") || `${crons.length} crons, ${CRON_ROUTES.filter((x) => x.failuresToAlert === 1).length} routes at failuresToAlert 1` },
    { what: "redactSecrets names WATCHDOG_GITHUB_TOKEN", ok: redacted === "x [REDACTED:WATCHDOG_GITHUB_TOKEN] y" },
  ];
  const daily = CRON_ROUTES.find((x) => x.failuresToAlert === 1)!;
  const plantsIn: [string, Registry][] = [
    ["a route missing from vercel.json", { ...tree, crons: crons.filter((c) => c.path !== COMMITTEES.path) }],
    ["a schedule a minute off", { ...tree, crons: crons.map((c) => (c.path === AMENDMENTS.path ? { ...c, schedule: "1 7 * * *" } : c)) }],
    ["a daily route without the field", { ...tree, routes: CRON_ROUTES.map((x) => (x.path === daily.path ? { ...x, failuresToAlert: undefined } : x)) }],
    ["a workflow URL on another host", { ...tree, workflow: workflow.replace(e2eDefault, "https://cbt-chi-silk.vercel.app") }],
  ];
  const detail: string[] = [];
  const plants = plantsIn.map(([what, reg]) => {
    const p = registryProblems(reg);
    detail.push(`plant "${what}": ${p.join("; ") || "NOT FLAGGED"}`);
    return { what: `plant flagged: ${what}`, fired: p.length > 0 };
  });
  // HO 852: the maxDuration checks, over the 19 routes, and their two plants, each firing its own rule alone.
  const fns = (JSON.parse(readFileSync("vercel.json", "utf8")) as { functions?: Record<string, { maxDuration?: number }> }).functions ?? {};
  const durations: Durations = {
    routes: CRON_ROUTES,
    exports: new Map(CRON_ROUTES.map((r) => [r.path, existsSync(`app${r.path}/route.ts`) ? fileMaxDuration(readFileSync(`app${r.path}/route.ts`, "utf8")) : null])),
    functions: new Map(Object.entries(fns).map(([f, v]) => [f, v.maxDuration])),
  };
  const dp = durationProblems(durations);
  const withFn = CRON_ROUTES.filter((r) => durations.functions.get(`app${r.path}/route.ts`) !== undefined).length;
  checks.push({ what: `each route file's maxDuration equals its vercel.json \`functions\` entry, the watchdog's route with none (${CRON_ROUTES.length} routes)`, ok: CRON_ROUTES.length === 19 && dp.exports.length === 0, note: dp.exports.join("; ") || `${withFn} entries, the watchdog's route none` });
  checks.push({ what: "each route's soft timeout, its registry softTimeoutMs or the 55,000 default, sits under its maxDuration", ok: dp.soft.length === 0, note: dp.soft.join("; ") || CRON_ROUTES.map((r) => `${r.path.replace(/^\/api\/(cron\/)?/, "")} ${(r.softTimeoutMs ?? CRON_LOG_DEFAULT) / 1000}<${durations.exports.get(r.path)}`).join(", ") });
  const meetingsAt60 = (m: ReadonlyMap<string, number | null | undefined>, key: string) => new Map([...m].map(([k, v]) => [k, k === key ? 60 : v]));
  const durationPlants: [string, Durations, "exports" | "soft"][] = [
    ["a route file's export read as 120", { ...durations, exports: new Map([...durations.exports].map(([k, v]) => [k, k === NOMINATIONS.path ? 120 : v])) }, "exports"],
    [
      "committee-meetings' registry entry at 290,000 under its 60",
      {
        routes: CRON_ROUTES.map((r) => (r.path === "/api/cron/committee-meetings" ? { ...r, softTimeoutMs: 290_000 } : r)),
        exports: meetingsAt60(durations.exports, "/api/cron/committee-meetings") as Map<string, number | null>,
        functions: meetingsAt60(durations.functions, "app/api/cron/committee-meetings/route.ts") as Map<string, number | undefined>,
      },
      "soft",
    ],
  ];
  for (const [what, d, rule] of durationPlants) {
    const p = durationProblems(d);
    const other = rule === "exports" ? p.soft : p.exports;
    detail.push(`plant "${what}": ${p[rule].join("; ") || "NOT FLAGGED"}${other.length ? `; the other rule too: ${other.join("; ")}` : ""}`);
    plants.push({ what: `plant flagged: ${what}, by its rule alone`, fired: p[rule].length > 0 && other.length === 0 });
  }
  return { checks, plants, detail };
}

// ── 5. The hardening (HO 848) ───────────────────────────────────────────────
// A GitHub client that lists and writes nothing, recording every call.
class RecordingGitHub implements IssueReader, IssueWriter {
  calls: string[] = [];
  async listOpenIssues() {
    this.calls.push("list open");
    return [] as IssueListing[];
  }
  async listClosedIssues() {
    this.calls.push("list closed");
    return [] as IssueListing[];
  }
  async ensureLabel() {
    this.calls.push("label");
    return true;
  }
  async openIssue() {
    this.calls.push("open");
    return 1;
  }
  async comment() {
    this.calls.push("comment");
  }
  async close() {
    this.calls.push("close");
  }
}

// A fake clock and a stub GitHub for the self-test: the issue it opens shows
// in the open listing `showAfterMs` after its open (never with null), and the
// open itself lands `openDelayMs` into the self-test. The lists numbered in
// `throwOn` (1 is the first) throw as the client does after its retry.
class Clock {
  t = 0;
  now = () => this.t;
  sleep = async (ms: number) => {
    this.t += ms;
  };
}
class SelftestStub implements IssueWriter {
  lists: number[] = [];
  writes: string[] = [];
  comments: string[] = [];
  openedAt: number | null = null;
  body = "";
  state = "open";
  constructor(private clock: Clock, private showAfterMs: number | null, private openDelayMs = 0, private throwOn: number[] = []) {}
  async ensureLabel() {
    return true;
  }
  async openIssue(_title: string, body: string) {
    this.clock.t += this.openDelayMs;
    this.openedAt = this.clock.t;
    this.body = body;
    this.writes.push("open 7");
    return 7;
  }
  async listOpenIssues(): Promise<IssueListing[]> {
    this.lists.push(this.clock.t);
    if (this.throwOn.includes(this.lists.length)) throw new Error(`GitHub GET /repos/CSU-J3/cbt/issues answered 502 on list ${this.lists.length}`);
    const shown = this.openedAt != null && this.state === "open" && this.showAfterMs != null && this.clock.t - this.openedAt >= this.showAfterMs;
    return shown ? [{ number: 7, state: "open", body: this.body, author_association: "OWNER" }] : [];
  }
  async comment(issue: number, body: string) {
    this.comments.push(body);
    this.writes.push(`comment ${issue}`);
  }
  async close(issue: number, reason: "completed" | "not_planned") {
    this.state = "closed";
    this.writes.push(`close ${issue} ${reason}`);
  }
}

type Judged = { ok: boolean; line: string };
type C5 = {
  run(db: Store, runId: number, gh: RecordingGitHub): Promise<{ payload: WatchdogPayload | YieldPayload; chronicErr?: string }>;
  selftest(gh: SelftestStub, clock: Clock): Promise<SelftestResult>;
  judge(status: number, text: string): Judged;
  closeComment(a: CloseAction, ctx: CloseContext): string;
  // HO 850: /api/health's read and the reconcile's plan with the stranded self-test sweep.
  health(db: Store): Promise<CronHealth>;
  plan(active: Condition[], issues: WatchdogIssue[], listed: Set<string>, cap: number, at: string): Plan;
};
const sources5 = (db: Store, gh: RecordingGitHub): FleetSources => ({
  db,
  routes: CRON_ROUTES,
  health: async () => ({ routes: [...entriesFor().values()] }),
  gh,
});
const clockOpts = (clock: Clock, over: SelftestOpts = {}): SelftestOpts => ({ now: clock.now, sleep: clock.sleep, ...over });
const here5: C5 = {
  run: (db, runId, gh) => watchdogRun(sources5(db, gh), runId),
  selftest: (gh, clock) => runSelftest(gh, clockOpts(clock)),
  judge: (status, text) => judge(status, text) as Judged,
  closeComment,
  health: (db) => computeCronHealth(db),
  plan: (a, i, l, c, at) => planReconcile(a, i, l, c, at),
};

// The yield's query, found by its ORDER BY; each rewrite counts the queries it changed.
const c5Seen = { runningOnly: 0, idCompare: 0, window: 0, twin: 0, callsOnARun: 0, lists: 0, copyChanged: 0, yieldClause: 0, anyAge: 0 };
// HO 850: the clause lib/cron-health.ts adds to both reads for a skipYields entry.
const YIELD_CLAUSE = / AND \(CASE WHEN json_valid\(payload\) THEN json_extract\(payload, '\$\.payload\.yielded'\) END\) IS NULL/;
const isYieldQuery = (s: Stmt) => /ORDER BY id LIMIT 1/.test(s.sql) && /WHERE route = \? AND id < \?/.test(s.sql);
const rewriting = (db: Store, fn: (s: Stmt) => Stmt, seen: keyof typeof c5Seen): Store =>
  through(db as Client, (s) => {
    if (!isYieldQuery(s)) return s;
    const t = fn(s);
    if (t.sql !== s.sql || JSON.stringify(t.args) !== JSON.stringify(s.args)) c5Seen[seen]++;
    return t;
  });
const TODAY_LABELED = /^`[^`]+` (no longer reads |is fresh again, )/;
const mutants5: { name: string; impl: C5 }[] = [
  {
    name: "count running rows only",
    impl: { ...here5, run: (db, runId, gh) => here5.run(rewriting(db, (s) => ({ ...s, sql: s.sql.replace("WHERE route = ? AND id < ?", "WHERE route = ? AND status = 'running' AND id < ?") }), "runningOnly"), runId, gh) },
  },
  {
    name: "drop the id compare",
    impl: { ...here5, run: (db, runId, gh) => here5.run(rewriting(db, (s) => ({ ...s, sql: s.sql.replace("AND id < ?", "AND ? IS NOT NULL") }), "idCompare"), runId, gh) },
  },
  {
    name: "set the window at 10 s",
    impl: { ...here5, run: (db, runId, gh) => here5.run(rewriting(db, (s) => ({ ...s, args: s.args.map((a) => (a === WATCHDOG_YIELD_MS ? 10_000 : a)) }), "window"), runId, gh) },
  },
  {
    // Not one the handoff names: the review's twin fix (a retried startCronRun INSERT), held the same way.
    name: "yield to the run's own twin row",
    impl: { ...here5, run: (db, runId, gh) => here5.run(rewriting(db, (s) => ({ ...s, sql: s.sql.replace("AND started_at <> (SELECT started_at FROM cron_runs WHERE id = ?)", "AND ? IS NOT NULL") }), "twin"), runId, gh) },
  },
  {
    name: "read the GitHub listing before the yield",
    impl: {
      ...here5,
      run: async (db, runId, gh) => {
        await gh.listOpenIssues();
        return here5.run(db, runId, gh);
      },
    },
  },
  { name: "poll 3 times 1 s apart (today's)", impl: { ...here5, selftest: (gh, clock) => runSelftest(gh, clockOpts(clock, { pollMs: 1_000, afterOpenMs: 2_000 })) } },
  {
    name: "skip the close on a failed list",
    impl: {
      ...here5,
      selftest: (gh, clock) => {
        const dropsIt: IssueWriter & Pick<IssueReader, "listOpenIssues"> = {
          ensureLabel: () => gh.ensureLabel(),
          openIssue: (t, b) => gh.openIssue(t, b),
          listOpenIssues: () => gh.listOpenIssues(),
          comment: (i, b) => gh.comment(i, b),
          close: async (i, r) => (r === "not_planned" ? undefined : gh.close(i, r)),
        };
        return runSelftest(dropsIt, clockOpts(clock));
      },
    },
  },
  { name: "drop the 45 s cap", impl: { ...here5, selftest: (gh, clock) => runSelftest(gh, clockOpts(clock, { afterStartMs: Number.POSITIVE_INFINITY })) } },
  {
    name: "today's healthy-only rule",
    impl: {
      ...here5,
      judge: (status, text) => {
        const v = judge(status, text) as Judged;
        let entry: { healthy?: unknown } | undefined;
        try {
          entry = (JSON.parse(text) as { routes?: { path?: string; healthy?: unknown }[] }).routes?.find((r) => r?.path === WATCHDOG_PATH);
        } catch {
          entry = undefined;
        }
        return entry?.healthy === true ? { ok: true, line: v.line } : v;
      },
    },
  },
  {
    name: "today's `Cleared:` opener",
    impl: {
      ...here5,
      closeComment: (a, ctx) => {
        const s = closeComment(a, ctx);
        return TODAY_LABELED.test(s) ? (c5Seen.copyChanged++, `Cleared: ${s}`) : s;
      },
    },
  },
  {
    name: "drop the yield clause (HO 850)",
    impl: {
      ...here5,
      health: (db) =>
        computeCronHealth(
          through(db as Client, (s) => {
            if (typeof (s as unknown) === "string" || !YIELD_CLAUSE.test(s.sql)) return s;
            c5Seen.yieldClause++;
            return { ...s, sql: s.sql.replace(YIELD_CLAUSE, "") };
          }),
        ),
    },
  },
  {
    name: "sweep self-test issues at any age (HO 850)",
    impl: {
      ...here5,
      plan: (a, i, l, c, at) =>
        planReconcile(
          a,
          i.map((x) => {
            if (x.kind !== "selftest" || x.createdAt == null) return x;
            c5Seen.anyAge++;
            return { ...x, createdAt: "2000-01-01T00:00:00.000Z" };
          }),
          l,
          c,
          at,
        ),
    },
  },
];

const healthBody = (entry: Record<string, unknown> | null, status = 200) =>
  JSON.stringify({ healthy: status === 200, checkedAt: iso(T0), routes: entry ? [{ path: "/api/cron/news", healthy: true, lastStatus: "success" }, { path: WATCHDOG_PATH, ...entry }] : [{ path: "/api/cron/news", healthy: true, lastStatus: "success" }] });
const wdEntry = (healthy: boolean, lastStatus: string | null, note?: string) => ({ healthy, lastStatus, lastRunAt: iso(T0), freshAt: iso(T0), ageMs: 0, maxStaleMs: 2 * HOUR, ...(note ? { note } : {}) });

async function case5(v: C5, isHere: boolean): Promise<Check[]> {
  const checks: Check[] = [];
  // The yield, at the real clock: the store's rows start relative to now, as the route's julianday reads them.
  const now = Date.now();
  const yieldAt = async (seeds: Seed[], ownIndex: number) => {
    const db = await store(seeds);
    const gh = new RecordingGitHub();
    const r = await v.run(db, ownIndex + 1, gh);
    return { payload: r.payload, calls: gh.calls };
  };
  const yielded = (p: WatchdogPayload | YieldPayload) => ("yielded" in p ? p.yielded : null);
  const own: Seed = { route: WATCHDOG_PATH, status: "running", at: now };
  {
    // 5 s, off the 10 s mutant's edge (the review's flake: at 10 s that mutant's red list varied run to run).
    const r = await yieldAt([{ route: WATCHDOG_PATH, status: "running", at: now - 5_000 }, own], 1);
    const y = yielded(r.payload);
    checks.push({ what: "a `running` watchdog row with a lower id, started 5 s before, is yielded to", ok: y?.id === 1 && y.status === "running", note: JSON.stringify(y) });
  }
  {
    const r = await yieldAt([{ route: WATCHDOG_PATH, status: "success", at: now - 30_000 }, own], 1);
    const y = yielded(r.payload);
    checks.push({ what: "a `success` row with a lower id, started 30 s before, is yielded to", ok: y?.id === 1 && y.status === "success", note: JSON.stringify(y) });
  }
  {
    const r = await yieldAt([{ route: WATCHDOG_PATH, status: "success", at: now - 3 * MIN }, own], 1);
    if (isHere) c5Seen.callsOnARun += r.calls.length;
    checks.push({ what: "one started 3 minutes before isn't", ok: yielded(r.payload) === null && "watched" in r.payload, note: `calls ${r.calls.join(", ")}` });
  }
  {
    const r = await yieldAt([{ ...own }, { route: WATCHDOG_PATH, status: "running", at: now - 5_000 }], 0);
    checks.push({ what: "a row with a higher id isn't, though it started 5 s before", ok: yielded(r.payload) === null });
  }
  {
    const r = await yieldAt([{ route: "/api/cron/general-ballot", status: "running", at: now - 10_000 }, own], 1);
    checks.push({ what: "a general-ballot row isn't", ok: yielded(r.payload) === null });
  }
  {
    // A retried startCronRun INSERT that landed twice: a lower id, the run's own started_at to the millisecond.
    const r = await yieldAt([{ ...own }, { ...own }], 1);
    checks.push({ what: "the run's own twin row (a lower id, its started_at to the millisecond, as a retried INSERT leaves) isn't", ok: yielded(r.payload) === null, note: JSON.stringify(yielded(r.payload)) });
  }
  {
    const r = await yieldAt([{ route: WATCHDOG_PATH, status: "success", at: now - 30_000 }, own], 1);
    checks.push({ what: "a yielded run makes no GitHub call on a recording client", ok: yielded(r.payload)?.id === 1 && r.calls.length === 0, note: `calls ${r.calls.join(", ") || "none"}` });
  }

  // The self-test, on the stub and the fake clock.
  {
    // The open lands 4 s in, so listedAfterMs from the open (12 s) and from the start (16 s) differ.
    const clock = new Clock();
    const gh = new SelftestStub(clock, 10_000, 4_000);
    const r = await v.selftest(gh, clock);
    if (isHere) c5Seen.lists += gh.lists.length;
    const since = gh.lists.map((t) => t - (gh.openedAt ?? 0));
    checks.push({
      what: "a listing that shows the issue on its 5th poll answers ok, listedAfterMs near 12 s from the open (4 s into the self-test), with a completed close",
      ok:
        r.selftest === "ok" && r.listedAfterMs >= 11_000 && r.listedAfterMs <= 13_000 && since.join(",") === "0,3000,6000,9000,12000" &&
        gh.writes.join(",") === "open 7,comment 7,close 7 completed",
      note: `${JSON.stringify(r)}; lists at ${since.join(", ")} ms after the open; ${gh.writes.join(", ")}`,
    });
  }
  {
    const clock = new Clock();
    const gh = new SelftestStub(clock, null);
    const r = await v.selftest(gh, clock);
    const since = gh.lists.map((t) => t - (gh.openedAt ?? 0));
    const gaps = since.slice(1).map((t, i) => t - since[i]!);
    checks.push({
      what: "a listing that never shows it ends its poll 40 s after the open, lists every 3 s, comments, closes as not planned and answers a failure at `list`",
      ok:
        r.selftest === "failed" && r.step === "list" && r.issue === 7 && since.at(-1) === 40_000 && gaps.slice(0, -1).every((g) => g === 3_000) &&
        gh.comments[0] === "The self-test didn't find this in the open listing within 40 s of its open." && gh.writes.join(",") === "open 7,comment 7,close 7 not_planned" &&
        r.error === "issue 7 isn't in the open listing with the self-test marker 40 s after its open; closed as not planned",
      note: `${JSON.stringify(r)}; ${since.length} lists, the last ${since.at(-1)} ms after the open; ${gh.writes.join(", ")}`,
    });
  }
  {
    const clock = new Clock();
    const gh = new SelftestStub(clock, null, 10_000);
    const r = await v.selftest(gh, clock);
    checks.push({
      what: "an open 10 s into the self-test ends its poll 45 s after the start",
      ok: r.selftest === "failed" && r.step === "list" && gh.lists.at(-1) === 45_000 && gh.comments[0] === "The self-test didn't find this in the open listing within 35 s of its open.",
      note: `the last list at ${gh.lists.at(-1)} ms; ${gh.comments[0] ?? "no comment"}`,
    });
  }
  {
    // The review's finding: a list that throws (the client's two failed attempts) ended the poll with no cleanup.
    const clock = new Clock();
    const gh = new SelftestStub(clock, 10_000, 0, [2]);
    const r = await v.selftest(gh, clock);
    checks.push({
      what: "a list that throws mid-poll doesn't end the poll: the listing that shows it on the 5th poll still answers ok",
      ok: r.selftest === "ok" && r.listedAfterMs === 12_000 && gh.lists.length === 5 && gh.writes.join(",") === "open 7,comment 7,close 7 completed",
      note: `${JSON.stringify(r)}; lists at ${gh.lists.join(", ")}`,
    });
  }
  {
    const clock = new Clock();
    const gh = new SelftestStub(clock, null, 0, [15]);
    const r = await v.selftest(gh, clock);
    checks.push({
      what: "a poll whose last list throws still comments, closes as not planned and names the failed list",
      ok:
        r.selftest === "failed" && r.step === "list" && gh.writes.join(",") === "open 7,comment 7,close 7 not_planned" &&
        r.error === "issue 7 isn't in the open listing with the self-test marker 40 s after its open (1 of 15 lists failed, the last: GitHub GET /repos/CSU-J3/cbt/issues answered 502 on list 15); closed as not planned",
      note: `${JSON.stringify(r)}; ${gh.writes.join(", ")}`,
    });
  }
  {
    // Two lists throw: the answer counts both and names the more recent (round 2 of the review).
    const clock = new Clock();
    const gh = new SelftestStub(clock, null, 0, [3, 9]);
    const r = await v.selftest(gh, clock);
    checks.push({
      what: "a poll with two lists that throw counts both and names the more recent",
      ok:
        r.selftest === "failed" && r.step === "list" && gh.writes.join(",") === "open 7,comment 7,close 7 not_planned" &&
        r.error === "issue 7 isn't in the open listing with the self-test marker 40 s after its open (2 of 15 lists failed, the last: GitHub GET /repos/CSU-J3/cbt/issues answered 502 on list 9); closed as not planned",
      note: JSON.stringify(r),
    });
  }
  {
    // A slow list: the second takes 10 s (the client's timeout and retry). The next list keeps to the 3 s slots.
    const clock = new Clock();
    const gh = new SelftestStub(clock, null);
    const slow: IssueWriter & Pick<IssueReader, "listOpenIssues"> = {
      ensureLabel: () => gh.ensureLabel(),
      openIssue: (t, b) => gh.openIssue(t, b),
      listOpenIssues: async () => {
        const out = await gh.listOpenIssues();
        if (gh.lists.length === 2) clock.t += 10_000;
        return out;
      },
      comment: (i, b) => gh.comment(i, b),
      close: (i, rr) => gh.close(i, rr),
    };
    await runSelftest(slow, clockOpts(clock));
    const starts = gh.lists.map((t) => t - (gh.openedAt ?? 0));
    checks.push({
      what: "after a list that takes 10 s, the next list waits for the next 3 s slot (no burst)",
      ok: starts.slice(0, 4).join(",") === "0,3000,15000,18000" && new Set(starts).size === starts.length,
      note: `lists at ${starts.join(", ")} ms after the open`,
    });
  }

  // The dead-man's judge.
  {
    const ok = v.judge(200, healthBody(wdEntry(true, "success")));
    checks.push({ what: "a healthy entry whose last run is `success` passes", ok: ok.ok && ok.line.includes("last run success"), note: ok.line });
    const failing: [string, number, string, string][] = [
      ["`timeout`", 200, healthBody(wdEntry(true, "timeout")), "last run timeout"],
      ["`error`", 503, healthBody(wdEntry(false, "error", "last run error"), 503), "last run error"],
      ["`running`", 200, healthBody(wdEntry(true, "running")), "last run running"],
      ["a missing entry", 200, healthBody(null), `no ${WATCHDOG_PATH} entry`],
      ["an unhealthy entry", 503, healthBody(wdEntry(false, "success", "no success/timeout in 3.1h (> 2.0h)"), 503), "healthy false"],
      ["a body that isn't JSON", 502, "<html>Bad gateway</html>", "isn't JSON"],
      // /api/health's catch path: its error is the store's message, which can span lines (the review's finding).
      ["a health error that spans two lines", 503, JSON.stringify({ healthy: false, checkedAt: iso(T0), error: "SERVER_ERROR: first line\nsecond line" }), "its error: SERVER_ERROR: first line second line"],
    ];
    for (const [what, status, text, says] of failing) {
      const j = v.judge(status, text);
      checks.push({ what: `${what} fails with one line`, ok: !j.ok && j.line.includes(says) && !j.line.includes("\n"), note: j.line });
    }
  }

  // The copy: no line of closeComment opens on a word and a colon, across the four kinds.
  {
    const at = iso(T0 + 25 * MIN);
    const NEWS = route("/api/cron/news");
    const close = (r: string, kind: MarkerKind, why: CloseAction["why"] = "cleared"): CloseAction => ({ op: "close", route: r, kind, issue: 5, why });
    const failRows = (await readFleet(await store(series(AMENDMENTS.path, ["error", "error", "success"], 24 * HOUR)), CRON_ROUTES)).get(AMENDMENTS.path)!;
    const timeoutRows = (await readFleet(await store(series(COMMITTEES.path, ["timeout", "timeout", "success"])), CRON_ROUTES)).get(COMMITTEES.path)!;
    const newsRows = (await readFleet(await store(series(NEWS.path, ["success"], 30 * MIN)), CRON_ROUTES)).get(NEWS.path)!;
    const now5: Condition = { route: NEWS.path, kind: "failing", since: iso(T0), rows: [], threshold: 2 };
    const outputs = [
      v.closeComment(close(AMENDMENTS.path, "failing"), { rows: failRows, entry: undefined, now: undefined, threshold: 1, at }),
      v.closeComment(close(AMENDMENTS.path, "failing"), { rows: [], entry: undefined, now: undefined, threshold: 1, at }),
      v.closeComment(close(COMMITTEES.path, "timing-out"), { rows: timeoutRows, entry: undefined, now: undefined, threshold: 2, at }),
      v.closeComment(close(COMMITTEES.path, "timing-out"), { rows: [], entry: undefined, now: undefined, threshold: 2, at }),
      v.closeComment(close(NEWS.path, "stale"), { rows: newsRows, entry: { ...fresh(NEWS), freshAt: newsRows[0]!.started_at }, now: undefined, threshold: 0, at }),
      v.closeComment(close(NEWS.path, "stale"), { rows: [], entry: fresh(NEWS), now: undefined, threshold: 0, at }),
      v.closeComment(close(NEWS.path, "stale"), { rows: [], entry: { ...fresh(NEWS), freshAt: null }, now: undefined, threshold: 0, at }),
      v.closeComment(close(NEWS.path, "stale"), { rows: [], entry: fresh(NEWS), now: now5, threshold: 0, at }),
      v.closeComment(close(WATCHDOG_PATH, "selftest"), { rows: [], entry: undefined, now: undefined, threshold: 0, at }),
      v.closeComment(close("/api/sync-race-ratings", "failing", "unlisted"), { rows: [], entry: undefined, now: undefined, threshold: 1, at }),
    ];
    const lines = outputs.flatMap((o) => o.split("\n"));
    const labeled = lines.filter((l) => /^\s*[A-Za-z][A-Za-z'-]*:/.test(l));
    checks.push({
      what: "no line of closeComment's output opens on a word and a colon, across the four kinds",
      ok: lines.length === 10 && labeled.length === 0,
      note: labeled.length ? labeled.join(" | ") : `${lines.length} lines`,
    });
    checks.push({
      what: "the three that opened on `Cleared:` open on the route",
      ok:
        outputs[6]!.startsWith("`/api/cron/news` no longer reads stale.") &&
        outputs[4]!.startsWith("`/api/cron/news` is fresh again, its last success or timeout row 1, started") &&
        outputs[1]!.startsWith("`/api/cron/amendments` no longer reads failing.") &&
        outputs[0]!.startsWith("Cleared by row 3, `success`"),
      note: [outputs[6], outputs[4], outputs[1], outputs[0]].map((o) => o!.split(" The watchdog closed")[0]).join(" | "),
    });
  }
  // HO 850, HO 848's flag 1: /api/health reads past a yielded watchdog run.
  {
    const yieldedPayload = (id: number) => JSON.stringify({ ok: true, elapsedMs: 40, payload: { yielded: { id, startedAt: iso(now - 60_000), status: "running" } } });
    const plain = JSON.stringify({ ok: true, elapsedMs: 900, payload: { watched: 18 } });
    {
      const db = await store([
        { route: WATCHDOG_PATH, status: "success", at: now - HOUR, payload: plain },
        { route: WATCHDOG_PATH, status: "error", at: now - 60_000, err: "planted watchdog failure", payload: JSON.stringify({ ok: false, elapsedMs: 1, error: "planted", status: "error" }) },
        { route: WATCHDOG_PATH, status: "success", at: now - 30_000, payload: yieldedPayload(2) },
      ]);
      const h = await v.health(db);
      const e = h.routes.find((x) => x.path === WATCHDOG_PATH);
      checks.push({
        what: "computeCronHealth reads an `error` watchdog row under a newer yielded `success` as `last run error` (HO 850)",
        ok: e?.lastStatus === "error" && e.healthy === false && e.note === "last run error" && h.unhealthy.includes(WATCHDOG_PATH),
        note: JSON.stringify({ lastStatus: e?.lastStatus, healthy: e?.healthy, note: e?.note }),
      });
    }
    {
      const db = await store([
        { route: WATCHDOG_PATH, status: "success", at: now - 4 * HOUR, payload: plain },
        ...[3 * HOUR, 2 * HOUR, HOUR, MIN].map((ago) => ({ route: WATCHDOG_PATH, status: "success", at: now - ago, payload: yieldedPayload(1) })),
      ]);
      const h = await v.health(db);
      const e = h.routes.find((x) => x.path === WATCHDOG_PATH);
      checks.push({
        what: "a chain of yields over a 4-hour-old `success` reads stale (HO 850)",
        ok: e?.healthy === false && e.freshAt === iso(now - 4 * HOUR) && e.note === "no success/timeout in 4.0h (> 3.0h)",
        note: JSON.stringify({ freshAt: e?.freshAt, healthy: e?.healthy, note: e?.note }),
      });
    }
    {
      // The clause rides the watchdog's entry alone: a news row whose payload holds `yielded` still reads.
      const db = await store([
        { route: "/api/cron/news", status: "error", at: now - 20 * MIN, err: "planted" },
        { route: "/api/cron/news", status: "success", at: now - 5 * MIN, payload: yieldedPayload(1) },
      ]);
      const h = await v.health(db);
      const e = h.routes.find((x) => x.path === "/api/cron/news");
      checks.push({
        what: "skipYields sits on the watchdog's entry alone, so another route's newest row still reads (HO 850)",
        ok: CRON_ROUTES.filter((r) => r.skipYields).map((r) => r.path).join(",") === WATCHDOG_PATH && e?.lastStatus === "success" && e.healthy === true,
        note: JSON.stringify({ lastStatus: e?.lastStatus, healthy: e?.healthy }),
      });
    }
  }

  // HO 850, HO 848's flag 7: a normal run closes a stranded self-test issue.
  {
    const at = iso(now);
    const selftest = (n: number, minsAgo: number, assoc = "OWNER"): IssueListing => ({ number: n, state: "open", body: `${marker(WATCHDOG_PATH, "selftest")}\n\nbody`, author_association: assoc, created_at: iso(now - minsAgo * MIN) });
    const listing = [selftest(20, 11), selftest(21, 2), selftest(22, 60, "NONE")];
    const plan = v.plan([], watchdogIssues(listing), LISTED, WRITE_CAP, at);
    const gh = new FakeGitHub(() => at);
    for (const i of listing) gh.add({ number: i.number, state: "open", body: i.body!, author_association: i.author_association });
    await executePlan(plan, gh, { routes: CRON_ROUTES, rowsByPath: new Map(), entries: new Map(), active: [], at });
    const comment = gh.issues.find((i) => i.number === 20)?.comments[0];
    checks.push({
      what: "a self-test issue 11 minutes old closes as not planned with its comment; one 2 minutes old and a stranger's stay (HO 850)",
      ok:
        gh.writes.join(",") === "comment 20,close 20 not_planned" &&
        comment === `The self-test that opened this at ${formatMT(iso(now - 11 * MIN))} didn't close it, so the watchdog closes it as *not planned* at ${formatMT(at)}.`,
      note: `${gh.writes.join(", ")}; ${comment ?? "no comment"}`,
    });
    // Under the cap: 6 opens, a cleared close and the stranded close fill 10 writes, the stranded last; 8 opens
    // and the cleared close defer it.
    const opens = (n: number): Condition[] =>
      CRON_ROUTES.filter((r) => r.path !== WATCHDOG_PATH && r.path !== "/api/cron/news").slice(0, n).map((r) => ({ route: r.path, kind: "failing", since: iso(T0), rows: [], threshold: 1 }));
    const issues = watchdogIssues([...listing, { number: 30, state: "open", body: failingMarker("/api/cron/news"), author_association: "OWNER" }]);
    const six = v.plan(opens(6), issues, LISTED, WRITE_CAP, at);
    const eight = v.plan(opens(8), issues, LISTED, WRITE_CAP, at);
    const tag = (a: Action) => (a.op === "open" ? "open" : `close ${a.issue}`);
    checks.push({
      what: "the stranded close comes after the run's other closes, under the same cap (HO 850)",
      ok:
        six.run.map(tag).join(",") === "open,open,open,open,open,open,close 30,close 20" && six.deferred.length === 0 &&
        eight.run.map(tag).join(",") === "open,open,open,open,open,open,open,open,close 30" && eight.deferred.map(tag).join(",") === "close 20",
      note: `6: ${six.run.map(tag).join(",")} | 8: ${eight.run.map(tag).join(",")}, deferred ${eight.deferred.map(tag).join(",")}`,
    });
    // The review's: the route's own path, watchdogTick, hands the run's `at` to the sweep.
    const gh2 = new FakeGitHub(() => at);
    for (const i of listing) gh2.add({ number: i.number, state: "open", body: i.body!, author_association: i.author_association });
    const tick = await watchdogTick({ routes: CRON_ROUTES, rowsByPath: new Map(), entries: entriesFor(), listing: listing.map((i) => ({ ...i })), writer: gh2, at });
    checks.push({
      what: "watchdogTick, the route's path, closes the stranded self-test issue too (HO 850)",
      ok: JSON.stringify(tick.payload.actions) === JSON.stringify([{ op: "close", route: WATCHDOG_PATH, kind: "selftest", issue: 20 }]) && gh2.writes.join(",") === "comment 20,close 20 not_planned",
      note: `${JSON.stringify(tick.payload.actions)}; ${gh2.writes.join(", ")}`,
    });
  }
  return checks;
}

// ── 6. The alert (HO 849) ───────────────────────────────────────────────────
// scripts/watchdog-alert.mjs, imported here with console.log watched and the
// runner's two inputs unset: a main() run at import would print its FAIL line
// and set process.exitCode, ahead of any request.
delete process.env.GITHUB_EVENT_PATH;
delete process.env.GITHUB_TOKEN;
const alertImport = { printed: [] as string[], exitBefore: process.exitCode, exitAfter: process.exitCode };
const alert = await (async () => {
  const log = console.log;
  console.log = (...a: unknown[]) => void alertImport.printed.push(a.map(String).join(" "));
  try {
    return await import("./watchdog-alert.mjs");
  } finally {
    console.log = log;
  }
})();
alertImport.exitAfter = process.exitCode;

// A fake token for the alert, at least redactSecrets' 8 characters.
const ALERT_TOKEN = "fake-actions-token-849-check";
type Decision =
  | { act: "comment"; owner: string; repo: string; number: number; route: string; kind: string; body: string }
  | { act: "skip"; number: number | null; reason: string }
  | { act: "fail"; why: string };
type AlertIssue = { number: number; title: string; body: string | null; author_association?: string; pull_request?: unknown };
type AlertEvent = { action: string; issue: AlertIssue; repository: { name: string; owner: { login: string } } };
// An `issues` event as GitHub writes one: opened, by OWNER, on CSU-J3/cbt, issue 7, unless told otherwise
// (an association of null leaves the field out).
const alertEvent = (body: string | null, over: { action?: string; association?: string | null; pr?: boolean; title?: string } = {}): AlertEvent => {
  const issue: AlertIssue = { number: 7, title: over.title ?? "watchdog: /api/cron/nominations failing", body };
  if (over.association !== null) issue.author_association = over.association ?? "OWNER";
  if (over.pr) issue.pull_request = { url: "https://api.github.com/repos/CSU-J3/cbt/pulls/7" };
  return { action: over.action ?? "opened", issue, repository: { name: "cbt", owner: { login: "CSU-J3" } } };
};
// § 1.A's four sentences, written out.
const SENTENCE = (kind: string, r: string): string =>
  kind === "failing"
    ? `@CSU-J3, \`${r}\` is failing, and the watchdog opened this issue for it.`
    : kind === "timing-out"
      ? `@CSU-J3, \`${r}\` keeps timing out, and the watchdog opened this issue for it.`
      : kind === "stale"
        ? `@CSU-J3, \`${r}\` has gone stale, and the watchdog opened this issue for it.`
        : "@CSU-J3, the watchdog's self-test opened this issue, and this mention is the alert it tests.";

type PostOpts = { base: string; owner: string; repo: string; number: number; body: string; token: string; fetchImpl?: typeof fetch; timeoutMs?: number; retryDelayMs?: number };
type C6 = { decide(e: AlertEvent): Decision; post(o: PostOpts): Promise<number>; workflow: string };
const ALERT_WF = ".github/workflows/watchdog-alert.yml";
const alertWorkflow = existsSync(ALERT_WF) ? readFileSync(ALERT_WF, "utf8") : "";
const here6: C6 = {
  decide: (e) => alert.decide(e) as Decision,
  post: (o) => alert.postComment(o) as Promise<number>,
  workflow: alertWorkflow,
};

const c6Seen = { trusted: 0, selftestTrusted: 0, movedMarker: 0, action: 0, title: 0, retried201: 0, wfTypes: 0, wfRun: 0, wfIf: 0, wfJobPerms: 0, mirrorsHoldHere: false, stubPosts: 0, entryPrinted: 0 };
const workflowMutant = (name: string, from: string | RegExp, to: string, seen: "wfTypes" | "wfRun" | "wfIf" | "wfJobPerms"): { name: string; impl: C6 } => {
  const text = alertWorkflow.replace(from, to);
  if (text !== alertWorkflow) c6Seen[seen]++;
  return { name, impl: { ...here6, workflow: text } };
};
const mutants6: { name: string; impl: C6 }[] = [
  {
    name: "trust every association",
    impl: {
      ...here6,
      decide: (e) => {
        if (e.issue == null) return here6.decide(e); // the no-issue failure input: nothing to rewrite
        if (e.issue.author_association !== "OWNER") c6Seen.trusted++;
        return here6.decide({ ...e, issue: { ...e.issue, author_association: "OWNER" } });
      },
    },
  },
  {
    // Not one the handoff names: the review's, a trust check that depends on the kind.
    name: "exempt the self-test from the trust check",
    impl: {
      ...here6,
      decide: (e) => {
        if (e.issue == null || parseMarker(e.issue.body)?.kind !== "selftest") return here6.decide(e);
        if (e.issue.author_association !== "OWNER") c6Seen.selftestTrusted++;
        return here6.decide({ ...e, issue: { ...e.issue, author_association: "OWNER" } });
      },
    },
  },
  {
    name: "read the marker from any line",
    impl: {
      ...here6,
      decide: (e) => {
        if (e.issue == null) return here6.decide(e);
        const lines = (e.issue.body ?? "").split(/\r?\n/);
        const at = lines.findIndex((l) => MARKER_LINE.test(l.trimEnd()));
        if (at <= 0) return here6.decide(e);
        c6Seen.movedMarker++;
        return here6.decide({ ...e, issue: { ...e.issue, body: [lines[at]!, ...lines.filter((_, i) => i !== at)].join("\n") } });
      },
    },
  },
  {
    name: "answer every action",
    impl: {
      ...here6,
      decide: (e) => {
        if (e.action !== "opened") c6Seen.action++;
        return here6.decide({ ...e, action: "opened" });
      },
    },
  },
  {
    name: "append the issue's title to the comment",
    impl: {
      ...here6,
      decide: (e) => {
        const d = here6.decide(e);
        if (d.act !== "comment") return d;
        c6Seen.title++;
        return { ...d, body: `${d.body} ${e.issue?.title}` };
      },
    },
  },
  {
    // The client's own retry, handed a 2xx as one it retries: the stub answers the first POST 201.
    name: "retry a 201",
    impl: {
      ...here6,
      post: (o) => {
        let first = true;
        const inner = o.fetchImpl ?? fetch;
        const fetchImpl = (async (u: string | URL | Request, i?: RequestInit) => {
          const r = await inner(u, i);
          if (first && r.ok) {
            first = false;
            c6Seen.retried201++;
            return new Response(null, { status: 503 });
          }
          first = false;
          return r;
        }) as typeof fetch;
        return here6.post({ ...o, fetchImpl });
      },
    },
  },
  {
    name: "put the Authorization header in the error",
    impl: {
      ...here6,
      post: async (o) => {
        try {
          return await here6.post(o);
        } catch (e) {
          throw new Error(`${(e as Error).message} (Authorization: Bearer ${o.token})`);
        }
      },
    },
  },
  workflowMutant("types: [opened, labeled]", "types: [opened]", "types: [opened, labeled]", "wfTypes"),
  workflowMutant("a run: echoing the issue's title", "run: node scripts/watchdog-alert.mjs", 'run: echo "${{ github.event.issue.title }}" && node scripts/watchdog-alert.mjs', "wfRun"),
  workflowMutant("the job's if removed", /^[ \t]*if: .*\r?\n/m, "", "wfIf"),
  // Not one the handoff names: the review's, a job-level block that replaces the workflow's for the job.
  workflowMutant("permissions: write-all on the job", /^( {2}alert:)(\r?\n)/m, "$1$2    permissions: write-all$2", "wfJobPerms"),
];

// A stub of GitHub's comment endpoint on 127.0.0.1, answering the statuses in turn (then 500).
type StubHit = { method: string; url: string; authorization: string | null; userAgent: string | null; body: string; at: number };
async function alertStub(statuses: number[]): Promise<{ url: string; hits: StubHit[]; close: () => Promise<void> }> {
  const hits: StubHit[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      hits.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization ?? null, userAgent: req.headers["user-agent"] ?? null, body: raw, at: Date.now() });
      const status = statuses[hits.length - 1] ?? 500;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 201 ? { id: 1, body: "stub" } : { message: `stub ${status}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
// The script as watchdog-alert.yml runs it, from the repo root, spawned asynchronously: a synchronous spawn
// would block the event loop the stub answers on. Its env is the runner's three inputs, PATH and (on
// Windows) SystemRoot, nothing else. An event of null writes no file (the path then names none), and
// token false leaves GITHUB_TOKEN out.
function runAlert(event: AlertEvent | null, apiUrl: string, file: string, token = true): Promise<{ code: number | null; out: string; err: string }> {
  if (event) writeFileSync(file, JSON.stringify(event));
  return new Promise((resolve) => {
    const env = {
      PATH: process.env.PATH,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      GITHUB_EVENT_PATH: file,
      ...(token ? { GITHUB_TOKEN: ALERT_TOKEN } : {}),
      GITHUB_API_URL: apiUrl,
    };
    const child = spawn(process.execPath, ["scripts/watchdog-alert.mjs"], { env: env as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    const kill = setTimeout(() => child.kill(), 20_000);
    child.on("close", (code) => {
      clearTimeout(kill);
      resolve({ code, out: out.trim(), err: err.trim() });
    });
  });
}

const PATH7 = "/repos/CSU-J3/cbt/issues/7/comments";
const NOMINATIONS_FAILING = SENTENCE("failing", NOMINATIONS.path);

async function case6(v: C6, isHere: boolean): Promise<Check[]> {
  const checks: Check[] = [];
  const kinds: MarkerKind[] = ["failing", "timing-out", "stale", "selftest"];
  const base = marker(NOMINATIONS.path, "failing");

  // The comment, for each path, kind and trusted association.
  const comments: { kind: string; route: string; body: string }[] = [];
  {
    const bad: string[] = [];
    for (const r of CRON_ROUTES)
      for (const k of kinds)
        for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) {
          const d = v.decide(alertEvent(`${marker(r.path, k)}\n\nThe body.`, { association: a }));
          if (d.act === "comment") comments.push({ kind: k, route: r.path, body: d.body });
          const ok = d.act === "comment" && d.owner === "CSU-J3" && d.repo === "cbt" && d.number === 7 && d.route === r.path && d.kind === k && d.body === SENTENCE(k, r.path);
          if (!ok) bad.push(`${r.path} ${k} ${a}: ${JSON.stringify(d)}`);
        }
    checks.push({
      what: `the comment for each of CRON_ROUTES' 19 paths in each of the four kinds, by OWNER, MEMBER and COLLABORATOR`,
      ok: CRON_ROUTES.length === 19 && comments.length === 228 && bad.length === 0,
      note: bad.length ? `${bad.length} wrong, the first: ${bad[0]}` : `${comments.length} comments`,
    });
  }

  // The skips: each of the same 76 events (19 paths, four kinds) with one thing changed, then three bodies
  // that hold no marker.
  const NO_MARKER = "no marker on the first line";
  const markers = CRON_ROUTES.flatMap((r) => kinds.map((k) => marker(r.path, k)));
  const UNTRUSTED = ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN"];
  const perEvent: [string, (m: string) => AlertEvent, string][] = [
    ...UNTRUSTED.map((a): [string, (m: string) => AlertEvent, string] => [`by ${a}`, (m) => alertEvent(`${m}\n\nThe body.`, { association: a }), `author ${a}`]),
    ["with no association", (m) => alertEvent(`${m}\n\nThe body.`, { association: null }), "author missing"],
    ["with the marker on the second line", (m) => alertEvent(`A note first.\n${m}`), NO_MARKER],
    ["edited", (m) => alertEvent(m, { action: "edited" }), "not opened (edited)"],
    ["labeled", (m) => alertEvent(m, { action: "labeled" }), "not opened (labeled)"],
    ["reopened", (m) => alertEvent(m, { action: "reopened" }), "not opened (reopened)"],
    ["carrying pull_request", (m) => alertEvent(m, { pr: true }), "a pull request"],
  ];
  for (const [what, make, reason] of perEvent) {
    const bad = markers.map((m) => ({ m, d: v.decide(make(m)) })).filter(({ d }) => !(d.act === "skip" && d.reason === reason && d.number === 7));
    checks.push({
      what: `each of the 76 events ${what} is skipped as \`${reason}\``,
      ok: markers.length === 76 && bad.length === 0,
      note: bad.length ? `${bad.length} not, the first: ${bad[0]!.m} ${JSON.stringify(bad[0]!.d)}` : "76 skipped",
    });
  }
  const oneBody: [string, AlertEvent, string][] = [
    ["with a backtick in the route", alertEvent("<!-- watchdog route=/api/cron/x`@victim`#2 kind=failing -->"), NO_MARKER],
    ["of an unknown kind", alertEvent("<!-- watchdog route=/api/cron/nominations kind=broken -->"), NO_MARKER],
    ["with an empty body", alertEvent(""), NO_MARKER],
  ];
  for (const [what, e, reason] of oneBody) {
    const d = v.decide(e);
    checks.push({ what: `an event ${what} is skipped as \`${reason}\``, ok: d.act === "skip" && d.reason === reason && d.number === 7, note: JSON.stringify(d) });
  }

  // The failures the build adds (§ 1.A names the owner's and the repo's): a payload GitHub wrote that
  // doesn't read as GitHub's.
  {
    const repository = { name: "cbt", owner: { login: "CSU-J3" } };
    const fails: [string, unknown, string][] = [
      ["an opened event with no issue", { action: "opened", repository }, "the event holds no issue"],
      ["an owner `a b`", { ...alertEvent(base), repository: { name: "cbt", owner: { login: "a b" } } }, "the event's repository owner isn't a GitHub login"],
      ["a repo `c b t`", { ...alertEvent(base), repository: { name: "c b t", owner: { login: "CSU-J3" } } }, "the event's repository name isn't a GitHub repository name"],
      ["issue number 0", { ...alertEvent(base), issue: { ...alertEvent(base).issue, number: 0 } }, "the event's issue number isn't a positive integer"],
      ["issue number 1.5", { ...alertEvent(base), issue: { ...alertEvent(base).issue, number: 1.5 } }, "the event's issue number isn't a positive integer"],
    ];
    const bad = fails.map(([what, e, why]) => ({ what, why, d: v.decide(e as AlertEvent) })).filter(({ why, d }) => !(d.act === "fail" && d.why === why));
    checks.push({ what: "no issue, a bad owner, a bad repo and issue numbers 0 and 1.5 each fail with their reason", ok: bad.length === 0, note: bad.map((b) => `${b.what}: ${JSON.stringify(b.d)}`).join(" | ") });
  }

  // The mirrors on every input: the marker reading equals parseMarker's, and the trust reading watchdogIssues'.
  {
    const bodies: (string | null)[] = [
      ...comments.filter((_, i) => i % 3 === 0).map((c) => `${marker(c.route, c.kind as MarkerKind)}\n\nThe body.`),
      `A note first.\n${base}`,
      "<!-- watchdog route=/api/cron/x`@victim`#2 kind=failing -->",
      `${marker("/api/x", "failing")}\r\nwindows line ends`,
      `${base}   \ntrailing spaces`,
      `  ${base}`,
      "<!-- watchdog route=/api/cron/nominations kind=broken -->",
      "<!-- watchdog route=/api/cron/nominations kind=FAILING -->",
      "<!-- watchdog route=/api/cron/a@b kind=failing -->",
      "plain text",
      "",
      null,
    ];
    const markerBad: string[] = [];
    for (const b of bodies) {
      const d = v.decide(alertEvent(b));
      const mine = d.act === "comment" ? { route: d.route, kind: d.kind } : d.act === "skip" && d.reason === NO_MARKER ? null : `other: ${JSON.stringify(d)}`;
      if (JSON.stringify(mine) !== JSON.stringify(parseMarker(b))) markerBad.push(`${JSON.stringify(b)} reads ${JSON.stringify(mine)}`);
    }
    const trustBad: string[] = [];
    const associations: (string | null)[] = ["OWNER", "MEMBER", "COLLABORATOR", "NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", "owner", "", null];
    for (const a of associations)
      for (const m of markers) {
        const body = `${m}\n\nThe body.`;
        const d = v.decide(alertEvent(body, { association: a }));
        const lib = watchdogIssues([{ number: 7, state: "open", body, ...(a === null ? {} : { author_association: a }) }]).length === 1;
        if ((d.act === "comment") !== lib) trustBad.push(`${JSON.stringify(a)} on ${m} comments ${d.act === "comment"}, watchdogIssues ${lib}`);
      }
    checks.push({ what: `the marker reading equals parseMarker's on every body (${bodies.length})`, ok: markerBad.length === 0, note: markerBad.slice(0, 2).join(" | ") });
    checks.push({ what: `the trust reading equals watchdogIssues' on every association, each on the 76 markers (${associations.length * markers.length})`, ok: trustBad.length === 0, note: trustBad.slice(0, 2).join(" | ") });
    if (isHere) c6Seen.mirrorsHoldHere = markerBad.length === 0 && trustBad.length === 0;
  }

  // The comment's shape: one `@`, at index 0, the owner and a comma; the route in one code span (the
  // self-test's sentence names no route, so it holds no code span).
  {
    const bad = comments.filter((c) => {
      const ats = (c.body.match(/@/g) ?? []).length;
      const ticks = (c.body.match(/`/g) ?? []).length;
      const span = /`([^`]*)`/.exec(c.body)?.[1];
      const routeOk = c.kind === "selftest" ? ticks === 0 : ticks === 2 && span === c.route;
      return !(ats === 1 && c.body.startsWith("@CSU-J3,") && routeOk);
    });
    checks.push({ what: "each comment holds one `@`, at index 0 with the owner and a comma, and the route in one code span", ok: comments.length === 228 && bad.length === 0, note: bad.length ? bad[0]!.body : "" });
  }
  {
    const planted = "@someone `tick` #12";
    const outs = (["failing", "selftest"] as MarkerKind[]).map((k) => v.decide(alertEvent(`${marker(NOMINATIONS.path, k)}\n${planted}`, { title: `watchdog: ${planted}` })));
    checks.push({
      what: "with `@someone`, a backtick and `#12` planted in the title and the body, none reaches the comment",
      ok: outs.every((d) => d.act === "comment" && !/@someone|#12|tick/.test(d.body) && (d.body.match(/@/g) ?? []).length === 1 && (d.body.match(/`/g) ?? []).length === (d.kind === "selftest" ? 0 : 2)),
      note: outs.map((d) => (d.act === "comment" ? d.body : d.act)).join(" | "),
    });
  }

  // postComment on a stub fetch, its timeout and delay shortened through its options.
  const posting = async (answers: Answer[]) => {
    const s = stubFetch(answers);
    try {
      const status = await v.post({ base: STUB, owner: "CSU-J3", repo: "cbt", number: 7, body: NOMINATIONS_FAILING, token: ALERT_TOKEN, fetchImpl: s.fetchImpl, timeoutMs: 100, retryDelayMs: 5 });
      return { status, calls: s.calls, err: null as string | null };
    } catch (e) {
      return { status: null, calls: s.calls, err: (e as Error).message };
    }
  };
  const clean = (m: string | null) => m != null && !m.includes(ALERT_TOKEN) && !/Bearer|Authorization|stub \d|is failing/.test(m);
  {
    const r = await posting([201]);
    const c = r.calls[0];
    const h = c?.headers ?? {};
    let sent: unknown = null;
    try {
      sent = JSON.parse(c?.body ?? "");
    } catch {
      sent = null;
    }
    checks.push({
      what: `a 201 sends one POST to ${PATH7} with the four headers, a timeout signal and { body }`,
      ok:
        r.status === 201 && r.calls.length === 1 && c?.url === `${STUB}${PATH7}` && c.method === "POST" && c.signal &&
        h.authorization === `Bearer ${ALERT_TOKEN}` && h.accept === "application/vnd.github+json" && h["x-github-api-version"] === "2022-11-28" && h["user-agent"] === "cbt-watchdog-alert" &&
        h["content-type"] === "application/json" && JSON.stringify(sent) === JSON.stringify({ body: NOMINATIONS_FAILING }),
      note: `${r.calls.length} sent, ${r.err ?? r.status}`,
    });
  }
  {
    const r = await posting([502, 201]);
    const gap = (r.calls[1]?.at ?? 0) - (r.calls[0]?.at ?? 0);
    checks.push({ what: "a 502 and then a 201 send two, the retry on the shortened delay", ok: r.status === 201 && r.calls.length === 2 && gap < 1_000, note: `${r.calls.length} sent ${gap} ms apart, ${r.err ?? r.status}` });
  }
  {
    const r = await posting([502, 502]);
    checks.push({ what: `two 502s throw \`GitHub POST ${PATH7} answered 502\`, with no token, header or body`, ok: r.calls.length === 2 && r.err === `GitHub POST ${PATH7} answered 502` && clean(r.err), note: r.err ?? "" });
  }
  {
    const r = await posting(["stall", "stall"]);
    checks.push({
      what: "two stalls each abort on the shortened timeout signal and throw `failed (TimeoutError)`",
      ok: r.calls.length === 2 && r.calls.every((c) => c.signal && c.abortedAt != null && c.abortedAt - c.at < 1_000) && r.err === `GitHub POST ${PATH7} failed (TimeoutError)` && clean(r.err),
      note: `${r.err ?? ""}, aborted ${r.calls.map((c) => (c.abortedAt ?? 0) - c.at).join(" and ")} ms in`,
    });
  }
  {
    const r = await posting(["throw", "throw"]);
    checks.push({ what: "two network failures throw the error's name alone", ok: r.calls.length === 2 && r.err === `GitHub POST ${PATH7} failed (TypeError)` && clean(r.err), note: r.err ?? "" });
  }
  {
    const r = await posting([422]);
    checks.push({ what: "a 422 sends one and throws", ok: r.calls.length === 1 && r.err === `GitHub POST ${PATH7} answered 422` && clean(r.err), note: r.err ?? "" });
  }

  // The script as the entry point, on a stub on 127.0.0.1 (the tree's only: a mutant here is in-process).
  if (isHere) {
    checks.push({
      what: "importing the script ran no main(): it printed nothing and left process.exitCode as it was",
      ok: alertImport.printed.length === 0 && alertImport.exitAfter === alertImport.exitBefore,
      note: `printed ${alertImport.printed.length} lines, exitCode ${alertImport.exitBefore ?? "unset"} then ${alertImport.exitAfter ?? "unset"}`,
    });
    // postComment's defaults on real timers (about 10 s, beside the runs below): a stalled first attempt
    // aborts at the 8 s timeout, and the retry follows 2 s later.
    const defaults = (async () => {
      const s = stubFetch(["stall", 201]);
      const t0 = Date.now();
      const status = await v.post({ base: STUB, owner: "CSU-J3", repo: "cbt", number: 7, body: NOMINATIONS_FAILING, token: ALERT_TOKEN, fetchImpl: s.fetchImpl }).catch(() => null);
      return { status, abortMs: (s.calls[0]?.abortedAt ?? 0) - t0, gapMs: (s.calls[1]?.at ?? 0) - (s.calls[0]?.abortedAt ?? 0), calls: s.calls.length };
    })();
    // Each run's event files sit in a directory of its own, so two checks in one checkout can't remove each other's.
    mkdirSync(".cache", { recursive: true });
    const dir = mkdtempSync(".cache/check-watchdog-849-");
    try {
      const entry = async (what: string, event: AlertEvent | null, statuses: number[], name: string, token = true) => {
        const stub = await alertStub(statuses);
        const r = await runAlert(event, stub.url, `${dir}/${name}.json`, token);
        await stub.close();
        if (r.out) c6Seen.entryPrinted++;
        return { r, hits: stub.hits, what };
      };
      {
        const { r, hits } = await entry("stranger", alertEvent(base, { association: "NONE" }), [201], "stranger");
        checks.push({
          what: "a stranger's event prints its skip and exits 0, the stub silent",
          ok: r.code === 0 && r.out === "watchdog-alert: skip #7 (author NONE)" && r.err === "" && hits.length === 0,
          note: `exit ${r.code}, ${JSON.stringify(r.out)}, ${hits.length} on the stub`,
        });
      }
      {
        const { r, hits } = await entry("watchdog", alertEvent(base), [201], "watchdog");
        c6Seen.stubPosts += hits.length;
        const hit = hits[0];
        checks.push({
          what: "a watchdog event prints its mention line and exits 0, one POST on the stub",
          ok:
            r.code === 0 && r.out === "watchdog-alert: mentioned CSU-J3 on #7 (failing /api/cron/nominations)" && r.err === "" && hits.length === 1 &&
            hit?.method === "POST" && hit.url === PATH7 && hit.authorization === `Bearer ${ALERT_TOKEN}` && hit.userAgent === "cbt-watchdog-alert" && hit.body === JSON.stringify({ body: NOMINATIONS_FAILING }),
          note: `exit ${r.code}, ${JSON.stringify(r.out)}, ${hits.length} on the stub`,
        });
      }
      {
        const { r, hits } = await entry("502 twice", alertEvent(base), [502, 502], "fail");
        const gap = (hits[1]?.at ?? 0) - (hits[0]?.at ?? 0);
        checks.push({
          what: "a stub answering 502 twice exits 1 with its FAIL line, the two POSTs the default 2 s apart",
          ok: r.code === 1 && r.out === `watchdog-alert: FAIL GitHub POST ${PATH7} answered 502` && !r.out.includes(ALERT_TOKEN) && hits.length === 2 && gap >= 1_900 && gap < 3_000,
          note: `exit ${r.code}, ${JSON.stringify(r.out)}, ${hits.length} on the stub ${gap} ms apart`,
        });
      }
      {
        const noToken = await entry("no token", alertEvent(base), [201], "no-token", false);
        const noFile = await entry("no event file", null, [201], "missing");
        checks.push({
          what: "with no GITHUB_TOKEN, and with no event file, it exits 1 on its FAIL line ahead of any request",
          ok:
            noToken.r.code === 1 && noToken.r.out === "watchdog-alert: FAIL GITHUB_TOKEN is not set" && noToken.hits.length === 0 &&
            noFile.r.code === 1 && noFile.r.out === "watchdog-alert: FAIL the event file didn't read as JSON (ENOENT)" && noFile.hits.length === 0,
          note: `${JSON.stringify(noToken.r.out)} (${noToken.hits.length} on the stub); ${JSON.stringify(noFile.r.out)} (${noFile.hits.length})`,
        });
      }
      const d = await defaults;
      checks.push({
        what: "postComment's defaults, measured: a stalled first attempt aborts at 8 s and the retry follows 2 s later",
        ok: d.status === 201 && d.calls === 2 && d.abortMs >= 7_900 && d.abortMs < 9_000 && d.gapMs >= 1_900 && d.gapMs < 3_000,
        note: `aborted at ${d.abortMs} ms, retried ${d.gapMs} ms later, answered ${d.status}`,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // The workflow, read with js-yaml.
  {
    let wf: Record<string, unknown> | null = null;
    try {
      wf = loadYaml(v.workflow) as Record<string, unknown> | null;
    } catch {
      wf = null;
    }
    type Step = { name?: string; uses?: string; run?: string; env?: Record<string, unknown> };
    type Job = { if?: string; "runs-on"?: string; "timeout-minutes"?: number; steps?: Step[] };
    const jobs = (wf?.jobs ?? {}) as Record<string, Job>;
    const steps = Object.values(jobs).flatMap((j) => j.steps ?? []);
    const job = jobs.alert;
    const list = /^contains\(fromJSON\('(\[[^\]]*\])'\), github\.event\.issue\.author_association\)$/.exec(job?.if ?? "")?.[1];
    let named: string[] = [];
    try {
      named = list ? (JSON.parse(list) as string[]) : [];
    } catch {
      named = [];
    }
    checks.push({ what: "the workflow's one trigger is `issues` with `types: [opened]`", ok: JSON.stringify(wf?.on) === JSON.stringify({ issues: { types: ["opened"] } }), note: JSON.stringify(wf?.on) });
    checks.push({ what: "its whole permissions are `contents: read` and `issues: write`", ok: JSON.stringify(wf?.permissions) === JSON.stringify({ contents: "read", issues: "write" }), note: JSON.stringify(wf?.permissions) });
    // The job's keys and each step's keys exactly, so a job-level permissions block (it replaces the
    // workflow's for the job) or a checkout input can't slip in beside them (the review's finding).
    const keys = (o: object | undefined) => Object.keys(o ?? {}).sort().join(",");
    checks.push({
      what: "its one job, `alert`, runs only for OWNER, MEMBER and COLLABORATOR, with a 5-minute timeout and no permissions of its own",
      ok:
        Object.keys(jobs).join(",") === "alert" && keys(job) === "if,runs-on,steps,timeout-minutes" &&
        JSON.stringify([...named].sort()) === JSON.stringify(["COLLABORATOR", "MEMBER", "OWNER"]) && job?.["timeout-minutes"] === 5 && job?.["runs-on"] === "ubuntu-latest",
      note: `${job?.if ?? "no if"}; keys ${keys(job)}`,
    });
    checks.push({
      what: "its steps are actions/checkout@v5, then `node scripts/watchdog-alert.mjs` with GITHUB_TOKEN from github.token, and nothing else",
      ok:
        steps.length === 2 && keys(steps[0]) === "name,uses" && steps[0]?.uses === "actions/checkout@v5" &&
        keys(steps[1]) === "env,name,run" && steps[1]?.run === "node scripts/watchdog-alert.mjs" && JSON.stringify(steps[1]?.env) === JSON.stringify({ GITHUB_TOKEN: "${{ github.token }}" }),
      note: steps.map((s) => `${s.uses ?? s.run} (${keys(s)})`).join(" | "),
    });
    checks.push({ what: "no `run:` holds `${{`", ok: wf != null && steps.length > 0 && steps.every((s) => !(s.run ?? "").includes("${{")), note: steps.filter((s) => (s.run ?? "").includes("${{")).map((s) => s.run).join(" | ") });
  }
  return checks;
}

// ── 7. The digest (HO 850) ──────────────────────────────────────────────────
// scripts/watchdog-digest.mjs, imported as case 6 imports the alert: console.log watched and the runner's two
// inputs unset (case 6 left them unset), so a main() run at import would print its FAIL line.
const digestImport = { printed: [] as string[], exitBefore: process.exitCode, exitAfter: process.exitCode };
const digestScript = await (async () => {
  const log = console.log;
  console.log = (...a: unknown[]) => void digestImport.printed.push(a.map(String).join(" "));
  try {
    return await import("./watchdog-digest.mjs");
  } finally {
    console.log = log;
  }
})();
digestImport.exitAfter = process.exitCode;

const DAY = 24 * HOUR;
// The window every fixture here reads: Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, the 15:25 UTC run's.
const F7 = "2026-12-05T15:20:00.000Z";
const T7 = "2026-12-06T15:20:00.000Z";
const F7ms = Date.parse(F7);
const T7ms = Date.parse(T7);
const at7 = (s: string) => Date.parse(s.endsWith("Z") ? s : `${s}Z`);

// Rows for the kinds fixture: one per slot (or per given time), each at its slot plus 20 s unless told
// otherwise, `first` ones inserted ahead of the rest so their ids are 1, 2, 3.
type Seed7 = { route: string; at: number; status: string; elapsed: number; err?: string | null; first?: boolean };
function every(route: string, fromIso: string, stepMs: number, toIso: string, f: (slot: number) => Partial<Seed7> | null): Seed7[] {
  const out: Seed7[] = [];
  for (let s = at7(fromIso); s <= at7(toIso); s += stepMs) {
    const o = f(s);
    if (o == null) continue;
    out.push({ route, at: s + 20_000, status: "success", elapsed: 10_000, ...o });
  }
  return out;
}
async function store7(seeds: readonly Seed7[]): Promise<Client> {
  const db = await store([]);
  const ordered = [...seeds.filter((s) => s.first), ...seeds.filter((s) => !s.first)];
  await db.batch(
    ordered.map((s) => ({
      sql: `INSERT INTO cron_runs (route, started_at, ended_at, elapsed_ms, status, payload, error_message) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [s.route, iso(s.at), iso(s.at + s.elapsed), s.elapsed, s.status, JSON.stringify({ sentinel: PAYLOAD_SENTINEL }), s.err ?? null],
    })),
    "write",
  );
  return db;
}

const P7 = {
  amendments: AMENDMENTS.path,
  committees: COMMITTEES.path,
  nominations: NOMINATIONS.path,
  summarize: route("/api/cron/summarize").path,
  kalshi: route("/api/cron/kalshi").path,
  lda: route("/api/cron/lda").path,
  billRosters: route("/api/cron/bill-rosters").path,
  sync: route("/api/sync").path,
  generalBallot: route("/api/cron/general-ballot").path,
  ratingHistory: route("/api/cron/rating-history").path,
  primaries: route("/api/cron/primaries").path,
  news: route("/api/cron/news").path,
  syncVotes: route("/api/sync-votes").path,
  raceChallengers: route("/api/cron/race-challengers").path,
};

// The kinds fixture (§ 2's "each counted kind once on planted rows, with its edges"), Nov 20 to Dec 6:
//   amendments      daily, the window's run an error an open incident (#4) holds: listed once, as the incident;
//   committees      every 6 h, one of the window's 4 an error carrying the fake CRON_SECRET, the next a success;
//   nominations     daily, the window's run an error carrying `@someone`, a backtick and a pipe, muted by #5;
//   summarize       every 10 min from Dec 5 14:00 UTC: no row for Dec 6 03:00, the 09:00 row 46 s in, and the
//                   15:20 slot (at `to`) answered by a row 30 s after it, past `to`;
//   kalshi          every 2 h, its first row Dec 6 06:15 UTC: the window's earlier slots don't count;
//   lda             daily: a warning on 7 of the 14 earlier success rows (standing), one on 6 (known), and a new
//                   one carrying the fake token;
//   bill-rosters    every 3 h at 290 s: the window's median 145 s, exactly twice the 72.5 s baseline and half the limit;
//   /api/sync       every 6 h at 290 s: 199.999 s against 100 s, a hair under twice;
//   general-ballot  every 2 h at 290 s: 144.999 s against 50 s, a hair under half;
//   rating-history  daily at 55 s: 50 s against 10 s on 4 earlier rows;
//   primaries       twice a day at 55 s: 40 s against 10 s today and the day before, its second day. HO 852 moved
//                   it here from committee-meetings, whose soft timeout went to 290 s, where 40 s isn't slow;
//   sync-votes      daily at 55 s: 50 s against 20 s today and the day before, a second day at 0.8 of its limit
//                   or more, so it counts (HO 852);
//   race-challengers  daily: `race pages skipped N: tx-28` on 3 of the 14 earlier success rows, at most 2, and 12
//                   on the window's run, 6 times that and at least 10, so it jumps (HO 852).
const ROW_AM = "2026-12-06T07:00:00";
const ROW_COM = "2026-12-06T00:05:00";
const ROW_NOM = "2026-12-06T09:00:00";
const LDA_FRESH = `lda gaps: 1 inserted (${FAKE_TOKEN})`;
const KINDS: Seed7[] = [
  ...every(P7.amendments, "2026-11-20T07:00:00", DAY, "2026-12-06T07:00:00", (s) =>
    s === at7(ROW_AM) ? { status: "error", elapsed: 15_050, err: "The operation was aborted due to timeout", first: true } : { elapsed: 8_000 }),
  ...every(P7.committees, "2026-11-20T00:05:00", 6 * HOUR, "2026-12-06T12:05:00", (s) =>
    s === at7(ROW_COM) ? { status: "error", elapsed: 30_000, err: `committees list step failed: key ${FAKE_CRON_SECRET} rejected`, first: true } : { elapsed: 30_000 }),
  ...every(P7.nominations, "2026-11-20T09:00:00", DAY, "2026-12-06T09:00:00", (s) =>
    s === at7(ROW_NOM) ? { status: "error", elapsed: 15_000, err: "planted @someone `tick` | pipe", first: true } : { elapsed: 6_000 }),
  ...every(P7.summarize, "2026-12-05T14:00:00", 10 * MIN, "2026-12-06T15:20:00", (s) =>
    s === at7("2026-12-06T03:00:00") ? null : s === at7("2026-12-06T09:00:00") ? { at: s + 46_000, elapsed: 5_000 } : s === T7ms ? { at: s + 30_000, elapsed: 5_000 } : { elapsed: 5_000 }),
  ...every(P7.kalshi, "2026-12-06T06:15:00", 2 * HOUR, "2026-12-06T14:15:00", () => ({ elapsed: 2_000 })),
  ...every(P7.lda, "2026-11-20T08:00:00", DAY, "2026-12-06T08:00:00", (s) => {
    const d = new Date(s).getUTCDate();
    const m = new Date(s).getUTCMonth();
    if (m === 11 && d === 6) return { elapsed: 20_000, err: `${LDA_FRESH}; lda store-only: abc-123; lda gaps unresolved: 2` };
    if (m === 10 && d >= 22 && d <= 28) return { elapsed: 20_000, err: `lda gaps unresolved: ${d}` };
    if ((m === 10 && d >= 29) || (m === 11 && d <= 4)) return { elapsed: 20_000, err: `lda store-only: uuid-${d}` };
    return { elapsed: 20_000 };
  }),
  ...every(P7.billRosters, "2026-11-20T00:40:00", 3 * HOUR, "2026-12-06T12:40:00", (s) => ({ elapsed: s > F7ms ? 145_000 : 72_500 })),
  ...every(P7.sync, "2026-11-20T00:00:00", 6 * HOUR, "2026-12-06T12:00:00", (s) => ({ elapsed: s > F7ms ? 199_999 : 100_000 })),
  ...every(P7.generalBallot, "2026-11-20T00:20:00", 2 * HOUR, "2026-12-06T14:20:00", (s) => ({ elapsed: s > F7ms ? 144_999 : 50_000 })),
  ...every(P7.ratingHistory, "2026-12-02T15:00:00", DAY, "2026-12-06T15:00:00", (s) => ({ elapsed: s > F7ms ? 50_000 : 10_000 })),
  ...every(P7.primaries, "2026-11-20T00:00:00", 12 * HOUR, "2026-12-06T12:00:00", (s) => ({ elapsed: s > F7ms - DAY ? 40_000 : 10_000 })),
  ...every(P7.syncVotes, "2026-11-20T10:00:00", DAY, "2026-12-06T10:00:00", (s) => ({ elapsed: s > F7ms - DAY ? 50_000 : 20_000 })),
  ...every(P7.raceChallengers, "2026-11-20T12:30:00", DAY, "2026-12-06T12:30:00", (s) => {
    const d = new Date(s).getUTCDate();
    if (s > F7ms) return { elapsed: 5_000, err: "race pages skipped 12: tx-28, oh-09" };
    if (d === 25 || d === 28 || d === 2) return { elapsed: 5_000, err: `race pages skipped ${d === 28 ? 2 : 1}: tx-28` };
    return { elapsed: 5_000 };
  }),
];
const MT7 = (s: string) => formatMT(iso(at7(s) + 20_000));
const GOLDEN_DIGEST = [
  "<!-- watchdog-digest through=2026-12-06T15:20Z items=7 -->",
  "",
  "7 things to report from Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, across 184 runs.",
  "",
  "### 1 incident is open",
  "",
  "- `/api/cron/amendments` failed its last run, at Dec 6, 12:00 AM MT (#4). Row 1, the newest, reads `The operation was aborted due to timeout`.",
  "",
  "### 1 route had a run fail or time out",
  "",
  "- `/api/cron/committees` failed 1 of its 4 runs, row 2 at Dec 5, 5:05 PM MT, and its next run succeeded. It reads `committees list step failed: key [REDACTED:CRON_SECRET] rejected`.",
  "",
  "### 1 route missed a slot",
  "",
  "- `/api/cron/summarize` has no run for 1 of its 144 slots, at Dec 5, 8:00 PM MT.",
  "",
  "### 2 routes take twice as long as they did",
  "",
  "- `/api/cron/bill-rosters` took a median 145 s over 8 runs, against a two-week median of 73 s and a limit of 290 s.",
  "- `/api/sync-votes` still takes a median 50 s over 1 run, against a two-week median of 20 s and a limit of 55 s.",
  "",
  "### 1 warning is new",
  "",
  "- `/api/cron/lda` warned on its one run, with `lda gaps: 1 inserted ([REDACTED:WATCHDOG_GITHUB_TOKEN])`.",
  "",
  "### 1 known warning jumped",
  "",
  "- `/api/cron/race-challengers` warned on its one run, with `race pages skipped 12: tx-28, oh-09`, a count of 12 against at most 2 in the two weeks before.",
  "",
  "<details>",
  "<summary>4 already known</summary>",
  "",
  "- `/api/cron/nominations` failed its last run, at Dec 6, 2:00 AM MT, muted by #5. Row 3, the newest, reads `planted @someone 'tick' | pipe`.",
  "- `/api/cron/primaries` still takes a median 40 s over 2 runs, against a two-week median of 10 s and a limit of 55 s.",
  "- `/api/cron/lda` warned on its one run, and on 6 of 14 in the two weeks before, with `lda store-only: abc-123`.",
  "- `/api/cron/lda` warns on most runs, 1 of 1 here and 7 of 14 in the two weeks before, with `lda gaps unresolved: 2`.",
  "",
  "</details>",
  "",
  "<!-- /watchdog-digest -->",
].join("\n");
const GOLDEN_BODY = `${GOLDEN_DIGEST}\n\nThe watchdog rewrites this issue each morning, and a morning with something to report also gets a comment that mentions the repo's owner. Closing it as *not planned* stops the digest, and reopening it starts it again.`;

// A RunRow written out, for the in-memory fixtures that need no store.
let rowId = 500;
const r7 = (at: string, status = "success", elapsed = 10_000, err: string | null = null): RunRow => ({
  id: rowId++,
  started_at: iso(at7(at) + 20_000),
  ended_at: iso(at7(at) + 20_000 + elapsed),
  elapsed_ms: elapsed,
  status,
  error_message: err,
});

// The digest's events, as GitHub writes them: on CSU-J3/cbt, issue 8, by OWNER, unless told otherwise.
type DigestEvent = { action: string; issue: AlertIssue | null; repository: { name: string; owner: { login: string } }; changes?: { body?: { from?: unknown } } };
type DigestDecision =
  | { act: "comment"; owner: string; repo: string; number: number; through: string; items: number; body: string }
  | { act: "skip"; number: number | null; reason: string }
  | { act: "fail"; why: string };
const digestBody = (through: string, items: number, text = "6 things to report from Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, across 249 runs.") =>
  `<!-- watchdog-digest through=${through} items=${items} -->\n\n${text}\n\n<!-- /watchdog-digest -->\n\nThe watchdog rewrites this issue each morning.`;
const digestEvent = (
  action: string,
  body: string | null,
  over: { association?: string | null; pr?: boolean; from?: string | null; number?: number; owner?: string; repo?: string; noIssue?: boolean } = {},
): DigestEvent => {
  const issue: AlertIssue = { number: over.number ?? 8, title: "watchdog: daily digest", body };
  if (over.association !== null) issue.author_association = over.association ?? "OWNER";
  if (over.pr) issue.pull_request = { url: "https://api.github.com/repos/CSU-J3/cbt/pulls/8" };
  return {
    action,
    issue: over.noIssue ? null : issue,
    repository: { name: over.repo ?? "cbt", owner: { login: over.owner ?? "CSU-J3" } },
    ...(over.from === undefined || over.from === null ? {} : { changes: { body: { from: over.from } } }),
  };
};

// lib/cron-log.ts's chronicText, with one flag per mutant (the control: with no flag it equals the tree's on
// every input here).
const mirrorChronic = (c: string | readonly string[] | undefined, f: { keepInner?: boolean } = {}): string | undefined => {
  if (c === undefined || typeof c === "string") return c;
  if (c.length === 0) return undefined;
  return c.map((w) => (f.keepInner ? w : w.split("; ").join(", "))).join("; ");
};
const CHRONIC_INPUTS: (string | readonly string[] | undefined)[] = [
  ["alpha: a; b", "bravo: c"],
  ["one"],
  [],
  "a string; stored as it comes",
  undefined,
  ["x;y", "; leading", "trailing; ", "two; inner; ones"],
];

// The route files' chronicErr and softTimeoutMs, read with the TypeScript parser.
function chronicJoinFindings(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const decls = new Map<string, ts.Expression>();
  const visitDecl = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) decls.set(n.name.text, n.initializer);
    ts.forEachChild(n, visitDecl);
  };
  visitDecl(sf);
  const badJoins = (n: ts.Node): string[] => {
    const out: string[] = [];
    const visit = (x: ts.Node) => {
      if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === "join") {
        const arg = x.arguments[0];
        if (arg && ts.isStringLiteralLike(arg) && (arg.text === "; " || arg.text.includes("|"))) out.push(x.getText());
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return out;
  };
  // The expression's value, through parentheses, a conditional's branches, `||`, `??` and one identifier.
  const values = (e: ts.Expression, depth = 0): ts.Expression[] => {
    if (ts.isParenthesizedExpression(e)) return values(e.expression, depth);
    if (ts.isConditionalExpression(e)) return [...values(e.whenTrue, depth), ...values(e.whenFalse, depth)];
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) return [...values(e.left, depth), ...values(e.right, depth)];
    if (ts.isIdentifier(e) && depth < 3 && decls.has(e.text) && e.text !== "chronicErr") return [e, ...values(decls.get(e.text)!, depth + 1)];
    return [e];
  };
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    let init: ts.Expression | undefined;
    if (ts.isPropertyAssignment(n) && n.name.getText() === "chronicErr") init = n.initializer;
    if (ts.isVariableDeclaration(n) && n.name.getText() === "chronicErr") init = n.initializer;
    if (init) for (const v of values(init)) for (const j of badJoins(v)) out.push(`${file}: chronicErr from ${j}`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...new Set(out)];
}
function routeFiles(dir = "app/api"): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...routeFiles(p));
    else if (e.name === "route.ts") out.push(p);
  }
  return out.sort();
}
// A route file's soft timeout: the `softTimeoutMs` it hands wrapCronRoute, a literal or a const, or null
// for none (lib/cron-log.ts's default).
function fileSoftTimeout(file: string, text: string): number | null | string {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const consts = new Map<string, ts.Expression>();
  const found: ts.Expression[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) consts.set(n.name.text, n.initializer);
    if (ts.isPropertyAssignment(n) && n.name.getText() === "softTimeoutMs") found.push(n.initializer);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const num = (e: ts.Expression | undefined): number | string => {
    if (e && ts.isNumericLiteral(e)) return Number(e.text.replace(/_/g, ""));
    if (e && ts.isIdentifier(e) && consts.has(e.text)) return num(consts.get(e.text));
    return `unresolved ${e?.getText() ?? "?"}`;
  };
  const vals = [...new Set(found.map((e) => num(e)))];
  if (vals.length === 0) return null;
  return vals.length === 1 ? vals[0]! : `several: ${vals.join(", ")}`;
}
const CRON_LOG_DEFAULT = Number(/^const DEFAULT_SOFT_TIMEOUT_MS = ([\d_]+);$/m.exec(readFileSync("lib/cron-log.ts", "utf8"))?.[1]?.replace(/_/g, "") ?? NaN);
function softTimeoutProblems(routes: readonly CronRoute[]): string[] {
  const out: string[] = [];
  for (const r of routes) {
    const file = `app${r.path}/route.ts`;
    if (!existsSync(file)) {
      out.push(`${r.path}: no ${file}`);
      continue;
    }
    const v = fileSoftTimeout(file, readFileSync(file, "utf8"));
    const want = typeof v === "number" ? v : v === null ? CRON_LOG_DEFAULT : NaN;
    const reg = r.softTimeoutMs ?? DIGEST_DEFAULT_SOFT_TIMEOUT_MS;
    if (reg !== want) out.push(`${r.path}: CRON_ROUTES ${reg}, ${file} ${v ?? `none (${CRON_LOG_DEFAULT})`}`);
  }
  return out;
}

// A GitHub client for the run checks: a fixed listing, every call recorded, editBody included.
class DigestRecorder implements IssueReader, IssueWriter {
  calls: string[] = [];
  bodies = new Map<number, string>();
  next = 90;
  constructor(private open: IssueListing[], private closed: IssueListing[] = []) {}
  async listOpenIssues() {
    this.calls.push("list open");
    return this.open;
  }
  async listClosedIssues() {
    this.calls.push("list closed");
    return this.closed;
  }
  async ensureLabel() {
    this.calls.push("label");
    return true;
  }
  async openIssue(title: string, body: string, labels: string[]) {
    const n = this.next++;
    this.calls.push(`open ${n} ${title}${labels.length ? ` [${labels.join(",")}]` : ""}`);
    this.bodies.set(n, body);
    return n;
  }
  async comment(issue: number, body: string) {
    this.calls.push(`comment ${issue}`);
    this.bodies.set(-issue, body);
  }
  async close(issue: number, reason: "completed" | "not_planned") {
    this.calls.push(`close ${issue} ${reason}`);
  }
  async editBody(issue: number, body: string) {
    this.calls.push(`edit ${issue}`);
    this.bodies.set(issue, body);
  }
}
// The marker's form of a whole ISO time: 2026-12-05T15:20Z.
const mk = (isoTime: string) => `${isoTime.slice(0, 16)}Z`;
const digestIssue = (n: number, through: string, over: Partial<IssueListing> = {}): IssueListing => ({
  number: n,
  state: "open",
  body: digestBody(mk(through), 3),
  author_association: "OWNER",
  created_at: through,
  ...over,
});
const isDigestRead = (s: Stmt) => /ORDER BY started_at, id/.test(s.sql) && /started_at > \?/.test(s.sql);

type ComposeInput = Parameters<typeof composeDigest>[0];
type C7 = {
  window(startedAt: string, through: string | null): { from: string; to: string; due: boolean };
  listing(l: readonly IssueListing[]): IssueListing[];
  rules: DigestRules;
  rows(m: Map<string, RunRow[]>, to: string): Map<string, RunRow[]>;
  compose(input: ComposeInput, rules: DigestRules): ReturnType<typeof composeDigest>;
  run(src: FleetSources, runId: number, hooks?: { onReconciled?(p: WatchdogPayload): void }): ReturnType<typeof watchdogRun>;
  chronic(c: string | readonly string[] | undefined): string | undefined;
  count(w: string): number | null;
  decide(e: DigestEvent): DigestDecision;
  workflow: string;
};
const DIGEST_WF = ".github/workflows/watchdog-digest.yml";
const digestWorkflow = existsSync(DIGEST_WF) ? readFileSync(DIGEST_WF, "utf8") : "";
const DIGEST_IF = "contains(fromJSON('[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]'), github.event.issue.author_association) && startsWith(github.event.issue.body, '<!-- watchdog-digest ')";
const here7: C7 = {
  window: (s, t) => digestWindow(s, t),
  listing: (l) => [...l],
  rules: DIGEST_RULES,
  rows: (m) => m,
  compose: (input, rules) => composeDigest(input, rules),
  run: (src, runId, hooks) => watchdogRun(src, runId, hooks),
  chronic: (c) => chronicText(c),
  count: (w) => warningCount(w),
  decide: (e) => digestScript.decide(e) as DigestDecision,
  workflow: digestWorkflow,
};
const c7Seen = { due: 0, fixed: 0, trust: 0, mute: 0, upTo: 0, noRedact: 0, ahead: 0, everyEdit: 0, items0: 0, wfStarts: 0, editLogged: 0, stubPosts: 0, entryPrinted: 0, mirrorsHold: false, golden: false, countColon: 0, countFirst: 0, foldToo: 0, itemsOut: 0 };
// HO 852: the mutants' readings of a count, and their rewrites of the tree's composition.
const afterColonOnly = (w: string): number | null => {
  const at = w.indexOf(":");
  const m = at < 0 ? null : /^\s*(\d+)(?![\w-])/.exec(w.slice(at + 1));
  return m ? Number(m[1]) : null;
};
const firstNumber = (w: string): number | null => {
  const m = /(?<![\w-])\d+(?![\w-])/.exec(w);
  return m ? Number(m[0]) : null;
};
const JUMP_HEADING = /^### \d+ known warnings? jumped$/;
function jumpedBullets(lines: readonly string[]): string[] {
  const h = lines.findIndex((l) => JUMP_HEADING.test(l));
  const out: string[] = [];
  if (h >= 0) for (let k = h + 2; k < lines.length && lines[k]!.startsWith("- "); k++) out.push(lines[k]!);
  return out;
}
// The jumped lines put in the fold as well (its summary's count with them).
function foldJumpedToo(out: ReturnType<typeof composeDigest>): ReturnType<typeof composeDigest> {
  const lines = out.digest.split("\n");
  const jumped = jumpedBullets(lines);
  if (jumped.length === 0) return out;
  c7Seen.foldToo++;
  const d = lines.indexOf("<details>");
  if (d >= 0) {
    const n = Number(/^<summary>(\d+) already known<\/summary>$/.exec(lines[d + 1]!)?.[1] ?? 0);
    lines[d + 1] = `<summary>${n + jumped.length} already known</summary>`;
    lines.splice(d + 3, 0, ...jumped);
  } else lines.splice(lines.indexOf(DIGEST_END), 0, "<details>", `<summary>${jumped.length} already known</summary>`, "", ...jumped, "", "</details>", "");
  const digest = lines.join("\n");
  return { digest, body: out.body.replace(out.digest, digest), counts: { ...out.counts, known: out.counts.known + jumped.length } };
}
// `items` without the jumped lines: the marker and the headline count the rest.
function itemsWithoutJumped(out: ReturnType<typeof composeDigest>, to: string): ReturnType<typeof composeDigest> {
  if (out.counts.jumped === 0) return out;
  c7Seen.itemsOut++;
  const items = out.counts.items - out.counts.jumped;
  const lines = out.digest.split("\n");
  lines[0] = digestMarker(to, items);
  lines[2] = lines[2]!.replace(/^(\d+ things?|Nothing) to report/, items === 0 ? "Nothing to report" : `${items} ${items === 1 ? "thing" : "things"} to report`);
  const digest = lines.join("\n");
  return { digest, body: out.body.replace(out.digest, digest), counts: { ...out.counts, items } };
}
const mutants7: { name: string; impl: C7 }[] = [
  {
    name: "a digest due on every run",
    impl: {
      ...here7,
      window: (s, t) => {
        const w = digestWindow(s, t);
        if (!w.due) c7Seen.due++;
        return { ...w, due: true };
      },
    },
  },
  {
    name: "a window fixed at 24 hours",
    impl: {
      ...here7,
      window: (s, t) => {
        const w = digestWindow(s, t);
        const from = iso(Date.parse(w.to) - DAY);
        if (from !== w.from) c7Seen.fixed++;
        return { ...w, from };
      },
    },
  },
  {
    name: "a marker trusted from any author",
    impl: {
      ...here7,
      listing: (l) =>
        l.map((i) => {
          if (i.author_association === "OWNER") return i;
          c7Seen.trust++;
          return { ...i, author_association: "OWNER" };
        }),
    },
  },
  {
    name: "the mute ignored",
    impl: {
      ...here7,
      listing: (l) =>
        l.map((i) => {
          if (!(i.state === "closed" && i.state_reason === "not_planned")) return i;
          c7Seen.mute++;
          return { ...i, state_reason: "completed" };
        }),
    },
  },
  { name: "every warning counted", impl: { ...here7, rules: { ...DIGEST_RULES, warningBaselineMs: 0 } } },
  {
    name: "slots matched against rows up to `to` alone",
    impl: {
      ...here7,
      rows: (m, to) =>
        new Map(
          [...m].map(([k, rows]) => [
            k,
            rows.filter((r) => {
              const keep = r.started_at <= to;
              if (!keep) c7Seen.upTo++;
              return keep;
            }),
          ]),
        ),
    },
  },
  { name: "the half-limit test dropped", impl: { ...here7, rules: { ...DIGEST_RULES, limitShare: 0 } } },
  { name: "the day-before test dropped", impl: { ...here7, rules: { ...DIGEST_RULES, dayBeforeMs: 0 } } },
  {
    // redactSecrets reads the credentials' values from the environment at call time, so the tree's
    // composition with them unset is the span without it.
    name: "the span without redactSecrets",
    impl: {
      ...here7,
      compose: (input, rules) => {
        const saved = { c: process.env.CRON_SECRET, t: process.env.WATCHDOG_GITHUB_TOKEN };
        delete process.env.CRON_SECRET;
        delete process.env.WATCHDOG_GITHUB_TOKEN;
        c7Seen.noRedact++;
        try {
          return composeDigest(input, rules);
        } finally {
          if (saved.c !== undefined) process.env.CRON_SECRET = saved.c;
          if (saved.t !== undefined) process.env.WATCHDOG_GITHUB_TOKEN = saved.t;
        }
      },
    },
  },
  {
    // The digest first, on its own read of the listing, then the run without it.
    name: "the digest ahead of the reconcile",
    impl: {
      ...here7,
      run: async (src, runId, hooks) => {
        if (!src.digest) return watchdogRun(src, runId, hooks);
        const [open, closed] = [await src.gh.listOpenIssues(), await src.gh.listClosedIssues()];
        c7Seen.ahead++;
        const d = await src.digest({ listing: [...open, ...closed], active: [], muted: [], opened: [], startedAt: new Date().toISOString(), write: true });
        const r = await watchdogRun({ ...src, digest: undefined }, runId, hooks);
        return d && !("yielded" in r.payload) ? { ...r, payload: { ...r.payload, digest: d } } : r;
      },
    },
  },
  { name: "a warning's inner `; ` left in", impl: { ...here7, chronic: (c) => mirrorChronic(c, { keepInner: true }) } },
  {
    name: "a script that answers every edit",
    impl: {
      ...here7,
      decide: (e) => {
        if (e.action !== "edited") return here7.decide(e);
        c7Seen.everyEdit++;
        return here7.decide({ ...e, action: "opened" });
      },
    },
  },
  {
    name: "one that answers `items=0`",
    impl: {
      ...here7,
      decide: (e) => {
        const b = e.issue?.body;
        if (e.action !== "edited" || typeof b !== "string" || !/ items=0 -->/.test(b.split("\n")[0]!)) return here7.decide(e);
        c7Seen.items0++;
        return here7.decide({ ...e, issue: { ...e.issue!, body: b.replace(" items=0 -->", " items=1 -->") } });
      },
    },
  },
  (() => {
    const text = digestWorkflow.replace(" && startsWith(github.event.issue.body, '<!-- watchdog-digest ')", "");
    if (text !== digestWorkflow) c7Seen.wfStarts++;
    return { name: "the workflow without its startsWith", impl: { ...here7, workflow: text } };
  })(),
  // HO 852's.
  { name: "the share test dropped", impl: { ...here7, rules: { ...DIGEST_RULES, secondDayShare: 0 } } },
  { name: "the floor of 10 dropped", impl: { ...here7, rules: { ...DIGEST_RULES, jumpFloor: 0 } } },
  { name: "the factor dropped", impl: { ...here7, rules: { ...DIGEST_RULES, jumpFactor: 0 } } },
  {
    name: "the count read after the colon alone",
    impl: {
      ...here7,
      count: (w) => {
        const n = afterColonOnly(w);
        if (n !== warningCount(w)) c7Seen.countColon++;
        return n;
      },
    },
  },
  {
    name: "the count read as the text's first number",
    impl: {
      ...here7,
      count: (w) => {
        const n = firstNumber(w);
        if (n !== warningCount(w)) c7Seen.countFirst++;
        return n;
      },
    },
  },
  { name: "a jumped warning left in the fold too", impl: { ...here7, compose: (input, rules) => foldJumpedToo(composeDigest(input, rules)) } },
  { name: "`jumped` left out of `items`", impl: { ...here7, compose: (input, rules) => itemsWithoutJumped(composeDigest(input, rules), input.to) } },
];

async function kindsDigest(v: C7) {
  const db = await store7(KINDS);
  const read = await readDigestRows(db, CRON_ROUTES, F7);
  const am = read.get(P7.amendments)!.find((r) => r.id === 1)!;
  const nom = read.get(P7.nominations)!.find((r) => r.id === 3)!;
  const incidents: DigestIncident[] = [
    { route: P7.amendments, kind: "failing", since: am.started_at, rows: [am], issue: 4, mutedBy: null },
    { route: P7.nominations, kind: "failing", since: nom.started_at, rows: [nom], issue: null, mutedBy: 5 },
  ];
  return { read, out: v.compose({ routes: CRON_ROUTES, rowsByPath: v.rows(read, T7), incidents, from: F7, to: T7 }, v.rules) };
}
const lineOf = (digest: string, start: string) => digest.split("\n").find((l) => l.startsWith(`- ${start}`)) ?? null;

async function case7(v: C7, isHere: boolean): Promise<Check[]> {
  const checks: Check[] = [];

  // The window and the due rule, on a fixed clock (the 15:25 UTC run's to is 15:20).
  {
    const w = (s: string, t: string | null) => v.window(s, t);
    const first = w("2026-12-06T15:25:00.000Z", null);
    const cut = w("2026-12-06T15:25:41.777Z", null);
    const due = w("2026-12-06T15:25:00.000Z", "2026-12-05T15:20:00.000Z");
    const early = w("2026-12-06T14:25:00.000Z", "2026-12-05T15:20:00.000Z");
    const after = w("2026-12-06T16:25:00.000Z", "2026-12-06T15:20:00.000Z");
    const missed = w("2026-12-06T16:25:00.000Z", "2026-12-05T15:20:00.000Z");
    const old = w("2026-12-06T15:25:00.000Z", "2026-11-27T15:20:00.000Z");
    checks.push({ what: "a first digest is due and reaches 24 hours back from the run's start less 5 minutes", ok: first.due && first.from === F7 && first.to === T7, note: JSON.stringify(first) });
    checks.push({ what: "`to` is cut to the minute", ok: cut.to === T7 && cut.from === F7, note: JSON.stringify(cut) });
    checks.push({ what: "the 15:25 UTC run is due on yesterday's digest, from its `through`", ok: due.due && due.from === F7 && due.to === T7, note: JSON.stringify(due) });
    checks.push({ what: "the 14:25 run isn't, nor the 16:25 run after the 15:25 one wrote", ok: !early.due && !after.due, note: `${JSON.stringify(early)}; ${JSON.stringify(after)}` });
    checks.push({ what: "a run missed at 15:25 is picked up at 16:25, over a window to 16:20", ok: missed.due && missed.from === F7 && missed.to === "2026-12-06T16:20:00.000Z", note: JSON.stringify(missed) });
    checks.push({ what: "a `through` 9 days back is cut to 7", ok: old.due && old.from === "2026-11-29T15:20:00.000Z" && old.to === T7, note: JSON.stringify(old) });
  }

  // The standing issue.
  {
    const listing: IssueListing[] = [
      digestIssue(40, F7, { author_association: "NONE" }),
      digestIssue(41, F7, { pull_request: { url: "x" } }),
      digestIssue(42, F7, { body: `A note first.\n${digestBody(mk(F7), 3)}` }),
      digestIssue(43, F7),
      digestIssue(39, F7, { state: "closed", state_reason: "not_planned", closed_at: "2026-12-01T00:00:00.000Z" }),
    ];
    const s = standingIssue(v.listing(listing));
    checks.push({
      what: "a stranger's marker, a pull request and a marker on the second line pass the standing issue by",
      ok: s.standing?.number === 43 && s.extras.length === 0 && s.mutedBy === null,
      note: `standing ${s.standing?.number ?? "none"}, extras ${s.extras.map((x) => x.number).join(",") || "none"}`,
    });
    const muteListing: IssueListing[] = [
      digestIssue(60, F7, { state: "closed", state_reason: "completed", closed_at: "2026-12-01T00:00:00.000Z" }),
      digestIssue(61, F7, { state: "closed", state_reason: "not_planned", closed_at: "2026-12-03T00:00:00.000Z" }),
    ];
    const m = standingIssue(v.listing(muteListing));
    checks.push({ what: "with none open, a not-planned close on the last one closed mutes the digest", ok: m.standing === null && m.mutedBy?.number === 61, note: `muted by ${m.mutedBy?.number ?? "none"}` });
    const fresh = standingIssue(v.listing([muteListing[1]!, digestIssue(62, F7, { state: "closed", state_reason: "completed", closed_at: "2026-12-04T00:00:00.000Z" })]));
    checks.push({ what: "a completed close after it leaves no mute, so a new issue opens", ok: fresh.standing === null && fresh.mutedBy === null, note: `muted by ${fresh.mutedBy?.number ?? "none"}` });
    // The review's: a stranger's closed digest issue, the last closed, mutes nothing.
    const strangers = standingIssue(v.listing([digestIssue(62, F7, { state: "closed", state_reason: "completed", closed_at: "2026-12-04T00:00:00.000Z" }), digestIssue(63, F7, { state: "closed", state_reason: "not_planned", closed_at: "2026-12-05T00:00:00.000Z", author_association: "NONE" })]));
    checks.push({ what: "a stranger's not-planned close on a digest issue, the last closed, mutes nothing", ok: strangers.standing === null && strangers.mutedBy === null, note: `muted by ${strangers.mutedBy?.number ?? "none"}` });

    // digestTick on these, at the 15:25 UTC run, on a recording writer.
    const tick = async (l: IssueListing[], startedAt = "2026-12-06T15:25:00.000Z") => {
      const db = await store([]);
      const gh = new DigestRecorder([], []);
      let reads = 0;
      const logged = through(db, (st) => {
        if (isDigestRead(st)) reads++;
        return st;
      });
      const out = await digestTick({ db: logged, routes: CRON_ROUTES, writer: gh, listing: v.listing(l), active: [], muted: [], opened: [], startedAt, write: true });
      return { out, calls: gh.calls, bodies: gh.bodies, reads };
    };
    const two = await tick([digestIssue(52, F7), digestIssue(50, F7)]);
    checks.push({
      what: "of two open, the lower is edited and the other gets a comment naming it and a completed close",
      ok: two.out?.op === "edited" && two.out.issue === 50 && two.calls.join(",") === "edit 50,comment 52,close 52 completed" && two.bodies.get(-52) === "The watchdog's digest lives on #50, so it closes this one as *completed*.",
      note: `${JSON.stringify(two.out?.op)} ${two.calls.join(", ")}`,
    });
    const muted = await tick(muteListing);
    checks.push({ what: "a due run on the mute writes nothing, reads no rows and answers `muted` with the issue", ok: JSON.stringify(muted.out) === JSON.stringify({ op: "muted", issue: 61 }) && muted.calls.length === 0 && muted.reads === 0, note: `${JSON.stringify(muted.out)}; calls ${muted.calls.join(",") || "none"}; reads ${muted.reads}` });
    const opened = await tick([muteListing[1]!, digestIssue(62, F7, { state: "closed", state_reason: "completed", closed_at: "2026-12-04T00:00:00.000Z" })]);
    checks.push({
      what: "after a completed close, a due run opens `watchdog: daily digest`, labeled, its body opening on the marker",
      ok: opened.out?.op === "opened" && opened.out.issue === 90 && opened.calls.join(",") === "label,open 90 watchdog: daily digest [watchdog]" && /^<!-- watchdog-digest through=2026-12-06T15:20Z items=\d+ -->\n/.test(opened.bodies.get(90) ?? ""),
      note: `${JSON.stringify(opened.out?.op)} ${opened.calls.join(", ")}`,
    });
    // A label that doesn't land: the issue opens unlabeled and the run's chronicErr names it.
    {
      const db = await store([]);
      const gh = new DigestRecorder([], []);
      gh.ensureLabel = async () => (gh.calls.push("label"), false);
      const warned: string[] = [];
      const out = await digestTick({ db, routes: CRON_ROUTES, writer: gh, listing: [], active: [], muted: [], opened: [], startedAt: "2026-12-06T15:25:00.000Z", write: true, warn: (w) => warned.push(w) });
      checks.push({ what: "a digest open whose label doesn't land opens unlabeled and warns `digest label unavailable`", ok: out?.op === "opened" && gh.calls.join(",") === "label,open 90 watchdog: daily digest" && JSON.stringify(warned) === JSON.stringify(["digest label unavailable"]), note: `${gh.calls.join(", ")}; ${JSON.stringify(warned)}` });
    }
    const reopened = await tick([digestIssue(61, "2026-11-27T15:20:00.000Z")]);
    checks.push({
      what: "a reopened one is edited, its window cut to 7 days",
      ok: reopened.out?.op === "edited" && reopened.out.issue === 61 && reopened.out.from === "2026-11-29T15:20:00.000Z" && reopened.out.to === T7 && reopened.reads === CRON_ROUTES.length,
      note: JSON.stringify(reopened.out),
    });
  }

  // Each counted kind on planted rows, the golden copy and the text.
  {
    const { read, out } = await kindsDigest(v);
    const d = out.digest;
    if (isHere) c7Seen.golden = out.body === GOLDEN_BODY;
    checks.push({ what: "the kinds fixture's body equals its golden copy, footer included", ok: out.body === GOLDEN_BODY, note: out.body === GOLDEN_BODY ? `${out.body.length} characters` : d.split("\n").filter((l, k) => l !== GOLDEN_DIGEST.split("\n")[k]).slice(0, 3).join(" | ") });
    checks.push({ what: "a failing row an open incident holds is listed once, as the incident", ok: lineOf(d, `\`${P7.amendments}\` failed its last run`) != null && d.split(`\`${P7.amendments}\``).length === 2, note: `${d.split(`\`${P7.amendments}\``).length - 1} mentions` });
    const sumRows = read.get(P7.summarize)!;
    const late = sumRows.find((r) => r.started_at > T7);
    checks.push({
      what: "a slot whose row started 46 s in, and the slot at `to` whose row started 30 s after it (read past `to`), aren't missed; Dec 6 03:00 UTC is",
      ok: lineOf(d, `\`${P7.summarize}\``) === `- \`${P7.summarize}\` has no run for 1 of its 144 slots, at Dec 5, 8:00 PM MT.` && late?.started_at === "2026-12-06T15:20:30.000Z",
      note: `${lineOf(d, `\`${P7.summarize}\``) ?? "no line"}; the row past to ${late?.started_at ?? "none"}`,
    });
    checks.push({ what: "a route's slots before its first row in the read don't count", ok: !d.includes(`\`${P7.kalshi}\``), note: lineOf(d, `\`${P7.kalshi}\``) ?? "no kalshi line" });
    checks.push({
      what: "a warning on 7 of 14 earlier success rows stands, one on 6 of 14 is known, one on none is new",
      ok:
        lineOf(d, `\`${P7.lda}\` warns on most runs, 1 of 1 here and 7 of 14`) != null &&
        lineOf(d, `\`${P7.lda}\` warned on its one run, and on 6 of 14`) != null &&
        d.split("<details>")[0]!.includes(`- \`${P7.lda}\` warned on its one run, with \`lda gaps: 1 inserted`),
      note: d.split("\n").filter((l) => l.includes(P7.lda)).join(" | "),
    });
    checks.push({ what: "a slow route at exactly twice the baseline and half the limit counts", ok: d.split("<details>")[0]!.includes(`- \`${P7.billRosters}\` took a median 145 s over 8 runs`), note: lineOf(d, `\`${P7.billRosters}\``) ?? "no line" });
    checks.push({ what: "a hair under twice and a hair under half don't", ok: !d.includes(`\`${P7.sync}\``) && !d.includes(`\`${P7.generalBallot}\``), note: [lineOf(d, `\`${P7.sync}\``), lineOf(d, `\`${P7.generalBallot}\``)].join(" | ") });
    checks.push({ what: "a slow route on 4 earlier rows doesn't", ok: !d.includes(`\`${P7.ratingHistory}\``), note: lineOf(d, `\`${P7.ratingHistory}\``) ?? "no line" });
    checks.push({
      what: "a route slow for a second day sits under the fold as `still takes`",
      ok: d.split("<details>")[1]?.includes(`- \`${P7.primaries}\` still takes a median 40 s over 2 runs, against a two-week median of 10 s and a limit of 55 s.`) === true && !d.split("<details>")[0]!.includes(P7.primaries),
      note: lineOf(d, `\`${P7.primaries}\``) ?? "no line",
    });
    checks.push({
      what: "a second day at 0.8 of its limit or more counts, under the slow heading as `still takes`",
      ok: d.split("<details>")[0]!.includes(`\n- \`${P7.syncVotes}\` still takes a median 50 s over 1 run, against a two-week median of 20 s and a limit of 55 s.\n`) && !(d.split("<details>")[1] ?? "").includes(P7.syncVotes),
      note: lineOf(d, `\`${P7.syncVotes}\``) ?? "no line",
    });
    checks.push({
      what: "a known warning whose count jumped sits once, above the fold, under `1 known warning jumped`",
      ok: d.split("<details>")[0]!.includes(`\n### 1 known warning jumped\n\n- \`${P7.raceChallengers}\` warned on its one run, with \`race pages skipped 12: tx-28, oh-09\`, a count of 12 against at most 2 in the two weeks before.\n`) && d.split(P7.raceChallengers).length === 2,
      note: lineOf(d, `\`${P7.raceChallengers}\``) ?? "no line",
    });
    checks.push({ what: "the fake CRON_SECRET and WATCHDOG_GITHUB_TOKEN values come out redacted", ok: !out.body.includes(FAKE_CRON_SECRET) && !out.body.includes(FAKE_TOKEN) && out.body.includes("[REDACTED:CRON_SECRET]") && out.body.includes("[REDACTED:WATCHDOG_GITHUB_TOKEN]") });
    checks.push({
      what: "`@someone` and a backtick sit inert in one code span, and the pipe there is unescaped",
      ok: !outsideSpans(out.body).includes("@") && out.body.includes("`planted @someone 'tick' | pipe`") && !out.body.includes("\\|"),
      note: lineOf(d, `\`${P7.nominations}\``) ?? "no line",
    });
    const above = d.split("<details>")[0]!.split("\n").filter((l) => l.startsWith("- "));
    checks.push({ what: "the marker's `items` equals the bullets above the fold", ok: parseDigestMarker(d)?.items === above.length && above.length === out.counts.items, note: `marker ${parseDigestMarker(d)?.items}, bullets ${above.length}, counts ${JSON.stringify(out.counts)}` });
  }

  // Every sentence of § 1.F, each on its own input (no store).
  {
    rowId = 500;
    const compose = (rows: Record<string, RunRow[]>, incidents: DigestIncident[] = []) =>
      v.compose({ routes: CRON_ROUTES, rowsByPath: new Map(Object.entries(rows)), incidents, from: F7, to: T7 }, v.rules).digest;
    const quiet = compose({});
    checks.push({
      what: "a quiet morning: the headline alone",
      ok: quiet === `<!-- watchdog-digest through=2026-12-06T15:20Z items=0 -->\n\nNothing to report from Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, across 0 runs.\n\n<!-- /watchdog-digest -->`,
      note: JSON.stringify(quiet),
    });
    const c3 = [r7("2026-12-06T12:05:00", "error", 1_000, "boom 3"), r7("2026-12-06T06:05:00", "orphaned", 1_000, "reaped by wrapCronRoute"), r7("2026-12-06T00:05:00", "error", 1_000, "boom 1")];
    const t2 = [r7("2026-12-06T12:05:00", "timeout", 290_054, "cron soft timeout after 290054ms"), r7("2026-12-06T06:05:00", "timeout", 290_051, "cron soft timeout after 290051ms")];
    const am1 = r7(ROW_AM, "error", 15_000, "planted");
    const inc = (route: string, kind: WatchdogKind, rows: RunRow[], issue: number | null, since?: string | null): DigestIncident => ({ route, kind, since: since === undefined ? rows[rows.length - 1]!.started_at : since, rows, issue, mutedBy: null });
    const sentences: [string, string, string][] = [
      ["failing for K runs", compose({}, [inc(P7.committees, "failing", c3, 9)]), `\`${P7.committees}\` has failed its last 3 runs, since Dec 5, 5:05 PM MT (#9). Row ${c3[0]!.id}, the newest, reads \`boom 3\`.`],
      ["timing out for K runs", compose({}, [inc(P7.committees, "timing-out", t2, 9)]), `\`${P7.committees}\` has timed out on its last 2 runs, since Dec 5, 11:05 PM MT (#9). Row ${t2[0]!.id}, the newest, reads \`cron soft timeout after 290054ms\`.`],
      ["stale, with its last success or timeout", compose({}, [inc(P7.news, "stale", [], 9, "2026-12-05T13:00:20.000Z")]), `\`${P7.news}\` is stale, its last success or timeout at Dec 5, 6:00 AM MT (#9).`],
      ["stale, never alive, with no issue (no parenthesis)", compose({}, [inc(P7.news, "stale", [], null, null)]), `\`${P7.news}\` has no success or timeout on record.`],
      ["failing once, with no issue (no parenthesis)", compose({}, [inc(P7.amendments, "failing", [am1], null)]), `\`${P7.amendments}\` failed its last run, at Dec 6, 12:00 AM MT. Row ${am1.id}, the newest, reads \`planted\`.`],
    ];
    const sv = r7("2026-12-06T10:00:00", "timeout", 55_049, "cron soft timeout after 55049ms");
    sentences.push(["a route with one run in the window, timed out", compose({ [P7.syncVotes]: [r7("2026-12-05T10:00:00"), sv] }), `\`${P7.syncVotes}\` timed out on its one run, row ${sv.id} at Dec 6, 3:00 AM MT, its newest run. It reads \`cron soft timeout after 55049ms\`.`]);
    const mixed = [r7("2026-12-05T18:05:00"), r7("2026-12-06T00:05:00", "error", 1_000, "boom"), r7("2026-12-06T06:05:00", "timeout", 290_000, "cron soft timeout after 290000ms"), r7("2026-12-06T12:05:00"), r7("2026-12-06T18:05:00", "error", 1_000, "later")];
    sentences.push(["mixed failures", compose({ [P7.committees]: [r7("2026-12-05T12:05:00"), mixed[0]!, mixed[1]!, mixed[3]!, mixed[2]!, mixed[4]!].sort((a, b) => (a.started_at < b.started_at ? -1 : 1)) }), `\`${P7.committees}\` failed or timed out on 2 of its 4 runs, the newest row ${mixed[2]!.id} at Dec 5, 11:05 PM MT, and its next run succeeded. It reads \`cron soft timeout after 290000ms\`.`]);
    const lone = [r7("2026-12-05T18:05:00"), r7("2026-12-06T00:05:00"), r7("2026-12-06T06:05:00"), r7("2026-12-06T12:05:00", "error", 1_000, "boom"), r7("2026-12-06T18:05:00", "error", 1_000, "past the window")];
    sentences.push(["one failed run of several, its next run past the window a failure (neither ending)", compose({ [P7.committees]: lone }), `\`${P7.committees}\` failed 1 of its 4 runs, row ${lone[3]!.id} at Dec 6, 5:05 AM MT. It reads \`boom\`.`]);
    const kal = ["2026-12-05T14:15:00", "2026-12-05T16:15:00", "2026-12-05T18:15:00", "2026-12-05T22:15:00", "2026-12-06T00:15:00", "2026-12-06T04:15:00", "2026-12-06T06:15:00", "2026-12-06T08:15:00", "2026-12-06T10:15:00", "2026-12-06T12:15:00"].map((t) => r7(t));
    sentences.push(["K missed slots", compose({ [P7.kalshi]: kal }), `\`${P7.kalshi}\` has no run for 3 of its 12 slots, the first at Dec 5, 1:15 PM MT and the last at Dec 6, 7:15 AM MT.`]);
    sentences.push(["one slot, missed", compose({ [P7.raceChallengers]: [r7("2026-12-04T12:30:00"), r7("2026-12-05T12:30:00")] }), `\`${P7.raceChallengers}\` has no run for its one slot, at Dec 6, 5:30 AM MT.`]);
    const warn = [r7("2026-12-05T18:05:00", "success", 10_000, "committees list step failed: boom"), r7("2026-12-06T00:05:00"), r7("2026-12-06T06:05:00"), r7("2026-12-06T12:05:00")];
    sentences.push(["a warning on 1 of several runs", compose({ [P7.committees]: warn }), `\`${P7.committees}\` warned on 1 of its 4 runs, with \`committees list step failed: boom\`.`]);
    for (const [what, digest, want] of sentences) checks.push({ what: `§ 1.F's sentence: ${what}`, ok: digest.split("\n").includes(`- ${want}`), note: digest.split("\n").filter((l) => l.startsWith("- ")).join(" | ") || "no bullet" });
    const one = compose({ [P7.committees]: warn });
    checks.push({ what: "one thing reads singular, across N runs", ok: one.includes("\n1 thing to report from ") && one.includes("\n### 1 warning is new\n"), note: one.split("\n")[2] ?? "" });
    // The headings in the plural: two of each counted kind.
    const two = compose(
      {
        [P7.committees]: lone,
        [P7.kalshi]: kal,
        [P7.raceChallengers]: [r7("2026-12-04T12:30:00"), r7("2026-12-05T12:30:00")],
        [P7.news]: [r7("2026-12-06T15:00:00", "success", 1_000, "alpha: one; bravo: two")],
        [P7.syncVotes]: [r7("2026-12-05T10:00:00"), r7("2026-12-06T10:00:00", "error", 1_000, "boom")],
      },
      [inc(P7.amendments, "failing", [am1], 4), inc(P7.nominations, "failing", [r7(ROW_NOM, "error", 1_000, "x")], 5)],
    );
    checks.push({
      what: "the headings count and agree in the plural",
      ok: ["### 2 incidents are open", "### 2 routes had a run fail or time out", "### 2 routes missed a slot", "### 2 warnings are new"].every((h) => two.includes(`\n${h}\n`)),
      note: two.split("\n").filter((l) => l.startsWith("### ")).join(" | "),
    });
    const slow2 = v.compose(
      {
        routes: CRON_ROUTES,
        rowsByPath: new Map([P7.billRosters, P7.sync].map((p) => [p, [...Array.from({ length: 10 }, (_, k) => r7(iso(F7ms - (k + 2) * DAY).slice(0, 19), "success", 100_000)), r7("2026-12-06T03:40:00", "success", 250_000)]])),
        incidents: [],
        from: F7,
        to: T7,
      },
      v.rules,
    ).digest;
    checks.push({ what: "two slow routes read `2 routes take twice as long as they did`", ok: slow2.includes("\n### 2 routes take twice as long as they did\n"), note: slow2.split("\n").filter((l) => l.startsWith("### ")).join(" | ") });
    // A list stops at 20 bullets.
    const names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango", "uniform"];
    const many = compose({ [P7.committees]: [r7("2026-12-06T06:05:00", "success", 1_000, names.map((n) => `${n}: x`).join("; ")), r7("2026-12-06T12:05:00")] });
    const bullets = many.split("\n").filter((l) => l.startsWith("- "));
    const more = bullets.filter((l) => /^- and \d+ more$/.test(l));
    checks.push({
      what: "a list stops at 20 bullets and ends on `- and 1 more` for the 21st, and `items` still counts 21",
      ok: bullets.length === 21 && more.length === 1 && bullets[20] === "- and 1 more" && parseDigestMarker(many)?.items === 21,
      note: `${bullets.length} bullets, last ${JSON.stringify(bullets.at(-1))}, items ${parseDigestMarker(many)?.items}`,
    });
    checks.push({ what: "a warning's name drops its digits and stops at its first colon", ok: warningName("tail 119: HTTP 500 after 3.3 s") === "tail #" && warningName("meetings walk stopped at the deadline with 1 owed events not reached") === "meetings walk stopped at the deadline with # owed events not reached" });

    // The review's edges. The window is open at `from` and closed at `to` for slots, and the grace is 5 minutes:
    // summarize with no row for the slot at `from` (outside), a row 4:59 after Dec 6 01:00 (in time), a row 5:00
    // after Dec 6 02:00 (late, so missed), and the slot at `to` answered 30 s after it.
    const sum: RunRow[] = [r7("2026-12-05T14:20:00")];
    for (let s = F7ms + 10 * MIN; s <= T7ms; s += 10 * MIN) {
      const at = iso(s).slice(0, 19);
      if (s === at7("2026-12-06T01:00:00")) sum.push({ ...r7(at), started_at: iso(s + 299_000) });
      else if (s === at7("2026-12-06T02:00:00")) sum.push({ ...r7(at), started_at: iso(s + 300_000) });
      else if (s === T7ms) sum.push({ ...r7(at), started_at: iso(s + 30_000) });
      else sum.push(r7(at));
    }
    const edges = compose({ [P7.summarize]: sum });
    checks.push({
      what: "slots: the one at `from` is outside the window, the one at `to` inside, a row 4:59 after its slot is in time and one 5:00 after isn't",
      ok: edges.split("\n").includes(`- \`${P7.summarize}\` has no run for 1 of its 144 slots, at Dec 5, 7:00 PM MT.`),
      note: edges.split("\n").filter((l) => l.startsWith("- ")).join(" | ") || "no bullet",
    });
    // Exactly 5 earlier rows suffice for a baseline (the golden's 4 don't).
    const five = compose({ [P7.ratingHistory]: [...["01", "02", "03", "04", "05"].map((d) => r7(`2026-12-${d}T15:00:00`, "success", 10_000)), r7("2026-12-06T15:00:00", "success", 50_000)] });
    checks.push({ what: "a baseline of exactly 5 earlier success rows counts", ok: five.split("\n").includes(`- \`${P7.ratingHistory}\` took a median 50 s over 1 run, against a two-week median of 10 s and a limit of 55 s.`), note: lineOf(five, `\`${P7.ratingHistory}\``) ?? "no line" });
    // Seconds under 10 print with one decimal.
    const tenths = compose({ [P7.news]: [...Array.from({ length: 6 }, (_, k) => r7(iso(F7ms - (k + 2) * DAY).slice(0, 19), "success", 8_400)), r7("2026-12-06T15:00:00", "success", 30_000)] });
    checks.push({
      what: "seconds under 10 print with one decimal, the rest whole",
      ok: tenths.split("\n").includes(`- \`${P7.news}\` took a median 30 s over 1 run, against a two-week median of 8.4 s and a limit of 55 s.`) && seconds(9_940) === "9.9" && seconds(9_960) === "10" && seconds(248_300) === "248",
      note: lineOf(tenths, `\`${P7.news}\` took`) ?? "no line",
    });
    // An orphaned row is a failure.
    const orph = [r7("2026-12-05T18:05:00"), r7("2026-12-06T00:05:00", "orphaned", 300_000, "reaped by wrapCronRoute"), r7("2026-12-06T06:05:00"), r7("2026-12-06T12:05:00")];
    const orphLine = compose({ [P7.committees]: orph });
    checks.push({ what: "an `orphaned` row reads as a failed run", ok: orphLine.split("\n").includes(`- \`${P7.committees}\` failed 1 of its 4 runs, row ${orph[1]!.id} at Dec 5, 5:05 PM MT, and its next run succeeded. It reads \`reaped by wrapCronRoute\`.`), note: lineOf(orphLine, `\`${P7.committees}\``) ?? "no line" });
    // A route's warnings run in the order its newest rows name them, each with its newest text.
    const order = compose({ [P7.committees]: [r7("2026-12-05T18:05:00", "success", 10_000, "bravo: old text; alpha: a"), r7("2026-12-06T00:05:00"), r7("2026-12-06T06:05:00", "success", 10_000, "alpha: b"), r7("2026-12-06T12:05:00")] });
    const ws = order.split("\n").filter((l) => l.startsWith(`- \`${P7.committees}\` warned`));
    checks.push({
      what: "a route's warnings run in the order its newest rows name them, each with its newest text",
      ok: JSON.stringify(ws) === JSON.stringify([`- \`${P7.committees}\` warned on 2 of its 4 runs, with \`alpha: b\`.`, `- \`${P7.committees}\` warned on 1 of its 4 runs, with \`bravo: old text\`.`]),
      note: ws.join(" | ") || "no line",
    });
  }

  // incidentsOf: the open issue in the listing, the one the run opened, and the mute.
  {
    const cond = (r: string, kind: WatchdogKind): Condition => ({ route: r, kind, since: iso(T0), rows: [], threshold: 1 });
    const got = incidentsOf(
      [cond(P7.amendments, "failing"), cond(P7.nominations, "failing"), cond(P7.committees, "timing-out")],
      [{ number: 4, state: "open", body: marker(P7.amendments, "failing"), author_association: "OWNER" }],
      [{ route: P7.committees, kind: "timing-out", issue: 7 }],
      [{ op: "open", route: P7.nominations, kind: "failing", issue: 12 }],
    );
    checks.push({ what: "incidentsOf names the open issue, the one the run opened and the mute", ok: JSON.stringify(got.map((i) => [i.issue, i.mutedBy])) === JSON.stringify([[4, null], [12, null], [null, 7]]), note: JSON.stringify(got.map((i) => [i.route, i.issue, i.mutedBy])) });
  }

  // The run, on a recording client: the watchdog route's own composition of watchdogRun and digestTick.
  {
    const now = Date.now();
    const sources = (db: Store, gh: DigestRecorder): FleetSources => ({
      db,
      routes: CRON_ROUTES,
      health: async () => ({ routes: [...entriesFor().values()] }),
      gh,
      digest: (ctx) => digestTick({ ...ctx, db, routes: CRON_ROUTES, writer: ctx.write ? gh : null }),
    });
    const seeds: Seed[] = [{ route: NOMINATIONS.path, status: "error", at: now - HOUR, err: "planted nominations failure" }];
    const counted = async (s: Seed[]) => {
      const db = await store(s);
      const log = { reads: 0 };
      return { db: through(db, (st) => (isDigestRead(st) && log.reads++, st)), log };
    };
    const twoDays = iso(Math.floor((now - 2 * DAY) / MIN) * MIN);
    {
      const { db, log } = await counted(seeds);
      const gh = new DigestRecorder([digestIssue(80, twoDays)]);
      let hooked = 0;
      const r = await v.run(sources(db, gh), 999, { onReconciled: () => void hooked++ });
      const p = r.payload as WatchdogPayload;
      if (isHere && gh.calls.includes("edit 80")) c7Seen.editLogged++;
      checks.push({
        what: "a due run's digest write comes last, after the reconcile's label and open, and names the issue the run opened",
        ok: gh.calls.at(-1) === "edit 80" && gh.calls.indexOf("open 90 watchdog: /api/cron/nominations failing [watchdog]") >= 0 && gh.calls.indexOf("open 90 watchdog: /api/cron/nominations failing [watchdog]") < gh.calls.indexOf("edit 80") && p.digest?.op === "edited" && (gh.bodies.get(80) ?? "").includes("(#90)") && hooked === 1 && log.reads === CRON_ROUTES.length,
        note: `${gh.calls.join(", ")}; digest ${JSON.stringify(p.digest)}`,
      });
    }
    {
      // A digest open whose label doesn't land, through the run: the warning joins the run's chronicErr.
      const { db } = await counted([]);
      const gh = new DigestRecorder([], []);
      gh.ensureLabel = async () => (gh.calls.push("label"), false);
      const r = await v.run(sources(db, gh), 999);
      const p = r.payload as WatchdogPayload;
      checks.push({ what: "the digest's label miss joins the run's chronicErr", ok: p.digest?.op === "opened" && r.chronicErr === "digest label unavailable", note: `${JSON.stringify(r.chronicErr)}; ${gh.calls.join(", ")}` });
    }
    {
      // Corey closed nominations' issue as not planned after the incident began: the run mutes it, and the
      // digest lists it under the fold, out of the count.
      const { db } = await counted(seeds);
      const gh = new DigestRecorder([digestIssue(80, twoDays)], [{ number: 70, state: "closed", state_reason: "not_planned", closed_at: iso(now - 30 * MIN), body: marker(NOMINATIONS.path, "failing"), author_association: "OWNER" }]);
      const r = await v.run(sources(db, gh), 999);
      const p = r.payload as WatchdogPayload;
      const body = gh.bodies.get(80) ?? "";
      checks.push({
        what: "an incident the run mutes reaches the digest under the fold, muted by its issue, and out of the count",
        ok: p.muted.length === 1 && p.digest?.op === "edited" && p.digest.open === 0 && (body.split("<details>")[1] ?? "").includes(`\`${NOMINATIONS.path}\` failed its last run, at `) && body.includes(", muted by #70.") && !body.split("<details>")[0]!.includes(NOMINATIONS.path),
        note: `muted ${JSON.stringify(p.muted)}; digest ${JSON.stringify(p.digest)}`,
      });
    }
    {
      const { db, log } = await counted(seeds);
      const gh = new DigestRecorder([digestIssue(80, iso(Math.floor((now - 5 * MIN) / MIN) * MIN))]);
      const r = await v.run(sources(db, gh), 999);
      checks.push({ what: "a run that isn't due makes no digest read and adds no `digest`", ok: log.reads === 0 && !("digest" in r.payload) && !gh.calls.some((c) => c.startsWith("edit")), note: `reads ${log.reads}; ${gh.calls.join(", ")}` });
    }
    {
      const { db, log } = await counted([{ route: WATCHDOG_PATH, status: "success", at: now - 30_000 }, { route: WATCHDOG_PATH, status: "running", at: now }]);
      const gh = new DigestRecorder([digestIssue(80, twoDays)]);
      const r = await v.run(sources(db, gh), 2);
      checks.push({ what: "a yielded run makes no digest read and no GitHub call", ok: "yielded" in r.payload && log.reads === 0 && gh.calls.length === 0, note: `reads ${log.reads}; calls ${gh.calls.join(",") || "none"}` });
    }
    {
      // The real client on a fetch that answers by request: the listing holds #80, the open is #91, and
      // every PATCH answers 502.
      const { db } = await counted(seeds);
      const calls: string[] = [];
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        const method = init?.method ?? "GET";
        calls.push(`${method} ${u.pathname}${u.search.includes("state=open") ? "?open" : u.search.includes("state=closed") ? "?closed" : ""}`);
        const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        if (method === "GET" && u.search.includes("state=open")) return json(200, [digestIssue(80, twoDays)]);
        if (method === "GET" && u.pathname.endsWith("/issues")) return json(200, []);
        if (method === "GET") return json(200, { name: "watchdog" });
        if (method === "POST") return json(201, { number: 91 });
        return json(502, { message: "stub 502" });
      }) as typeof fetch;
      const gh = createGitHubClient({ env: env(), fetchImpl, retryDelayMs: 10 });
      let hooked = 0;
      let err = "";
      try {
        await v.run({ db, routes: CRON_ROUTES, health: async () => ({ routes: [...entriesFor().values()] }), gh, digest: (ctx) => digestTick({ ...ctx, db, routes: CRON_ROUTES, writer: ctx.write ? gh : null }) }, 999, { onReconciled: () => void hooked++ });
      } catch (e) {
        err = (e as Error).message;
      }
      const patches = calls.filter((c) => c.startsWith("PATCH"));
      checks.push({
        what: "a PATCH that answers 502 twice throws its path and status, after the reconcile's open and its log line",
        ok: err === "GitHub PATCH /repos/CSU-J3/cbt/issues/80 answered 502" && patches.length === 2 && calls.indexOf("POST /repos/CSU-J3/cbt/issues") >= 0 && calls.indexOf("POST /repos/CSU-J3/cbt/issues") < calls.indexOf(patches[0]!) && hooked === 1 && !err.includes(FAKE_TOKEN),
        note: `${JSON.stringify(err)}; ${calls.join(", ")}; hook ${hooked}`,
      });
    }
    {
      const { db } = await counted(seeds);
      const gh = new DigestRecorder([digestIssue(80, twoDays)]);
      const p = await watchdogDry(sources(db, gh));
      const d = p.digest;
      checks.push({
        what: "?dry=1 writes nothing and answers the digest with its body",
        ok: gh.calls.join(",") === "list open,list closed" && d?.op === "dry" && d.due && d.issue === 80 && /^<!-- watchdog-digest through=/.test(d.body) && p.dry === true,
        note: `${gh.calls.join(",")}; ${JSON.stringify(d?.op === "dry" ? { ...d, body: `${d.body.length} characters` } : d)}`,
      });
    }
  }

  // HO 852: the two rules, each on its own input (no store).
  {
    rowId = 700;
    const compose = (rows: Record<string, RunRow[]>) => v.compose({ routes: CRON_ROUTES, rowsByPath: new Map(Object.entries(rows)), incidents: [], from: F7, to: T7 }, v.rules);
    const above = (d: string) => d.split("<details>")[0]!;
    const fold = (d: string) => d.split("<details>")[1] ?? "";
    const items = (d: string) => parseDigestMarker(d)?.items;
    // A daily route's 17 rows, the window's last: the newest `days` at `ms`, the rest at 10 s, each carrying
    // its warning from `errs` (newest first).
    const daily = (time: string, days: number, ms: number, errs: (string | null)[] = []) => {
      const out: RunRow[] = [];
      for (let k = 16; k >= 0; k--) out.push(r7(iso(at7(time) - k * DAY).slice(0, 19), "success", k < days ? ms : 10_000, errs[k] ?? null));
      return out;
    };
    // A slow route's second day, on sync-votes (daily at 10:00 UTC, its limit 55 s, so 0.8 is 44 s).
    const sv = (m: string) => `- \`${P7.syncVotes}\` still takes a median ${m} s over 1 run, against a two-week median of 10 s and a limit of 55 s.`;
    const at08 = compose({ [P7.syncVotes]: daily("2026-12-06T10:00:00", 2, 44_000) }).digest;
    const under = compose({ [P7.syncVotes]: daily("2026-12-06T10:00:00", 2, 43_999) }).digest;
    const third = compose({ [P7.syncVotes]: daily("2026-12-06T10:00:00", 3, 44_000) }).digest;
    checks.push({ what: "a second day at exactly 0.8 of its limit counts, as `still takes` under `1 route takes twice as long as it did`", ok: above(at08).includes(`\n### 1 route takes twice as long as it did\n\n${sv("44")}\n`) && items(at08) === 1, note: lineOf(at08, `\`${P7.syncVotes}\``) ?? "no line" });
    checks.push({ what: "one a hair under 0.8 stays under the fold", ok: !above(under).includes(P7.syncVotes) && fold(under).includes(`\n${sv("44")}\n`) && items(under) === 0, note: `items ${items(under)}; ${lineOf(under, `\`${P7.syncVotes}\``) ?? "no line"}` });
    checks.push({ what: "a third day at 0.8 counts too", ok: above(third).includes(`\n${sv("44")}\n`) && items(third) === 1, note: `items ${items(third)}` });
    // warningCount, through the variant's reader.
    const readings: [string, number | null][] = [
      ["disposition residual: 114", 114],
      ["bill-rosters empty-payload skips 12: 119-hres-94", 12],
      ["meetings walk stopped at the deadline with 1 owed events not reached", 1],
      ["bills set aside after 5 failed walks: 2 (e.g. 119-hr-1, 119-hr-2)", 2],
      ["markets fetch failures: CPI=[CPI] fred HTTP 500 after 3 tries", null],
      // The review's two: the last of two numbers before a colon (or in a text with none), and digits inside an id
      // on that path, which read none.
      ["sync stopped after 3 of 40 bills", 40],
      ["bill 119-hr-1 stuck", null],
    ];
    const misread = readings.filter(([w, n]) => v.count(w) !== n);
    checks.push({ what: "warningCount gives each of § 1.D's five readings, and the review's two", ok: misread.length === 0, note: readings.map(([w]) => `${JSON.stringify(w.slice(0, 24))} ${v.count(w)}`).join("; ") });
    // A known warning's jump, on nominations (daily at 09:00 UTC): the window's run and the 14 before it.
    const nom = (win: string, base: (string | null)[]) => daily("2026-12-06T09:00:00", 0, 6_000, [win, ...base]);
    const j10 = compose({ [P7.nominations]: nom("disposition residual: 10", ["disposition residual: 2", null, "disposition residual: 1"]) }).digest;
    const j10Line = `- \`${P7.nominations}\` warned on its one run, with \`disposition residual: 10\`, a count of 10 against at most 2 in the two weeks before.`;
    checks.push({
      what: "a count of exactly 10 at exactly 5 times the two weeks' largest jumps: once, above the fold, under `1 known warning jumped`, and `items` and the marker count it",
      ok: above(j10).includes(`\n### 1 known warning jumped\n\n${j10Line}\n`) && j10.split(j10Line).length === 2 && !j10.includes("<details>") && items(j10) === 1 && j10.split("\n")[2]!.startsWith("1 thing to report"),
      note: `items ${items(j10)}; ${j10.split("\n").filter((l) => l.startsWith("- ") || l.startsWith("### ")).join(" | ")}`,
    });
    const folded = (d: string, text: string) => !above(d).includes(P7.nominations) && fold(d).includes(`with \`${text}\`.`) && items(d) === 0;
    const j9 = compose({ [P7.nominations]: nom("disposition residual: 9", ["disposition residual: 1"]) }).digest;
    const j49 = compose({ [P7.nominations]: nom("disposition residual: 49", ["disposition residual: 10"]) }).digest;
    const none = compose({ [P7.nominations]: nom("lda store-only: 40", ["lda store-only: uuid-3"]) }).digest;
    checks.push({ what: "9 at 9 times the two weeks' largest stays folded, under the floor of 10", ok: folded(j9, "disposition residual: 9"), note: lineOf(j9, `\`${P7.nominations}\``) ?? "no line" });
    checks.push({ what: "49 against 10, a hair under 5 times, stays folded", ok: folded(j49, "disposition residual: 49"), note: lineOf(j49, `\`${P7.nominations}\``) ?? "no line" });
    checks.push({ what: "a known name with no count in its two weeks stays folded", ok: folded(none, "lda store-only: 40"), note: lineOf(none, `\`${P7.nominations}\``) ?? "no line" });
    const two = compose({
      [P7.nominations]: nom("disposition residual: 10", ["disposition residual: 2"]),
      [P7.amendments]: daily("2026-12-06T07:00:00", 0, 8_000, ["Congress.gov retries: 20", "Congress.gov retries: 1"]),
    }).digest;
    checks.push({ what: "two jumped warnings read `2 known warnings jumped`", ok: above(two).includes("\n### 2 known warnings jumped\n") && items(two) === 2, note: two.split("\n").filter((l) => l.startsWith("### ")).join(" | ") });
  }

  // The warnings: the wrapper's join and the digest's split.
  {
    const ws = ["alpha: a; b", "bravo: c", "charlie: d; e; f"];
    const stored = v.chronic(ws);
    const back = warningsOf(stored);
    checks.push({ what: "an array with `; ` inside a warning comes back as the same warnings after the wrapper's join and the digest's split", ok: JSON.stringify(back) === JSON.stringify(ws.map((w) => w.split("; ").join(", "))), note: `${JSON.stringify(stored)} -> ${JSON.stringify(back)}` });
    checks.push({ what: "an empty array stores null, and a string is stored as it comes", ok: v.chronic([]) === undefined && v.chronic("x; y") === "x; y" && v.chronic(undefined) === undefined });
    checks.push({ what: "the digest's separator and default soft timeout are lib/cron-log.ts's", ok: DIGEST_WARNING_SEPARATOR === CRON_LOG_SEPARATOR && DIGEST_DEFAULT_SOFT_TIMEOUT_MS === CRON_LOG_DEFAULT, note: `${JSON.stringify(DIGEST_WARNING_SEPARATOR)} ${JSON.stringify(CRON_LOG_SEPARATOR)}; ${DIGEST_DEFAULT_SOFT_TIMEOUT_MS} ${CRON_LOG_DEFAULT}` });
    const files = routeFiles();
    const joins = files.flatMap((f) => chronicJoinFindings(f, readFileSync(f, "utf8")));
    checks.push({ what: `no route file joins a chronicErr on \`; \` or a pipe (${files.length} files)`, ok: files.length >= 19 && joins.length === 0, note: joins.join("; ") || `${files.length} route files` });
    const timeouts = softTimeoutProblems(CRON_ROUTES);
    checks.push({ what: "each softTimeoutMs in the registry equals its route file's", ok: timeouts.length === 0, note: timeouts.join("; ") || `${CRON_ROUTES.filter((r) => r.softTimeoutMs != null).length} set, the rest ${CRON_LOG_DEFAULT}` });
  }

  // The script, scripts/watchdog-digest.mjs.
  {
    const b6 = digestBody("2026-12-06T15:20Z", 6);
    const comment6 = "@CSU-J3, 6 things to report from Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, across 249 runs.";
    const want = (d: DigestDecision, body: string) => d.act === "comment" && d.body === body && d.owner === "CSU-J3" && d.repo === "cbt" && d.number === 8;
    const opened = ["OWNER", "MEMBER", "COLLABORATOR"].map((a) => v.decide(digestEvent("opened", b6, { association: a })));
    checks.push({ what: "an opened digest by OWNER, MEMBER or COLLABORATOR gets the mention and the text between the markers", ok: opened.every((d) => want(d, comment6)), note: JSON.stringify(opened[0]) });
    const quiet = v.decide(digestEvent("opened", digestBody("2026-12-06T15:20Z", 0, "Nothing to report from Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, across 249 runs.")));
    checks.push({ what: "the first digest gets the comment with nothing to report, its first letter in lower case", ok: want(quiet, "@CSU-J3, nothing to report from Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, across 249 runs."), note: JSON.stringify(quiet) });
    const other = v.decide(digestEvent("edited", b6, { from: digestBody("2026-12-05T15:20Z", 2) }));
    const unmarked = v.decide(digestEvent("edited", b6, { from: "an old body" }));
    checks.push({ what: "an edit from another `through`, or from no marker, with something to report gets the comment", ok: want(other, comment6) && want(unmarked, comment6), note: `${JSON.stringify(other)} | ${JSON.stringify(unmarked)}` });
    const skip = (d: DigestDecision, reason: string) => d.act === "skip" && d.reason === reason;
    const skips: [string, DigestDecision, string][] = [
      ["the same digest", v.decide(digestEvent("edited", b6, { from: digestBody("2026-12-06T15:20Z", 5) })), "the same digest"],
      ["an edit with no body change", v.decide(digestEvent("edited", b6)), "the body didn't change"],
      ["a quiet morning's edit", v.decide(digestEvent("edited", digestBody("2026-12-06T15:20Z", 0), { from: digestBody("2026-12-05T15:20Z", 2) })), "nothing to report"],
      ["labeled", v.decide(digestEvent("labeled", b6)), "not opened or edited (labeled)"],
      ["reopened", v.decide(digestEvent("reopened", b6)), "not opened or edited (reopened)"],
      ["closed", v.decide(digestEvent("closed", b6)), "not opened or edited (closed)"],
      ["a pull request", v.decide(digestEvent("opened", b6, { pr: true })), "a pull request"],
      ["the marker on the second line", v.decide(digestEvent("opened", `note\n${b6}`)), "no digest marker on the first line"],
      ["an incident's marker", v.decide(digestEvent("opened", `${marker(P7.amendments, "failing")}\n\nx`)), "no digest marker on the first line"],
      ["a marker on a day that doesn't exist", v.decide(digestEvent("opened", digestBody("2026-13-06T15:20Z", 6))), "no digest marker on the first line"],
      ...["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN"].map((a): [string, DigestDecision, string] => [`author ${a}`, v.decide(digestEvent("opened", b6, { association: a })), `author ${a}`]),
      ["a missing association", v.decide(digestEvent("opened", b6, { association: null })), "author missing"],
      ["author NONE on an edit", v.decide(digestEvent("edited", b6, { association: "NONE", from: digestBody("2026-12-05T15:20Z", 2) })), "author NONE"],
    ];
    const badSkips = skips.filter(([, d, reason]) => !skip(d, reason));
    checks.push({ what: `every other event skips with its reason (${skips.length} events)`, ok: badSkips.length === 0, note: badSkips.map(([w, d]) => `${w}: ${JSON.stringify(d)}`).join(" | ") || `${skips.length} skips` });
    const fails: [string, DigestDecision, string][] = [
      ["no issue", v.decide(digestEvent("opened", b6, { noIssue: true })), "the event holds no issue"],
      ["a bad owner", v.decide(digestEvent("opened", b6, { owner: "CSU J3" })), "the event's repository owner isn't a GitHub login"],
      ["a bad repo", v.decide(digestEvent("opened", b6, { repo: "cbt/x" })), "the event's repository name isn't a GitHub repository name"],
      ["issue 0", v.decide(digestEvent("opened", b6, { number: 0 })), "the event's issue number isn't a positive integer"],
      ["issue 1.5", v.decide(digestEvent("opened", b6, { number: 1.5 })), "the event's issue number isn't a positive integer"],
      ["no closing marker", v.decide(digestEvent("opened", b6.replace("<!-- /watchdog-digest -->", ""))), "the body holds no closing marker on a line of its own"],
      ["a closing marker inside a line", v.decide(digestEvent("opened", b6.replace("<!-- /watchdog-digest -->", "x <!-- /watchdog-digest -->"))), "the body holds no closing marker on a line of its own"],
    ];
    const badFails = fails.filter(([, d, why]) => !(d.act === "fail" && d.why === why));
    checks.push({ what: `a payload that doesn't read as GitHub's, or a body with no closing marker, fails (${fails.length} events)`, ok: badFails.length === 0, note: badFails.map(([w, d]) => `${w}: ${JSON.stringify(d)}`).join(" | ") || `${fails.length} fails` });
    const golden = v.decide(digestEvent("opened", GOLDEN_BODY));
    const gBody = golden.act === "comment" ? golden.body : "";
    checks.push({
      what: "the golden digest's comment holds one `@` outside its code spans, the owner's at index 0, and no marker or footer",
      ok: gBody.startsWith("@CSU-J3, 7 things to report") && outsideSpans(gBody).split("@").length === 2 && outsideSpans(gBody).indexOf("@") === 0 && !gBody.includes("<!--") && !gBody.includes("rewrites this issue"),
      note: `${gBody.length} characters`,
    });
  }

  // The script as the entry point, on a stub on 127.0.0.1 (the tree's only: a mutant here is in-process).
  if (isHere) {
    checks.push({
      what: "importing the digest script ran no main(): it printed nothing and left process.exitCode as it was",
      ok: digestImport.printed.length === 0 && digestImport.exitAfter === digestImport.exitBefore,
      note: `printed ${digestImport.printed.length} lines`,
    });
    mkdirSync(".cache", { recursive: true });
    const dir = mkdtempSync(".cache/check-watchdog-850-");
    const runDigest = (event: DigestEvent | null, apiUrl: string, file: string, token = true): Promise<{ code: number | null; out: string; err: string }> => {
      if (event) writeFileSync(file, JSON.stringify(event));
      return new Promise((resolve) => {
        const e = { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), GITHUB_EVENT_PATH: file, ...(token ? { GITHUB_TOKEN: ALERT_TOKEN } : {}), GITHUB_API_URL: apiUrl };
        const child = spawn(process.execPath, ["scripts/watchdog-digest.mjs"], { env: e as unknown as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
        child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
        const kill = setTimeout(() => child.kill(), 20_000);
        child.on("close", (code) => {
          clearTimeout(kill);
          resolve({ code, out: out.trim(), err: err.trim() });
        });
      });
    };
    try {
      const entry = async (event: DigestEvent | null, statuses: number[], name: string, token = true) => {
        const stub = await alertStub(statuses);
        const r = await runDigest(event, stub.url, `${dir}/${name}.json`, token);
        await stub.close();
        if (r.out) c7Seen.entryPrinted++;
        return { r, hits: stub.hits };
      };
      const edit = digestEvent("edited", digestBody("2026-12-06T15:20Z", 6), { from: digestBody("2026-12-05T15:20Z", 2) });
      {
        const { r, hits } = await entry(edit, [201], "edit");
        c7Seen.stubPosts += hits.length;
        checks.push({
          what: "an edit with something to report prints its mention line and exits 0, one POST on the stub carrying the comment",
          ok:
            r.code === 0 && r.out === "watchdog-digest: mentioned CSU-J3 on #8 (6 items through 2026-12-06T15:20Z)" && hits.length === 1 && hits[0]?.method === "POST" &&
            hits[0].url === "/repos/CSU-J3/cbt/issues/8/comments" && hits[0].authorization === `Bearer ${ALERT_TOKEN}` && hits[0].body === JSON.stringify({ body: "@CSU-J3, 6 things to report from Dec 5, 8:20 AM MT to Dec 6, 8:20 AM MT, across 249 runs." }),
          note: `exit ${r.code}, ${JSON.stringify(r.out)}, ${hits.length} on the stub`,
        });
      }
      {
        const { r, hits } = await entry(digestEvent("edited", digestBody("2026-12-06T15:20Z", 0), { from: digestBody("2026-12-05T15:20Z", 2) }), [201], "quiet");
        checks.push({ what: "a quiet morning's edit prints its skip and exits 0, the stub silent", ok: r.code === 0 && r.out === "watchdog-digest: skip #8 (nothing to report)" && hits.length === 0, note: `exit ${r.code}, ${JSON.stringify(r.out)}, ${hits.length} on the stub` });
      }
      {
        const { r, hits } = await entry(edit, [502, 502], "fail");
        checks.push({ what: "a stub answering 502 twice exits 1 with its FAIL line", ok: r.code === 1 && r.out === "watchdog-digest: FAIL GitHub POST /repos/CSU-J3/cbt/issues/8/comments answered 502" && hits.length === 2 && !r.out.includes(ALERT_TOKEN), note: `exit ${r.code}, ${JSON.stringify(r.out)}, ${hits.length} on the stub` });
      }
      {
        const { r, hits } = await entry(edit, [201], "no-token", false);
        checks.push({ what: "with no GITHUB_TOKEN it exits 1 on its FAIL line ahead of any request", ok: r.code === 1 && r.out === "watchdog-digest: FAIL GITHUB_TOKEN is not set" && hits.length === 0, note: `${JSON.stringify(r.out)} (${hits.length} on the stub)` });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // The workflow, read with js-yaml.
  {
    let wf: Record<string, unknown> | null = null;
    try {
      wf = loadYaml(v.workflow) as Record<string, unknown> | null;
    } catch {
      wf = null;
    }
    type Step = { name?: string; uses?: string; run?: string; env?: Record<string, unknown> };
    type Job = { if?: string; "runs-on"?: string; "timeout-minutes"?: number; steps?: Step[] };
    const jobs = (wf?.jobs ?? {}) as Record<string, Job>;
    const steps = Object.values(jobs).flatMap((j) => j.steps ?? []);
    const job = jobs.digest;
    const keys = (o: object | undefined) => Object.keys(o ?? {}).sort().join(",");
    checks.push({ what: "the digest workflow's one trigger is `issues` with `types: [opened, edited]`", ok: JSON.stringify(wf?.on) === JSON.stringify({ issues: { types: ["opened", "edited"] } }), note: JSON.stringify(wf?.on) });
    checks.push({ what: "its whole permissions are `contents: read` and `issues: write`", ok: JSON.stringify(wf?.permissions) === JSON.stringify({ contents: "read", issues: "write" }), note: JSON.stringify(wf?.permissions) });
    checks.push({
      what: "its one job, `digest`, runs only for OWNER, MEMBER and COLLABORATOR on a body that starts with the marker, with a 5-minute timeout and no permissions of its own",
      ok: Object.keys(jobs).join(",") === "digest" && keys(job) === "if,runs-on,steps,timeout-minutes" && job?.if === DIGEST_IF && job?.["timeout-minutes"] === 5 && job?.["runs-on"] === "ubuntu-latest",
      note: `${job?.if ?? "no if"}; keys ${keys(job)}`,
    });
    checks.push({
      what: "its steps are actions/checkout@v5, then `node scripts/watchdog-digest.mjs` with GITHUB_TOKEN from github.token, and nothing else",
      ok:
        steps.length === 2 && keys(steps[0]) === "name,uses" && steps[0]?.uses === "actions/checkout@v5" &&
        keys(steps[1]) === "env,name,run" && steps[1]?.run === "node scripts/watchdog-digest.mjs" && JSON.stringify(steps[1]?.env) === JSON.stringify({ GITHUB_TOKEN: "${{ github.token }}" }),
      note: steps.map((s) => `${s.uses ?? s.run} (${keys(s)})`).join(" | "),
    });
    checks.push({ what: "no `run:` holds `${{`", ok: wf != null && steps.length > 0 && steps.every((s) => !(s.run ?? "").includes("${{")) });
  }
  return checks;
}

// ── The run ─────────────────────────────────────────────────────────────────
async function runCase<T>(name: string, here: T, mutants: { name: string; impl: T }[], run: (v: T, isHere: boolean) => Promise<Check[]>, controls: () => Control[]) {
  const hereChecks = await run(here, true);
  const ms = [];
  for (const m of mutants) {
    const checks = await run(m.impl, false);
    ms.push({ name: m.name, red: checks.filter((c) => !c.ok).map((c) => c.what) });
  }
  results.push({ name, here: hereChecks, mutants: ms, controls: controls() });
}

await runCase("1. the conditions", here1, mutants1, case1, () => [
  { what: "the running-row mutant's rewrite changed the SQL", fired: c1Seen.runningFilterRewritten > 0 },
  { what: "the page-2 query ran on the tree (the long run paged)", fired: c1Seen.pageTwoQueries > 0 },
  { what: "the first-page mutant dropped a page-2 query", fired: c1Seen.pageTwoDropped > 0 },
]);
await runCase("2. the reconcile", here2, mutants2, case2, () => [
  { what: "watchdogTick (the route's path) makes the composed run's writes on the cap fixture, chronicErr `watchdog: 1 action deferred`", fired: c2Seen.tickMatches },
]);
{
  // Control: the mirror with no flag is the tree's errorCell and parseMarker on every input here.
  const bodies = [
    ...(["failing", "timing-out", "stale", "selftest"] as MarkerKind[]).map((k) => `${marker(COMMITTEES.path, k)}\n\nbody`),
    `A note first.\n${marker("/api/evil", "failing")}`,
    `${marker("/api/x", "failing")}\r\nwindows line ends`,
    "<!-- watchdog route=/x`@victim`#2 kind=failing -->",
    null,
    "",
  ];
  const same =
    ERROR_INPUTS.every((m) => mirrorErrorCell(m, {}) === errorCell(m)) &&
    bodies.every((b) => JSON.stringify(mirrorParseMarker(b, {})) === JSON.stringify(parseMarker(b)));
  const mirrorChecks = await case3(mirror3({}));
  // The client's defaults, measured on real timers (about 10 s): a first attempt
  // that stalls aborts at the 8 s timeout, and the retry follows 2 s later.
  const timed = stubFetch(["stall", 201]);
  const t0 = Date.now();
  const n = await createGitHubClient({ env: env(), fetchImpl: timed.fetchImpl }).openIssue("t", "b", []).catch(() => null);
  const abortMs = (timed.calls[0]?.abortedAt ?? 0) - t0;
  const gapMs = (timed.calls[1]?.at ?? 0) - (timed.calls[0]?.abortedAt ?? 0);
  c3Defaults = { ok: n === 42 && abortMs >= 7_900 && abortMs < 9_000 && gapMs >= 1_900 && gapMs < 3_000, line: `aborted at ${abortMs} ms, retried ${gapMs} ms later, answered ${n}` };
  await runCase("3. what reaches GitHub", here3, mutants3, async (v) => case3(v), () => [
    { what: "the mirror with no flag equals the tree's errorCell and parseMarker on every input", fired: same },
    { what: "the mirror with no flag holds every check", fired: mirrorChecks.every((c) => c.ok) },
    { what: `the client's defaults, measured: a stalled first attempt aborts at 8 s and the retry follows 2 s later (${c3Defaults.line})`, fired: c3Defaults.ok },
  ]);
}
const c4 = case4();
results.push({ name: "4. the registry", here: c4.checks, mutants: [], controls: c4.plants });
await runCase("5. the hardening", here5, mutants5, case5, () => [
  { what: `the running-only rewrite changed the yield's query (${c5Seen.runningOnly})`, fired: c5Seen.runningOnly > 0 },
  { what: `the id-compare rewrite changed the yield's query (${c5Seen.idCompare})`, fired: c5Seen.idCompare > 0 },
  { what: `the 10 s rewrite changed the yield's arguments (${c5Seen.window})`, fired: c5Seen.window > 0 },
  { what: `the twin rewrite changed the yield's query (${c5Seen.twin})`, fired: c5Seen.twin > 0 },
  { what: `a run that doesn't yield made GitHub calls on the recording client (${c5Seen.callsOnARun})`, fired: c5Seen.callsOnARun > 0 },
  { what: `the fake clock's self-test listed (${c5Seen.lists} lists)`, fired: c5Seen.lists > 0 },
  { what: `importing scripts/watchdog-alive.mjs ran no main() (process.exitCode ${exitCodeAfterImport ?? "unset"})`, fired: exitCodeAfterImport === undefined },
  {
    what: `run as the entry point with no URL, scripts/watchdog-alive.mjs runs main() (exit ${entryRun.status}, ${JSON.stringify(entryRun.stdout.trim())})`,
    fired: entryRun.status === 1 && entryRun.stdout.trim() === "watchdog-alive: FAIL no base URL given",
  },
  { what: `the copy mutant changed a line (${c5Seen.copyChanged})`, fired: c5Seen.copyChanged > 0 },
  { what: `the yield-clause rewrite changed the health reads (${c5Seen.yieldClause})`, fired: c5Seen.yieldClause > 0 },
  { what: `the any-age mutant aged a self-test issue (${c5Seen.anyAge})`, fired: c5Seen.anyAge > 0 },
]);
{
  // The mirrors are lib/watchdog.ts's: the three constants read the same in its source, and the tree's
  // decide read every input as parseMarker and watchdogIssues do.
  const lib = readFileSync("lib/watchdog.ts", "utf8");
  const libLine = /^const MARKER_LINE = (\/.+\/);$/m.exec(lib)?.[1];
  const libKinds = /^const MARKER_KINDS: readonly MarkerKind\[\] = (\[.*\]);$/m.exec(lib)?.[1];
  const libTrusted = /^const TRUSTED_AUTHORS = new Set\((\[.*\])\);$/m.exec(lib)?.[1];
  const sameText =
    libLine === `/${alert.MARKER_LINE.source}/` && alert.MARKER_LINE.flags === "" &&
    libKinds != null && JSON.stringify(JSON.parse(libKinds)) === JSON.stringify(alert.MARKER_KINDS) &&
    libTrusted != null && JSON.stringify(JSON.parse(libTrusted)) === JSON.stringify([...alert.TRUSTED_AUTHORS]);
  await runCase("6. the alert", here6, mutants6, case6, () => [
    { what: "the script's MARKER_LINE, MARKER_KINDS and TRUSTED_AUTHORS read as lib/watchdog.ts's do, and its decide read every input as parseMarker and watchdogIssues", fired: sameText && c6Seen.mirrorsHoldHere },
    { what: `the stub on 127.0.0.1 logged the watchdog event's POST (${c6Seen.stubPosts}), where the stranger's left it silent`, fired: c6Seen.stubPosts === 1 },
    { what: `run as the entry point, the script printed (${c6Seen.entryPrinted} of 5 runs) where its import printed nothing (${alertImport.printed.length})`, fired: c6Seen.entryPrinted === 5 && alertImport.printed.length === 0 },
    { what: `the trust mutant rewrote an association (${c6Seen.trusted}), the self-test mutant a self-test's (${c6Seen.selftestTrusted}), the any-line mutant moved a marker (${c6Seen.movedMarker}), the every-action mutant an action (${c6Seen.action}), the title mutant a comment (${c6Seen.title})`, fired: c6Seen.trusted > 0 && c6Seen.selftestTrusted > 0 && c6Seen.movedMarker > 0 && c6Seen.action > 0 && c6Seen.title > 0 },
    { what: `the 201 mutant turned a 201 into a retry (${c6Seen.retried201})`, fired: c6Seen.retried201 > 0 },
    { what: `each workflow mutant changed the text (types ${c6Seen.wfTypes}, run ${c6Seen.wfRun}, if ${c6Seen.wfIf}, job permissions ${c6Seen.wfJobPerms})`, fired: c6Seen.wfTypes === 1 && c6Seen.wfRun === 1 && c6Seen.wfIf === 1 && c6Seen.wfJobPerms === 1 },
  ]);
}

{
  // The mirrors are lib/watchdog-digest.ts's and lib/cron-log.ts's: the script's marker and closing line read
  // the same in the lib's source, its readDigestMarker reads every input here as parseDigestMarker does, and
  // the chronicText mirror with no flag equals the tree's.
  const lib = readFileSync("lib/watchdog-digest.ts", "utf8");
  const libLine = /^export const DIGEST_MARKER_LINE = (\/.+\/);$/m.exec(lib)?.[1];
  const libEnd = /^export const DIGEST_END = "(.+)";$/m.exec(lib)?.[1];
  const MARKER_INPUTS: (string | null)[] = [
    digestBody("2026-12-06T15:20Z", 6),
    digestBody("2026-12-06T15:20Z", 0),
    "<!-- watchdog-digest through=2026-12-06T15:20Z items=6 -->\r\nwindows line ends",
    "<!-- watchdog-digest through=2026-12-06T15:20Z items=6 -->   ",
    " <!-- watchdog-digest through=2026-12-06T15:20Z items=6 -->",
    "<!-- watchdog-digest through=2026-13-06T15:20Z items=6 -->",
    "<!-- watchdog-digest through=2026-02-30T15:20Z items=6 -->",
    "<!-- watchdog-digest through=2026-12-06T24:20Z items=6 -->",
    "<!-- watchdog-digest through=2026-12-06T15:20 items=6 -->",
    "<!-- watchdog-digest through=2026-12-06T15:20Z items=007 -->",
    "<!-- watchdog-digest through=2026-12-06T15:20Z items=99999999999999999999 -->",
    "<!-- watchdog-digest through=2026-12-06T15:20Z items=-1 -->",
    `note\n${digestBody("2026-12-06T15:20Z", 6)}`,
    marker(AMENDMENTS.path, "failing"),
    "",
    null,
  ];
  const sameText =
    libLine === `/${digestScript.DIGEST_MARKER_LINE.source}/` && digestScript.DIGEST_MARKER_LINE.flags === "" && DIGEST_MARKER_LINE.source === digestScript.DIGEST_MARKER_LINE.source &&
    libEnd === digestScript.DIGEST_END;
  const sameRead = MARKER_INPUTS.every((b) => JSON.stringify(parseDigestMarker(b)) === JSON.stringify(digestScript.readDigestMarker(b)));
  const readsSome = MARKER_INPUTS.filter((b) => parseDigestMarker(b) != null).length;
  const sameChronic = CHRONIC_INPUTS.every((c) => mirrorChronic(c) === chronicText(c));
  // The route-file join reader on three plants in the shapes it must flag (HO 849's amendments line, the
  // bill-rosters pipe, and a join one name away), and the soft-timeout reader on a registry value 10 s off.
  const plants: [string, string][] = [
    ["plant-a.ts", "export async function h() { const parts: string[] = []; const chronicErr = parts.length > 0 ? parts.join(\"; \") : undefined; return { payload: 1, chronicErr }; }"],
    ["plant-b.ts", "const chronic: string[] = []; const r = { payload: 1, chronicErr: chronic.length ? chronic.join(\" | \") : undefined };"],
    ["plant-c.ts", "const parts: string[] = []; const msg = parts.join(\"; \"); const chronicErr = msg;"],
  ];
  const plantsFlagged = plants.filter(([f, t]) => chronicJoinFindings(f, t).length > 0).length;
  const timeoutPlant = softTimeoutProblems(CRON_ROUTES.map((r) => (r.path === COMMITTEES.path ? { ...r, softTimeoutMs: 280_000 } : r)));
  const rulesChanged = mutants7.filter((m) => m.impl.rules !== DIGEST_RULES).map((m) => Object.keys(DIGEST_RULES).filter((k) => m.impl.rules[k as keyof DigestRules] !== DIGEST_RULES[k as keyof DigestRules]).length);
  await runCase("7. the digest", here7, mutants7, case7, () => [
    {
      what: `the script's DIGEST_MARKER_LINE and DIGEST_END read as lib/watchdog-digest.ts's, its readDigestMarker reads all ${MARKER_INPUTS.length} inputs as parseDigestMarker (${readsSome} of them a marker), and the chronicText mirror with no flag equals the tree's on ${CHRONIC_INPUTS.length}`,
      fired: sameText && sameRead && readsSome >= 4 && sameChronic,
    },
    { what: `the recording client's log held the due run's edit (${c7Seen.editLogged})`, fired: c7Seen.editLogged > 0 },
    { what: `the stub on 127.0.0.1 logged the edit's POST (${c7Seen.stubPosts}), and the entry-point runs printed (${c7Seen.entryPrinted} of 4) where the import printed nothing (${digestImport.printed.length})`, fired: c7Seen.stubPosts === 1 && c7Seen.entryPrinted === 4 && digestImport.printed.length === 0 },
    {
      what: `each composition changed an input: due ${c7Seen.due}, 24 hours ${c7Seen.fixed}, trust ${c7Seen.trust}, mute ${c7Seen.mute}, rows past to ${c7Seen.upTo}, the credentials unset ${c7Seen.noRedact}, the digest ahead ${c7Seen.ahead}, every edit ${c7Seen.everyEdit}, items=0 ${c7Seen.items0}, the workflow ${c7Seen.wfStarts}, the count after the colon ${c7Seen.countColon}, the first number ${c7Seen.countFirst}, the fold too ${c7Seen.foldToo}, items without the jumped ${c7Seen.itemsOut}`,
      fired: [c7Seen.due, c7Seen.fixed, c7Seen.trust, c7Seen.mute, c7Seen.upTo, c7Seen.noRedact, c7Seen.ahead, c7Seen.everyEdit, c7Seen.items0, c7Seen.countColon, c7Seen.countFirst, c7Seen.foldToo, c7Seen.itemsOut].every((n) => n > 0) && c7Seen.wfStarts === 1,
    },
    { what: `each rules mutant changes one number of DIGEST_RULES (${rulesChanged.join(", ")})`, fired: rulesChanged.length === 6 && rulesChanged.every((n) => n === 1) },
    { what: `the route-file join reader flags each of its ${plants.length} plants (${plantsFlagged})`, fired: plantsFlagged === plants.length },
    { what: `the soft-timeout reader flags a registry value 10 s off (${timeoutPlant.join("; ") || "not flagged"})`, fired: timeoutPlant.length === 1 },
  ]);
}

// ── The verdict ─────────────────────────────────────────────────────────────
let red = 0;
for (const r of results) {
  const holds = r.here.every((c) => c.ok);
  const mutantsRed = r.mutants.every((m) => m.red.length > 0);
  const controlsOk = r.controls.every((c) => c.fired);
  const pass = holds && mutantsRed && controlsOk;
  if (!pass) red++;
  console.log(
    `${pass ? "ok " : "RED"} ${r.name}: ${r.here.filter((c) => c.ok).length} of ${r.here.length} checks hold here` +
      `${r.mutants.length ? `; mutants red ${r.mutants.filter((m) => m.red.length > 0).length} of ${r.mutants.length}` : ""}` +
      `; controls ${r.controls.filter((c) => c.fired).length} of ${r.controls.length}`,
  );
  for (const c of r.here) console.log(`      ${c.ok ? "holds" : "FAILS"}: ${c.what}${c.note ? ` (${c.note})` : ""}`);
  for (const m of r.mutants) console.log(`      mutant "${m.name}": ${m.red.length ? `red on ${m.red.length} (${m.red.join("; ")})` : "GREEN, NOT CAUGHT"}`);
  for (const c of r.controls) console.log(`      control ${c.fired ? "fired" : "DID NOT FIRE"}: ${c.what}`);
  if (r.name.startsWith("4.")) for (const d of c4.detail) console.log(`      ${d}`);
}
console.log(`check:watchdog: ${results.length - red} of ${results.length} cases hold here, with every mutant and plant red${red ? ` — ${red} RED` : ""}`);
(shared as Client | null)?.close();
if (red) process.exitCode = 1;
