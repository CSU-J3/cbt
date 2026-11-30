// HO 842 — the lobbying sync's gap lister (lib/lda-sync.ts, ldaGapLister and its
// helpers), run on in-memory stubs of lda.gov and the store. No network, no store
// and no secret, so it rides CI's secretless path with the other static checks.
// The six cases (docs/handoffs/842-lda-gap-lister.md, § 1.C):
//   1. the daily window is [tick start − 5 d, F + 1 s), so a filing listed 13 h
//      after the walk passed it is read and inserted; with F before the window's
//      start it's empty, at 0 GETs;
//   2. a short window is halved at the store's median instant, at the time
//      midpoint when the median doesn't split it, and listed only once its API
//      count is 25 or fewer (so no page past the first is asked for);
//   3. a single second holding 30, under a stub whose order among a second's
//      filings shifts with every request: the union reaches 30 within three
//      re-requests, where the walk's offset paging keeps 29;
//   4. the weekly due rule: due on a missing key or one older than 7 days,
//      missing keys first and then the oldest; a pass cut by the GET cap writes
//      no key and reports its unfinished part unresolved, and the next run,
//      uncut, writes it;
//   5. the reserve: the walk's deadline is the tick's less 60,000 ms, and a run
//      with no deadline (backfill) is unchanged;
//   6. no delete and no frontier move: a store-only uuid is reported and still
//      stored, the store only grows by what was inserted, every GET asks for an
//      instant at or before F + 1 s, and a filing past F isn't written; and a window
//      whose count drifted low (a split's lower half, a filing listed past it
//      between its two count reads, so page 1 ends inside it) is read to its
//      end on page 2 and reports no store-only.
//
// THE CONTROLS (842 § 1.C: each case with the base code, or its absence, as the
// failing control). The base is 1869c25, HO 841's head: its only read below the
// frontier is the walk's own request, from the frontier less a minute
// (ldaPostedAfter, unchanged by HO 842), with ldaAlreadyStored dropping anything
// before it; it has no lister, so for cases 2, 3, 4 and 6 the control is a run with
// no lister at all (case 3's is the walk's paging itself: two offset pages, read
// once); case 5's is the walk's deadline as the tick's own. A case passes only if
// it holds here AND fails on the base. Where a sub-assertion is vacuous on the
// base (no lister makes no GETs, writes no key, moves nothing), it gets its own
// planted control on the same instrument, which must read false; and every
// instrument that reads a zero is shown reading non-zero once.
//
//   npm run check:lda-gaps
import {
  type LdaFiling,
  type LdaGapCombo,
  type LdaGapEnv,
  type LdaGapPage,
  type LdaGapPlan,
  LdaGapStop,
  LDA_GAP_LOOKBACK_MS,
  ldaAlreadyStored,
  ldaGapComboName,
  ldaGapDailyWindow,
  ldaGapKey,
  ldaGapLister,
  ldaGapWholeDue,
  ldaPostedAfter,
  ldaWalkDeadline,
} from "../lib/lda-sync";

// appearAfter: listed only once the stub has answered that many GETs (a filing posted while the lister reads)
type Row = { uuid: string; dt: string; appearAfter?: number };
const DAY = 86_400_000;
const T0 = Date.parse("2026-11-30T08:00:45Z"); // a tick's start, the cron's minute
const sec = (dt: string) => Math.floor(Date.parse(dt) / 1000);
// dt_posted as lda.gov writes it in November: Eastern standard time, its offset attached
const et = (ms: number) => `${new Date(ms - 5 * 3_600_000).toISOString().slice(0, 19)}-05:00`;
const edt = (ms: number) => `${new Date(ms - 4 * 3_600_000).toISOString().slice(0, 19)}-04:00`;
let uid = 0;
const mk = (dt: string): Row => ({ uuid: `00000000-0000-4000-8000-${String(++uid).padStart(12, "0")}`, dt });
const byInstant = (p: Row, q: Row) => Date.parse(p.dt) - Date.parse(q.dt);
const maxStr = (rows: Row[]) => rows.reduce<string | null>((m, r) => (m === null || r.dt > m ? r.dt : m), null);

