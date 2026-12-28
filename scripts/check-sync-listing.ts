// HO 858 — the bill sync's listing (lib/sync.ts runSync, walkList and runTail). It runs the
// real tick on a temporary `file:` store with a stub fetch, in check:sync-drain's form: no
// network, no prod store and no secret, so it rides CI's secretless path with the other
// static checks. It sets its own store URL before it imports lib/db and refuses any other.
// Its bills carry getCurrentCongress(), and its clock is moved to a day it names, so it holds
// on both sides of the switch.
//
// The cases, each with what c902c06's listing (one attempt a page and no clock on it) reads:
//   1. a 520, then an answer: the listing completes, the frontier moves, one retry (fails
//      there, the listing failed);
//   2. a page that hangs: its clock ends it and the retry lands (fails there, the stub's
//      minute runs out);
//   3. three 520s: the frontier stays, and the error names three attempts and no key or URL
//      (fails there, fetchError's text with the URL);
//   4. a 404: one request and no retry (fails there on the new stat alone);
//   5. the second page fails once: retried at its own offset, all 300 stored (fails there,
//      250 stored);
//   6. inside the reserve: no retry starts, and the queued bill drains (fails there, the
//      hang outlasts the deadline and nothing drains);
//   7. the wide listing fails: the frontier has moved, the day's stamp isn't written, and the
//      error names the wide listing (fails there on the label alone);
//   8. a day after the switch, the previous Congress's listing fails: the tail names it and the
//      current listing completes (fails there on the label and the new stat);
//   9. the default plan: 30, 45 and 60 s caps, waits of 2 and 20 s, the route passing no plan
//      and holding the three listing warnings (fails there, no caps and no waits).
//
// A page's caps are 300 ms here (`listPlan`, which the cron leaves at LIST_CAPS_MS) and its
// waits 10 ms, so a hang ends in a blink. Case 9 reads the default plan off the aborts and the
// waits it sets, and runs the waits at once.
//
//   npm run check:sync-listing
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(path.join(tmpdir(), "check-sync-listing-"));
const STORE = `file:${path.join(DIR, "listing.db")}`;
process.env.TURSO_DATABASE_URL = STORE;
process.env.TURSO_AUTH_TOKEN = "";
process.env.CONGRESS_API_KEY = "stub-key-858";
delete process.env.CONGRESS_API_BASE;
const say = console.log.bind(console);
console.log = () => {};
console.warn = () => {};
console.error = () => {};

type Answer = "ok" | "hang" | number;
type Req = { congress: number; from: string; offset: number; at: number };
let script: Answer[] = []; // the next list requests' answers, in order; "ok" past its end
let failCongress: number | null = null; // every list request for this congress answers 520
let count = 5; // bills in every listing
let lists: Req[] = [];
let details = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  const list = u.pathname.match(/\/bill\/(\d+)$/);
  if (list) {
    const congress = Number(list[1]);
    const offset = Number(u.searchParams.get("offset"));
    lists.push({ congress, from: u.searchParams.get("fromDateTime")!, offset, at: Date.now() });
    const a: Answer = failCongress === congress ? 520 : (script.shift() ?? "ok");
    if (a === "hang") {
      await new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error("the stub's minute ran out: no clock on the page")), 60_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(init.signal!.reason);
        });
      });
    }
    if (typeof a === "number") return new Response("{}", { status: a });
    const n = Math.max(0, Math.min(250, count - offset));
    const bills = Array.from({ length: n }, (_, i) => ({ congress, type: "HR", number: String(offset + i + 1), title: "T", updateDateIncludingText: "2026-12-20" }));
    return new Response(JSON.stringify({ bills, pagination: { count } }));
  }
  const m = u.pathname.match(/\/bill\/(\d+)\/(\w+)\/(\d+)$/);
  if (!m) throw new Error(`unexpected request ${u.pathname}`);
  details++;
  return new Response(
    JSON.stringify({
      bill: { congress: Number(m[1]), type: m[2]!.toUpperCase(), number: m[3], title: "T", updateDateIncludingText: "2026-12-20T00:00:00Z", latestAction: { actionDate: "2026-12-20", text: "Referred to the Committee on the Judiciary." } },
    }),
  );
}) as typeof fetch;

