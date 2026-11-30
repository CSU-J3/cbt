// LDA lobbying data-layer sync (handoff 435). Ingests LD-2 quarterly
// activity reports from the Senate LDA API (now canonical at lda.gov) into
// three additive tables: lda_filings, lda_activities, lda_activity_bills.
// Surface-agnostic on purpose (HO 435) — stores what both planned HO-436
// surfaces need (bill-keyed lobbying + issue-code "what's being lobbied")
// so the surface HO can go either direction with no re-ingest.
//
// Source facts locked by the HO 434 probe:
//  - Base https://lda.gov/api/v1/. Auth header `Authorization: Token <key>`.
//  - `lobbying_activities` is embedded in each filings-list item, so the
//    bill-number join needs no per-filing fetch.
//  - DRF paging {count,next,previous,results}; page_size capped at 25 server
//    side. `ordering=dt_posted` sorts ascending; `filing_dt_posted_after=
//    YYYY-MM-DD` filters server-side.
//  - HO 840's probe (docs/handoffs/840-artifacts/step0-840.md, claims 5 and 6):
//    `filing_dt_posted_after` also takes a timestamp and filters to the second,
//    inclusive. With a `Z` or an offset it's the instant; WITHOUT one it's read as
//    Eastern wall time, and a bare date as Eastern midnight. The page order is
//    stable across reads, and `ordering` takes no uuid tiebreak (dropped silently).
//  - Bill-number join to `bills` was ~97% where a number is present; the
//    extractor (lib/bill-id-extract.ts) produces the matching id format.
//
// RESUMABILITY (HO 435 rev, after a 2h partial backfill was killed mid-2025-Q4):
// the resume point is DERIVED FROM THE DB, not a separate cursor blob. For each
// (filing_year, filing_type) the floor = MAX(dt_posted) already ingested for
// that combo. Because pages are fetched ascending by dt_posted and each flush is
// a transactional batch, the ingested set is always a CONTIGUOUS ascending
// prefix — so MAX(dt_posted) is the frontier and re-fetching `> floor` resumes
// mid-quarter with no interior gap and no redo of what's already in. Every write
// is a delete-and-rebuild under three PKs, so a re-touched filing resets cleanly
// (idempotent, never additive). The full ~108k-filing job at ~1.7s/page is
// inherently ~2h; if it stalls, the next run picks up from the DB frontier.
//
// HO 840: the request starts at the frontier's own instant less one minute
// (ldaPostedAfter), not at the day before it. Until HO 840 it re-listed the whole
// boundary day and the day before, and on a filing deadline those hold thousands:
// from Nov 18 to 27, 2026, every tick spent its 280 s re-reading 2026 Q3's 5,574
// stored Oct 19-20 filings and stopped before reaching a new one, so Q4 was never
// reached. A filing at the frontier's own second is skipped only if its uuid is
// stored there (ldaAlreadyStored): the deadline can cut a page between two
// filings sharing a second, and the old `dtMs <= skipMs` dropped the second one
// for good (2026 Q3's 11:23:18 pair, STEP 0). A caught-up combo whose filtered
// count runs past one page is passed over after its first page, when that count
// equals the stored rows at or after the same instant (guard 5: equal, never less).
//
// HO 842: the frontier walk above can't see what lda.gov lists after the walk has passed it, nor a filing that a
// same-second reorder moves across a page boundary (HO 841's probe), so a count-gated gap lister runs after it in the
// same tick (ldaGapLister, below buildFilingStatements). It inserts by uuid, never deletes, and moves no frontier.
import { extractBillIds } from "./bill-id-extract";
import { getCurrentCongress, lobbyingFilingYears } from "./congress";
import { getDb } from "./db";
import { fetchError } from "./redact";

const BASE = "https://lda.gov/api/v1";
const EPOCH_MS = 0;
const DAY_MS = 86_400_000;
// Current Congress only (HO 435 scope bound): 119th → filing years 2025, 2026.
// Filing types carrying lobbying_activities: the Q1..Q4 quarterly reports plus
// their amendments 1A..4A (each amendment is its own filing_uuid with the
// corrected activities — the "amendment tail" the weekly cadence exists for).
// The "No Activity" (*Y) and termination (*T / *@) variants are excluded: the
// first carry no activities, the latter are edge cases banked for later.
const FILING_TYPES = ["Q1", "Q2", "Q3", "Q4", "1A", "2A", "3A", "4A"];

type Db = ReturnType<typeof getDb>;

interface LdaActivity {
  general_issue_code: string | null;
  general_issue_code_display: string | null;
  description: string | null;
}
export interface LdaFiling {
  filing_uuid: string;
  filing_type: string;
  filing_year: number;
  filing_period: string | null;
  dt_posted: string;
  income: string | null;
  expenses: string | null;
  registrant: { id: number | null; name: string | null } | null;
  client: { id: number | null; name: string | null } | null;
  lobbying_activities: LdaActivity[] | null;
}

export interface LdaSyncResult {
  mode: "backfill" | "incremental";
  filingsUpserted: number;
  activitiesUpserted: number;
  billLinksUpserted: number;
  pagesFetched: number;
  fetchErrors: number;
  throttled429: number;
  deadlineHit: boolean;
  combos: string[]; // per-combo one-line summaries, for the run log
  /**
   * HO 598 — filings ingested BY THIS RUN that have no matching `lda_names` row.
   * EXPECTED 0, ALWAYS.
   *
   * This is a correctness instrument, not a stat. `/lobbying?q=` short-circuits to
   * "no matches" WITHOUT touching lda_filings whenever a term resolves to zero
   * names, and that shortcut is only sound because lda_names is COMPLETE. A gap
   * here does not slow anything down — it makes a filing INVISIBLE to search, and
   * it renders as a confident "No filings match", which is precisely the wrong
   * answer this arc existed to remove.
   *
   * Scoped to THIS RUN's filings on purpose: it proves the MAINTENANCE path (the
   * two INSERT OR IGNOREs in buildFilingStatements) rather than re-proving the
   * one-time backfill, and it stays a bounded check instead of a full-corpus
   * anti-join on every tick.
   */
  namesUnreachable: number;
  // HO 839: the previous filing year's run, present only until Feb 15 of the current Congress's first year.
  tail?: LdaTailResult;
  // HO 842: the gap lister's reads, present when the run had a deadline (the cron).
  gaps?: LdaGapsResult;
}

// HO 839: one run's tail, the previous filing year, its bills the previous Congress's.
export interface LdaTailResult {
  year: number;
  congress: number;
  filingsUpserted: number;
  activitiesUpserted: number;
  billLinksUpserted: number;
  combos: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// getDb()'s boundedFetch (lib/db.ts) caps every Turso request at 10s and retries
// ONCE on a stall. A single transient double-timeout throws — over a ~2h backfill
// (a paged 16.6k-row bills read + thousands of flushes) that's likely and would
// abort the run. This adds a second, backed-off retry layer around each db call.
// Every op here is idempotent (upsert / delete-rebuild / read), so re-running is
// safe. (The prior run's tail "hang" was this double-timeout class under prod-
// cron write contention; resumability makes a stall a non-event.)
//
// maxAttempts default 8 (HO 435, tuned from 5 after the backfill kept dying mid-
// 2026-Q1): the shared prod DB has recurring ~3-min windows where EVERY Turso
// request (read AND write) times out — load-induced (the /api/cron/summarize tick
// runs every 10min with a 5-worker write pool; other sessions/crons pile on), not
// a fetch bug (the DB pings clean at rest). A 5-attempt layer (~10s of 1+2+3+4
// backoff) couldn't ride one out; 8 (1+..+7 = 28s backoff + each attempt's
// boundedFetch double-timeout ≈ 20s → ~3min span) rides out a normal window.
// LOAD_IDS_MAX_ATTEMPTS below overrides this higher for the one at-startup read
// that is the run's single point of failure (see loadValidBillIds).
async function dbRetry<T>(
  label: string,
  fn: () => Promise<T>,
  maxAttempts = 8,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= maxAttempts) throw e;
      console.warn(`[lda] ${label} attempt ${attempt} failed (${(e as Error).name}), retrying`);
      await sleep(1000 * attempt);
    }
  }
}
// The at-startup bill-ids read is the run's SPOF: it runs ONCE before any work, so
// a timeout window landing at t=0 aborts the whole run with zero progress (this
// killed two resumes). Give it a much larger budget than the per-page/flush loop
// (which can afford to die and resume) so it outlasts even a long window.
const LOAD_IDS_MAX_ATTEMPTS = 20;