// ── The stubs ───────────────────────────────────────────────────────────────
class Stub implements LdaGapEnv {
  api = new Map<string, Row[]>();
  store = new Map<string, Row[]>();
  keys = new Map<string, string>();
  log: { combo: string; sec: number; page: number }[] = [];
  shiftTies = false;
  cap = Number.POSITIVE_INFINITY;
  constructor(readonly c: LdaGapCombo) {}
  private rowsAfter(name: string, s: number): Row[] {
    const rows = (this.api.get(name) ?? []).filter((r) => Date.parse(r.dt) >= s * 1000 && (r.appearAfter ?? 0) <= this.log.length).sort(byInstant);
    if (!this.shiftTies) return rows;
    // the order among filings sharing a second rotates by one with every request (lda.gov's ties, HO 841)
    const out: Row[] = [];
    for (let i = 0; i < rows.length; ) {
      let j = i;
      while (j < rows.length && sec(rows[j]!.dt) === sec(rows[i]!.dt)) j++;
      const g = rows.slice(i, j);
      const k = this.log.length % g.length;
      out.push(...g.slice(k), ...g.slice(0, k));
      i = j;
    }
    return out;
  }
  async get(c: LdaGapCombo, s: number, page: number): Promise<LdaGapPage> {
    if (this.log.length >= this.cap) throw new LdaGapStop("GET cap");
    const name = ldaGapComboName(c);
    const rows = this.rowsAfter(name, s);
    this.log.push({ combo: name, sec: s, page });
    return { count: rows.length, results: rows.slice((page - 1) * 25, page * 25).map((r) => filing(c, r)) };
  }
  gets() {
    return this.log.length;
  }
  private inWin(c: LdaGapCombo, a: number, b: number) {
    return (this.store.get(ldaGapComboName(c)) ?? []).filter((r) => sec(r.dt) >= a && sec(r.dt) < b);
  }
  async storeCount(c: LdaGapCombo, a: number, b: number) {
    return this.inWin(c, a, b).length;
  }
  async storeNth(c: LdaGapCombo, a: number, b: number, k: number) {
    const v = this.inWin(c, a, b).map((r) => sec(r.dt)).sort((p, q) => p - q)[k];
    return v ?? null;
  }
  async storeRows(c: LdaGapCombo, a: number, b: number) {
    return this.inWin(c, a, b).map((r) => ({ uuid: r.uuid, dt: r.dt }));
  }
  async storedAnywhere(uuids: string[]) {
    const m = new Map<string, { combo: string; dt: string }>();
    for (const [combo, rows] of this.store) for (const r of rows) if (uuids.includes(r.uuid)) m.set(r.uuid, { combo, dt: r.dt });
    return m;
  }
  async frontier(c: LdaGapCombo) {
    const rows = this.store.get(ldaGapComboName(c)) ?? [];
    if (!rows.length) return null;
    return { maxDt: maxStr(rows)!, minDt: rows.reduce((m, r) => (r.dt < m ? r.dt : m), rows[0]!.dt) };
  }
  async insert(c: LdaGapCombo, filings: LdaFiling[]) {
    const name = ldaGapComboName(c);
    this.store.set(name, [...(this.store.get(name) ?? []), ...filings.map((f) => ({ uuid: f.filing_uuid, dt: f.dt_posted }))]);
  }
  async stamps() {
    return new Map(this.keys);
  }
  async stamp(c: LdaGapCombo, at: string) {
    this.keys.set(ldaGapKey(c), at);
  }
}
const filing = (c: LdaGapCombo, r: Row): LdaFiling => ({
  filing_uuid: r.uuid, filing_type: c.type, filing_year: c.year, filing_period: null, dt_posted: r.dt,
  income: null, expenses: null, registrant: null, client: null, lobbying_activities: [],
});
const plan = (c: LdaGapCombo, over: Partial<LdaGapPlan> = {}): LdaGapPlan => ({ tickStartMs: T0, combos: [c], daily: [c], whole: "due", dry: false, ...over });
// The base has no lister: a run of it reads nothing and writes nothing.
const noLister = async (_env: LdaGapEnv, _p: LdaGapPlan) => ({ daily: [], whole: [], wholeDue: [] as string[] });
type Lister = typeof ldaGapLister | typeof noLister;
const storedUuids = (s: Stub) => new Set([...s.store.values()].flat().map((r) => r.uuid));
// a whole pass isn't due for a combo stamped a minute before the tick
const fresh = (s: Stub) => s.keys.set(ldaGapKey(s.c), new Date(T0 - 60_000).toISOString());

