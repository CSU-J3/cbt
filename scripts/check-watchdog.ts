// HO 846 — the cron watchdog (lib/watchdog.ts, lib/github-issues.ts, its entry
// and the failuresToAlert field in lib/cron-health.ts, vercel.json's cron and
// .github/workflows/watchdog-alive.yml). No network, no store and no secret: the
// SQL runs against an in-memory SQLite built from scripts/migrate.ts's own
// cron_runs DDL (as check:rollover's case 5 does), the GitHub client against a
// stub fetch, and the credentials are fake values set in this process. The five
// cases (docs/handoffs/846-cron-watchdog.md § 2; case 5,
// docs/handoffs/848-watchdog-hardening.md § 2):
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
//      colon.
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
// a line.
//
//   npm run check:watchdog
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createClient, type Client } from "@libsql/client";
import { CRON_ROUTES, type CronRoute } from "../lib/cron-health";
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
  isStale,
  marker,
  openBody,
  parseMarker,
  planReconcile,
  readFleet,
  runSelftest,
  watchdogIssues,
  watchdogRun,
  watchdogTick,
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
  type WatchdogPayload,
  type YieldPayload,
} from "../lib/watchdog";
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
};

// The yield's query, found by its ORDER BY; each rewrite counts the queries it changed.
const c5Seen = { runningOnly: 0, idCompare: 0, window: 0, twin: 0, callsOnARun: 0, lists: 0, copyChanged: 0 };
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
]);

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
