// HO 856 — the committees walk (lib/committees-sync.ts syncCommitteeBills), its way back
// (scripts/repair-committee-bills.ts --release) and the meetings route's short-list test
// (lib/meetings-sync.ts shortTwice). It runs the real walk on a temporary `file:` store
// with a stub fetch, so it needs no network, no prod store and no secret, and rides CI's
// secretless path with the other static checks. It sets its own store URL before it
// imports lib/db and refuses any other. Its bills carry getCurrentCongress(), the only
// Congress the walk selects, never a literal 119, so it still passes after 5 PM MT Jan 2.
//
// The cases, each with what 6163c26's walk (one bill at a time, every timeout charged)
// reads on it:
//   1. 24 bills at six: 6 in flight at the peak, all walked, started in the selection's
//      order (fails there, 1 in flight);
//   2. no concurrency given: 1 in flight, the repair's pacing (holds there);
//   3. five runs over a hanging bill and a 500: the hanging one charged 0 and still owed,
//      the 500 charged 5 and set aside (fails there, both set aside);
//   4. the deadline mid-walk: no start past it, nothing charged, the rest owed (fails
//      there, too few walked);
//   5. a 429: no new start, the five in flight land, nothing charged (fails there, 2
//      walked);
//   6. every bill hanging: an outage, with `timedOut` 6 (fails there, no `timedOut`);
//   7. a 401: no new start, nothing charged (holds there);
//   8. shortTwice over six pairs of runs: the House short on both names the House, and
//      none of these names a chamber: whole then short, the Senate short then the House,
//      a deadline stop then short, short then a deadline stop, and no earlier row;
//   9. `npm run repair:committee-bills -- --release`, run as the CLI on the same store: a
//      bill at 5 failures listed and one at 2 not, the dry run writing nothing, then
//      `--write` releasing the bill at 5 and leaving the one at 2, with no GET made;
//  10. HO 857: six fetches cut by the deadline's cap (the deadline plus 3 s, below the
//      bill's own clock): a deadline stop, nothing charged, `timedOut` 0 and no outage
//      (fails there, one bill in flight; holds at 0f96eb4, where a cut read as a
//      timeout would read 6 and an outage);
//  11. HO 857: the constants the route uses: WALK_CONCURRENCY at 6, the route passing it
//      and no clock of its own, and the walk's default bill clock at 20 s, read off the
//      abort it sets (fails there, no WALK_CONCURRENCY and an 8 s clock; holds at 0f96eb4).
//
// A fetch's clock is 1 s here (`billTimeoutMs`, which the cron leaves at 20 s), far above
// the stub's answers, and 150 ms in the two cases with a hanging bill, so a hang times out
// in a blink and no answer meets the clock (HO 856's review saw a 100 ms answer time out
// on a 150 ms clock when the event loop stalled).
//
//   npm run check:committees-walk
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(path.join(tmpdir(), "check-committees-walk-"));
const STORE = `file:${path.join(DIR, "walk.db")}`;
process.env.TURSO_DATABASE_URL = STORE;
process.env.TURSO_AUTH_TOKEN = "";
process.env.CONGRESS_API_KEY = "stub";
const refuseOtherStore = () => {
  if (process.env.TURSO_DATABASE_URL !== STORE) {
    console.log("refused: the store URL isn't this check's temporary file");
    process.exit(2);
  }
};
refuseOtherStore();
console.warn = () => {}; // the walk's own per-bill warnings

// The stub: each bill answers after `delay` ms, or as its mode says. A hanging bill waits a
// minute, so only the walk's own abort ends it. A 429 and a 401 answer in 5 ms, ahead of the
// bills in flight beside them, so a walk that doesn't stop on them starts the rest.
type Mode = "ok" | "hang" | "500" | "429" | "401";
let modes: Record<string, Mode> = {};
let delay = 20;
let inFlight = 0;
let peak = 0;
let started: { id: string; at: number }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const m = new URL(String(input)).pathname.match(/\/bill\/(\d+)\/(\w+)\/(\d+)\/committees$/);
  if (!m) throw new Error(`the check makes no request but a bill's committees: ${new URL(String(input)).pathname}`);
  const id = `${m[1]}-${m[2]}-${m[3]}`;
  started.push({ id, at: Date.now() });
  inFlight++;
  peak = Math.max(peak, inFlight);
  try {
    const mode = modes[id] ?? "ok";
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, mode === "hang" ? 60_000 : mode === "429" || mode === "401" ? 5 : delay);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(init.signal!.reason);
      });
    });
    if (mode !== "ok") return new Response("{}", { status: Number(mode) });
    return new Response(JSON.stringify({ committees: [{ systemCode: "hsag00", activities: [{ name: "Referred To", date: "2026-01-01" }] }] }));
  } finally {
    inFlight--;
  }
}) as typeof fetch;

