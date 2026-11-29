// HO 841 — a read-only probe of the lobbying combos' missing filings (docs/handoffs/841-lda-gap-probe.md; the
// write-up is docs/probes/841-lda-gaps.md). Each short combo's shortfall is localized by window counts against
// lda.gov, the small windows are listed and diffed by uuid both ways, and each missing filing is classified:
//   S   a stored filing shares its dt_posted second, and that sibling was the last one a deadline-hit
//       /api/cron/lda run stored in this combo, in a run that didn't finish the combo (the cut);
//   S?  a stored filing shares its second, but the cron_runs record doesn't reach it or doesn't show the cut;
//   L   no stored filing at its second, and a walk has passed it: it became visible after that walk;
//   R   its uuid is stored, under another (filing_year, filing_type).
// A filing the API lists past the store's last filing in the combo hasn't been walked past yet; it's "pending",
// none of the four.
//
// READ-ONLY on both sides:
//   - The store: SELECTs only. The script runs under HO 834's preload
//     (scripts/diagnostic/home-requests-834-preload.cjs), which carries HO 824's read rules and refuses any other
//     statement before it is sent. The script won't start unless the preload's log holds a line for its own pid.
//   - lda.gov: GETs only. At least 1.1 s apart, never between 12:50 and 1:15 AM MT (the daily tick holds the key
//     then), and at most 1,000 across the whole probe. The cap is a ledger at a fixed path
//     (docs/handoffs/841-artifacts/gets-841.jsonl), with a line written before each GET is sent and one after it
//     answers (URL, status, count). The key is read by name (LDA_API_KEY), sent only in the Authorization header,
//     and never printed. 429s back off as lib/lda-sync.ts fetchPage does (retry-after, capped at 60 s).
//
// Windows are half-open, [a, b), on whole UTC seconds. The API's count of a window is count(after a) − count(after b):
// filing_dt_posted_after is inclusive and filters to the second, and an instant sent with its Z is read as UTC
// (HO 840, claim 5). The store's side is the same window over julianday(dt_posted), turned into epoch seconds in SQL.
// Count GETs ask for page_size=25 and keep their page, so listing a window whose start was counted starts from it.
//
//   set -a; . ./.env; set +a
//   HOME_PROBE_LOG=$PWD/docs/handoffs/841-artifacts/guard-841.jsonl \
//     node --require $PWD/scripts/diagnostic/home-requests-834-preload.cjs --import tsx \
//       scripts/diagnostic/lda-gaps-841.ts <phase> [--cap N]
//   (run from the repo root; outputs go to docs/handoffs/841-artifacts/, the probe's JSON to docs/probes/)
//
// Phases:
//   step0                 claim 5 (does page_size take 1?), claim 6 (the cron_runs record of /api/cron/lda),
//                         claim 7 (each of the 16 combos: the store's count and frontier, the API's count and newest
//                         25, set against HO 840's close read, docs/handoffs/840-artifacts/api-840-close.json)
//   s1 --combo "2026 Q2" [--until <ISO with Z>]
//                         § 1 for one combo: month windows (UTC) from the combo's first posting month to its frontier
//                         (or --until). A window whose API count differs from its store count is halved at the
//                         store's median instant (the time midpoint when that can't split it) until it holds at most
//                         25 by the API's count, so its counted first page holds it whole; then it's listed and
//                         diffed by uuid. Every missing filing gets its row. The run closes by re-reading the span's
//                         two ends to show nothing moved under it, and reconciles the shortfall against what it found.
//   detail --uuid <uuid>  one GET of /filings/{uuid}/: its fields by name, and every date or time value
//   s2                    § 2: [F − 72 h, F + 1 s) for each combo walked to its newest filing, listed and diffed;
//                         2026 3A's whole count against the API's if the latest tick finished it
//   json                  docs/probes/841-lda-gaps.json from the s1 and s2 outputs, with the class counts and L lags
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const phase = argv[0] ?? "";
const opt = (k: string): string | undefined => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
if (!existsSync("package.json") || !existsSync("scripts/diagnostic/lda-gaps-841.ts")) {
  console.log("refused: run from the repo root");
  process.exit(2);
}
const OUT = "docs/handoffs/841-artifacts";
const RUN_CAP = Number(opt("cap") ?? "1000");
if (!["step0", "s1", "detail", "s2", "json"].includes(phase)) {
  console.log("usage: lda-gaps-841.ts step0|s1|detail|s2|json [--combo 'YYYY T'] [--until ISO] [--uuid U] [--cap N]");
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });

// ---- the guard ------------------------------------------------------------------------------------------------
const GUARD_LOG = process.env.HOME_PROBE_LOG ?? "";
if (!GUARD_LOG) {
  console.log("refused: HOME_PROBE_LOG is not set, so the guard isn't loaded");
  process.exit(2);
}
type GuardLine = { kind: string; t: string; pid?: number };
const guardLines = (): GuardLine[] =>
  readFileSync(GUARD_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as GuardLine);
const startedAt = Date.now() - process.uptime() * 1000 - 1000;
if (!guardLines().some((l) => l.kind === "preload" && l.pid === process.pid && Date.parse(l.t) >= startedAt)) {
  console.log(`refused: the guard's log has no preload line for this process (pid ${process.pid})`);
  process.exit(2);
}

const { getDb } = await import("../../lib/db");
const db = getDb();
type Arg = string | number;
const q = async (sql: string, args: Arg[] = []) => (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));

