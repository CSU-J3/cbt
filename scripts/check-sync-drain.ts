// HO 857 — the bill sync's drain (lib/sync.ts runSync with `listing: false`). It runs the
// real drain on a temporary `file:` store with a stub fetch, so it needs no network, no
// prod store and no secret, and rides CI's secretless path with the other static checks.
// It sets its own store URL before it imports lib/db and refuses any other. Its bills carry
// getCurrentCongress(), never a literal 119, so it still passes after 5 PM MT Jan 2.
//
// The cases, each with what 0f96eb4's drain (one bill at a time, every failed fetch
// charged at once, a timeout included) reads on it:
//   1. 24 bills at six: 6 in flight at the peak, all stored, started in the queue's order
//      (fails there, 1 in flight);
//   2. no concurrency given: 1 in flight, a pass from the box's pacing (holds there);
//   3. three runs over a hanging bill and a 500: the hanging one still queued at 0
//      attempts, the 500 dropped on its third (fails there, both dropped);
//   4. the deadline mid-drain: no start past it, nothing charged, the rest queued (fails
//      there, too few stored);
//   5. every bill a 500: an outage, nothing charged or dropped (fails there, all charged);
//   6. 520 bills: the 500-row round crossed, every bill fetched once (holds there);
//   7. a 429 past fetchJson's three waits: no start after it, nothing charged (fails
//      there, the 429 charged);
//   8. the reset cap at one in flight: the drain stops at `maxResets` exactly, a pass from
//      the box's pace (holds there);
//   9. the constants the route uses: DRAIN_CONCURRENCY at 6, the route passing it and no
//      clock of its own, and the drain's default clock at 20 s, read off the timer it sets
//      (fails there, no DRAIN_CONCURRENCY and a 15 s clock);
//  10. one hanging bill among six: failed 1 and timedOut 1, nothing charged (HO 858; fails
//      there, the timeout charged an attempt);
//  11. two hanging bills and a 500 with none landed: an outage, the 500 uncharged (HO 858;
//      fails there, no outage test and every failure charged).
//
// Cases 10 and 11 are HO 857's review's two surviving mutants: a timeout dropped from
// `failed`, and an outage test that leaves timeouts out.
//
// A fetch's clock is 1 s here (`detailTimeoutMs`, which the cron leaves at 20 s), far above
// the stub's answers, and 150 ms in case 3, so a hang times out in a blink and no answer
// meets the clock (HO 856's review saw a 100 ms answer time out on a 150 ms clock when the
// event loop stalled). Case 7 waits out fetchJson's own 2, 4 and 6 s, about 15 s in all.
//
//   npm run check:sync-drain
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(path.join(tmpdir(), "check-sync-drain-"));
const STORE = `file:${path.join(DIR, "drain.db")}`;
process.env.TURSO_DATABASE_URL = STORE;
process.env.TURSO_AUTH_TOKEN = "";
process.env.CONGRESS_API_KEY = "stub";
delete process.env.CONGRESS_API_BASE; // the drain's URLs name api.congress.gov, and the stub reads their paths
// The drain's own per-bill lines and its `done:` line are silenced below; the check prints through `say`.
const say = console.log.bind(console);
const refuseOtherStore = () => {
  if (process.env.TURSO_DATABASE_URL !== STORE) {
    say("refused: the store URL isn't this check's temporary file");
    process.exit(2);
  }
};
refuseOtherStore();
console.log = () => {};
console.warn = () => {};
console.error = () => {};

// The stub: each bill's detail answers after `delay` ms, or as its mode says. A hanging bill
// waits a minute, so only the drain's own abort ends it. A 500 and a 429 answer in 5 ms. Every
// detail carries the same update, action and day, so a bill stored before at an older update
// with another action reads as a reset (case 8).
type Mode = "ok" | "hang" | "500" | "429";
let modes: Record<string, Mode> = {};
let delay = 20;
let inFlight = 0;
let peak = 0;
let started: { id: string; at: number }[] = [];
let answered429: number[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const m = new URL(String(input)).pathname.match(/\/bill\/(\d+)\/(\w+)\/(\d+)$/);
  if (!m) throw new Error(`the check makes no request but a bill's detail: ${new URL(String(input)).pathname}`);
  const id = `${m[1]}-${m[2]}-${m[3]}`;
  started.push({ id, at: Date.now() });
  inFlight++;
  peak = Math.max(peak, inFlight);
  try {
    const mode = modes[id] ?? "ok";
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, mode === "hang" ? 60_000 : mode === "ok" ? delay : 5);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(init.signal!.reason);
      });
    });
    if (mode === "429") answered429.push(Date.now());
    if (mode !== "ok") return new Response("{}", { status: Number(mode) });
    return new Response(
      JSON.stringify({
        bill: {
          congress: Number(m[1]),
          type: m[2]!.toUpperCase(),
          number: m[3],
          title: "T",
          updateDate: "2026-12-20",
          updateDateIncludingText: "2026-12-20T00:00:00Z",
          latestAction: { actionDate: "2026-12-20", text: "Referred to the Committee on the Judiciary." },
        },
      }),
    );
  } finally {
    inFlight--;
  }
}) as typeof fetch;