const { getCurrentCongress } = await import("../lib/congress");
const C = getCurrentCongress();
const { getDb } = await import("../lib/db");
const { syncCommitteeBills, WALK_CONCURRENCY } = await import("../lib/committees-sync");
const { shortTwice } = await import("../lib/meetings-sync");
refuseOtherStore();
const db = getDb();
await db.batch(
  [
    "CREATE TABLE bills (id TEXT PRIMARY KEY, update_date TEXT, congress INTEGER, bill_type TEXT, bill_number INTEGER, raw_json TEXT, changed_at TEXT, committees_walked_at TEXT, committee_walk_failures INTEGER)",
    "CREATE TABLE committee_bills (bill_id TEXT, committee_system_code TEXT, activity_type TEXT, activity_date TEXT, updated_at TEXT, PRIMARY KEY (bill_id, committee_system_code, activity_type, activity_date))",
  ],
  "write",
);

const bill = (i: number) => `${C}-hr-${i}`;
// n owed bills, never walked, changed_at in id order (the selection's order).
async function seed(n: number): Promise<void> {
  modes = {};
  delay = 20;
  peak = 0;
  started = [];
  await db.batch(
    [
      "DELETE FROM bills",
      "DELETE FROM committee_bills",
      ...Array.from({ length: n }, (_, i) => ({
        sql: "INSERT INTO bills VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0)",
        args: [bill(i + 1), "2026-12-01", C, "HR", i + 1, '{"committees":{"count":1}}', `2026-12-01T00:00:${String(i).padStart(2, "0")}Z`],
      })),
    ],
    "write",
  );
}
async function stored(id: string): Promise<{ failures: number; walked: boolean }> {
  const r = (await db.execute({ sql: "SELECT committee_walk_failures AS f, committees_walked_at AS w FROM bills WHERE id = ?", args: [id] })).rows[0]!;
  return { failures: Number(r.f), walked: r.w != null };
}

let red = 0;
let cases = 0;
const check = (name: string, pass: boolean, detail: unknown) => {
  cases++;
  if (!pass) red++;
  console.log(`${pass ? "ok " : "RED"} ${name}`);
  console.log(`      ${JSON.stringify(detail)}`);
};
const SIX = { concurrency: 6, billTimeoutMs: 1_000 };
const SIX_HANG = { concurrency: 6, billTimeoutMs: 150 };