// ---- time ---------------------------------------------------------------------------------------------------------
const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");
const epochOf = (dt: string) => Math.floor(Date.parse(dt) / 1000);
const mst = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().replace("T", " ").slice(0, 19) + " MST";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const A0 = Date.parse("2000-01-01T00:00:00Z") / 1000; // before every filing: count(after A0) is the combo's total

// ---- lda.gov, GETs only, through the ledger --------------------------------------------------------------------
const BASE = "https://lda.gov/api/v1/filings/";
const MAX_GETS = 1000;
const LEDGER = path.resolve("docs/handoffs/841-artifacts/gets-841.jsonl");
const KEY = process.env.LDA_API_KEY;
if (!KEY) {
  console.log("refused: LDA_API_KEY is not set");
  process.exit(2);
}
const HEADERS = { Accept: "application/json", Authorization: `Token ${KEY}` };
// a "sent" line before each GET, a "done" line after; STEP 0's 17 lines predate the split and count as sent
type LedgerLine = { kind?: "sent" | "done"; n: number; at: string; phase?: string; label?: string; url?: string; status?: number; count?: number; ms?: number; err?: string };
const ledger: LedgerLine[] = existsSync(LEDGER)
  ? readFileSync(LEDGER, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LedgerLine)
  : [];
let made = ledger.filter((l) => l.kind !== "done").length;
let lastAt = ledger.length ? Math.max(...ledger.map((l) => Date.parse(l.at))) : 0;
let runGets = 0;
class CapError extends Error {}
function inQuietWindow(ms: number): boolean {
  const mt = new Date(ms - 7 * 3_600_000);
  const m = mt.getUTCHours() * 60 + mt.getUTCMinutes();
  return m >= 50 && m < 75; // 12:50 to 1:15 AM MT
}
type Page = { count: number; next: string | null; results: Record<string, unknown>[] };
async function apiGet(params: Record<string, string>, label: string, pathSuffix = ""): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams(params).toString();
  const url = `${BASE}${pathSuffix}${qs ? `?${qs}` : ""}`;
  const shown = url.replace(BASE, "/filings/");
  for (let attempt = 0; attempt <= 6; attempt++) {
    if (made >= MAX_GETS) throw new CapError(`the probe's cap of ${MAX_GETS} GETs is reached`);
    if (runGets >= RUN_CAP) throw new CapError(`this run's cap of ${RUN_CAP} GETs is reached`);
    const wait = lastAt + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    if (inQuietWindow(Date.now())) throw new Error("refused: 12:50 to 1:15 AM MT is the daily tick's slot");
    made++;
    runGets++;
    const t0 = Date.now();
    lastAt = t0;
    appendFileSync(LEDGER, JSON.stringify({ kind: "sent", n: made, at: new Date(t0).toISOString(), phase, label, url: shown }) + "\n");
    let status = 0;
    let body: Record<string, unknown> | null = null;
    let err: string | undefined;
    let retryAfter: string | null = null;
    try {
      const r = await fetch(url, { headers: HEADERS });
      status = r.status;
      retryAfter = r.headers.get("retry-after");
      const text = await r.text();
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = null;
      }
    } catch (e) {
      err = e instanceof Error ? e.name + ": " + e.message.slice(0, 200) : "fetch failed";
    }
    const done: LedgerLine = {
      kind: "done", n: made, at: new Date().toISOString(), status,
      ...(typeof body?.count === "number" ? { count: body.count } : {}), ms: Date.now() - t0, ...(err ? { err } : {}),
    };
    appendFileSync(LEDGER, JSON.stringify(done) + "\n");
    if (status === 429) {
      const s = Number(retryAfter ?? "30");
      await sleep(Math.min(Number.isFinite(s) ? s : 30, 60) * 1000 + 500);
      continue;
    }
    if (err) {
      await sleep(Math.min(2000 * (attempt + 1), 60_000));
      continue;
    }
    if (status !== 200 || !body) throw new Error(`GET ${shown} → ${status}`);
    return body;
  }
  throw new Error(`GET ${shown} failed after its retries`);
}

const TYPES = ["Q1", "Q2", "Q3", "Q4", "1A", "2A", "3A", "4A"];
const COMBOS = [2025, 2026].flatMap((y) => TYPES.map((t) => `${y} ${t}`));
const split = (combo: string) => {
  const [y, t] = combo.split(" ");
  return { y: Number(y), t: t ?? "" };
};
const step0Path = path.join(OUT, "step0-841.json");

type ApiRow = { uuid: string; dt: string; ep: number };
type Counted = { count: number; at: string; page: ApiRow[]; next: boolean };
const countCache = new Map<string, Counted>();
const toRows = (results: Record<string, unknown>[]): ApiRow[] =>
  results.map((f) => ({ uuid: String(f.filing_uuid), dt: String(f.dt_posted), ep: epochOf(String(f.dt_posted)) }));