const { getCurrentCongress } = await import("../lib/congress");
const C = getCurrentCongress();
const { getDb } = await import("../lib/db");
const sync = await import("../lib/sync");
const { runSync } = sync;
// Read off the module object, so 0f96eb4's lib/sync.ts, which exports none, still loads.
const DRAIN_CONCURRENCY = (sync as Record<string, unknown>).DRAIN_CONCURRENCY;
refuseOtherStore();
const db = getDb();
await db.batch(
  [
    "CREATE TABLE bills (id TEXT PRIMARY KEY, congress INTEGER, bill_type TEXT, bill_number INTEGER, title TEXT, introduced_date TEXT, latest_action_date TEXT, latest_action_text TEXT, sponsor_name TEXT, sponsor_party TEXT, sponsor_state TEXT, sponsor_bioguide_id TEXT, update_date TEXT, raw_json TEXT, cluster_id TEXT, changed_at TEXT, committee_walk_failures INTEGER, summary TEXT, summary_model TEXT, summary_updated_at TEXT, topics TEXT, is_ceremonial INTEGER, summarize_failed_at TEXT, summarize_attempts INTEGER, previous_stage TEXT, stage_observed_at TEXT, stage TEXT)",
    "CREATE TABLE stage_transitions (bill_id TEXT, from_stage TEXT, to_stage TEXT, observed_at TEXT)",
    "CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)",
    "CREATE TABLE sync_queue (bill_id TEXT PRIMARY KEY, list_update_day TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'live', enqueued_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)",
  ],
  "write",
);

const bill = (i: number) => `${C}-hr-${i}`;
// n queued bills, none stored, enqueued a second apart in id order (the drain's order).
async function seed(n: number): Promise<void> {
  modes = {};
  delay = 20;
  peak = 0;
  started = [];
  answered429 = [];
  await db.batch(
    [
      "DELETE FROM bills",
      "DELETE FROM stage_transitions",
      "DELETE FROM sync_queue",
      ...Array.from({ length: n }, (_, i) => ({
        sql: "INSERT INTO sync_queue VALUES (?, '2026-12-20', 'live', ?, 0, NULL)",
        args: [bill(i + 1), new Date(Date.UTC(2026, 11, 20) + i * 1000).toISOString()],
      })),
    ],
    "write",
  );
}
const attempts = async (id: string): Promise<number | null> => {
  const r = (await db.execute({ sql: "SELECT attempts FROM sync_queue WHERE bill_id = ?", args: [id] })).rows[0];
  return r ? Number(r.attempts) : null;
};
const storedBills = async () => Number((await db.execute("SELECT COUNT(*) AS n FROM bills")).rows[0]!.n);

let red = 0;
let cases = 0;
const check = (name: string, pass: boolean, detail: unknown) => {
  cases++;
  if (!pass) red++;
  say(`${pass ? "ok " : "RED"} ${name}`);
  say(`      ${JSON.stringify(detail)}`);
};
type Opts = NonNullable<Parameters<typeof runSync>[0]> & { concurrency?: number; detailTimeoutMs?: number };
const drain = (o: Opts) => runSync(o as Parameters<typeof runSync>[0]);
const SIX: Opts = { listing: false, concurrency: 6, detailTimeoutMs: 1_000 };
const SIX_HANG: Opts = { ...SIX, detailTimeoutMs: 150 };
type Stats = Awaited<ReturnType<typeof runSync>> & { rateLimited?: boolean; outage?: boolean };