// ── The report ──────────────────────────────────────────────────────────────
type Result = { name: string; here: boolean; base: boolean; notes: string[]; controls: { what: string; fired: boolean }[] };
const results: Result[] = [];

// ── 1. The daily window ─────────────────────────────────────────────────────
{
  const c = { year: 2026, type: "Q3" };
  const F = et(T0 - 2 * DAY);
  const late = mk(et(T0 - 2 * DAY - 13 * 3_600_000)); // dt_posted 13 h before F, listed only after the walk passed it
  const build = () => {
    const s = new Stub(c);
    const rows = [mk(et(T0 - 4 * DAY)), mk(et(T0 - 3 * DAY)), late, { uuid: "f-frontier", dt: F }];
    s.api.set(ldaGapComboName(c), rows);
    s.store.set(ldaGapComboName(c), rows.filter((r) => r !== late));
    fresh(s);
    return s;
  };
  const want = { a: Math.floor((T0 - 5 * DAY) / 1000), b: sec(F) + 1 };
  const run = async (lister: Lister, windowOf: (fr: string) => { a: number; b: number } | null) => {
    const w = windowOf(F);
    const inWindow = !!w && sec(late.dt) >= w.a && sec(late.dt) < w.b;
    const s = build();
    await lister(s, plan(c));
    const inserted = storedUuids(s).has(late.uuid);
    // the empty window: F before the window's start
    const e = new Stub(c);
    const old = [mk(et(T0 - 9 * DAY)), mk(et(T0 - 6 * DAY))];
    e.api.set(ldaGapComboName(c), old);
    e.store.set(ldaGapComboName(c), [...old]);
    fresh(e);
    const er = await lister(e, plan(c));
    const emptyAtZero = (er.daily.length === 0 || er.daily[0]!.skipped === "the frontier is before the window") && e.gets() === 0;
    return { exact: JSON.stringify(w) === JSON.stringify(want), inWindow, inserted, emptyAtZero, gets: s.gets(), w };
  };
  const here = await run(ldaGapLister, (fr) => ldaGapDailyWindow(T0, sec(fr)));
  // the base: its only read below F is the walk's request, [F − 1 min, ∞), and ldaAlreadyStored drops what's before F
  const base = await run(noLister, (fr) => ({ a: sec(ldaPostedAfter(fr)!), b: Number.MAX_SAFE_INTEGER }));
  const baseDrops = ldaAlreadyStored(Date.parse(late.dt), Date.parse(F), late.uuid, new Set(["f-frontier"]));
  results.push({
    name: "1. the daily window",
    here: here.exact && here.inWindow && here.inserted && here.emptyAtZero,
    base: base.exact && base.inWindow && base.inserted && base.emptyAtZero,
    notes: [
      `window ${JSON.stringify(here.w)} (want ${JSON.stringify(want)}, ${LDA_GAP_LOOKBACK_MS / DAY} days); the 13-h-late filing inside: ${here.inWindow}, inserted: ${here.inserted} (${here.gets} GETs); F before the start: skipped at 0 GETs: ${here.emptyAtZero}`,
      `base: window ${JSON.stringify(base.w)}; the late filing inside: ${base.inWindow}; inserted: ${base.inserted}; ldaAlreadyStored calls it stored: ${baseDrops}`,
    ],
    // the zero-GET reading, shown non-zero: the same run with F inside the window spends GETs
    controls: [{ what: "the GET counter reads non-zero on a window that's read", fired: here.gets > 0 }],
  });
}