try {
  // 1
  await seed(24);
  let r = await syncCommitteeBills(SIX);
  check("1. 24 bills at six: 6 in flight at the peak, all walked, started in order", peak === 6 && r.billsWalked === 24 && r.remaining === 0 && started.every((s, i) => s.id === bill(i + 1)), { peak, walked: r.billsWalked, remaining: r.remaining });

  // 2
  await seed(6);
  r = await syncCommitteeBills({ billTimeoutMs: 1_000 });
  check("2. no concurrency given: 1 in flight", peak === 1 && r.billsWalked === 6, { peak, walked: r.billsWalked });

  // 3: the other bills are made owed again after each run, as a changed bill would be.
  await seed(8);
  modes = { [bill(1)]: "hang", [bill(2)]: "500" };
  for (let run = 0; run < 5; run++) {
    r = await syncCommitteeBills(SIX_HANG);
    await db.execute({ sql: "UPDATE bills SET committees_walked_at = NULL WHERE id NOT IN (?, ?)", args: [bill(1), bill(2)] });
  }
  const hang = await stored(bill(1));
  const e500 = await stored(bill(2));
  check(
    "3. five runs over a hanging bill and a 500: the timeout charged 0 and still owed, the 500 charged 5 and set aside",
    hang.failures === 0 && !hang.walked && e500.failures === 5 && r.timedOut === 1 && r.fetchErrors === 2 && r.gaveUp.ids.join() === bill(2),
    { hang, e500, timedOut: r.timedOut, fetchErrors: r.fetchErrors, gaveUp: r.gaveUp },
  );

  // 4: one at a time, 450 ms walks about four bills at 100 ms each; six at once walk a dozen or more.
  // 60 bills are ten rounds of six, so the deadline falls mid-walk with bills left on any
  // runner (HO 856's review: with 30, five rounds could all start before 450 ms on a runner
  // with exact timers and cheap commits, and the walk would end with no deadline to stop at).
  // The walk reads the clock before a start and the stub a moment after, so a start the walk
  // made just inside the deadline can reach the stub a millisecond past it. A walk that doesn't
  // stop starts its next bills about 100 ms past, well beyond the 25 ms allowed here.
  await seed(60);
  delay = 100;
  const deadline = Date.now() + 450;
  r = await syncCommitteeBills({ ...SIX, deadlineMs: deadline });
  const lastStart = Math.max(...started.map((s) => s.at)) - deadline;
  check(
    "4. the deadline mid-walk: no start past it, nothing charged, the rest owed",
    r.deadlineHit && r.billsWalked >= 12 && lastStart < 25 && r.remaining === 60 - r.billsWalked && r.fetchErrors === 0,
    { walked: r.billsWalked, remaining: r.remaining, lastStartAgainstDeadlineMs: lastStart },
  );

  // 5
  await seed(30);
  modes = { [bill(3)]: "429" };
  delay = 60;
  r = await syncCommitteeBills(SIX);
  check(
    "5. a 429: no new start, the five in flight land, nothing charged",
    r.rateLimited && started.length <= 6 && r.billsWalked === 5 && (await stored(bill(3))).failures === 0,
    { started: started.length, walked: r.billsWalked, charged: (await stored(bill(3))).failures },
  );

  // 6
  await seed(6);
  for (let i = 1; i <= 6; i++) modes[bill(i)] = "hang";
  r = await syncCommitteeBills(SIX_HANG);
  check("6. every bill hanging: an outage, with timedOut 6", r.outage && r.timedOut === 6 && r.billsWalked === 0, { outage: r.outage, timedOut: r.timedOut });

  // 7
  await seed(12);
  modes = { [bill(2)]: "401" };
  r = await syncCommitteeBills(SIX);
  check("7. a 401: no new start, nothing charged", r.authFailed && started.length <= 6 && (await stored(bill(2))).failures === 0 && r.fetchErrors === 0, { started: started.length, authFailed: r.authFailed, charged: (await stored(bill(2))).failures });

  // 8: each pair is (the last success run's lists, this run's).
  const whole = { pages: { house: 8, senate: 3 }, listComplete: { house: true, senate: true }, listErrors: [] };
  const houseShort = { pages: { house: 8, senate: 3 }, listComplete: { house: false, senate: true }, listErrors: [] };
  const senateShort = { pages: { house: 8, senate: 3 }, listComplete: { house: true, senate: false }, listErrors: [] };
  const houseDeadline = { pages: { house: 5, senate: 0 }, listComplete: { house: false, senate: false }, listErrors: ["house: deadline reached before meetings list house @1125"] };
  const pairs: [string, Parameters<typeof shortTwice>[0], Parameters<typeof shortTwice>[1], string][] = [
    ["the House short on both", houseShort, houseShort, "house"],
    ["whole, then the House short", whole, houseShort, ""],
    ["the Senate short, then the House", senateShort, houseShort, ""],
    ["a deadline stop, then the House short", houseDeadline, houseShort, ""],
    ["the House short, then a deadline stop", houseShort, houseDeadline, ""],
    ["no earlier row, then the House short", null, houseShort, ""],
  ];
  const got = pairs.map(([name, before, now, want]) => ({ name, want, got: shortTwice(before, now).join(",") }));
  check("8. shortTwice over six pairs: the House short on both names the House, and the other five name none", got.every((g) => g.got === g.want), got);

  // 9: the CLI, its fetch replaced by one that records a GET, and dotenv pointed at no file.
  await seed(3);
  await db.batch(
    [
      { sql: "UPDATE bills SET committee_walk_failures = 5 WHERE id = ?", args: [bill(1)] },
      { sql: "UPDATE bills SET committee_walk_failures = 2 WHERE id = ?", args: [bill(2)] },
    ],
    "write",
  );
  const noFetch = path.join(DIR, "no-fetch.cjs");
  writeFileSync(noFetch, `globalThis.fetch = async () => { process.stdout.write("NO-FETCH: a GET was made\\n"); throw new Error("--release makes no GET"); };\n`);
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--require", noFetch, "--import", "tsx", "scripts/repair-committee-bills.ts", "--release", ...args], {
      cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
      env: { ...process.env, DOTENV_CONFIG_PATH: path.join(DIR, "no.env"), DOTENV_CONFIG_QUIET: "true" },
      encoding: "utf8",
      timeout: 60_000,
    });
  const dry = cli();
  const afterDry = [await stored(bill(1)), await stored(bill(2))];
  const wet = cli("--write");
  const afterWet = [await stored(bill(1)), await stored(bill(2))];
  const out = `${dry.stdout}${dry.stderr}${wet.stdout}${wet.stderr}`;
  check(
    "9. --release on the same store: the bill at 5 listed and released, the one at 2 left alone, the dry run writing nothing, no GET",
    dry.status === 0 && wet.status === 0 && dry.stdout.includes(bill(1)) && !dry.stdout.includes(bill(2)) && afterDry[0]!.failures === 5 && afterDry[1]!.failures === 2 &&
      /rowsAffected 1 of 1/.test(wet.stdout) && afterWet[0]!.failures === 0 && afterWet[1]!.failures === 2 && !out.includes("NO-FETCH"),
    { dryExit: dry.status, writeExit: wet.status, afterDry, afterWet, released: (wet.stdout.match(/rowsAffected \d+ of \d+/) ?? [null])[0], getMade: out.includes("NO-FETCH") },
  );

  // 10: HO 856's flag 4, first gap. The bill's own clock is 10 s, so the cap, the deadline 50 ms
  // out plus DEADLINE_GRACE_MS's 3 s, cuts every fetch first, about 3 s in.
  await seed(6);
  for (let i = 1; i <= 6; i++) modes[bill(i)] = "hang";
  r = await syncCommitteeBills({ concurrency: 6, billTimeoutMs: 10_000, deadlineMs: Date.now() + 50 });
  const cut = await Promise.all(Array.from({ length: 6 }, (_, i) => stored(bill(i + 1))));
  check(
    "10. six fetches cut by the deadline's cap: a deadline stop, nothing charged, timedOut 0 and no outage",
    r.deadlineHit && !r.outage && r.timedOut === 0 && r.fetchErrors === 0 && r.billsWalked === 0 && started.length === 6 && cut.every((b) => b.failures === 0 && !b.walked) && r.remaining === 6,
    { deadlineHit: r.deadlineHit, outage: r.outage, timedOut: r.timedOut, fetchErrors: r.fetchErrors, started: started.length, remaining: r.remaining },
  );

  // 11: HO 856's flag 4, second gap. The walk's one abort is the bill's clock (with no deadline,
  // the cap is out of reach); the stub sets no abort of its own.
  await seed(1);
  const clocks: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms: number) => {
    clocks.push(ms);
    return realTimeout(ms);
  };
  try {
    r = await syncCommitteeBills({ concurrency: WALK_CONCURRENCY });
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  const route = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "api", "cron", "committees", "route.ts"), "utf8");
  const call = (route.match(/syncCommitteeBills\(\{[^}]*\}\)/) ?? [""])[0];
  check(
    "11. the constants the route uses: WALK_CONCURRENCY at 6, the route passing it and no clock, the default bill clock at 20 s",
    WALK_CONCURRENCY === 6 && /concurrency: WALK_CONCURRENCY\b/.test(call) && !/billTimeoutMs/.test(route) && clocks.length === 1 && clocks[0] === 20_000 && r.billsWalked === 1,
    { WALK_CONCURRENCY, routeCall: call.replace(/\s+/g, " "), clocks },
  );
} finally {
  db.close();
  // On Windows the store's file stays held after close until the process exits, so the
  // removal fails there and the run names the directory it leaves, which doesn't count
  // against the check. On Linux, CI's runner, the removal goes through.
  try {
    rmSync(DIR, { recursive: true, force: true });
  } catch (e) {
    console.log(`note: the temporary store at ${DIR} is left behind (${(e as NodeJS.ErrnoException).code ?? "an error"})`);
  }
}

console.log(`check:committees-walk: ${cases - red} of ${cases} cases hold${red ? ` — ${red} RED` : ""}`);
if (red) process.exitCode = 1;