try {
  // 1
  await seed(24);
  let r: Stats = await drain(SIX);
  check(
    "1. 24 bills at six: 6 in flight at the peak, all stored, started in the queue's order",
    peak === 6 && r.upserted === 24 && r.queueAfter === 0 && (await storedBills()) === 24 && started.every((s, i) => s.id === bill(i + 1)),
    { peak, upserted: r.upserted, queueAfter: r.queueAfter },
  );

  // 2
  await seed(6);
  r = await drain({ listing: false, detailTimeoutMs: 1_000 });
  check("2. no concurrency given: 1 in flight", peak === 1 && r.upserted === 6, { peak, upserted: r.upserted });

  // 3: a fresh bill is queued after each run, as a listing would add one, so each run lands one
  // and no run reads as an outage.
  await seed(8);
  modes = { [bill(1)]: "hang", [bill(2)]: "500" };
  const drops: number[] = [];
  for (let run = 0; run < 3; run++) {
    r = await drain(SIX_HANG);
    drops.push(r.droppedCount);
    await db.execute({ sql: "INSERT OR IGNORE INTO sync_queue VALUES (?, '2026-12-20', 'live', '2026-12-20T00:00:09Z', 0, NULL)", args: [bill(9 + run)] });
  }
  const hang = await attempts(bill(1));
  const e500 = await attempts(bill(2));
  check(
    "3. three runs over a hanging bill and a 500: the hanging one still queued at 0 attempts, the 500 dropped on its third",
    hang === 0 && e500 === null && drops.join() === "0,0,1" && r.timedOut === 1 && r.dropped.join() === bill(2),
    { hang, e500, drops, timedOut: r.timedOut, dropped: r.dropped },
  );

  // 4: one at a time, 450 ms drains about four bills at 100 ms each; six at once drain a dozen or
  // more. 60 bills are ten rounds of six, so the deadline falls mid-drain with bills left on any
  // runner. The drain reads the clock before a start and the stub a moment after, so a start made
  // just inside the deadline can reach the stub a millisecond past it. A drain that doesn't stop
  // starts its next bills about 100 ms past, well beyond the 25 ms allowed here.
  await seed(60);
  delay = 100;
  const deadline = Date.now() + 450;
  r = await drain({ ...SIX, deadlineMs: deadline });
  const lastStart = Math.max(...started.map((s) => s.at)) - deadline;
  check(
    "4. the deadline mid-drain: no start past it, nothing charged, the rest queued",
    r.budgetStopped && r.upserted >= 12 && lastStart < 25 && r.queueAfter === 60 - r.upserted && r.failed === 0,
    { upserted: r.upserted, queueAfter: r.queueAfter, lastStartAgainstDeadlineMs: lastStart },
  );

  // 5
  await seed(12);
  for (let i = 1; i <= 12; i++) modes[bill(i)] = "500";
  r = await drain(SIX);
  check(
    "5. every bill a 500: an outage, nothing charged or dropped",
    r.outage === true && r.failed === 12 && r.droppedCount === 0 && (await attempts(bill(1))) === 0 && r.queueAfter === 12,
    { outage: r.outage, failed: r.failed, attempts: await attempts(bill(1)), queueAfter: r.queueAfter },
  );

  // 6
  await seed(520);
  delay = 1;
  r = await drain(SIX);
  check(
    "6. 520 bills cross the 500-row round: every bill fetched once",
    r.upserted === 520 && started.length === 520 && new Set(started.map((s) => s.id)).size === 520 && r.queueAfter === 0,
    { upserted: r.upserted, started: started.length, distinct: new Set(started.map((s) => s.id)).size },
  );

  // 7: fetchJson waits 2, 4 and 6 s on a 429 before it gives up, so the 429 gives up about 12 s
  // in. The other five workers start a bill every 3 s, about 20 by then, and 40 are queued, so a
  // drain that doesn't stop starts the next ones about 3 s past it, well beyond the 25 ms
  // allowed here. The clock is 20 s, so the waits run out before it.
  await seed(40);
  modes = { [bill(3)]: "429" };
  delay = 3_000;
  r = await drain({ ...SIX, detailTimeoutMs: 20_000 });
  const gaveUp = answered429.length ? Math.max(...answered429) : Number.NaN;
  const afterIt = started.filter((s) => s.at > gaveUp + 25).length;
  const startedBills = new Set(started.map((s) => s.id)).size; // the 429's three retries are one bill
  check(
    "7. a 429 past fetchJson's waits: no start after it, nothing charged",
    r.rateLimited === true && answered429.length === 4 && afterIt === 0 && startedBills < 40 && (await attempts(bill(3))) === 0 && r.failed === 0 && r.droppedCount === 0 && r.queueAfter === 40 - r.upserted,
    { rateLimited: r.rateLimited, requests429: answered429.length, startedBills, startedAfterIt: afterIt, upserted: r.upserted, attempts: await attempts(bill(3)) },
  );

  // 8: each bill stored at an older update with another action, so each write resets its summary.
  await seed(12);
  await db.batch(
    Array.from({ length: 12 }, (_, i) => ({
      sql: "INSERT INTO bills (id, congress, bill_type, bill_number, title, update_date, latest_action_date, latest_action_text, raw_json) VALUES (?, ?, 'hr', ?, 'T', '2026-12-01T00:00:00Z', '2026-12-01', 'Introduced in House', '{}')",
      args: [bill(i + 1), C, i + 1],
    })),
    "write",
  );
  r = await drain({ listing: false, maxResets: 5, detailTimeoutMs: 1_000 });
  check(
    "8. the reset cap at one in flight: the drain stops at maxResets exactly",
    peak === 1 && r.resets === 5 && r.upserted === 5 && r.queueAfter === 7,
    { peak, resets: r.resets, upserted: r.upserted, queueAfter: r.queueAfter },
  );

  // 9: the drain's one long timer is the detail's clock; the stub's own is 20 ms.
  await seed(1);
  const delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    delays.push(Number(ms ?? 0));
    return realSetTimeout(fn, ms, ...a);
  }) as typeof setTimeout;
  try {
    r = await drain({ listing: false, concurrency: typeof DRAIN_CONCURRENCY === "number" ? DRAIN_CONCURRENCY : undefined });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  const clocks = delays.filter((d) => d >= 1_000);
  const route = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "api", "sync", "route.ts"), "utf8");
  const call = (route.match(/runSync\(\{[^}]*\}\)/) ?? [""])[0];
  check(
    "9. the constants the route uses: DRAIN_CONCURRENCY at 6, the route passing it and no clock, the default clock at 20 s",
    DRAIN_CONCURRENCY === 6 && /concurrency: DRAIN_CONCURRENCY\b/.test(call) && !/detailTimeoutMs/.test(route) && clocks.length === 1 && clocks[0] === 20_000 && r.upserted === 1,
    { DRAIN_CONCURRENCY, routeCall: call, clocks },
  );

  // 10 (HO 858, HO 857's review): one bill hangs among six, so the run lands five and no
  // outage reads. The timeout counts in `failed` as well as `timedOut`, and charges nothing.
  await seed(6);
  modes = { [bill(1)]: "hang" };
  r = await drain(SIX_HANG);
  check(
    "10. a timeout counts in failed: one hanging bill among six reads failed 1 and timedOut 1, uncharged",
    r.failed === 1 && r.timedOut === 1 && r.upserted === 5 && r.outage === false && (await attempts(bill(1))) === 0,
    { failed: r.failed, timedOut: r.timedOut, upserted: r.upserted, attempts: await attempts(bill(1)) },
  );

  // 11 (HO 858, HO 857's review): two bills hang and one answers 500, and none lands. The
  // timeouts count toward the outage test, so the run is an outage and the 500 isn't charged.
  // Read without them, the 500 alone is under OUTAGE_MIN_FAILURES and would be charged.
  await seed(3);
  modes = { [bill(1)]: "hang", [bill(2)]: "hang", [bill(3)]: "500" };
  r = await drain(SIX_HANG);
  check(
    "11. a timeout counts toward the outage test: two hanging bills and a 500 with none landed read as an outage, the 500 uncharged",
    r.outage === true && r.failed === 3 && r.timedOut === 2 && r.upserted === 0 && (await attempts(bill(3))) === 0 && r.queueAfter === 3,
    { outage: r.outage, failed: r.failed, timedOut: r.timedOut, attempts500: await attempts(bill(3)), queueAfter: r.queueAfter },
  );
} finally {
  db.close();
  // On Windows the store's file stays held after close until the process exits, so the
  // removal fails there and the run names the directory it leaves, which doesn't count
  // against the check. On Linux, CI's runner, the removal goes through.
  try {
    rmSync(DIR, { recursive: true, force: true });
  } catch (e) {
    say(`note: the temporary store at ${DIR} is left behind (${(e as NodeJS.ErrnoException).code ?? "an error"})`);
  }
}

say(`check:sync-drain: ${cases - red} of ${cases} cases hold${red ? ` — ${red} RED` : ""}`);
if (red) process.exitCode = 1;