// count(after sec), with its first page (25 rows, ordering=dt_posted) kept for listing; fresh=true skips the cache
async function countAfter(combo: string, sec: number, label: string, fresh = false): Promise<Counted> {
  const k = `${combo}|${sec}`;
  const hit = countCache.get(k);
  if (hit && !fresh) return hit;
  const { y, t } = split(combo);
  const at = new Date().toISOString();
  const body = (await apiGet(
    { filing_year: String(y), filing_type: t, ordering: "dt_posted", page_size: "25", filing_dt_posted_after: iso(sec) },
    label,
  )) as unknown as Page;
  const v: Counted = { count: body.count, at, page: toRows(body.results), next: !!body.next };
  countCache.set(k, v);
  return v;
}
// the API's filings in [a, b): page 1 from the count at a when it was read, further pages only if it doesn't reach b
async function listWindow(combo: string, a: number, b: number): Promise<{ rows: ApiRow[]; pages: number; reusedPage1: boolean }> {
  const { y, t } = split(combo);
  const seen = new Set<string>();
  const rows: ApiRow[] = [];
  let pages = 0;
  const cached = countCache.get(`${combo}|${a}`);
  let reusedPage1 = false;
  for (let p = 1; ; p++) {
    let page: ApiRow[];
    let next: boolean;
    if (p === 1 && cached) {
      page = cached.page;
      next = cached.next;
      reusedPage1 = true;
    } else {
      const body = (await apiGet(
        { filing_year: String(y), filing_type: t, ordering: "dt_posted", page_size: "25", filing_dt_posted_after: iso(a), page: String(p) },
        `list ${combo} [${iso(a)}, ${iso(b)}) p${p}`,
      )) as unknown as Page;
      pages++;
      page = toRows(body.results);
      next = !!body.next;
    }
    let past = false;
    for (const f of page) {
      if (f.ep >= b) {
        past = true;
        break;
      }
      if (f.ep >= a && !seen.has(f.uuid)) {
        seen.add(f.uuid);
        rows.push(f);
      }
    }
    if (past || !next || page.length === 0) break;
  }
  return { rows, pages, reusedPage1 };
}