// ── 2. Halving ──────────────────────────────────────────────────────────────
{
  const c = { year: 2026, type: "Q2" };
  const a = Math.floor((T0 - 5 * DAY) / 1000);
  const build = () => {
    const s = new Stub(c);
    // 60 filings in the window's first hour, 20 over the next four days: the store's median sits in the hour, the
    // time midpoint two days later
    const rows: Row[] = [];
    for (let i = 0; i < 60; i++) rows.push(mk(et((a + 600 + i * 50) * 1000)));
    for (let i = 0; i < 20; i++) rows.push(mk(et((a + 7_200 + i * 17_000) * 1000)));
    const missing = new Set([5, 17, 33, 48, 59, 61, 65, 69, 73, 77].map((i) => rows[i]!.uuid));
    s.api.set(ldaGapComboName(c), rows);
    s.store.set(ldaGapComboName(c), rows.filter((r) => !missing.has(r.uuid)));
    fresh(s);
    return { s, rows, missing };
  };
  // the midpoint case: a window whose two stored filings share its first second, so the median doesn't split it
  const buildMid = () => {
    const s = new Stub({ year: 2026, type: "1A" });
    const cc = s.c;
    const rows: Row[] = [mk(et(a * 1000)), mk(et(a * 1000))];
    for (let i = 0; i < 38; i++) rows.push(mk(et(a * 1000 + 3_600_000 + (i + 1) * 7_000_000)));
    s.api.set(ldaGapComboName(cc), rows);
    s.store.set(ldaGapComboName(cc), [rows[0]!, rows[1]!, rows[rows.length - 1]!]);
    fresh(s);
    return s;
  };
  const run = async (lister: Lister) => {
    const { s, rows, missing } = build();
    const stored = s.store.get(ldaGapComboName(c))!;
    const F = maxStr(stored)!;
    const w = { a, b: sec(F) + 1 };
    const inWin = stored.map((r) => sec(r.dt)).filter((x) => x >= w.a && x < w.b).sort((p, q) => p - q);
    const median = inWin[inWin.length >> 1]!;
    const midpoint = Math.floor((w.a + w.b) / 2);
    await lister(s, plan(c));
    const firstSplit = s.log[2]?.sec ?? null; // after count(after a) and count(after F + 1 s)
    const pastPage1 = s.log.filter((g) => g.page > 1).length;
    const all = [...missing].every((u) => storedUuids(s).has(u)) && s.store.get(ldaGapComboName(c))!.length === rows.length;
    const m = buildMid();
    const mStored = m.store.get(ldaGapComboName(m.c))!;
    const mw = { a, b: sec(maxStr(mStored)!) + 1 };
    await lister(m, plan(m.c));
    const midSplit = m.log[2]?.sec ?? null;
    const midAll = m.store.get(ldaGapComboName(m.c))!.length === 40;
    return { firstSplit, median, midpoint, pastPage1, all, midSplit, midWant: Math.floor((mw.a + mw.b) / 2), midAll, gets: s.gets() };
  };
  const here = await run(ldaGapLister);
  const base = await run(noLister);
  const ok = (x: typeof here) => x.firstSplit === x.median && x.pastPage1 === 0 && x.all && x.midSplit === x.midWant && x.midAll;
  results.push({
    name: "2. halving",
    here: ok(here),
    base: ok(base),
    notes: [
      `first split at ${here.firstSplit} (the store's median ${here.median}; the time midpoint ${here.midpoint}); pages past the first: ${here.pastPage1}; all 10 missing filled: ${here.all} (${here.gets} GETs)`,
      `median at the window's start: split at ${here.midSplit} (the midpoint ${here.midWant}); all 40 filled: ${here.midAll}`,
      `base: first split ${base.firstSplit}, filled ${base.all}`,
    ],
    controls: [
      // the first assertion can tell the median from the midpoint only if they differ in the fixture
      { what: "the fixture's median and time midpoint differ, so a midpoint split would fail the first assertion", fired: here.median !== here.midpoint },
    ],
  });
}