function authHeaders(): Record<string, string> {
  const key = process.env.LDA_API_KEY;
  const h: Record<string, string> = { Accept: "application/json" };
  if (key) h.Authorization = `Token ${key}`;
  return h;
}

function toNum(s: string | null): number | null {
  if (s == null || s === "") return null;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

// dt_posted carries a TZ offset ("2025-04-06T03:26:59-04:00"); normalize to
// epoch ms so comparisons can't misrank across offsets.
function ms(dt: string | null): number {
  if (!dt) return EPOCH_MS;
  const t = Date.parse(dt);
  return Number.isNaN(t) ? EPOCH_MS : t;
}

// HO 840: how far behind the stored frontier the request starts.
const POSTED_AFTER_OVERLAP_MS = 60_000;

// HO 840 (STEP 0 claim 5): the request's `filing_dt_posted_after`, from a combo's stored MAX(dt_posted): that instant
// less one minute, to the second, in UTC WITH its `Z`. The `Z` is load-bearing: lda.gov reads a timestamp without one
// as Eastern wall time, four or five hours later than the UTC it names. Null when nothing is stored, or the frontier
// doesn't parse, which lists the combo from its start, as the old one-day-back date did in both cases.
export function ldaPostedAfter(maxDt: string | null): string | null {
  if (maxDt == null) return null;
  const t = Date.parse(maxDt);
  if (Number.isNaN(t)) return null;
  return new Date(t - POSTED_AFTER_OVERLAP_MS).toISOString().replace(/\.\d+Z$/, "Z");
}

// HO 840: whether a listed filing is already stored, given the combo's frontier (`skipMs`, its stored MAX(dt_posted))
// and the uuids stored at that very second. Before the frontier it is, since the ingested set is a contiguous
// ascending prefix; after it, it isn't; at it, only if its uuid is. Until HO 840 every filing at the frontier's second
// read as stored, so one sharing that second with the last stored filing, cut onto the next page by the deadline,
// was never ingested. An unparseable dt_posted (EPOCH_MS) is skipped, as before.
export function ldaAlreadyStored(
  dtMs: number,
  skipMs: number,
  uuid: string,
  atFrontier: ReadonlySet<string>,
): boolean {
  if (dtMs !== skipMs) return dtMs < skipMs;
  return skipMs === EPOCH_MS || atFrontier.has(uuid);
}

interface FetchOpts {
  maxRetries?: number;
  onError?: () => void;
  onThrottle?: () => void;
  // Cron deadline backstop (HO 580). The 429 retry-sleep happens INSIDE this
  // function, past the outer loop's deadline check — so a check that passes at
  // 279s followed by a `retry-after=39` sleep would land at 318s and the 300s
  // function gets SIGKILLed instead of exiting cleanly. When set, a 429 whose
  // sleep would cross this deadline bails via a `null` return (a deadline pause,
  // NOT a fetch error) rather than sleeping. Undefined in backfill mode (no
  // deadline), leaving this path inert there.
  deadlineMs?: number;
}
interface Page {
  results: LdaFiling[];
  next: string | null;
  count: number;
}
// Returns null ONLY as the HO 580 deadline-bail signal: a 429 arrived whose
// retry-sleep would cross opts.deadlineMs, so the caller must treat it as a
// clean deadline pause (resume from the DB frontier next run), not an error.
async function fetchPage(url: string, opts: FetchOpts = {}): Promise<Page | null> {
  const maxRetries = opts.maxRetries ?? 6;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let r: Response;
    try {
      r = await fetch(url, { headers: authHeaders() });
    } catch (e) {
      opts.onError?.();
      if (attempt === maxRetries) throw e;
      await sleep(Math.min(2000 * (attempt + 1), 60_000)); // ECONNRESET backoff
      continue;
    }
    if (r.status === 429) {
      const raw = r.headers.get("retry-after");
      const parsed = Number(raw ?? "30");
      // Cap the per-429 backoff at 60s (HO 435 rev) so a pathological retry-after
      // can't stall the run; log it so throttling is never silent again.
      const wait = Math.min(Number.isFinite(parsed) ? parsed : 30, 60);
      opts.onThrottle?.();
      const sleepMs = wait * 1000 + 500;
      // HO 580: if this sleep would cross the run deadline, don't sleep — bail
      // as a deadline pause (null). onError is deliberately NOT called: this is
      // a clean stop that resumes from the DB frontier, not a fetch failure.
      if (opts.deadlineMs && Date.now() + sleepMs >= opts.deadlineMs) {
        console.warn(
          `[lda] 429 retry (retry-after=${raw ?? "-"}) would cross deadline — pausing, resume from frontier next run`,
        );
        return null;
      }
      console.warn(`[lda] 429 throttled — waiting ${wait}s (retry-after=${raw ?? "-"})`);
      await sleep(sleepMs);
      continue;
    }
    if (!r.ok) {
      opts.onError?.();
      throw fetchError(url, r.status);
    }
    return (await r.json()) as Page;
  }
  // Only the 429 branch `continue`s to exhaustion — the network-error branch
  // rethrows at maxRetries — so 429 is the accurate status here, not a filler.
  throw fetchError(url, 429, "LDA exhausted retries");
}

// Preload the current-Congress bill ids into a Set so the per-activity join is a
// cheap in-memory .has(). The full ~16.6k-row read is transfer-bound (~1ms/row →
// ~16s) and blows the 10s boundedFetch cap, so page it by keyset on the PK
// (id-ordered range scan, ~4s per 4k chunk). extractBillIds already stamps the
// current congress, so a current-Congress bills row is the only valid match.
async function loadValidBillIds(db: Db, congress: number): Promise<Set<string>> {
  const ids = new Set<string>();
  const PAGE = 4000;
  let after = "";
  for (;;) {
    const rs = await dbRetry(
      "loadValidBillIds",
      () =>
        db.execute({
          sql: "SELECT id FROM bills WHERE congress = ? AND id > ? ORDER BY id LIMIT ?",
          args: [congress, after, PAGE],
        }),
      LOAD_IDS_MAX_ATTEMPTS,
    );
    if (!rs.rows.length) break;
    for (const r of rs.rows) {
      const id = r.id as string;
      ids.add(id);
      after = id;
    }
    if (rs.rows.length < PAGE) break;
  }
  return ids;
}

// The DB-derived resume frontier for one (year, type): how many are ingested and
// the max dt_posted among them. Fast with idx_lda_filings_year_type_dt. HO 840:
// and the uuids stored at that max's own second (ldaAlreadyStored), usually one.
async function comboState(
  db: Db,
  year: number,
  type: string,
): Promise<{ count: number; maxDt: string | null; atFrontier: Set<string> }> {
  const rs = await dbRetry("comboState", () =>
    db.execute({
      sql: "SELECT COUNT(*) AS n, MAX(dt_posted) AS mx FROM lda_filings WHERE filing_year = ? AND filing_type = ?",
      args: [year, type],
    }),
  );
  const row = rs.rows[0];
  const maxDt = (row?.mx as string | null) ?? null;
  const atFrontier = new Set<string>();
  if (maxDt != null) {
    const at = await dbRetry("comboState", () =>
      db.execute({
        sql: "SELECT filing_uuid FROM lda_filings WHERE filing_year = ? AND filing_type = ? AND dt_posted = ?",
        args: [year, type, maxDt],
      }),
    );
    for (const r of at.rows) atFrontier.add(String(r.filing_uuid));
  }
  return { count: Number(row?.n ?? 0), maxDt, atFrontier };
}

// HO 840: a combo's stored rows at or after an instant, to set against the API's first-page count under a
// `filing_dt_posted_after` of that instant: like with like, since both are filtered there, inclusive (STEP 0 #6).
// dt_posted carries its own offset, so the string bound only narrows the index range, a day early, and
// julianday() compares the instants.
async function storedSince(db: Db, year: number, type: string, instant: string): Promise<number> {
  const coarse = new Date(Date.parse(instant) - DAY_MS).toISOString().slice(0, 10);
  const rs = await dbRetry("storedSince", () =>
    db.execute({
      sql: `SELECT COUNT(*) AS n FROM lda_filings
             WHERE filing_year = ? AND filing_type = ? AND dt_posted >= ? AND julianday(dt_posted) >= julianday(?)`,
      args: [year, type, coarse, instant],
    }),
  );
  return Number(rs.rows[0]?.n ?? 0);
}