// ---- the store, read whole per combo ------------------------------------------------------------------------
type Row = { u: string; d: string; i: string; ep: number };
async function loadCombo(combo: string): Promise<{ rows: Row[]; unparsed: Row[]; count: number }> {
  const { y, t } = split(combo);
  const span = (await q(
    "SELECT MIN(dt_posted) AS lo, MAX(dt_posted) AS hi, COUNT(*) AS n FROM lda_filings WHERE filing_year = ? AND filing_type = ?",
    [y, t],
  ))[0]!;
  const count = Number(span.n);
  const rows: Row[] = [];
  const unparsed: Row[] = [];
  if (count === 0) return { rows, unparsed, count };
  // month chunks over dt_posted's own string (its local date), so each request stays small
  let m = String(span.lo).slice(0, 7);
  const last = String(span.hi).slice(0, 7);
  for (;;) {
    const [yy, mm] = m.split("-").map(Number) as [number, number];
    const next = mm === 12 ? `${yy + 1}-01` : `${yy}-${String(mm + 1).padStart(2, "0")}`;
    const part = await q(
      `SELECT filing_uuid AS u, dt_posted AS d, ingested_at AS i,
              CAST(round((julianday(dt_posted) - 2440587.5) * 86400.0) AS INTEGER) AS ep
         FROM lda_filings WHERE filing_year = ? AND filing_type = ? AND dt_posted >= ? AND dt_posted < ?`,
      [y, t, m, next],
    );
    for (const r of part) {
      const row = { u: String(r.u), d: String(r.d), i: String(r.i), ep: r.ep === null || r.ep === undefined ? NaN : Number(r.ep) };
      (Number.isFinite(row.ep) ? rows : unparsed).push(row);
    }
    if (m === last) break;
    m = next;
  }
  if (rows.length + unparsed.length !== count) throw new Error(`${combo}: read ${rows.length + unparsed.length} of ${count} rows`);
  rows.sort((p, r) => p.ep - r.ep);
  return { rows, unparsed, count };
}
// index of the first row with ep >= x
function lowerBound(rows: Row[], x: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.ep < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
const storeIn = (rows: Row[], a: number, b: number) => lowerBound(rows, b) - lowerBound(rows, a);

// ---- the tick record ------------------------------------------------------------------------------------------
type Tick = {
  id: number; start: number; end: number; startedAt: string; status: string; elapsedKnown: boolean;
  payloadKnown: boolean; deadlineHit: boolean | null; finished: Set<string>;
};
const ROUTE_MAX_MS = 300_000; // the route's maxDuration, the end of a run whose row never got an elapsed_ms
async function loadTicks(): Promise<Tick[]> {
  const rs = await q("SELECT id, started_at, elapsed_ms, status, payload FROM cron_runs WHERE route = ? ORDER BY started_at", ["/api/cron/lda"]);
  return rs.map((r) => {
    let p: { combos?: string[]; deadlineHit?: boolean } | null = null;
    try {
      p = (JSON.parse(String(r.payload ?? "null")) as { payload?: { combos?: string[]; deadlineHit?: boolean } } | null)?.payload ?? null;
    } catch {
      p = null;
    }
    const start = Date.parse(String(r.started_at));
    const elapsedKnown = r.elapsed_ms !== null && r.elapsed_ms !== undefined;
    const payloadKnown = String(r.status) === "success" && p !== null && Array.isArray(p.combos);
    return {
      id: Number(r.id), start, end: start + (elapsedKnown ? Number(r.elapsed_ms) : ROUTE_MAX_MS), startedAt: String(r.started_at),
      status: String(r.status), elapsedKnown, payloadKnown,
      deadlineHit: payloadKnown ? p!.deadlineHit === true : null,
      finished: new Set(payloadKnown ? (p!.combos ?? []).map((l) => l.split(":")[0] ?? "") : []),
    };
  });
}
// the run whose span holds an ingested_at (syncLda stamps every row of a run with one instant, taken near its start):
// the latest run started at or before the stamp, if the stamp falls inside that run's span
const tickFor = (ticks: Tick[], ingestedAt: string) => {
  const ms = Date.parse(ingestedAt);
  let best: Tick | null = null;
  for (const t of ticks) if (t.start - 2000 <= ms && ms <= t.end + 2000 && (!best || t.start > best.start)) best = t;
  return best;
};
const tickView = (t: Tick | null) =>
  t ? {
    id: t.id, startedAt: t.startedAt, startedMst: mst(t.start), finishedMst: t.elapsedKnown ? mst(t.end) : null,
    status: t.status, deadlineHit: t.deadlineHit, payloadKnown: t.payloadKnown,
  } : null;

// ---- one missing filing's row ---------------------------------------------------------------------------------
type Klass = "S" | "S?" | "L" | "R" | "pending";
type MissingRow = {
  uuid: string; combo: string; dt_posted: string; ep: number;
  r: { combo: string; dt_posted: string } | null;
  sibling: { count: number; ingestedAt: string[] };
  walkedPast: { dt_posted: string; ingestedAt: string; lagSec: number } | null;
  tick: ReturnType<typeof tickView>;
  cut: { siblingIsRunsLast: boolean; runFinishedCombo: boolean | null } | null;
  klass: Klass;
  why: string;
};
function classify(combo: string, rows: Row[], ticks: Tick[], a: ApiRow, elsewhere: Map<string, { combo: string; dt_posted: string }>): MissingRow {
  const r = elsewhere.get(a.uuid) ?? null;
  const sibs = rows.slice(lowerBound(rows, a.ep), lowerBound(rows, a.ep + 1));
  // the first later second the store holds; of its rows, the earliest ingest is when a walk first passed the filing
  const nextIdx = lowerBound(rows, a.ep + 1);
  const nextSec = rows[nextIdx]?.ep;
  const atNext = nextSec === undefined ? [] : rows.slice(nextIdx, lowerBound(rows, nextSec + 1));
  const first = atNext.length ? atNext.reduce((p, x) => (Date.parse(x.i) < Date.parse(p.i) ? x : p)) : null;
  const walkedPast = first ? { dt_posted: first.d, ingestedAt: first.i, lagSec: Math.round((Date.parse(first.i) - a.ep * 1000) / 1000) } : null;
  const base = { uuid: a.uuid, combo, dt_posted: a.dt, ep: a.ep, r, sibling: { count: sibs.length, ingestedAt: [...new Set(sibs.map((s) => s.i))] }, walkedPast };
  if (r) return { ...base, tick: null, cut: null, klass: "R", why: `stored under ${r.combo} at ${r.dt_posted}` };
  if (sibs.length === 0) {
    if (!walkedPast) return { ...base, tick: null, cut: null, klass: "pending", why: "no stored filing at or after its second: no walk has passed it" };
    const t = tickFor(ticks, walkedPast.ingestedAt);
    return { ...base, tick: tickView(t), cut: null, klass: "L", why: "no stored filing at its second, and a walk has passed it" };
  }
  // S needs the cut in hand: a sibling that was the last filing its run stored in this combo, in a run that hit its
  // deadline without finishing the combo, read from a success row's payload.
  for (const s of sibs) {
    const t = tickFor(ticks, s.i);
    if (!t || !t.payloadKnown) continue;
    const runsLast = Math.max(...rows.filter((x) => x.i === s.i).map((x) => x.ep));
    if (t.deadlineHit === true && runsLast === a.ep && !t.finished.has(combo)) {
      return { ...base, tick: tickView(t), cut: { siblingIsRunsLast: true, runFinishedCombo: false }, klass: "S", why: "its sibling was the last filing a deadline-cut run stored in the combo" };
    }
  }
  const s0 = sibs[0]!;
  const t0 = tickFor(ticks, s0.i);
  const runsLast = Math.max(...rows.filter((x) => x.i === s0.i).map((x) => x.ep));
  const siblingIsRunsLast = runsLast === a.ep;
  if (!t0) {
    return { ...base, tick: null, cut: { siblingIsRunsLast, runFinishedCombo: null }, klass: "S?", why: "a sibling shares its second; no cron_runs row covers the sibling's ingest (a backfill, or before the record)" };
  }
  if (!t0.payloadKnown) {
    return { ...base, tick: tickView(t0), cut: { siblingIsRunsLast, runFinishedCombo: null }, klass: "S?", why: `a sibling shares its second; its run's row (status ${t0.status}) carries no sync payload, so the record doesn't show the cut` };
  }
  const reasons = [
    t0.deadlineHit ? null : "the run didn't hit its deadline",
    siblingIsRunsLast ? null : "the sibling isn't the run's last filing in the combo",
    t0.finished.has(combo) ? "the run finished the combo" : null,
  ].filter(Boolean);
  return { ...base, tick: tickView(t0), cut: { siblingIsRunsLast, runFinishedCombo: t0.finished.has(combo) }, klass: "S?", why: `a sibling shares its second, but the record doesn't show the cut: ${reasons.join("; ")}` };
}
async function storedElsewhere(uuids: string[], combo: string): Promise<Map<string, { combo: string; dt_posted: string }>> {
  const m = new Map<string, { combo: string; dt_posted: string }>();
  for (let i = 0; i < uuids.length; i += 200) {
    const chunk = uuids.slice(i, i + 200);
    const rs = await q(
      `SELECT filing_uuid AS u, filing_year AS y, filing_type AS t, dt_posted AS d FROM lda_filings WHERE filing_uuid IN (${chunk.map(() => "?").join(", ")})`,
      chunk,
    );
    for (const r of rs) {
      const c = `${r.y} ${r.t}`;
      if (c !== combo) m.set(String(r.u), { combo: c, dt_posted: String(r.d) });
    }
  }
  return m;
}

// ---- phases -----------------------------------------------------------------------------------------------------
const doc: Record<string, unknown> = { phase, at: new Date().toISOString(), atMst: mst(Date.now()) };
const say = (s: string) => console.log(s);
const fileSafe = (combo: string) => combo.replace(" ", "-");

if (phase === "step0") {
  // claim 5
  const p5 = (await apiGet({ filing_year: "2026", filing_type: "Q4", page_size: "1" }, "claim 5: page_size=1")) as unknown as Page;
  doc.pageSizeOne = p5.results.length === 1 && typeof p5.count === "number";
  doc.claim5 = { count: p5.count, resultsReturned: p5.results.length, next: p5.next ? "present" : null };
  say(`claim 5: page_size=1 returned ${p5.results.length} result(s), count ${p5.count}`);
  // claim 6
  const c6 = (await q("SELECT COUNT(*) AS n, MIN(started_at) AS first, MAX(started_at) AS last FROM cron_runs WHERE route = ?", ["/api/cron/lda"]))[0]!;
  const firstRow = (await q("SELECT id, started_at, payload FROM cron_runs WHERE route = ? ORDER BY started_at LIMIT 1", ["/api/cron/lda"]))[0];
  const firstCombos = firstRow ? ((JSON.parse(String(firstRow.payload ?? "{}")) as { payload?: { combos?: string[] } }).payload?.combos ?? []) : [];
  const ticks = await loadTicks();
  doc.claim6 = {
    rows: Number(c6.n), first: c6.first, last: c6.last, firstRowCombos: firstCombos.slice(0, 3),
    rowsWithComboLines: ticks.filter((t) => t.finished.size > 0).length, deadlineHitRows: ticks.filter((t) => t.deadlineHit === true).length,
    rowsWithoutPayload: ticks.filter((t) => !t.payloadKnown).length,
  };
  say(`claim 6: ${JSON.stringify(doc.claim6)}`);
  doc.ldaIndexes = await q("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'lda_filings'");
  // claim 7
  const store = new Map((await q(
    "SELECT filing_year AS y, filing_type AS t, COUNT(*) AS n, MAX(dt_posted) AS mx FROM lda_filings GROUP BY filing_year, filing_type",
  )).map((r) => [`${r.y} ${r.t}`, { n: Number(r.n), mx: r.mx === null ? null : String(r.mx) }]));
  const thenPath = "docs/handoffs/840-artifacts/api-840-close.json";
  const then = existsSync(thenPath)
    ? new Map(((JSON.parse(readFileSync(thenPath, "utf8")) as { rows: { combo: string; api: number; store: number; newerThanStoreOnPage: number }[] }).rows).map((r) => [r.combo, r]))
    : new Map<string, { api: number; store: number; newerThanStoreOnPage: number }>();
  const rows7: Record<string, unknown>[] = [];
  for (const combo of COMBOS) {
    const { y, t } = split(combo);
    const body = (await apiGet({ filing_year: String(y), filing_type: t, ordering: "-dt_posted", page_size: "25" }, `claim 7: ${combo}`)) as unknown as Page;
    const s = store.get(combo) ?? { n: 0, mx: null };
    const sMax = s.mx ? epochOf(s.mx) : -Infinity;
    const dts = body.results.map((f) => String(f.dt_posted));
    const newer = dts.filter((d) => epochOf(d) > sMax).length;
    const th = then.get(combo);
    const exact = newer < dts.length || dts.length === 0;
    const rise = th ? body.count - th.api : null;
    const belowFrontierRise = th && exact && th.newerThanStoreOnPage < 25 ? body.count - th.api - (newer - th.newerThanStoreOnPage) : null;
    const row = {
      combo, api: body.count, store: s.n, short: body.count - s.n - (exact ? newer : 0), storeMax: s.mx, apiNewest: dts[0] ?? null,
      newerThanStoreOnPage: newer, exact, apiThen: th?.api ?? null, storeThen: th?.store ?? null, apiRise: rise, belowFrontierRise,
    };
    rows7.push(row);
    say(`claim 7: ${JSON.stringify(row)}`);
  }
  doc.claim7 = rows7;
  writeFileSync(step0Path, JSON.stringify(doc, null, 2));
}

if (phase === "s1") {
  const combo = opt("combo") ?? "";
  if (!COMBOS.includes(combo)) throw new Error(`--combo must be one of ${COMBOS.join(", ")}`);
  const until = opt("until");
  if (until !== undefined && !(/Z$/.test(until) && Number.isFinite(Date.parse(until)))) throw new Error("--until must be an ISO instant ending in Z");
  const { rows, unparsed, count } = await loadCombo(combo);
  const ticks = await loadTicks();
  const F = rows.length ? rows[rows.length - 1]!.ep : 0;
  const end = until ? Math.floor(Date.parse(until) / 1000) : F + 1;
  say(`${combo}: store ${count} rows (${unparsed.length} unparsed), frontier ${iso(F)}, windows end ${iso(end)}`);
  // month bounds, UTC, from the month after the first stored filing's month to the end
  const firstDay = new Date((rows[0]?.ep ?? end) * 1000);
  const bounds: number[] = [A0];
  for (let k = 1; ; k++) {
    const mStart = Date.UTC(firstDay.getUTCFullYear(), firstDay.getUTCMonth() + k, 1) / 1000;
    if (mStart >= end) break;
    bounds.push(mStart);
  }
  bounds.push(end);
  type Win = { a: number; b: number; api: number; store: number; depth: number; aAt: string; bAt: string; outcome: string; listed?: number; pages?: number; reusedPage1?: boolean };
  const windows: Win[] = [];
  const listedWindows: { a: number; b: number }[] = [];
  const unresolved: { a: string; b: string; api: number | null; store: number; why: string }[] = [];
  let capHit: string | null = null;
  let failure: string | null = null;
  // every stored uuid of the combo, the unparsed rows included, so none of them reads as missing
  const comboSet = new Map<string, Row>([...rows, ...unparsed].map((r) => [r.u, r]));
  const missingApi: ApiRow[] = [];
  const allListed = new Map<string, ApiRow>();
  const storeOnlyRaw: { uuid: string; dt_posted: string; ingestedAt: string; window: string }[] = [];
  const dtMismatch: { uuid: string; apiDt: string; storeDt: string }[] = [];
  let listedVsCount = 0;
  async function visit(a: number, b: number, depth: number, ca: Counted, cb: Counted): Promise<void> {
    const api = ca.count - cb.count;
    const st = storeIn(rows, a, b);
    const w: Win = { a, b, api, store: st, depth, aAt: ca.at, bAt: cb.at, outcome: "" };
    windows.push(w);
    if (capHit || failure) {
      w.outcome = "unread (stopped)";
      if (api !== st) unresolved.push({ a: iso(a), b: iso(b), api, store: st, why: capHit ?? failure ?? "" });
      return;
    }
    if (api === st) {
      w.outcome = "equal";
      return;
    }
    try {
      if (api <= 25 || b - a <= 1) {
        const { rows: listed, pages, reusedPage1 } = await listWindow(combo, a, b);
        Object.assign(w, { outcome: "listed", listed: listed.length, pages, reusedPage1 });
        if (listed.length !== api) listedVsCount++;
        listedWindows.push({ a, b });
        const apiSet = new Set(listed.map((x) => x.uuid));
        for (const x of listed) {
          allListed.set(x.uuid, x);
          const s = comboSet.get(x.uuid);
          if (!s) missingApi.push(x);
          else if (s.ep !== x.ep) dtMismatch.push({ uuid: x.uuid, apiDt: x.dt, storeDt: s.d });
        }
        for (const s of rows.slice(lowerBound(rows, a), lowerBound(rows, b))) {
          if (!apiSet.has(s.u)) storeOnlyRaw.push({ uuid: s.u, dt_posted: s.d, ingestedAt: s.i, window: `[${iso(a)}, ${iso(b)})` });
        }
        return;
      }
      // halve at the store's median instant in the window; the time midpoint when that doesn't split it
      const lo = lowerBound(rows, a);
      let m = st >= 2 ? rows[lo + (st >> 1)]!.ep : Math.floor((a + b) / 2);
      if (m <= a || m >= b) m = Math.floor((a + b) / 2);
      const cm = await countAfter(combo, m, `count ${combo} after ${iso(m)} (split, depth ${depth + 1})`);
      w.outcome = `split at ${iso(m)}`;
      await visit(a, m, depth + 1, ca, cm);
      await visit(m, b, depth + 1, cm, cb);
    } catch (e) {
      if (e instanceof CapError) capHit = e.message;
      else failure = e instanceof Error ? e.message : String(e);
      if (!w.outcome) w.outcome = "unread (stopped)";
      unresolved.push({ a: iso(a), b: iso(b), api, store: st, why: capHit ?? failure ?? "" });
    }
  }
  const counts: Counted[] = [];
  try {
    for (const x of bounds) counts.push(await countAfter(combo, x, `count ${combo} after ${iso(x)} (month bound)`));
  } catch (e) {
    if (e instanceof CapError) capHit = e.message;
    else failure = e instanceof Error ? e.message : String(e);
  }
  const boundsRead = counts.length === bounds.length;
  if (boundsRead) {
    for (let k = 0; k + 1 < bounds.length; k++) await visit(bounds[k]!, bounds[k + 1]!, 0, counts[k]!, counts[k + 1]!);
  } else {
    for (let k = 0; k + 1 < bounds.length; k++) unresolved.push({ a: iso(bounds[k]!), b: iso(bounds[k + 1]!), api: null, store: storeIn(rows, bounds[k]!, bounds[k + 1]!), why: `the month bounds weren't all read: ${capHit ?? failure}` });
  }
  // the close: the span's two ends re-read, to show nothing moved under the run
  let recheck: { totalThen: number; totalNow: number; afterEndThen: number; afterEndNow: number; moved: boolean } | null = null;
  if (boundsRead && !capHit && !failure) {
    try {
      const t1 = await countAfter(combo, A0, `recheck ${combo} total`, true);
      const e1 = await countAfter(combo, end, `recheck ${combo} after ${iso(end)}`, true);
      recheck = { totalThen: counts[0]!.count, totalNow: t1.count, afterEndThen: counts[counts.length - 1]!.count, afterEndNow: e1.count, moved: t1.count !== counts[0]!.count || e1.count !== counts[counts.length - 1]!.count };
    } catch (e) {
      if (e instanceof CapError) capHit = e.message;
      else failure = e instanceof Error ? e.message : String(e);
    }
  }
  // a stored uuid the API lists at another second is a dt mismatch, not store-only
  const storeOnly = storeOnlyRaw.filter((s) => !allListed.has(s.uuid));
  const storeOnlyAsMismatch = storeOnlyRaw.length - storeOnly.length;
  const elsewhere = await storedElsewhere(missingApi.map((x) => x.uuid), combo);
  const missing = missingApi.map((x) => classify(combo, rows, ticks, x, elsewhere));
  const klass: Record<Klass, number> = { S: 0, "S?": 0, L: 0, R: 0, pending: 0 };
  for (const m of missing) klass[m.klass]++;
  const apiTotal = boundsRead ? counts[0]!.count : null;
  const apiAfterEnd = boundsRead ? counts[counts.length - 1]!.count : null;
  const shortfallInSpan = apiTotal !== null && apiAfterEnd !== null ? apiTotal - apiAfterEnd - storeIn(rows, A0, end) : null;
  // the reconcile: the span's shortfall against what the listed windows found (R and pending count as missing here,
  // since the API lists them in this combo and the store doesn't hold them in it)
  const residual = shortfallInSpan === null ? null : shortfallInSpan - (missing.length - storeOnly.length);
  Object.assign(doc, {
    combo, until: until ?? null, storeCount: count, unparsed: unparsed.length, frontier: rows.length ? rows[rows.length - 1]!.d : null,
    end: iso(end), apiTotal, apiAfterEnd, shortfallInSpan, residual, recheck,
    getsThisRun: runGets, getsTotal: made, capHit, failure, listedVsCount, storeOnlyAsMismatch,
    bounds: bounds.map((x, k) => ({ at: iso(x), countAfter: counts[k]?.count ?? null, readAt: counts[k]?.at ?? null })),
    windows: windows.map((w) => ({ ...w, a: iso(w.a), b: iso(w.b) })),
    listedWindows: listedWindows.map((w) => ({ a: iso(w.a), b: iso(w.b) })),
    missing, storeOnly, dtMismatch, unresolved, klass,
  });
  say(`${combo}: api ${apiTotal} (after the end ${apiAfterEnd}), shortfall in span ${shortfallInSpan}; ` +
    `missing found ${missing.length} ${JSON.stringify(klass)}, store-only ${storeOnly.length}, dt mismatches ${dtMismatch.length}, ` +
    `residual ${residual}, unresolved windows ${unresolved.length}; recheck ${JSON.stringify(recheck)}; ` +
    `GETs this run ${runGets}, probe total ${made}${capHit ? `; CAP: ${capHit}` : ""}${failure ? `; FAILED: ${failure}` : ""}`);
  writeFileSync(path.join(OUT, `s1-${fileSafe(combo)}.json`), JSON.stringify(doc, null, 2));
  if (failure) process.exitCode = 1;
}

if (phase === "detail") {
  const uuid = opt("uuid") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(uuid)) throw new Error("--uuid must be a filing uuid");
  const body = await apiGet({}, `detail ${uuid}`, `${uuid}/`);
  const dated: Record<string, unknown> = {};
  const walk = (o: unknown, p: string) => {
    if (o && typeof o === "object" && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) walk(v, p ? `${p}.${k}` : k);
    else if (Array.isArray(o)) o.forEach((v, i) => walk(v, `${p}[${i}]`));
    else if (typeof o === "string" && /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?/.test(o)) dated[p] = o;
  };
  walk(body, "");
  Object.assign(doc, { uuid, fields: Object.keys(body), dated });
  say(`fields: ${Object.keys(body).join(", ")}`);
  for (const [k, v] of Object.entries(dated)) say(`  ${k} = ${String(v)}`);
  writeFileSync(path.join(OUT, `detail-${uuid}.json`), JSON.stringify(doc, null, 2));
}