// ── 3. A single second holding 30 ───────────────────────────────────────────
{
  const c = { year: 2026, type: "Q3" };
  const s0 = Math.floor((T0 - 2 * DAY) / 1000);
  const build = () => {
    const s = new Stub(c);
    s.shiftTies = true;
    const before = mk(et((s0 - 3_600) * 1000));
    const tied = Array.from({ length: 30 }, () => mk(et(s0 * 1000)));
    const after = mk(et((s0 + 3_600) * 1000));
    s.api.set(ldaGapComboName(c), [before, ...tied, after]);
    s.store.set(ldaGapComboName(c), [before, after]);
    fresh(s);
    return { s, tied };
  };
  const here = await (async () => {
    const { s, tied } = build();
    const r = await ldaGapLister(s, plan(c));
    const atS = s.log.filter((g) => g.sec === s0);
    // the first listing is the counted page 1 and page 2; each re-request reads both pages again
    const rerequests = Math.max(0, (atS.length - 2) / 2);
    return { stored: tied.filter((t) => storedUuids(s).has(t.uuid)).length, rerequests, unresolved: r.daily[0]?.unresolved.length ?? -1, pastPage1: s.log.filter((g) => g.page > 1).length };
  })();
  // the base: the walk's offset paging over the same second, page 1 and then page 2, read once
  const base = await (async () => {
    const { s } = build();
    const seen = new Set<string>();
    for (const p of [1, 2]) for (const f of (await s.get(c, s0, p)).results) if (sec(f.dt_posted) === s0) seen.add(f.filing_uuid);
    return { stored: seen.size };
  })();
  results.push({
    name: "3. a single second holding 30",
    here: here.stored === 30 && here.rerequests <= 3 && here.unresolved === 0,
    base: base.stored === 30,
    notes: [
      `the union reached ${here.stored} of 30 after ${here.rerequests} re-request(s), unresolved ${here.unresolved}`,
      `base (the walk's two offset pages): ${base.stored} of 30`,
    ],
    controls: [{ what: "the page-past-the-first counter (case 2's zero) reads non-zero where a second spans pages", fired: here.pastPage1 > 0 }],
  });
}

// ── 4. The weekly due rule ──────────────────────────────────────────────────
{
  const k = (t: string) => ldaGapKey({ year: 2026, type: t });
  const keys = ["Q1", "Q2", "Q3", "Q4", "1A"].map(k);
  const stamps = new Map([
    [k("Q1"), new Date(T0 - 8 * DAY).toISOString()],
    [k("Q3"), new Date(T0 - 6 * DAY).toISOString()],
    [k("1A"), new Date(T0 - 10 * DAY).toISOString()],
  ]);
  const wantOrder = [k("Q2"), k("Q4"), k("1A"), k("Q1")]; // missing first in order, then the oldest; Q3 not due
  const c = { year: 2026, type: "Q4" };
  const build = () => {
    const s = new Stub(c);
    const rows: Row[] = [];
    for (let m = 0; m < 3; m++) for (let i = 0; i < 12; i++) rows.push(mk(edt(Date.UTC(2026, 7 + m, 3 + i, 15))));
    s.api.set(ldaGapComboName(c), rows);
    s.store.set(ldaGapComboName(c), rows.filter((_, i) => i % 7 !== 3)); // five short, across the three months
    return s;
  };
  const run = async (lister: Lister, due: (ks: string[], st: Map<string, string>, now: number) => string[]) => {
    const order = due(keys, stamps, T0);
    const s = build();
    s.cap = 2; // the pass needs four count GETs, one a bound
    const cut = await lister(s, plan(c, { daily: [] }));
    const cutKey = s.keys.has(ldaGapKey(c));
    s.cap = Number.POSITIVE_INFINITY;
    s.log = [];
    const next = await lister(s, plan(c, { daily: [] }));
    const nextKey = s.keys.has(ldaGapKey(c));
    const cutUnfinished = (cut.whole[0]?.unresolved ?? []).some((u) => u.why.startsWith("unfinished: "));
    return { order, cutKey, cutCut: cut.whole[0]?.cut ?? null, cutUnfinished, nextKey, nextWritten: next.whole[0]?.keyWritten ?? null };
  };
  const here = await run(ldaGapLister, ldaGapWholeDue);
  const base = await run(noLister, () => []);
  const ok = (x: typeof here) => JSON.stringify(x.order) === JSON.stringify(wantOrder) && !x.cutKey && x.cutUnfinished && x.nextKey;
  results.push({
    name: "4. the weekly due rule",
    here: ok(here),
    base: ok(base),
    notes: [
      `due order ${JSON.stringify(here.order.map((x) => x.slice(x.indexOf(":") + 1)))} (want ${JSON.stringify(wantOrder.map((x) => x.slice(x.indexOf(":") + 1)))}); cut by the cap (${here.cutCut}): key written ${here.cutKey}, its unfinished part reported unresolved ${here.cutUnfinished}; the next run: key written ${here.nextKey}`,
      `base: due ${JSON.stringify(base.order)}, key ${base.nextKey}`,
    ],
    // "no key after the cut" is vacuous on the base, so the instrument is shown reading a key that's there
    controls: [{ what: "the key reader reads a written key (the uncut run)", fired: here.nextKey === true && here.nextWritten === true }],
  });
}