type Stmt = { sql: string; args: (string | number | null)[] };

// Pure: builds the ordered statements for one filing — INSERT filing (upsert),
// then DELETE its activities + bill-links and rebuild them. The three PKs
// (filing_uuid; filing_uuid+ordinal; filing_uuid+ordinal+bill_id) plus the
// delete-rebuild make re-ingesting a filing fully idempotent: a filing re-touched
// on resume resets to exactly one row per activity/link, never doubles.
function buildFilingStatements(
  f: LdaFiling,
  validBillIds: Set<string>,
  ingestedAt: string,
  billCongress: number,
): { stmts: Stmt[]; activities: number; billLinks: number } {
  const stmts: Stmt[] = [];
  // HO 597: activity_count is the MATERIALIZED /lobbying VOLUME sort key. It must
  // equal what `COUNT(*) FROM lda_activities GROUP BY filing_uuid` used to return
  // for this filing, so it is `acts.length` — the same array the per-activity
  // INSERTs are built from below, counted BEFORE the loop rather than after, so
  // the filing row and its activity rows are written from ONE source in ONE batch
  // and cannot disagree. Zero-activity filings store 0, not NULL: NULL means "not
  // yet counted" (a pre-backfill row), 0 means "counted, and it is none" — and the
  // read path's INNER-JOIN-vs-single-table equivalence argument depends on those
  // being distinguishable.
  //
  // It IS named in the ON CONFLICT SET, which is the OPPOSITE of the sentinel rule
  // (committee_hydrated_at / amendment_vote_walked_at are omitted so a re-upsert
  // preserves a separate pass's stamp). Nothing else writes this column, and a
  // re-ingest delete-rebuilds this filing's activity rows below — so the count must
  // be rewritten in the same statement or the row silently keeps a stale count of
  // activities that no longer exist.
  const acts = f.lobbying_activities ?? [];
  stmts.push({
    sql: `INSERT INTO lda_filings
      (filing_uuid, filing_type, filing_year, filing_period, registrant_name,
       registrant_id, client_name, client_id, income, expenses, dt_posted, ingested_at,
       activity_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(filing_uuid) DO UPDATE SET
        filing_type = excluded.filing_type, filing_year = excluded.filing_year,
        filing_period = excluded.filing_period, registrant_name = excluded.registrant_name,
        registrant_id = excluded.registrant_id, client_name = excluded.client_name,
        client_id = excluded.client_id, income = excluded.income,
        expenses = excluded.expenses, dt_posted = excluded.dt_posted,
        ingested_at = excluded.ingested_at,
        activity_count = excluded.activity_count`,
    args: [
      f.filing_uuid,
      f.filing_type,
      f.filing_year,
      f.filing_period,
      f.registrant?.name ?? null,
      f.registrant?.id ?? null,
      f.client?.name ?? null,
      f.client?.id ?? null,
      toNum(f.income),
      toNum(f.expenses),
      f.dt_posted,
      ingestedAt,
      acts.length,
    ],
  });
  // HO 598: keep the /lobbying search lookup table current. Two INSERT OR IGNOREs
  // per filing — the names are heavily repeated (129,401 filings resolve to ~28k
  // distinct (kind, id, name) rows), so in steady state almost every one of these
  // is a no-op.
  //
  // NO DELETE, deliberately, and this is the property that makes it safe: a name
  // that stops being used only widens the candidate set, and the read path
  // re-applies the name LIKE to the seeked rows, so a stale row cannot produce a
  // wrong result — only a marginally larger seek. That is the opposite of the
  // delete-rebuild shape (HO 564/568), and it is why this needs no delete gate.
  //
  // Skipped when a name is absent rather than writing an empty string: the columns
  // measured 100% non-NULL at design time, and inventing '' would put a row in the
  // lookup table that no filing can match.
  if (f.registrant?.id != null && f.registrant?.name) {
    stmts.push({
      sql: "INSERT OR IGNORE INTO lda_names (kind, entity_id, name) VALUES ('r', ?, ?)",
      args: [f.registrant.id, f.registrant.name],
    });
  }
  if (f.client?.id != null && f.client?.name) {
    stmts.push({
      sql: "INSERT OR IGNORE INTO lda_names (kind, entity_id, name) VALUES ('c', ?, ?)",
      args: [f.client.id, f.client.name],
    });
  }
  stmts.push({
    sql: "DELETE FROM lda_activity_bills WHERE filing_uuid = ?",
    args: [f.filing_uuid],
  });
  stmts.push({
    sql: "DELETE FROM lda_activities WHERE filing_uuid = ?",
    args: [f.filing_uuid],
  });

  let activities = 0;
  let billLinks = 0;
  for (const [i, a] of acts.entries()) {
    const ids = extractBillIds(a.description ?? "", billCongress);
    stmts.push({
      sql: `INSERT INTO lda_activities
        (filing_uuid, activity_ordinal, general_issue_code, general_issue_code_display, description, bill_ids)
        VALUES (?, ?, ?, ?, ?, ?)`,
      args: [
        f.filing_uuid,
        i,
        a.general_issue_code ?? null,
        a.general_issue_code_display ?? null,
        a.description ?? null,
        JSON.stringify(ids),
      ],
    });
    activities++;
    for (const id of ids) {
      if (!validBillIds.has(id)) continue; // bill link only when it resolves
      stmts.push({
        sql: `INSERT OR IGNORE INTO lda_activity_bills (filing_uuid, activity_ordinal, bill_id)
              VALUES (?, ?, ?)`,
        args: [f.filing_uuid, i, id],
      });
      billLinks++;
    }
  }
  return { stmts, activities, billLinks };
}

// ---- HO 842: the count-gated gap lister -------------------------------------------------------------------------
//
// HO 841's probe (docs/probes/841-lda-gaps.md) read the forward walk as leaking two ways, neither visible from the
// frontier: lda.gov lists some filings only after a walk has passed their dt_posted (265 of 307 missing, lag floors
// 20 min to 353 d, 256 under 72 h), and filings sharing a second reorder between offset pages (40, every group
// straddling a 25-row boundary). So after the walk, inside the same tick, the lister sets the API's count of a window
// against the store's and lists only what comes up short (841-ff-go.md ruling 4):
//   - daily, for each combo the walk reached, [tick start − LDA_GAP_LOOKBACK_MS, F + 1 s), F the combo's stored
//     frontier after the walk. Measured back from the tick, not from F: a filing buried at a walk becomes visible
//     some lag L later, and the first tick after that runs within a day, so the window has to reach L + 1 day back
//     from that tick's start; one measured from F misses it whenever F moves on in between. The longest floor in
//     daily ticks was 84 h, so 5 days (HO 842's correction to ruling 4's 4; the Dec 1 re-read can lengthen it);
//   - weekly, each combo whole, [LDA_GAP_START_SEC, F + 1 s) opened at month bounds as the probe did, once its
//     sync_state key (lda_gaps_whole:{year}:{type}, the instant its last whole pass finished) is missing or older
//     than 7 days.
// A window is half-open on whole UTC seconds, sent with its Z. Its API count is count(after a) − count(after b), from
// first-page GETs (ordering=dt_posted, page_size=25); its store count is the same window by julianday, as storedSince
// does. Equal: done. Different: halve at the store's median instant in the window, or at the time midpoint when that
// doesn't split it, until the API's count is 25 or fewer; then the counted first page is the listing. A single second
// holding more than 25 can't be halved and its listing spans pages, where the reorder bites, so its pages are
// re-requested up to three times, unioning uuids, until the union reaches the window's count.
// A listed filing is written only when its uuid isn't stored anywhere, through buildFilingStatements, the walk's own
// writes. The lister never deletes (a stored uuid the API doesn't list is reported as store-only), never rewrites (a
// uuid stored at another dt_posted or under another combo is reported), and moves no frontier: every window ends at
// F + 1 s or earlier, and a listed filing whose dt_posted sorts after the stored MAX(dt_posted), the string the
// frontier is read from, is held rather than written. It stops at the tick's deadline or at LDA_GAP_MAX_GETS; an
// unfinished window is reported unresolved, and the next tick re-counts from scratch (a filled window reads equal).
export const LDA_GAP_LOOKBACK_MS = 5 * DAY_MS;
export const LDA_GAP_RESERVE_MS = 60_000;
export const LDA_GAP_MAX_GETS = 80;
export const LDA_GAP_WHOLE_EVERY_MS = 7 * DAY_MS;
export const LDA_GAP_KEY_PREFIX = "lda_gaps_whole:";
// Before every filing a 2025-on combo holds, so count(after it) is the combo's total (HO 841's A0, measured there).
export const LDA_GAP_START_SEC = Date.UTC(2000, 0, 1) / 1000;
const LDA_GAP_PAGE = 25;
const LDA_GAP_REREQUESTS = 3;