if (phase === "s2") {
  const ticks = await loadTicks();
  const latest = ticks[ticks.length - 1] ?? null;
  const LIVE = ["2026 Q3", "2026 Q4", "2026 1A", "2026 2A", "2026 3A"];
  const out: Record<string, unknown>[] = [];
  for (const combo of LIVE) {
    const finished3A = !!latest && latest.payloadKnown && latest.finished.has("2026 3A");
    if (combo === "2026 3A" && !finished3A) {
      out.push({ combo, read: false, why: `the latest tick (${latest ? mst(latest.start) : "none"}) didn't finish 2026 3A` });
      say(`${combo}: not read; the latest tick didn't finish it`);
      continue;
    }
    const { rows, unparsed, count } = await loadCombo(combo);
    const F = rows[rows.length - 1]!.ep;
    const a = F - 72 * 3600;
    const b = F + 1;
    const ca = await countAfter(combo, a, `s2 ${combo} after ${iso(a)}`);
    const cb = await countAfter(combo, b, `s2 ${combo} after ${iso(b)}`);
    const api = ca.count - cb.count;
    const st = storeIn(rows, a, b);
    const { rows: listed, pages, reusedPage1 } = await listWindow(combo, a, b);
    const comboSet = new Map<string, Row>([...rows, ...unparsed].map((r) => [r.u, r]));
    const apiSet = new Set(listed.map((x) => x.uuid));
    const missingApi = listed.filter((x) => !comboSet.has(x.uuid));
    const elsewhere = await storedElsewhere(missingApi.map((x) => x.uuid), combo);
    const missing = missingApi.map((x) => classify(combo, rows, ticks, x, elsewhere));
    const storeOnly = rows.slice(lowerBound(rows, a), lowerBound(rows, b)).filter((s) => !apiSet.has(s.u)).map((s) => ({ uuid: s.u, dt_posted: s.d }));
    const whole = combo === "2026 3A" ? { api: (await countAfter(combo, A0, `s2 ${combo} total`)).count, store: count } : null;
    const row = {
      combo, read: true, storeCount: count, frontier: rows[rows.length - 1]!.d, a: iso(a), b: iso(b), readAt: { a: ca.at, b: cb.at },
      api, store: st, countAfterA: ca.count, countAfterB: cb.count, listed: listed.length, pages, reusedPage1, missing, storeOnly, whole,
    };
    out.push(row);
    say(`${combo}: [${iso(a)}, ${iso(b)}) api ${api} store ${st} listed ${listed.length} missing ${missing.length} store-only ${storeOnly.length}${whole ? ` whole ${JSON.stringify(whole)}` : ""}`);
  }
  Object.assign(doc, { latestTick: tickView(latest), windows: out, getsThisRun: runGets, getsTotal: made });
  writeFileSync(path.join(OUT, "s2-841.json"), JSON.stringify(doc, null, 2));
}