const { congressTermDates, getCurrentCongress } = await import("../lib/congress");
const { getDb } = await import("../lib/db");
const { runSync } = await import("../lib/sync");
if (process.env.TURSO_DATABASE_URL !== STORE) {
  say("refused: the store URL isn't this check's temporary file");
  process.exit(2);
}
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
const RealDate = Date;
const iso = (ms: number) => new RealDate(ms).toISOString().replace(/\.\d+Z$/, "Z");
async function reset(o: { answers?: Answer[]; bills?: number; frontierMs?: number } = {}): Promise<string> {
  script = [...(o.answers ?? [])];
  failCongress = null;
  count = o.bills ?? 5;
  lists = [];
  details = 0;
  const frontier = iso(o.frontierMs ?? Date.now() - 6 * 3_600_000);
  await db.batch(
    [
      "DELETE FROM bills",
      "DELETE FROM stage_transitions",
      "DELETE FROM sync_queue",
      "DELETE FROM sync_state",
      { sql: "INSERT INTO sync_state VALUES ('bills_frontier', ?, NULL)", args: [frontier] },
    ],
    "write",
  );
  return frontier;
}
// The clock moved to `ms`, still running, for the length of `fn`.
async function at<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const off = ms - RealDate.now();
  globalThis.Date = class extends RealDate {
    constructor(...a: unknown[]) {
      if (a.length) super(...(a as [number]));
      else super(RealDate.now() + off);
    }
    static now() {
      return RealDate.now() + off;
    }
  } as DateConstructor;
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

let red = 0;
let cases = 0;
const check = (name: string, pass: boolean, detail: unknown) => {
  cases++;
  if (!pass) red++;
  say(`${pass ? "ok " : "RED"} ${name}`);
  say(`      ${JSON.stringify(detail)}`);
};
const FAST = { capsMs: [300, 300, 300], backoffMs: [10, 10], reserveMs: 0 };
type Stats = Awaited<ReturnType<typeof runSync>>;
const tick = (o: Record<string, unknown> = {}) => runSync({ wide: false, listPlan: FAST, concurrency: 6, ...o } as Parameters<typeof runSync>[0]);
// Outside any tail window, whatever day the check runs: 60 days into the current Congress.
const MID = congressTermDates(getCurrentCongress()).start.getTime() + 60 * 86_400_000;
const SWITCH = MID - 60 * 86_400_000;