export const ldaGapIso = (sec: number): string => new Date(sec * 1000).toISOString().replace(/\.\d+Z$/, "Z");
const ldaSec = (dt: string): number => Math.floor(ms(dt) / 1000);

// The forward walk's deadline: the tick's, less the lister's reserve. A run with no deadline (the CLI) is unchanged.
export function ldaWalkDeadline(deadlineMs: number | undefined): number | undefined {
  return deadlineMs === undefined ? undefined : deadlineMs - LDA_GAP_RESERVE_MS;
}

// The daily window, [tick start − LDA_GAP_LOOKBACK_MS, F + 1 s) in whole seconds; null (read nothing) when F is
// before its start, or nothing is stored.
export function ldaGapDailyWindow(tickStartMs: number, frontierSec: number | null): { a: number; b: number } | null {
  if (frontierSec === null) return null;
  const a = Math.floor((tickStartMs - LDA_GAP_LOOKBACK_MS) / 1000);
  const b = frontierSec + 1;
  return b > a ? { a, b } : null;
}

// A whole pass's bounds: LDA_GAP_START_SEC, the first of each UTC month after the first stored filing's month, F + 1 s.
export function ldaGapWholeBounds(firstSec: number, frontierSec: number): number[] {
  const end = frontierSec + 1;
  const first = new Date(firstSec * 1000);
  const bounds = [LDA_GAP_START_SEC];
  for (let k = 1; ; k++) {
    const m = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + k, 1) / 1000;
    if (m >= end) break;
    if (m > LDA_GAP_START_SEC) bounds.push(m);
  }
  bounds.push(end);
  return bounds;
}

// Where a window [a, b) that came up short is halved: the store's median instant in it, or the time midpoint when the
// median doesn't split it (or the store holds fewer than two there).
export function ldaGapSplit(a: number, b: number, median: number | null): number {
  if (median !== null && median > a && median < b) return median;
  return Math.floor((a + b) / 2);
}

// The combos whose whole pass is due: no key, or a key older than LDA_GAP_WHOLE_EVERY_MS at `nowMs`. Missing keys
// first, in the order given, then the oldest.
export function ldaGapWholeDue(keys: readonly string[], stamps: ReadonlyMap<string, string>, nowMs: number): string[] {
  const at = (k: string): number => {
    const s = stamps.get(k);
    const t = s === undefined ? Number.NaN : Date.parse(s);
    return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
  };
  return keys
    .filter((k) => nowMs - at(k) > LDA_GAP_WHOLE_EVERY_MS)
    .map((k, i) => ({ k, i, t: at(k) }))
    .sort((x, y) => (x.t === y.t ? x.i - y.i : x.t - y.t))
    .map((x) => x.k);
}

// 12:50 to 1:15 AM MST (07:50 to 08:15 UTC): the daily tick holds the key then. The CLI's lister sends nothing in it.
export function ldaGapQuietWindow(nowMs: number): boolean {
  const m = Math.floor(nowMs / 60_000) % 1440;
  return m >= 470 && m < 495;
}

export interface LdaGapCombo {
  year: number;
  type: string;
}
export const ldaGapComboName = (c: LdaGapCombo): string => `${c.year} ${c.type}`;
export const ldaGapKey = (c: LdaGapCombo): string => `${LDA_GAP_KEY_PREFIX}${c.year}:${c.type}`;

// One GET's answer: the API's count of the combo's filings at or after the instant, and the page asked for.
export interface LdaGapPage {
  count: number;
  results: LdaFiling[];
}
// Thrown by an env's get() when the lister has to stop: the deadline, the GET cap, the quiet window or a fetch error.
export class LdaGapStop extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}
// What a lister reads and writes, injected so check:lda-gaps runs the planner on stubs. Instants are epoch seconds.
export interface LdaGapEnv {
  get(c: LdaGapCombo, sec: number, page: number): Promise<LdaGapPage>;
  gets(): number;
  storeCount(c: LdaGapCombo, a: number, b: number): Promise<number>;
  // The k-th (from 0) stored instant in [a, b), by instant.
  storeNth(c: LdaGapCombo, a: number, b: number, k: number): Promise<number | null>;
  storeRows(c: LdaGapCombo, a: number, b: number): Promise<{ uuid: string; dt: string }[]>;
  // Each uuid stored under any combo: its combo's name and its dt_posted.
  storedAnywhere(uuids: string[]): Promise<Map<string, { combo: string; dt: string }>>;
  // The combo's stored MAX(dt_posted) and MIN(dt_posted), or null when it holds nothing.
  frontier(c: LdaGapCombo): Promise<{ maxDt: string; minDt: string } | null>;
  insert(c: LdaGapCombo, filings: LdaFiling[]): Promise<void>;
  stamps(): Promise<Map<string, string>>;
  stamp(c: LdaGapCombo, at: string): Promise<void>;
}

// One pass over one combo: a daily window or a whole pass. In a dry run `inserted` is what would be.
export interface LdaGapRead {
  combo: string;
  a: string | null;
  b: string | null;
  api: number | null;
  store: number | null;
  gets: number;
  inserted: string[];
  storeOnly: string[];
  moved: { uuid: string; apiDt: string; storedAs: string }[];
  held: string[];
  unresolved: { a: string; b: string; api: number | null; store: number | null; why: string }[];
  cut: string | null;
  skipped?: string;
  keyWritten?: boolean;
}
export interface LdaGapsResult {
  dry: boolean;
  daily: LdaGapRead[];
  whole: LdaGapRead[];
  // the combos whose whole pass was due; null when the lister stopped before reading the keys
  wholeDue: string[] | null;
  gets: number;
  reserveMs: number;
  capHit: boolean;
  deadlineHit: boolean;
  inserted: number;
  activities: number;
  billLinks: number;
  unresolved: number;
  storeOnly: string[];
  fetchErrors: number;
  throttled429: number;
  error?: string;
  // a dry run only: each filing it would write, with its dt_posted, so a control can name a difference
  wouldInsert?: { combo: string; uuid: string; dt: string }[];
}
export interface LdaGapPlan {
  tickStartMs: number;
  // every combo the lister may read: the walk's years × FILING_TYPES, or the CLI's --combo list
  combos: LdaGapCombo[];
  // the combos whose daily window is read: the ones the walk reached, or (--gaps) all of them
  daily: LdaGapCombo[];
  // "due": whole passes by the weekly keys; "all" (--gaps): every combo, the keys ignored
  whole: "due" | "all";
  dry: boolean;
  onRead?: (kind: "daily" | "whole", r: LdaGapRead) => void;
}

const newGapRead = (c: LdaGapCombo): LdaGapRead => ({
  combo: ldaGapComboName(c), a: null, b: null, api: null, store: null, gets: 0,
  inserted: [], storeOnly: [], moved: [], held: [], unresolved: [], cut: null,
});