// ── 5. The reserve ──────────────────────────────────────────────────────────
{
  const D = Date.parse("2026-11-30T08:05:25Z");
  const ok = (f: (d: number | undefined) => number | undefined) => f(D) === D - 60_000 && f(undefined) === undefined;
  // the base: the walk stopped at the tick's own deadline (lib/lda-sync.ts:599 at 1869c25, `deadlineMs`)
  const base = (d: number | undefined) => d;
  results.push({
    name: "5. the reserve",
    here: ok(ldaWalkDeadline),
    base: ok(base),
    notes: [`walk deadline ${ldaWalkDeadline(D)! - D} ms from the tick's; no deadline gives ${String(ldaWalkDeadline(undefined))}; base ${base(D)! - D} ms`],
    controls: [],
  });
}

// ── 6. No delete and no frontier move ───────────────────────────────────────
{
  const c = { year: 2026, type: "Q3" };
  const F = et(Date.parse("2026-11-29T17:00:00Z"));
  const build = () => {
    const s = new Stub(c);
    const oct: Row[] = Array.from({ length: 20 }, (_, i) => mk(edt(Date.UTC(2026, 9, 2 + i, 15))));
    const nov: Row[] = Array.from({ length: 19 }, (_, i) => mk(et(Date.UTC(2026, 10, 2 + i, 15))));
    const frontier = mk(F);
    const missing = mk(et(Date.parse("2026-11-27T15:00:00Z"))); // inside the daily window
    const storeOnly = mk(edt(Date.UTC(2026, 9, 15, 14))); // October, outside it: lda.gov no longer lists it
    const past = mk(et(Date.parse("2026-11-29T20:00:00Z"))); // after F: arrived after the walk
    s.api.set(ldaGapComboName(c), [...oct, ...nov, missing, frontier, past]);
    s.store.set(ldaGapComboName(c), [...oct, storeOnly, ...nov, frontier]);
    return { s, missing, storeOnly, past };
  };
  const endsOk = (log: { sec: number }[]) => log.every((g) => g.sec <= sec(F) + 1);
  const run = async (lister: Lister) => {
    const { s, missing, storeOnly, past } = build();
    const before = s.store.get(ldaGapComboName(c))!.length;
    const maxBefore = maxStr(s.store.get(ldaGapComboName(c))!);
    const r = await lister(s, plan(c)); // no key: the whole pass is due too
    const after = s.store.get(ldaGapComboName(c))!;
    const reported = [...r.daily, ...r.whole].some((x) => x.storeOnly.includes(storeOnly.uuid));
    const insertedN = new Set([...r.daily, ...r.whole].flatMap((x) => x.inserted)).size;
    return {
      reported,
      stillStored: after.some((x) => x.uuid === storeOnly.uuid),
      grewOnly: after.length === before + insertedN,
      filled: after.some((x) => x.uuid === missing.uuid),
      ends: endsOk(s.log),
      frontier: maxStr(after) === maxBefore,
      pastHeld: !after.some((x) => x.uuid === past.uuid),
      log: s.log,
      gets: s.gets(),
    };
  };
  // the drift. The lister reads a window's upper count before its lower, so a filing posted while it reads can only
  // raise a window's count; a split's lower half is the exception, its upper count (the split point's) read after its
  // lower. Here: 54 filings in the daily window, all stored but one in the upper half (so the store's median, the split,
  // puts 26 below it), and one listed past F appears after the second GET. The lower half [a, m) then reads 25 against
  // the store's 26 and its page 1 ends inside it: the listing reads page 2 to find where the window ends, and no
  // store-only may come of it.
  const drift = async (lister: Lister) => {
    const c2 = { year: 2026, type: "4A" };
    const s = new Stub(c2);
    const a0 = Math.floor((T0 - 5 * DAY) / 1000);
    const rows = Array.from({ length: 54 }, (_, i) => mk(et((a0 + 3_600 + i * 600) * 1000)));
    const late: Row = { ...mk(et((sec(rows[53]!.dt) + 3_600) * 1000)), appearAfter: 2 };
    s.api.set(ldaGapComboName(c2), [...rows, late]);
    s.store.set(ldaGapComboName(c2), rows.filter((_, i) => i !== 40));
    fresh(s);
    const r = await lister(s, plan(c2));
    const d = r.daily[0];
    // the lower half's counts: api from the stub's two answers, the store's from its rows
    const page2 = s.log.some((g) => g.sec === a0 && g.page === 2);
    return { storeOnly: [...r.daily, ...r.whole].flatMap((x) => x.storeOnly).length, unresolved: d?.unresolved.length ?? 0, why: d?.unresolved[0]?.why ?? null, page2, filled: storedUuids(s).has(rows[40]!.uuid) };
  };
  const here = { ...(await run(ldaGapLister)), drift: await drift(ldaGapLister) };
  const base = { ...(await run(noLister)), drift: await drift(noLister) };
  const ok = (x: typeof here) => x.reported && x.stillStored && x.grewOnly && x.filled && x.ends && x.frontier && x.pastHeld && x.drift.storeOnly === 0 && x.drift.unresolved === 0 && x.drift.filled;
  // planted: a GET past F + 1 s, and a store that took the filing past F, each read by the same predicate
  const planted = build();
  planted.s.store.get(ldaGapComboName(c))!.push(planted.past);
  results.push({
    name: "6. no delete and no frontier move",
    here: ok(here),
    base: ok(base),
    notes: [
      `store-only reported ${here.reported} and still stored ${here.stillStored}; the store grew only by what was inserted ${here.grewOnly}; the missing one filled ${here.filled}; every GET at or before F + 1 s ${here.ends} (${here.gets} GETs); frontier unchanged ${here.frontier}; the filing past F not written ${here.pastHeld}`,
      `the drifted lower half: page 2 read ${here.drift.page2}; store-only ${here.drift.storeOnly}; unresolved ${here.drift.unresolved}${here.drift.why ? ` (${here.drift.why})` : ""}; the upper half's missing one filled ${here.drift.filled}`,
      `base: store-only reported ${base.reported}, filled ${base.filled}; the drifted window unresolved ${base.drift.unresolved}`,
    ],
    controls: [
      { what: "a GET at F + 2 s reads as past the frontier", fired: !endsOk([...here.log, { sec: sec(F) + 2 }]) },
      { what: "a store holding the filing past F reads as a moved frontier", fired: maxStr(planted.s.store.get(ldaGapComboName(c))!) !== F },
      // the drift fixture drifts: the window's API count reads below the store's though lda.gov lists every stored one
      { what: "the drift fixture drifts: page 1 of the lower half ends inside it, so page 2 is read", fired: here.drift.page2 },
    ],
  });
}

// ── The verdict ─────────────────────────────────────────────────────────────
let red = 0;
for (const r of results) {
  const controlsOk = r.controls.every((x) => x.fired);
  const pass = r.here && !r.base && controlsOk;
  if (!pass) red++;
  console.log(`${pass ? "ok " : "RED"} ${r.name}: holds here ${r.here}; fails on the base ${!r.base}${r.controls.length ? `; controls ${r.controls.filter((x) => x.fired).length}/${r.controls.length}` : ""}`);
  for (const n of r.notes) console.log(`      ${n}`);
  for (const x of r.controls) console.log(`      control ${x.fired ? "fired" : "DID NOT FIRE"}: ${x.what}`);
}
console.log(`check:lda-gaps: ${results.length - red} of ${results.length} cases hold here and fail on the base${red ? ` — ${red} RED` : ""}`);
if (red) process.exitCode = 1;