try {
  let f = "";
  let r: Stats;
  const mid = async (answers: Answer[], bills = 5, o: Record<string, unknown> = {}) => {
    f = "";
    return at(MID, async () => {
      f = await reset({ answers, bills });
      return tick(o);
    });
  };

  r = await mid([520, "ok"]);
  check("1. a 520 then an answer: the listing completes, the frontier moves, one retry", r.listComplete && r.listError === null && r.listRetries === 1 && r.frontierAfter! > f && r.upserted === 5, { listRetries: r.listRetries, upserted: r.upserted });

  r = await mid(["hang", "ok"]);
  check("2. a page that hangs: its clock ends it and the retry lands", r.listComplete && r.listRetries === 1 && r.upserted === 5, { listRetries: r.listRetries, listError: r.listError });

  r = await mid([520, 520, 520]);
  check(
    "3. three 520s: the frontier stays, the error names each attempt and no key or URL",
    !r.listComplete && r.frontierAfter === f && r.listRetries === 2 && lists.length === 3 && (r.listError!.match(/HTTP 520/g) ?? []).length === 3 && !/stub-key-858|https?:/.test(r.listError!),
    { listError: r.listError },
  );

  r = await mid([404]);
  check("4. a 404 isn't retried", !r.listComplete && lists.length === 1 && r.listRetries === 0 && r.listError!.includes("404"), { requests: lists.length });

  r = await mid(["ok", 524, "ok"], 300);
  check(
    "5. the second page fails once: retried at its own offset, all 300 stored",
    r.listComplete && lists.map((l) => l.offset).join() === "0,225,225" && r.upserted === 300 && r.listRetries === 1,
    { offsets: lists.map((l) => l.offset), upserted: r.upserted },
  );

  // The deadline is 8 s off and the reserve 7.9 s, so the helper's own deadline falls 100 ms in. fetchCongressJson
  // starts no retry with under CONGRESS_MIN_ATTEMPT_MS (5 s) left, so with no reserve the 7.7 s left after the hang
  // starts one, and the case reads two requests. At 4 s, the draft's, it read one either way (HO 858's Leg A).
  r = await at(MID, async () => {
    f = await reset({ answers: ["hang", "ok"] });
    await db.execute({ sql: "INSERT INTO sync_queue VALUES (?, '2026-12-20', 'live', '2026-12-20T00:00:00Z', 0, NULL)", args: [`${getCurrentCongress()}-hr-900`] });
    return tick({ deadlineMs: Date.now() + 8_000, listPlan: { capsMs: [300, 300, 300], backoffMs: [10, 10], reserveMs: 7_900 } });
  });
  check("6. inside the reserve: no retry starts, and the queued bill still drains", lists.length === 1 && !r.listComplete && r.upserted === 1 && r.queueAfter === 0, { requests: lists.length, upserted: r.upserted });

  r = await at(MID, async () => {
    f = await reset({ answers: ["ok", 520, 520, 520] });
    return tick({ wide: true });
  });
  const stamp = (await db.execute("SELECT value FROM sync_state WHERE key = 'bills_wide_at'")).rows.length;
  check("7. the wide listing fails: the frontier has moved, the day's stamp isn't written, the error says wide", r.listComplete && r.wide && !r.wideComplete && stamp === 0 && r.frontierAfter! > f && / wide list /.test(r.listError ?? ""), { listError: r.listError, stamp });

  r = await at(SWITCH + 86_400_000, async () => {
    f = await reset();
    failCongress = getCurrentCongress() - 1;
    return tick();
  });
  check(
    "8. a day after the switch, the previous Congress's listing fails: the tail names it, the current one completes",
    r.listComplete && r.listError === null && r.tail?.complete === false && r.tail.frontierAfter === r.tail.from && / tail list /.test(r.tail.error ?? "") && r.listRetries === 2 && r.upserted === 5,
    { tailError: r.tail?.error, listError: r.listError },
  );

  // 9: the default plan, read off the aborts and the waits it sets.
  const caps: number[] = [];
  const waits: number[] = [];
  const realTimeout = AbortSignal.timeout;
  const realSet = globalThis.setTimeout;
  AbortSignal.timeout = ((ms: number) => {
    caps.push(ms);
    return realTimeout.call(AbortSignal, ms);
  }) as typeof AbortSignal.timeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if ((ms ?? 0) >= 1_000 && ms !== 60_000 && caps.length < 3) {
      waits.push(ms!);
      return realSet(fn, 0);
    }
    return realSet(fn, ms);
  }) as typeof setTimeout;
  try {
    r = await mid([520, 520, "ok"], 1, { listPlan: undefined });
  } finally {
    AbortSignal.timeout = realTimeout;
    globalThis.setTimeout = realSet;
  }
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const route = readFileSync(path.join(root, "app", "api", "sync", "route.ts"), "utf8");
  check(
    "9. the default plan: 30, 45 and 60 s caps with 2 and 20 s waits, the route setting none and warning on a failed listing and tail",
    caps.join() === "30000,45000,60000" && waits.join() === "2000,20000" && !/listPlan/.test(route) && /bill listing failed: /.test(route) && /bill tail listing failed: /.test(route) && /bill listing cut by the budget/.test(route),
    { caps, waits },
  );
} finally {
  db.close();
  try {
    rmSync(DIR, { recursive: true, force: true });
  } catch (e) {
    say(`note: the temporary store at ${DIR} is left behind (${(e as NodeJS.ErrnoException).code ?? "an error"})`);
  }
}
say(`check:sync-listing: ${cases - red} of ${cases} cases hold${red ? ` — ${red} RED` : ""}`);
if (red) process.exitCode = 1;