// Reads the windows between consecutive `bounds` for one combo, filling what comes up short. The windows are read from
// the top down, each window's upper count before its lower: a filing posted while the pass reads (the live edge is past
// every bound) can then only raise a window's API count, which costs GETs, and not lower it, which could hide a gap
// as equal. A split's lower half is the one exception (its upper count, the split point's, is read after its lower).
async function ldaGapPass(env: LdaGapEnv, c: LdaGapCombo, bounds: number[], frontierDt: string, r: LdaGapRead): Promise<string | null> {
  const getsAt = env.gets();
  const first = bounds[0]!;
  const last = bounds[bounds.length - 1]!;
  r.a = ldaGapIso(first);
  r.b = ldaGapIso(last);
  // count(after sec) with its first page, read once a pass
  const counted = new Map<number, LdaGapPage>();
  const count = async (sec: number): Promise<LdaGapPage> => {
    let p = counted.get(sec);
    if (!p) {
      p = await env.get(c, sec, 1);
      counted.set(sec, p);
    }
    return p;
  };
  const listedAll = new Set<string>();
  const storeOnlyRaw: string[] = [];
  // everything from `low` to the pass's end is finished: read equal, listed, or split and both halves finished
  let low = last;

  const list = async (a: number, b: number, api: number, ca: LdaGapPage): Promise<void> => {
    // The window's filings are the first `extent` rows of the listing after a (ordering=dt_posted: a reorder moves rows
    // only among filings sharing a second, so every row before b comes before every row at or past it). `extent` is
    // known from the first page that shows a row at or past b, or that runs short: (p − 1) × 25 plus that page's rows
    // inside the window. The count only says how many pages to read first; a count read low (a filing listed between
    // the window's two count reads, where they straddle it) costs a page more, and never makes a short listing look
    // whole.
    const want = Math.max(1, Math.ceil(api / LDA_GAP_PAGE));
    const got = new Map<string, LdaFiling>();
    let extent = null as number | null;
    const inWindow = (f: LdaFiling) => {
      const s = ldaSec(f.dt_posted);
      return s >= a && s < b;
    };
    const take = (rows: LdaFiling[]) => {
      for (const f of rows) if (inWindow(f)) got.set(f.filing_uuid, f);
    };
    const look = (p: number, rows: LdaFiling[]) => {
      take(rows);
      if (extent === null && (rows.length < LDA_GAP_PAGE || rows.some((f) => ldaSec(f.dt_posted) >= b))) {
        extent = (p - 1) * LDA_GAP_PAGE + rows.filter(inWindow).length;
      }
    };
    let halted: unknown = null;
    let pages = 1;
    try {
      look(1, ca.results);
      // the pages the count says the window fills, and one more if the end still hasn't shown
      while (extent === null && pages < want + 1) {
        pages++;
        look(pages, (await env.get(c, a, pages)).results);
      }
      // a window across pages can lose a filing to a reorder at a page break: up to three re-requests of its pages,
      // until the union reaches the number it holds
      const span = extent === null ? 0 : Math.max(1, Math.ceil(extent / LDA_GAP_PAGE));
      for (let k = 0; span > 1 && k < LDA_GAP_REREQUESTS && got.size < (extent ?? 0); k++) {
        for (let p = 1; p <= span && got.size < (extent ?? 0); p++) take((await env.get(c, a, p)).results);
      }
    } catch (e) {
      halted = e;
    }
    const whole: number | null = extent;
    // what was listed is classified and filled even when the listing was cut
    const complete = !halted && whole !== null && got.size >= whole;
    const stored = new Map((await env.storeRows(c, a, b)).map((x) => [x.uuid, x.dt]));
    const candidates: LdaFiling[] = [];
    for (const f of got.values()) {
      listedAll.add(f.filing_uuid);
      const dt = stored.get(f.filing_uuid);
      if (dt === undefined) candidates.push(f);
      else if (ldaSec(dt) !== ldaSec(f.dt_posted)) r.moved.push({ uuid: f.filing_uuid, apiDt: f.dt_posted, storedAs: `${r.combo} ${dt}` });
    }
    const elsewhere = candidates.length ? await env.storedAnywhere(candidates.map((f) => f.filing_uuid)) : new Map<string, { combo: string; dt: string }>();
    const missing: LdaFiling[] = [];
    const held: string[] = [];
    for (const f of candidates) {
      const s = elsewhere.get(f.filing_uuid);
      if (s) r.moved.push({ uuid: f.filing_uuid, apiDt: f.dt_posted, storedAs: `${s.combo} ${s.dt}` });
      else if (f.dt_posted > frontierDt) held.push(f.filing_uuid);
      else missing.push(f);
    }
    if (missing.length) {
      await env.insert(c, missing);
      r.inserted.push(...missing.map((f) => f.filing_uuid));
    }
    if (complete) for (const u of stored.keys()) if (!got.has(u)) storeOnlyRaw.push(u);
    if (halted) throw halted;
    if (!complete) {
      r.unresolved.push({
        a: ldaGapIso(a), b: ldaGapIso(b), api, store: stored.size,
        why: whole === null ? `the window runs past ${pages} pages: its count of ${api} read low` : `listed ${got.size} of the ${whole} it holds after ${LDA_GAP_REREQUESTS} re-requests`,
      });
    }
    if (held.length) {
      // only where dt_posted's offset changes (the November fall-back hour) can a filing before F + 1 s sort after the
      // stored MAX(dt_posted), the string the frontier is read from; it waits until the frontier moves on
      r.held.push(...held);
      r.unresolved.push({ a: ldaGapIso(a), b: ldaGapIso(b), api, store: stored.size, why: `${held.length} held: dt_posted sorts after the stored MAX(dt_posted)` });
    }
  };

  const visit = async (a: number, b: number, ca: LdaGapPage, cb: LdaGapPage): Promise<void> => {
    const api = ca.count - cb.count;
    const st = await env.storeCount(c, a, b);
    if (api !== st) {
      if (api <= LDA_GAP_PAGE || b - a <= 1) await list(a, b, api, ca);
      else {
        const median = st >= 2 ? await env.storeNth(c, a, b, st >> 1) : null;
        const m = ldaGapSplit(a, b, median);
        const cm = await count(m);
        await visit(m, b, cm, cb);
        await visit(a, m, ca, cm);
      }
    }
    low = a;
  };

  let cut: string | null = null;
  try {
    r.store = await env.storeCount(c, first, last);
    let upper = await count(last);
    for (let k = bounds.length - 2; k >= 0; k--) {
      const lower = await count(bounds[k]!);
      await visit(bounds[k]!, bounds[k + 1]!, lower, upper);
      upper = lower;
    }
  } catch (e) {
    cut = e instanceof LdaGapStop ? e.why : `error: ${(e as Error).message}`;
    // the unfinished part of the pass, from its start to where the finished part begins
    if (low > first) r.unresolved.push({ a: ldaGapIso(first), b: ldaGapIso(low), api: null, store: null, why: `unfinished: ${cut}` });
  } finally {
    const c0 = counted.get(first);
    const cn = counted.get(last);
    r.api = c0 && cn ? c0.count - cn.count : null;
    // a stored uuid the API lists at another second of the combo is a dt mismatch (in `moved`), not store-only
    r.storeOnly = storeOnlyRaw.filter((u) => !listedAll.has(u));
    r.cut = cut;
    r.gets = env.gets() - getsAt;
  }
  return cut;
}

// The lister: the daily windows, then the whole passes that are due (or all of them), until a pass is cut. An error
// (the store failing past its retries) stops it like a cut, keeping what was read and written so far.
export async function ldaGapLister(
  env: LdaGapEnv,
  plan: LdaGapPlan,
): Promise<{ daily: LdaGapRead[]; whole: LdaGapRead[]; wholeDue: string[] | null; error?: string }> {
  const daily: LdaGapRead[] = [];
  const whole: LdaGapRead[] = [];
  let stopped: string | null = null;
  let error: string | undefined;
  const halt = (why: string | null) => {
    if (why && !stopped) stopped = why;
    if (why?.startsWith("error: ") && error === undefined) error = why.slice(7);
  };
  const whyOf = (e: unknown) => (e instanceof LdaGapStop ? e.why : `error: ${(e as Error).message}`);
  for (const c of plan.daily) {
    const r = newGapRead(c);
    if (stopped) {
      r.skipped = "not reached";
      r.cut = stopped;
    } else {
      try {
        const fr = await env.frontier(c);
        const w = fr ? ldaGapDailyWindow(plan.tickStartMs, ldaSec(fr.maxDt)) : null;
        if (!fr || !w) r.skipped = fr ? "the frontier is before the window" : "nothing stored";
        else halt(await ldaGapPass(env, c, [w.a, w.b], fr.maxDt, r));
      } catch (e) {
        r.cut = whyOf(e);
        halt(r.cut);
      }
    }
    daily.push(r);
    plan.onRead?.("daily", r);
  }
  const byKey = new Map(plan.combos.map((c) => [ldaGapKey(c), c]));
  let order: string[] | null = null;
  if (!stopped) {
    try {
      order = plan.whole === "all" ? [...byKey.keys()] : ldaGapWholeDue([...byKey.keys()], await env.stamps(), plan.tickStartMs);
    } catch (e) {
      halt(whyOf(e));
    }
  }
  for (const k of order ?? []) {
    if (stopped) break;
    const c = byKey.get(k)!;
    const r = newGapRead(c);
    r.keyWritten = false;
    try {
      const fr = await env.frontier(c);
      if (!fr) r.skipped = "nothing stored";
      else {
        halt(await ldaGapPass(env, c, ldaGapWholeBounds(ldaSec(fr.minDt), ldaSec(fr.maxDt)), fr.maxDt, r));
        if (!r.cut && r.unresolved.length === 0 && !plan.dry) {
          await env.stamp(c, new Date().toISOString());
          r.keyWritten = true;
        }
      }
    } catch (e) {
      r.cut = whyOf(e);
      halt(r.cut);
    }
    whole.push(r);
    plan.onRead?.("whole", r);
  }
  return { daily, whole, wholeDue: order === null ? null : order.map((k) => ldaGapComboName(byKey.get(k)!)), ...(error === undefined ? {} : { error }) };
}