if (phase === "json") {
  const files = readdirSync(OUT).filter((f) => /^s1-\d{4}-\w+\.json$/.test(f)).sort();
  const combos = files.map((f) => JSON.parse(readFileSync(path.join(OUT, f), "utf8")) as Record<string, unknown>);
  const s2 = existsSync(path.join(OUT, "s2-841.json")) ? (JSON.parse(readFileSync(path.join(OUT, "s2-841.json"), "utf8")) as Record<string, unknown>) : null;
  const allMissing = combos.flatMap((c) => c.missing as MissingRow[]);
  const lags = (rs: MissingRow[]) => {
    const v = rs.filter((m) => m.klass === "L" && m.walkedPast).map((m) => m.walkedPast!.lagSec).sort((p, r) => p - r);
    if (!v.length) return null;
    const med = v.length % 2 ? v[(v.length - 1) / 2]! : (v[v.length / 2 - 1]! + v[v.length / 2]!) / 2;
    return { n: v.length, minSec: v[0]!, medianSec: med, maxSec: v[v.length - 1]!, underOneDay: v.filter((x) => x < 86_400).length, overOneDay: v.filter((x) => x >= 86_400).length };
  };
  const probe = {
    probe: "HO 841, docs/probes/841-lda-gaps.md",
    generatedAt: new Date().toISOString(),
    getsTotal: made,
    classes: "S split (a stored filing at its second was the last one a deadline-cut /api/cron/lda run stored in the combo); S? a stored filing at its second, cut not shown by the record; L no stored filing at its second, walked past (late arrival); R stored under another combo; pending not yet walked past",
    combos: combos.map((c) => ({
      combo: c.combo, until: c.until, storeCount: c.storeCount, apiTotal: c.apiTotal, shortfallInSpan: c.shortfallInSpan,
      missingFound: (c.missing as unknown[]).length, storeOnlyFound: (c.storeOnly as unknown[]).length, klass: c.klass,
      residual: c.residual, recheck: c.recheck, unresolvedWindows: (c.unresolved as unknown[]).length, capHit: c.capHit,
      failure: c.failure, getsThisRun: c.getsThisRun, lLags: lags(c.missing as MissingRow[]), readAtMst: c.atMst,
    })),
    // every count read and every window, so the halving can be checked
    boundsColumns: ["combo", "at", "countAfter", "readAt"],
    bounds: combos.flatMap((c) => (c.bounds as { at: string; countAfter: number | null; readAt: string | null }[]).map((x) => [c.combo, x.at, x.countAfter, x.readAt])),
    windowsColumns: ["combo", "a", "b", "api", "store", "depth", "outcome"],
    windows: combos.flatMap((c) => (c.windows as { a: string; b: string; api: number; store: number; depth: number; outcome: string }[]).map((w) => [c.combo, w.a, w.b, w.api, w.store, w.depth, w.outcome])),
    lLagsAll: lags(allMissing),
    missing: allMissing,
    storeOnly: combos.flatMap((c) => (c.storeOnly as Record<string, unknown>[]).map((s) => ({ combo: c.combo, ...s }))),
    dtMismatch: combos.flatMap((c) => (c.dtMismatch as Record<string, unknown>[]).map((s) => ({ combo: c.combo, ...s }))),
    liveEdge: s2 ? s2.windows : null,
  };
  mkdirSync("docs/probes", { recursive: true });
  // one row per line: each top-level array's elements on their own lines, everything else compact
  const body = Object.entries(probe).map(([k, v]) =>
    Array.isArray(v)
      ? `  ${JSON.stringify(k)}: [\n${v.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]`
      : `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`,
  );
  writeFileSync("docs/probes/841-lda-gaps.json", `{\n${body.join(",\n")}\n}\n`);
  JSON.parse(readFileSync("docs/probes/841-lda-gaps.json", "utf8")); // it must still parse
  say(`docs/probes/841-lda-gaps.json: ${probe.missing.length} missing, ${probe.storeOnly.length} store-only, ${probe.combos.length} combos; L lags ${JSON.stringify(probe.lLagsAll)}`);
}

const mine = guardLines().filter((l) => Date.parse(l.t) >= startedAt);
const refused = mine.filter((l) => l.kind === "refused").length;
console.log(`guard: ${mine.filter((l) => l.kind === "store").length} store requests, ${refused} refused; lda.gov GETs this run ${runGets}, probe total ${made} of ${MAX_GETS}`);