// The windows' store side, by julianday as storedSince compares; the string bounds a day out each way only narrow
// the index range (dt_posted carries an Eastern offset, so its date is never after the instant's UTC date, nor more
// than a day before it).
const GAP_WINDOW_SQL = `filing_year = ? AND filing_type = ? AND dt_posted >= ? AND dt_posted < ?
  AND julianday(dt_posted) >= julianday(?) AND julianday(dt_posted) < julianday(?)`;
const gapWindowArgs = (c: LdaGapCombo, a: number, b: number) => [
  c.year,
  c.type,
  new Date(a * 1000 - DAY_MS).toISOString().slice(0, 10),
  new Date(b * 1000 + DAY_MS).toISOString().slice(0, 10),
  ldaGapIso(a),
  ldaGapIso(b),
];

// The lister's env on the store and lda.gov: GETs paced by pageDelayMs, through fetchPage's 429 handling, stopped at
// the deadline, at maxGets, or (the CLI) in the quiet window; writes through `write`, or recorded in a dry run.
function ldaGapStoreEnv(o: {
  db: Db;
  deadlineMs?: number;
  maxGets?: number;
  pageDelayMs: number;
  quiet: boolean;
  fetchOpts: FetchOpts;
  write: (c: LdaGapCombo, filings: LdaFiling[]) => Promise<void>;
}): LdaGapEnv & { capHit: () => boolean; deadlineHit: () => boolean } {
  let gets = 0;
  let capHit = false;
  let deadlineHit = false;
  const { db } = o;
  // a planning read (a frontier, a count, a median, the keys) only leads to more GETs, so none starts past the deadline
  const plan = () => {
    if (o.deadlineMs !== undefined && Date.now() >= o.deadlineMs) {
      deadlineHit = true;
      throw new LdaGapStop("deadline");
    }
  };
  const READS = 2;
  const WRITES = 3;
  return {
    capHit: () => capHit,
    deadlineHit: () => deadlineHit,
    gets: () => gets,
    async get(c, sec, page) {
      if (o.maxGets !== undefined && gets >= o.maxGets) {
        capHit = true;
        throw new LdaGapStop("GET cap");
      }
      await sleep(o.pageDelayMs);
      if (o.deadlineMs !== undefined && Date.now() >= o.deadlineMs) {
        deadlineHit = true;
        throw new LdaGapStop("deadline");
      }
      if (o.quiet && ldaGapQuietWindow(Date.now())) throw new LdaGapStop("quiet window (12:50 to 1:15 AM MST)");
      const params = new URLSearchParams({
        filing_year: String(c.year),
        filing_type: c.type,
        ordering: "dt_posted",
        page_size: String(LDA_GAP_PAGE),
        filing_dt_posted_after: ldaGapIso(sec),
      });
      if (page > 1) params.set("page", String(page));
      gets++;
      let p: Page | null;
      try {
        p = await fetchPage(`${BASE}/filings/?${params.toString()}`, o.fetchOpts);
      } catch (e) {
        throw new LdaGapStop(`fetch error: ${(e as Error).message}`);
      }
      if (p === null) {
        deadlineHit = true;
        throw new LdaGapStop("deadline");
      }
      return { count: p.count, results: p.results };
    },
    async storeCount(c, a, b) {
      plan();
      const rs = await dbRetry("gaps.count", () =>
        db.execute({ sql: `SELECT COUNT(*) AS n FROM lda_filings WHERE ${GAP_WINDOW_SQL}`, args: gapWindowArgs(c, a, b) }),
      READS);
      return Number(rs.rows[0]?.n ?? 0);
    },
    async storeNth(c, a, b, k) {
      plan();
      const rs = await dbRetry("gaps.median", () =>
        db.execute({
          sql: `SELECT CAST(round((julianday(dt_posted) - 2440587.5) * 86400.0) AS INTEGER) AS ep FROM lda_filings
                 WHERE ${GAP_WINDOW_SQL} ORDER BY julianday(dt_posted) LIMIT 1 OFFSET ?`,
          args: [...gapWindowArgs(c, a, b), k],
        }),
      READS);
      const v = rs.rows[0]?.ep;
      return v === undefined || v === null ? null : Number(v);
    },
    async storeRows(c, a, b) {
      const rs = await dbRetry("gaps.rows", () =>
        db.execute({ sql: `SELECT filing_uuid, dt_posted FROM lda_filings WHERE ${GAP_WINDOW_SQL}`, args: gapWindowArgs(c, a, b) }),
      READS);
      return rs.rows.map((x) => ({ uuid: String(x.filing_uuid), dt: String(x.dt_posted) }));
    },
    async storedAnywhere(uuids) {
      const m = new Map<string, { combo: string; dt: string }>();
      for (let i = 0; i < uuids.length; i += 200) {
        const chunk = uuids.slice(i, i + 200);
        const rs = await dbRetry("gaps.where", () =>
          db.execute({
            sql: `SELECT filing_uuid, filing_year, filing_type, dt_posted FROM lda_filings WHERE filing_uuid IN (${chunk.map(() => "?").join(",")})`,
            args: chunk,
          }),
        READS);
        for (const x of rs.rows) m.set(String(x.filing_uuid), { combo: `${x.filing_year} ${x.filing_type}`, dt: String(x.dt_posted) });
      }
      return m;
    },
    async frontier(c) {
      plan();
      const rs = await dbRetry("gaps.frontier", () =>
        db.execute({
          sql: "SELECT MAX(dt_posted) AS mx, MIN(dt_posted) AS mn FROM lda_filings WHERE filing_year = ? AND filing_type = ?",
          args: [c.year, c.type],
        }),
      READS);
      const row = rs.rows[0];
      return row?.mx == null || row?.mn == null ? null : { maxDt: String(row.mx), minDt: String(row.mn) };
    },
    insert: (c, filings) => o.write(c, filings),
    async stamps() {
      plan();
      const rs = await dbRetry("gaps.stamps", () =>
        db.execute({
          sql: "SELECT key, value FROM sync_state WHERE substr(key, 1, ?) = ?",
          args: [LDA_GAP_KEY_PREFIX.length, LDA_GAP_KEY_PREFIX],
        }),
      READS);
      return new Map(rs.rows.map((x) => [String(x.key), String(x.value)]));
    },
    async stamp(c, at) {
      await dbRetry("gaps.stamp", () =>
        db.execute({
          sql: `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          args: [ldaGapKey(c), at, at],
        }),
      WRITES);
    },
  };
}

// Runs the lister on the store: from syncLda after the walk (deadline and cap set), or from the CLI's --gaps (neither,
// one GET a second, the quiet window held). Writes go through buildFilingStatements in one batch per window.
async function runGapLister(o: {
  db: Db;
  plan: LdaGapPlan;
  deadlineMs?: number;
  maxGets?: number;
  pageDelayMs: number;
  quiet: boolean;
  ids: { validBillIds: Set<string>; tailValidBillIds: Set<string> | null; tailYear: number | null; congress: number };
  ingestedAt: string;
  ingestedUuids: string[];
}): Promise<LdaGapsResult> {
  let fetchErrors = 0;
  let throttled429 = 0;
  let activities = 0;
  let billLinks = 0;
  const wouldInsert: { combo: string; uuid: string; dt: string }[] = [];
  const write = async (c: LdaGapCombo, filings: LdaFiling[]) => {
    if (o.plan.dry) {
      for (const f of filings) wouldInsert.push({ combo: ldaGapComboName(c), uuid: f.filing_uuid, dt: f.dt_posted });
      return;
    }
    const isTail = o.ids.tailYear !== null && c.year === o.ids.tailYear;
    const stmts: Stmt[] = [];
    for (const f of filings) {
      const b = buildFilingStatements(
        f,
        isTail && o.ids.tailValidBillIds ? o.ids.tailValidBillIds : o.ids.validBillIds,
        o.ingestedAt,
        isTail ? o.ids.congress - 1 : o.ids.congress,
      );
      stmts.push(...b.stmts);
      activities += b.activities;
      billLinks += b.billLinks;
    }
    await dbRetry("gaps.flush", () => o.db.batch(stmts, "write"), 3);
    o.ingestedUuids.push(...filings.map((f) => f.filing_uuid));
  };
  const env = ldaGapStoreEnv({
    db: o.db,
    deadlineMs: o.deadlineMs,
    maxGets: o.maxGets,
    pageDelayMs: o.pageDelayMs,
    quiet: o.quiet,
    fetchOpts: { onError: () => fetchErrors++, onThrottle: () => throttled429++, deadlineMs: o.deadlineMs },
    write,
  });
  const { error, ...read } = await ldaGapLister(env, o.plan);
  if (error !== undefined) console.error(`[lda] gaps: the lister stopped on an error: ${error}`);
  const all = [...read.daily, ...read.whole];
  return {
    dry: o.plan.dry,
    ...read,
    gets: env.gets(),
    reserveMs: LDA_GAP_RESERVE_MS,
    capHit: env.capHit(),
    deadlineHit: env.deadlineHit(),
    inserted: new Set(all.flatMap((r) => r.inserted)).size,
    activities,
    billLinks,
    unresolved: all.reduce((n, r) => n + r.unresolved.length, 0),
    storeOnly: [...new Set(all.flatMap((r) => r.storeOnly))],
    fetchErrors,
    throttled429,
    ...(error === undefined ? {} : { error }),
    ...(o.plan.dry ? { wouldInsert } : {}),
  };
}

export interface SyncLdaOptions {
  // Kept for logging/labelling; resume behavior is identical either way (both
  // derive the frontier from the DB). `backfill` just means "no deadline".
  backfill?: boolean;
  // Cron safety backstop. When reached, stop cleanly; the next run resumes from
  // the DB frontier with no gap. Manual backfill runs uncapped.
  deadlineMs?: number;
  // Pace between page fetches. Authed LDA tolerates ~40 rapid requests with no
  // 429 (HO 435 probe); the default was raised 100→400 (HO 435) to spread the DB
  // write load out — the throttle windows are load-rate-induced, not LDA-side.
  pageDelayMs?: number;
  // Backfill gentleness (HO 435). Every `cooldownEveryFilings` ingested, flush and
  // then pause `cooldownMs` so the sustained write load arrives in BURSTS with
  // recovery gaps — the ~3-min all-timeout windows are load-induced (the DB pings
  // clean at rest), so an intermittent load dodges what a continuous grind trips.
  // Applied ONLY in backfill mode (no deadline): the cron's small deltas rarely
  // reach the threshold and its 55s budget can't absorb a 45s pause.
  cooldownEveryFilings?: number;
  cooldownMs?: number;
  // Emit a line per combo start + every N pages (default 40).
  progressEveryPages?: number;
}

export async function syncLda(opts: SyncLdaOptions = {}): Promise<LdaSyncResult> {
  const {
    backfill = false,
    deadlineMs,
    pageDelayMs = 400,
    cooldownEveryFilings = 500,
    cooldownMs = 45_000,
    progressEveryPages = 40,
  } = opts;
  // Cooldowns only in an uncapped (backfill) run — see SyncLdaOptions.
  const cooldownsOn = !deadlineMs && cooldownMs > 0 && cooldownEveryFilings > 0;
  const db = getDb();
  const now = new Date();
  const congress = getCurrentCongress(now);
  // 119th → [2025, 2026]. Derives from congress so it advances with the cycle. HO 839 (838-ff-go.md
  // ruling 5): until Feb 15 of the current Congress's first year, inclusive, the year before leads the
  // list (lobbyingFilingYears), since its Q4 LD-2s are due Jan 20. Each (year, type) keeps its own floor,
  // so the tail's progress never touches the current years'.
  const { years, tailYear } = lobbyingFilingYears(now);

  const validBillIds = await loadValidBillIds(db, congress);
  // HO 839: the tail year's filings name the previous Congress's bills, stamped and checked against those.
  const tailValidBillIds = tailYear === null ? null : await loadValidBillIds(db, congress - 1);
  const ingestedAt = new Date().toISOString();
  const tail: LdaTailResult | undefined =
    tailYear === null
      ? undefined
      : { year: tailYear, congress: congress - 1, filingsUpserted: 0, activitiesUpserted: 0, billLinksUpserted: 0, combos: [] };

  // HO 598 — uuids written by THIS run, for the bounded completeness check.

  const ingestedUuids: string[] = [];

  let filingsUpserted = 0;
  let activitiesUpserted = 0;
  let billLinksUpserted = 0;
  let pagesFetched = 0;
  let fetchErrors = 0;
  let throttled429 = 0;
  let deadlineHit = false;
  let nextCooldownAt = cooldownEveryFilings; // next filings-count that triggers a rest
  const combos: string[] = [];
  // HO 842: the walk stops LDA_GAP_RESERVE_MS before the tick's deadline, so the gap lister after it gets at least
  // that long. Undefined with no deadline (the CLI), as before.
  const walkDeadline = ldaWalkDeadline(deadlineMs);
  const reached: LdaGapCombo[] = [];
  const fetchOpts: FetchOpts = {
    onError: () => fetchErrors++,
    onThrottle: () => throttled429++,
    // HO 580: inert in backfill (deadlineMs undefined). In cron mode, lets a
    // 429 whose retry-sleep would overrun the ceiling bail as a deadline pause.
    deadlineMs: walkDeadline,
  };

  // Buffer statements across filings and flush in chunks — one Turso round-trip
  // per filing would make the ~108k-filing backfill take hours. Flushes only at
  // filing boundaries (never mid-filing). Each flush retries with backoff via
  // dbRetry (idempotent writes).
  // FLUSH_AT=100 (HO 435, tuned down from 300): a 300-stmt write transaction
  // reliably blew the 10s boundedFetch cap when it landed inside a summarize-cron
  // write burst; a ~100-stmt batch is a shorter transaction that clears in the
  // gaps between the cron's individual writes, so a flush is far less likely to
  // collide fatally. Slightly finer crash-safety granularity, negligible write
  // amplification. Pairs with the widened dbRetry above.
  const FLUSH_AT = 100;
  const pending: Stmt[] = [];
  const flush = async () => {
    if (!pending.length) return;
    const chunk = pending.splice(0);
    await dbRetry("flush", () => db.batch(chunk, "write"));
  };

  outer: for (const year of years) {
    for (const type of FILING_TYPES) {
      // Resume frontier for this combo, derived from the DB.
      const { count: dbCount, maxDt, atFrontier } = await comboState(db, year, type);
      reached.push({ year, type });
      const skipMs = ms(maxDt); // the frontier; ldaAlreadyStored decides what's stored
      // HO 840: the server-side filter starts at the frontier's own instant less a
      // minute (ldaPostedAfter), to the second, so a busy boundary day isn't
      // re-listed; ldaAlreadyStored then dedups the overlap. Until HO 840 it was the
      // day BEFORE the frontier (HO 434 read the filter as date-granular). Omitted
      // when nothing is ingested yet (full scan).
      const postedAfter = ldaPostedAfter(maxDt);

      const params = new URLSearchParams({
        filing_year: String(year),
        filing_type: type,
        ordering: "dt_posted",
        page_size: "25",
      });
      if (postedAfter) params.set("filing_dt_posted_after", postedAfter);
      let url: string | null = `${BASE}/filings/?${params.toString()}`;

      // First page tells us the API total for this combo (validation: presence
      // isn't completeness — compare db vs api).
      let apiTotal = -1;
      let comboFilings = 0;
      let pagesInCombo = 0;
      let settled: string | null = null;

      while (url) {
        if (walkDeadline && Date.now() >= walkDeadline) {
          deadlineHit = true;
          await flush();
          break outer;
        }
        const page = await fetchPage(url, fetchOpts);
        // HO 580: null means a 429 retry-sleep would have crossed the deadline.
        // Take the SAME clean-pause path as the outer deadline check above —
        // deadlineHit, flush, resume from the DB frontier next run — never a
        // fetch error.
        if (page === null) {
          deadlineHit = true;
          await flush();
          break outer;
        }
        pagesFetched++;
        pagesInCombo++;
        if (apiTotal < 0) apiTotal = page.count;
        const isTail = tail !== undefined && year === tail.year;
        for (const f of page.results) {
          if (ldaAlreadyStored(ms(f.dt_posted), skipMs, f.filing_uuid, atFrontier)) continue; // dedup
          const { stmts, activities, billLinks } = buildFilingStatements(
            f,
            isTail && tailValidBillIds ? tailValidBillIds : validBillIds,
            ingestedAt,
            isTail ? congress - 1 : congress,
          );
          pending.push(...stmts);
          ingestedUuids.push(f.filing_uuid);
          filingsUpserted++;
          comboFilings++;
          activitiesUpserted += activities;
          billLinksUpserted += billLinks;
          if (isTail && tail) {
            tail.filingsUpserted++;
            tail.activitiesUpserted += activities;
            tail.billLinksUpserted += billLinks;
          }
        }
        if (pending.length >= FLUSH_AT) await flush();
        if (pagesInCombo % progressEveryPages === 0) {
          console.log(
            `[lda]   ${year} ${type}: ${pagesInCombo} pages, +${comboFilings} new (db-start=${dbCount}/${apiTotal})`,
          );
        }
        // Burst-and-rest (backfill only): after every cooldownEveryFilings
        // ingested, flush to a durable point and pause so the DB gets a recovery
        // gap between write bursts (the load-induced timeout-window mitigation).
        if (cooldownsOn && filingsUpserted >= nextCooldownAt) {
          await flush();
          console.log(
            `[lda]   cooldown ${(cooldownMs / 1000).toFixed(0)}s @ ${filingsUpserted} filings (DB recovery gap)`,
          );
          await sleep(cooldownMs);
          nextCooldownAt = filingsUpserted + cooldownEveryFilings;
        }
        url = page.next;
        // HO 840: a caught-up combo is passed over after its first page. When the API's count under this
        // request's filter equals the stored rows at or after the same instant, the later pages hold nothing new.
        // Read only when there IS a next page, so a one-page combo costs nothing more; never taken when the
        // stored count is below the API's (guard 5), or above it.
        if (url && pagesInCombo === 1 && postedAfter) {
          const since = await storedSince(db, year, type, postedAfter);
          if (since === apiTotal) {
            settled = `settled after page 1 (stored since ${postedAfter} ${since} = api ${apiTotal})`;
            url = null;
          }
        }
        if (url) await sleep(pageDelayMs);
      }
      await flush(); // durable at combo boundary

      const shortBy = apiTotal >= 0 ? apiTotal - dbCount : 0;
      const state =
        dbCount === 0
          ? "fresh"
          : shortBy > 0
            ? `resume (db ${dbCount} < api ${apiTotal}, short ${shortBy})`
            : `complete (db ${dbCount} >= api ${apiTotal})`;
      const line = `${year} ${type}: ${state}; from=${postedAfter ?? "start"}; +${comboFilings} ingested${settled ? `; ${settled}` : ""}`;
      combos.push(line);
      if (tail && year === tail.year) tail.combos.push(line);
      console.log(`[lda] ${line}`);
    }
  }
  await flush();

  // HO 842: the gap lister, from wherever the walk stopped until the tick's deadline. Only a run with a deadline (the
  // cron) runs it; the CLI's --gaps runs it alone (runLdaGaps). Its writes join ingestedUuids, so the check below
  // covers them too.
  let gaps: LdaGapsResult | undefined;
  if (deadlineMs !== undefined) {
    gaps = await runGapLister({
      db,
      plan: { tickStartMs: now.getTime(), combos: years.flatMap((year) => FILING_TYPES.map((type) => ({ year, type }))), daily: reached, whole: "due", dry: false },
      deadlineMs,
      maxGets: LDA_GAP_MAX_GETS,
      pageDelayMs,
      quiet: false,
      ids: { validBillIds, tailValidBillIds, tailYear, congress },
      ingestedAt,
      ingestedUuids,
    });
    console.log(
      `[lda] gaps: ${gaps.gets} GETs, ${gaps.inserted} inserted, ${gaps.unresolved} unresolved, store-only ${gaps.storeOnly.length}` +
        `${gaps.capHit ? ", cap hit" : ""}${gaps.deadlineHit ? ", deadline hit" : ""}; whole due ${gaps.wholeDue?.length ?? "unread"}, read ${gaps.whole.length}`,
    );
  }

  // HO 598 completeness check — see LdaSyncResult.namesUnreachable. Bounded to the
  // uuids this run wrote, chunked so a big backfill cannot build a monster IN().
  const namesUnreachable = await namesUnreachableFor(db, ingestedUuids);
  if (namesUnreachable > 0) {
    // Greppable prefix, the HO 595 `[participation] refresh-failed:` precedent —
    // a silent correctness gap needs a name a log search can find.
    console.error(
      `[lda] names-unreachable: ${namesUnreachable} filing(s) ingested this run are INVISIBLE to /lobbying search`,
    );
  }

  return {
    mode: backfill ? "backfill" : "incremental",
    filingsUpserted,
    activitiesUpserted,
    billLinksUpserted,
    pagesFetched,
    fetchErrors,
    throttled429,
    deadlineHit,
    combos,
    namesUnreachable,
    ...(tail ? { tail } : {}),
    ...(gaps ? { gaps } : {}),
  };
}

// HO 598's completeness check over the given uuids (see LdaSyncResult.namesUnreachable), chunked so a big run cannot
// build a monster IN(). Lifted out of syncLda at HO 842 so the CLI's --gaps runs it on its own writes.
async function namesUnreachableFor(db: Db, uuids: string[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < uuids.length; i += 400) {
    const chunk = uuids.slice(i, i + 400);
    const ph = chunk.map(() => "?").join(",");
    const rs = await dbRetry("names-completeness", () =>
      db.execute({
        sql: `SELECT COUNT(*) AS n FROM lda_filings f
               WHERE f.filing_uuid IN (${ph})
                 AND (NOT EXISTS (SELECT 1 FROM lda_names n
                        WHERE n.kind='r' AND n.entity_id=f.registrant_id AND n.name=f.registrant_name)
                   OR NOT EXISTS (SELECT 1 FROM lda_names n
                        WHERE n.kind='c' AND n.entity_id=f.client_id AND n.name=f.client_name))`,
        args: chunk,
      }),
    );
    n += Number((rs.rows[0] as Record<string, unknown>)?.n ?? 0);
  }
  return n;
}

// HO 842: the CLI's --gaps, the lister alone: no forward walk, no deadline and no GET cap, every named combo's daily
// window and then its whole pass with the weekly keys ignored (each written as its pass finishes), one GET a second
// by default, and nothing sent in the daily tick's slot (ldaGapQuietWindow). The one-off fill is this, run by hand.
// A dry run lists and classifies and writes nothing, the keys included.
export async function runLdaGaps(opts: {
  dry?: boolean;
  // "2026:Q2" form; every combo of the current filing years when empty
  combos?: string[];
  pageDelayMs?: number;
  onRead?: LdaGapPlan["onRead"];
} = {}): Promise<LdaGapsResult & { namesUnreachable: number }> {
  const dry = opts.dry ?? false;
  const db = getDb();
  const now = new Date();
  const congress = getCurrentCongress(now);
  const { years, tailYear } = lobbyingFilingYears(now);
  const all = years.flatMap((year) => FILING_TYPES.map((type) => ({ year, type })));
  let combos = all;
  if (opts.combos && opts.combos.length) {
    combos = opts.combos.map((s) => {
      const c = all.find((x) => `${x.year}:${x.type}` === s);
      if (!c) throw new Error(`--combo ${s} isn't one of ${all.map((x) => `${x.year}:${x.type}`).join(", ")}`);
      return c;
    });
  }
  // a dry run writes nothing, so it needs no bill ids
  const validBillIds = dry ? new Set<string>() : await loadValidBillIds(db, congress);
  const tailValidBillIds = dry || tailYear === null ? null : await loadValidBillIds(db, congress - 1);
  const ingestedUuids: string[] = [];
  const r = await runGapLister({
    db,
    plan: { tickStartMs: now.getTime(), combos, daily: combos, whole: "all", dry, onRead: opts.onRead },
    pageDelayMs: opts.pageDelayMs ?? 1000,
    quiet: true,
    ids: { validBillIds, tailValidBillIds, tailYear, congress },
    ingestedAt: now.toISOString(),
    ingestedUuids,
  });
  return { ...r, namesUnreachable: dry ? 0 : await namesUnreachableFor(db, ingestedUuids) };
}
