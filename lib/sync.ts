// HO 790: the bill sync. The frontier is a row in sync_state (`bills_frontier`, an ISO instant), not a derived
// MAX(update_date). A tick lists /bill/{congress} from it, `sort=updateDate asc`, in pages of 250 that overlap by 25
// (HO 754's meetings method, so an entry that shifts across a boundary while the walk runs is read twice and never
// zero times), and every listed entry goes into sync_queue keyed by bill id. When the listing reaches the end of the
// list the frontier moves to the instant the listing began, less a 15-minute margin; a listing cut by the deadline or
// by a failed page leaves the frontier where it was, and the next tick lists from there again. HO 858: a page reads
// through lib/congress-fetch.ts's fetchCongressJson, up to three attempts on 30, 45 and 60 s caps with waits of 2 and
// 20 s, its retries ending a minute before the deadline; a page fails once its attempts are spent, or at once on a 4xx.
// Then the tick drains the queue first in, first out: each bill's detail fetched and upserted, its row deleted. A
// failed fetch charges the row an attempt and leaves it for the next tick; the third drops it, named in the stats.
// HO 857: the cron's drain keeps six bills in flight on a 20 s clock each. A fetch that runs out that clock is counted
// and charges nothing, and a 429 past fetchJson's waits or an outage charges nothing either.
//
// Nothing on this path compares a listed date with a stored one. The list prints both dates as a bare day (HO 788 read
// 58,557 entries, none with a time), `fromDateTime` filters on updateDateIncludingText to the second, and the detail
// carries the instant, so every entry the filter returns is fetched and the upsert decides. Once a UTC day
// (`bills_wide_at`), after the frontier listing completes, a second listing from the frontier less 48 hours enqueues
// every entry it lists, whatever the stored day says: the self-heal for late indexing, so an update Congress.gov indexes
// under 48 hours late is fetched whether it falls on the stored day or a later one. It never moves the frontier, so it
// can't drop what the frontier listing took. RECORD: until HO 793 the wide listing passed over an entry whose stored
// day equalled its list day, and HO 791's sample (47 of 500) and HO 792's count (468 of 11,768 stored by the old sync)
// measured what comparing days had cost.
//
// /api/sync and `npm run sync` call runSync with the `live` queue. A pass run from the box enqueues with
// `source = 'backfill'` and drains that queue alone, so the cron's drain never reads it.
//
// HO 839 (838-ff-go.md ruling 5): for 21 days after a switch, the tick also lists the previous Congress,
// /bill/{current − 1}, after the current listing, so a 119th bill signed into law in mid-January (the
// President has ten days, Sundays excepted, from presentment) is fetched. Its progress is its own
// sync_state row (`bills_tail_frontier`: the tail's congress and frontier, as JSON), started from the
// frontier at the switch or 48 hours before it if that's lower (billsTailStart). It never moves
// `bills_frontier` or `bills_wide_at`, its entries go through the same drain, and it's bounded by the
// tick's deadline like the wide listing: what's left waits for the next tick.
//
// HO 840: the tail gets the wide listing's daily look-back. Once a UTC day (its own stamp,
// `bills_tail_wide_at`, billsTailLookBackDue), after the tail's listing completes, a second listing of
// /bill/{current − 1} from the tail's frontier less 48 hours enqueues every entry it lists, so a 119th update
// Congress.gov indexes late, after the tail has passed it, is still fetched. It moves no frontier (not
// `bills_frontier`, `bills_wide_at` or `bills_tail_frontier`), goes through the same drain, is cut by the
// same deadline, and runs only inside the tail's 21 days.
import { classifyCluster } from "./cluster-patterns";
import {
  billsTailLookBackDue,
  billsTailStart,
  congressTermDates,
  getCurrentCongress,
  ordinal,
  previousCongressTail,
} from "./congress";
import { congressAttempts, fetchCongressJson } from "./congress-fetch";
import { getDb } from "./db";
import { computeStageWithLaws, stageRank } from "./enums";
import { fetchError, redactSecrets } from "./redact";

// HO 790: the one seam, for the legs' stub on 127.0.0.1 (scripts/diagnostic/sync-frontier-790.ts). Unset everywhere
// else, so production reads Congress.gov.
const API_BASE = process.env.CONGRESS_API_BASE ?? "https://api.congress.gov/v3";
const PAGE_SIZE = 250;
// HO 790: each list page after the first starts 25 places before the previous one ended. An entry re-updated while
// the walk runs moves to the end of the asc list, which shifts every later entry left by one; 25 is the shift a
// boundary absorbs between two page reads.
const OVERLAP = 25;
// HO 790: a completed listing moves the frontier to its own start less this, so an entry Congress.gov indexes a few
// minutes behind its updateDateIncludingText is still listed by the next tick.
const FRONTIER_MARGIN_MS = 15 * 60_000;
// HO 790: the daily wide listing reaches this far behind the frontier.
const WIDE_WINDOW_MS = 48 * 60 * 60_000;
// HO 790: queue rows read per drain round, failed fetches a row may take before it's dropped, and the dropped ids
// a tick's stats carry. HO 857: a fetch that runs out its clock isn't a failed fetch here, so it never drops a row.
const DRAIN_BATCH = 500;
const MAX_ATTEMPTS = 3;
const DROPPED_CAP = 50;
const FRONTIER_KEY = "bills_frontier";
const WIDE_KEY = "bills_wide_at";
// HO 839: the previous Congress's tail, its window and its own progress row.
const TAIL_KEY = "bills_tail_frontier";
const TAIL_DAYS = 21;
// HO 840: the tail's daily look-back, its own stamp (the tail's bills_wide_at).
const TAIL_WIDE_KEY = "bills_tail_wide_at";
// HO 116: hard wall-clock cap per detail fetch, the HO 115 summarize pattern, so a hung Congress.gov call can't burn
// the cron tick. It read 15 s until HO 857, which set 20 s, committees' bill clock since HO 856: the 30 sync runs from
// Dec 17 MT failed 76 fetches, every one on this abort, and none of them dropped a row.
const PER_DETAIL_TIMEOUT_MS = 20_000;
// HO 857: the cron's drain keeps this many bills in flight, committees' WALK_CONCURRENCY. One at a time, the five runs
// from 11 AM MT Dec 23 each stopped on the budget, upserting 115 to 483. A pass from the box passes none and keeps
// one, so its reset cap stays exact.
export const DRAIN_CONCURRENCY = 6;
// HO 857: this many failed fetches with none landed is an outage, and the drain charges nothing (lib/committees-sync.ts's
// OUTAGE_MIN_FAILURES). Six workers in a bad hour could charge a whole queue, and three such runs would drop it.
const OUTAGE_MIN_FAILURES = 3;
// HO 858: a list page's three attempts through lib/congress-fetch.ts's fetchCongressJson, each attempt's cap, and the
// waits before the second and third. Until HO 858 a page had one attempt and no clock, and the runs at 11 AM, 5 PM and
// 11 PM MT Dec 25 each lost their first page to a 520, so nothing updated after 4:45 AM that day was listed until 5 AM
// Dec 26. The first cap is 30 s, twice the helper's own, since the first pages that answered from Dec 26 to 28 took
// about 11 to 74 s; the 20 s wait before the third is long since two of those 520s came back within about a second.
const LIST_CAPS_MS: readonly number[] = [30_000, 45_000, 60_000];
const LIST_BACKOFF_MS: readonly number[] = [2_000, 20_000];
// HO 858: a list page's retries end this long before the deadline, so the drain keeps its time. A page's first
// attempt always runs once the listing reaches it, and walkList starts none past the deadline, so a page ends by the
// deadline plus the first cap (270 s on the cron).
const LIST_RESERVE_MS = 60_000;

type LatestAction = { actionDate?: string; text?: string };
type Sponsor = {
  fullName?: string;
  party?: string;
  state?: string;
  bioguideId?: string;
};

type ListBill = {
  congress: number;
  type: string;
  number: string;
  url?: string;
  title: string;
  updateDate?: string;
  updateDateIncludingText?: string;
  latestAction?: LatestAction;
};

type DetailBill = {
  congress: number;
  type: string;
  number: string;
  title: string;
  introducedDate?: string;
  updateDate?: string;
  updateDateIncludingText?: string;
  latestAction?: LatestAction;
  sponsors?: Sponsor[];
  cosponsors?: { count?: number };
  textVersions?: { count?: number };
  summaries?: { count?: number };
  // HO 830: the laws a bill became, e.g. [{"number":"119-68","type":"Public Law"}];
  // absent until it has one. A listed law stages the bill `enacted`.
  laws?: Array<{ number?: string; type?: string }>;
};

type ListResponse = {
  bills?: ListBill[];
  pagination?: { count?: number; next?: string };
};

type DetailResponse = { bill?: DetailBill };

type QueueSource = "live" | "backfill";

export type SyncStats = {
  // Every list entry read, the overlap's repeats included.
  seen: number;
  upserted: number;
  // List entries with no date. Until HO 793 the wide listing's day compare also counted the entries it passed over.
  skipped: number;
  failed: number;
  // HO 116: detail fetches killed by the per-bill AbortController. Subset of
  // `failed`. HO 857: 22 of the 30 runs from Dec 17 MT counted some, 76 in all, on the 15s
  // clock one bill at a time. Since HO 857 such a fetch charges no attempt, and its row stays queued.
  timedOut: number;
  // HO 116: did the tick stop because deadlineMs was reached? Since HO 790 that
  // can happen in the listing (before a page) or in the drain (before a bill).
  budgetStopped: boolean;
  // The frontier listing's fromDateTime; empty when the tick only drains (`listing: false`).
  fromDateTime: string;
  // HO 790: the frontier as the tick read it and as it left it, and whether this tick wrote it first, from
  // MAX(update_date).
  frontierBefore: string | null;
  frontierAfter: string | null;
  bootstrapped: boolean;
  // HO 790: the frontier listing reached the end of the list; only then does the frontier move.
  listComplete: boolean;
  // HO 790: a list page that threw, redacted. The frontier stays and the tick goes on to the drain. HO 858: the page
  // reads through fetchCongressJson, so a 5xx, a timeout or a network failure on every attempt reads as the helper's
  // text, which names the listing, the offset and each attempt's outcome and no URL; a 4xx, or a 429 past the
  // helper's waits, ends the page at once with fetchError's text, its key removed.
  listError: string | null;
  // HO 858: attempts past the first across the tick's list pages, the tail's included.
  listRetries: number;
  // HO 790: list pages read across the tick's listings, and the frontier listing's own pagination.count.
  pages: number;
  listedCount: number | null;
  // HO 790: ids put into sync_queue that weren't already there.
  enqueued: number;
  // HO 790: the depth of the queue this tick drains (`source`), at the tick's start and end.
  queueBefore: number;
  queueAfter: number;
  // HO 790: rows deleted on their third failed fetch: the first 50 ids, and the count.
  dropped: string[];
  droppedCount: number;
  // HO 857: the drain stopped starting bills on a 429 past fetchJson's three waits; and OUTAGE_MIN_FAILURES or more
  // fetches failed with none landed. Neither charges an attempt.
  rateLimited: boolean;
  outage: boolean;
  // HO 790: the daily wide listing ran this tick, and reached the end of the list (which writes bills_wide_at).
  wide: boolean;
  wideComplete: boolean;
  // HO 839: the previous Congress's tail, present only in its 21-day window.
  tail?: BillsTailStats;
  // HO 790: writes that nulled a summary, on a new latest action or a new text version (Corey's ruling on backlog
  // :17), and of them those with a new action and those with a new text version (a write with both counts in each).
  resets: number;
  resetByAction: number;
  resetByText: number;
  // HO 790: the CRS summaries' count (every write where it moved; and the resets the CRS term alone caused, which
  // until HO 794 counted the resets a CRS term would add, since a new CRS summary didn't reset) and the title, which
  // the ruling counts and doesn't act on.
  crsMoved: number;
  crsOnly: number;
  titleMoved: number;
};

// HO 839: one tick's tail of the previous Congress.
export type BillsTailStats = {
  congress: number;
  // Where this tick's tail listing started, and the tail frontier it left.
  from: string;
  frontierAfter: string;
  // This tick wrote the tail's first frontier (billsTailStart).
  initialized: boolean;
  complete: boolean;
  // HO 840: the daily look-back ran this tick, from where (the tail's frontier less 48 hours), and reached the end
  // of the list (which writes bills_tail_wide_at). `pages` and `enqueued` count both of the tail's listings.
  wide: boolean;
  wideFrom: string | null;
  wideComplete: boolean;
  pages: number;
  enqueued: number;
  error: string | null;
};

function billId(congress: number, type: string, number: number | string): string {
  return `${congress}-${String(type).toLowerCase()}-${number}`;
}

function effectiveUpdate(b: { updateDateIncludingText?: string; updateDate?: string }): string | undefined {
  return b.updateDateIncludingText ?? b.updateDate;
}

// HO 857: a 429 past fetchJson's three waits. The key's hourly allowance is spent, which no bill caused, so the drain
// stops starting bills and charges none. HO 858: fetchJson reads the drain's details alone. A list page reads through
// fetchCongressJson, whose own three 429 waits end in fetchError's text, and the listing fails as any listing does.
class SyncRateLimitedError extends Error {}

async function fetchJson<T>(
  url: string,
  signal?: AbortSignal,
  attempt = 0,
): Promise<T> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (res.status === 429 && attempt < 3) {
    const wait = 2000 * (attempt + 1);
    console.warn(`rate limited, sleeping ${wait}ms`);
    await new Promise((r) => setTimeout(r, wait));
    return fetchJson<T>(url, signal, attempt + 1);
  }
  if (!res.ok) {
    const body = await res.text();
    const err = fetchError(url, res.status, body);
    if (res.status === 429) throw new SyncRateLimitedError(err.message);
    throw err;
  }
  return (await res.json()) as T;
}

// HO 839: the congress is the caller's, not read here: the tail lists the previous one.
function listUrl(congress: number, fromDateTime: string, offset: number, apiKey: string): string {
  const params = new URLSearchParams({
    fromDateTime,
    sort: "updateDate asc",
    limit: String(PAGE_SIZE),
    offset: String(offset),
    format: "json",
    api_key: apiKey,
  });
  return `${API_BASE}/bill/${congress}?${params.toString()}`;
}

function detailUrl(congress: number, type: string, number: string | number, apiKey: string): string {
  const params = new URLSearchParams({ format: "json", api_key: apiKey });
  return `${API_BASE}/bill/${congress}/${String(type).toLowerCase()}/${number}?${params.toString()}`;
}

function defaultFromDateTime(): string {
  const d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  return d.toISOString().replace(/\.\d+Z$/, "Z");
}

function normalizeDateTime(s: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00Z`;
  return s.replace(/\.\d+Z$/, "Z");
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

// HO 790: the frontier's bootstrap, read once, when sync_state has no bills_frontier. Until HO 790 this was every
// tick's fromDateTime.
async function getWatermark(db: ReturnType<typeof getDb>): Promise<string> {
  const r = await db.execute("SELECT MAX(update_date) AS m FROM bills");
  const m = r.rows[0]?.m as string | null | undefined;
  if (!m) return defaultFromDateTime();
  return normalizeDateTime(m);
}

// HO 790: the frontier and the wide listing's last day, read together once a tick. An absent frontier is bootstrapped
// from getWatermark and written, and the stats say so.
async function getFrontier(
  db: ReturnType<typeof getDb>,
  stats: SyncStats,
): Promise<{ frontier: string; wideAt: string | null }> {
  const r = await db.execute({
    sql: "SELECT key, value FROM sync_state WHERE key IN (?, ?)",
    args: [FRONTIER_KEY, WIDE_KEY],
  });
  const state = new Map(r.rows.map((row) => [row.key as string, row.value as string]));
  let frontier = state.get(FRONTIER_KEY);
  if (!frontier) {
    frontier = await getWatermark(db);
    await setSyncState(db, FRONTIER_KEY, frontier);
    stats.bootstrapped = true;
  }
  return { frontier, wideAt: state.get(WIDE_KEY) ?? null };
}

async function setSyncState(db: ReturnType<typeof getDb>, key: string, value: string): Promise<void> {
  await db.execute({
    sql: `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [key, value, new Date().toISOString()],
  });
}

async function setFrontier(db: ReturnType<typeof getDb>, instant: string): Promise<void> {
  await setSyncState(db, FRONTIER_KEY, instant);
}

// RECORD, HO 793: getStoredUpdates batched the stored update_date for a list page's ids in one SELECT (HO 116, which
// replaced a per-bill SELECT that cost ~8.5 s a page). HO 790 kept it for the wide listing's day compare, the one place
// the stored date was still read; HO 793 removed that compare, and the function with it.

async function queueDepth(db: ReturnType<typeof getDb>, source: QueueSource): Promise<number> {
  const r = await db.execute({ sql: "SELECT COUNT(*) AS n FROM sync_queue WHERE source = ?", args: [source] });
  return Number(r.rows[0]?.n ?? 0);
}

// HO 790: one list page's entries into sync_queue, in one statement. A row already queued keeps its enqueued_at and
// takes the later list day; a live listing takes over a backfill row, so the cron drains it first (either drain
// writes the same detail). Returns the ids that weren't queued before, read before the INSERT, since rowsAffected
// counts the conflict updates too.
async function enqueue(
  db: ReturnType<typeof getDb>,
  entries: Map<string, string>,
  source: QueueSource,
): Promise<number> {
  if (entries.size === 0) return 0;
  const ids = [...entries.keys()];
  const placeholders = ids.map(() => "?").join(",");
  const had = new Set(
    (await db.execute({ sql: `SELECT bill_id FROM sync_queue WHERE bill_id IN (${placeholders})`, args: ids })).rows.map(
      (row) => row.bill_id as string,
    ),
  );
  const now = new Date().toISOString();
  await db.execute({
    sql: `INSERT INTO sync_queue (bill_id, list_update_day, source, enqueued_at)
          VALUES ${ids.map(() => "(?, ?, ?, ?)").join(", ")}
          ON CONFLICT(bill_id) DO UPDATE SET
            list_update_day = MAX(excluded.list_update_day, sync_queue.list_update_day),
            source = CASE WHEN excluded.source = 'live' THEN 'live' ELSE sync_queue.source END`,
    args: ids.flatMap((id) => [id, entries.get(id)!, source, now]),
  });
  return ids.filter((id) => !had.has(id)).length;
}

// ── cosponsor_count is NOT written here, and the omission is deliberate ──────
// HO 677 gave the column ONE owner: /api/cron/bill-rosters, via
// lib/bill-rosters-refresh.ts, which writes it from the roster it just fetched.
// This is the HO 459 rule — a column omitted from an upsert is a permanent
// invariant on the sync, so it is stated here rather than discovered later by
// someone helpfully adding the field back.
//
// WHAT THIS SYNC USED TO DO, and why it was not enough: it wrote the column from
// the detail endpoint's $.cosponsors.count, which is the LIVE count at upsert
// time — so its writes were never wrong, they were merely infrequent. Measured
// at HO 677: of bills upserted within 7 days, 501 of 501 agreed with their
// roster; of the 1,905 that disagreed, ZERO had been upserted in that window,
// and the oldest carried an update_date from 2025-02-28. Cosponsors accrue
// without reliably moving updateDate, so no upsert fires and the column freezes.
// Re-adding the write would not fix that; it would restore a second writer for a
// value the refresh already owns.
//
// A NEW bill therefore carries NULL until the refresh's first check (its
// never-checked trigger is the priority band, so <= one ~3h tick). That window
// is deliberate: the panel gates its COSPONSORS row on `!= null`, so a
// not-yet-checked bill renders NO row rather than a total above no groups —
// absence over a wrong number, and a broken refresh fails VISIBLY instead of
// silently reverting to a frozen column.
const UPSERT_SQL = `
INSERT INTO bills (
  id, congress, bill_type, bill_number, title,
  introduced_date, latest_action_date, latest_action_text,
  sponsor_name, sponsor_party, sponsor_state, sponsor_bioguide_id,
  update_date, raw_json, cluster_id, changed_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  title = excluded.title,
  introduced_date = excluded.introduced_date,
  latest_action_date = excluded.latest_action_date,
  latest_action_text = excluded.latest_action_text,
  sponsor_name = excluded.sponsor_name,
  sponsor_party = excluded.sponsor_party,
  sponsor_state = excluded.sponsor_state,
  sponsor_bioguide_id = excluded.sponsor_bioguide_id,
  raw_json = excluded.raw_json,
  update_date = excluded.update_date,
  cluster_id = excluded.cluster_id,
  -- HO 753: the committee-bills walk keys on changed_at. Stamped on insert and
  -- when update_date moves; an unchanged rewrite leaves it alone. The same
  -- change resets the walk's failure count, so a bill set aside after five
  -- failed walks comes back when it changes. HO 790: it stays on update_date
  -- while the summary reset below moved off it, because a committee referral
  -- is metadata and the walk must see it.
  changed_at = CASE WHEN excluded.update_date != bills.update_date THEN excluded.changed_at ELSE bills.changed_at END,
  committee_walk_failures = CASE WHEN excluded.update_date != bills.update_date THEN 0 ELSE bills.committee_walk_failures END,
  -- HO 790: the seven summary columns reset on upsertBill's substantive flag,
  -- bound once per clause (? = 1): update_date moved AND the latest action, the
  -- text versions' count or the CRS summaries' count changed. Those are the
  -- three inputs of the summarizer's prompt besides the title (lib/summarize.ts:
  -- 217-220), so they are what a reset follows (HO 790, Corey's ruling on
  -- backlog :17, 2026-10-24, the action and the text; HO 794, Corey's ruling on
  -- the CRS line, 2026-10-28, the CRS summary). A subject, a cosponsor or a
  -- title moving update_date keeps the summary. Until HO 790 each clause tested
  -- excluded.update_date != bills.update_date (HO 115).
  summary = CASE WHEN ? = 1 THEN NULL ELSE bills.summary END,
  summary_model = CASE WHEN ? = 1 THEN NULL ELSE bills.summary_model END,
  summary_updated_at = CASE WHEN ? = 1 THEN NULL ELSE bills.summary_updated_at END,
  topics = CASE WHEN ? = 1 THEN NULL ELSE bills.topics END,
  is_ceremonial = CASE WHEN ? = 1 THEN NULL ELSE bills.is_ceremonial END,
  -- HO 115: a bill whose summary resets gets a fresh shot at summarization.
  -- Clear the failure timestamp and attempt counter so the 24h-skip clause in
  -- runSummarize doesn't strand a re-synced bill on its prior failure record.
  summarize_failed_at = CASE WHEN ? = 1 THEN NULL ELSE bills.summarize_failed_at END,
  summarize_attempts = CASE WHEN ? = 1 THEN 0 ELSE bills.summarize_attempts END,
  -- HO 383: keep STORED stage fresh the moment an action advances, before
  -- re-summarization, so non-gated stage views (/bills?stage=, the funnel) are
  -- correct in the gap window. The advance decision (real update_date change +
  -- monotonic-only) is computed in TS (see upsertBill) and passed as a single
  -- nullable stage arg: non-null = advance to it, null = keep bills.stage. The
  -- SET RHS all read the OLD row, so previous_stage captures the pre-advance
  -- stage. When sync advances here it also logs the transition (HO 232/239)
  -- right after the upsert, so the later re-summarization noops and never
  -- double-logs.
  previous_stage = CASE WHEN ? IS NOT NULL THEN bills.stage ELSE bills.previous_stage END,
  stage_observed_at = COALESCE(?, bills.stage_observed_at),
  stage = COALESCE(?, bills.stage)
`;

// HO 790: what one write did, for the drain's tally: whether the summary reset and why (since HO 794 a CRS move is
// one of the reasons), and the title move the ruling counts without acting on.
type UpsertResult = { substantive: boolean; byAction: boolean; byText: boolean; crsMoved: boolean; titleMoved: boolean };

// HO 790: a count the detail omits reads 0. Congress.gov leaves textVersions out until a bill has text (HO 790's
// STEP 0: 406 stored bills without it, none with a count of 0), so a first text version reads as a change and two
// absences don't.
function countOf(v: unknown): number {
  return v == null ? 0 : Number(v);
}

// HO 790: null when the detail carries no update date and nothing was written.
async function upsertBill(
  db: ReturnType<typeof getDb>,
  detail: DetailBill,
): Promise<UpsertResult | null> {
  const id = billId(detail.congress, detail.type, detail.number);
  const update = effectiveUpdate(detail);
  if (!update) {
    console.warn(`skipping ${id}: no update date in detail`);
    return null;
  }
  const sponsor = detail.sponsors?.[0];
  const billType = String(detail.type).toLowerCase();
  const clusterId = classifyCluster(detail.title, billType);

  // HO 383: decide whether this sync advances the stored stage. Read the prior
  // row first so we can (a) gate on a real update_date change (since HO 790 no
  // longer the summary's trigger, which also needs a new action or text) and
  // (b) advance monotonically only (never regress; the runner still owns
  // LLM-disagreement downgrades via its pending logic). A brand-new bill (no
  // prior row) keeps the INSERT default stage (NULL) and is staged by the
  // runner at first summary, exactly as before. HO 830: a bill whose detail
  // lists a law computes `enacted`, whatever its latest action says.
  const computedStage = computeStageWithLaws(detail.latestAction?.text ?? null, detail.laws);
  const prior = (
    await db.execute({
      sql: `SELECT stage, update_date, title, latest_action_date, latest_action_text,
                   json_extract(raw_json, '$.textVersions.count') AS text_versions,
                   json_extract(raw_json, '$.summaries.count') AS crs_summaries
            FROM bills WHERE id = ?`,
      args: [id],
    })
  ).rows[0];
  const priorStage = (prior?.stage as string | null) ?? null;
  const updateMoved = prior !== undefined && (prior.update_date as string | null) !== update;
  const stageAdvanced = updateMoved && stageRank(computedStage) > stageRank(priorStage);

  // HO 790: the summary reset (UPSERT_SQL) follows the latest action and the text versions, the two inputs of the
  // summarizer's prompt the ruling names; the CRS count and the title are read for the tally only.
  let byAction = false;
  let byText = false;
  let crsMoved = false;
  let titleMoved = false;
  if (prior !== undefined && updateMoved) {
    byAction =
      (prior.latest_action_date as string | null) !== (detail.latestAction?.actionDate ?? null) ||
      (prior.latest_action_text as string | null) !== (detail.latestAction?.text ?? null);
    byText = countOf(prior.text_versions) !== countOf(detail.textVersions?.count);
    crsMoved = countOf(prior.crs_summaries) !== countOf(detail.summaries?.count);
    titleMoved = (prior.title as string | null) !== detail.title;
  }
  const substantive = byAction || byText || crsMoved;
  const stageObservedAt = stageAdvanced ? new Date().toISOString() : null;
  const newStageArg = stageAdvanced ? computedStage : null;

  await db.execute({
    sql: UPSERT_SQL,
    args: [
      id,
      detail.congress,
      billType,
      Number(detail.number),
      detail.title,
      detail.introducedDate ?? null,
      detail.latestAction?.actionDate ?? null,
      detail.latestAction?.text ?? null,
      sponsor?.fullName ?? null,
      sponsor?.party ?? null,
      sponsor?.state ?? null,
      sponsor?.bioguideId ?? null,
      update,
      JSON.stringify(detail),
      clusterId,
      // HO 753 changed_at: written on insert, or when update_date moved (UPSERT_SQL).
      new Date().toISOString(),
      // HO 790: the summary reset's flag, once for each of its seven clauses (UPSERT_SQL).
      ...Array<number>(7).fill(substantive ? 1 : 0),
      // HO 383 stage trio (previous_stage gate, stage_observed_at, stage).
      newStageArg,
      stageObservedAt,
      newStageArg,
    ],
  });

  // HO 383: append the transition log (HO 232) when sync is the first to observe
  // the advance. Same shape/timestamp as the runner's write, so a transition is
  // logged exactly once regardless of which path sees it first.
  if (stageAdvanced) {
    await db.execute({
      // HO 635: writes the observation stamp under the name that describes it.
      // The one-release dual-write of the old `changed_at` column ended with the
      // contract migration that dropped it.
      sql: `INSERT INTO stage_transitions (bill_id, from_stage, to_stage, observed_at)
            VALUES (?, ?, ?, ?)`,
      args: [id, priorStage, computedStage, stageObservedAt],
    });
  }
  return { substantive, byAction, byText, crsMoved, titleMoved };
}

export type RunSyncOptions = {
  // An explicit start for the frontier listing. It never moves the frontier, and it turns the automatic wide listing
  // off.
  fromDateTime?: string;
  /**
   * HO 116: absolute epoch-millis past which runSync stops *starting* new
   * work: checked before each list page and before each queued bill. The
   * per-detail AbortController bounds each bill's fetch in flight on top of
   * this, mirroring runSummarize's pattern: 15s until HO 857, 20s since, with
   * six bills in flight on the cron. A bill's store writes after its fetch
   * take no clock. HO 790: the route passes
   * `routeStart + 240_000` inside its 290s soft timeout, so trades still run
   * after the sync. What a tick doesn't reach stays queued for the next one.
   */
  deadlineMs?: number;
  // HO 790: the daily wide listing. true runs it, false never; unset (the route) runs it when bills_wide_at is
  // absent or its UTC date is before today's, unless fromDateTime is given.
  wide?: boolean;
  // HO 790: the queue this run labels its listings with and drains. Default `live`; a pass from the box uses
  // `backfill`.
  source?: QueueSource;
  // HO 790: false skips the listings and the frontier, so the run only drains (the pass's mode). Default true.
  listing?: boolean;
  // HO 790: the drain stops starting new bills once `resets` reaches this; the pass's pace cap. Unset on the route.
  maxResets?: number;
  // HO 790: the list pages' overlap, default 25. The legs set 0 as the control (scripts/diagnostic/sync-frontier-790.ts);
  // nothing else should.
  overlap?: number;
  // HO 793: the drain's order, default `fifo`. `listDay` is the order before HO 793 (oldest list day first), kept only
  // as leg O's control (scripts/diagnostic/sync-frontier-790.ts); nothing else should set it.
  drainOrder?: "fifo" | "listDay";
  // HO 857: bills in flight at once in the drain, default 1. The route passes DRAIN_CONCURRENCY. A pass from the box
  // passes none, so it keeps one bill in flight and its reset cap stays exact.
  concurrency?: number;
  // HO 857: one detail fetch's clock, default PER_DETAIL_TIMEOUT_MS. Only scripts/check-sync-drain.ts sets it.
  detailTimeoutMs?: number;
  // HO 858: a list page's attempts, default LIST_CAPS_MS, LIST_BACKOFF_MS and LIST_RESERVE_MS. Only
  // scripts/check-sync-listing.ts sets it.
  listPlan?: ListPlan;
};

type ListPlan = { capsMs: readonly number[]; backoffMs: readonly number[]; reserveMs: number };
const LIST_PLAN: ListPlan = { capsMs: LIST_CAPS_MS, backoffMs: LIST_BACKOFF_MS, reserveMs: LIST_RESERVE_MS };

// HO 790: one listing from `from` to the end of the list, every entry into the queue (since HO 793 the wide listing's
// too). Returns whether it reached the end, which a cut or a thrown page doesn't. HO 839: `congress` is the one listed
// (the tail's is the previous one). HO 858: `name` (frontier, wide, tail or tail look-back) labels the pages' lines and
// errors, and `plan` holds a page's attempts; the retries end `plan.reserveMs` before the deadline.
async function walkList(
  db: ReturnType<typeof getDb>,
  apiKey: string,
  from: string,
  cfg: { overlap: number; deadlineMs?: number; source: QueueSource; wide: boolean; congress: number; name: string; plan: ListPlan },
  stats: SyncStats,
): Promise<boolean> {
  let offset = 0;
  try {
    while (true) {
      if (cfg.deadlineMs !== undefined && Date.now() >= cfg.deadlineMs) {
        stats.budgetStopped = true;
        console.log(`budget reached before list page offset=${offset}; the listing from ${from} is cut`);
        return false;
      }
      const got = await fetchCongressJson<ListResponse>(listUrl(cfg.congress, from, offset, apiKey), {
        label: `bills ${cfg.congress} ${cfg.name} list offset ${offset}`,
        deadlineMs: cfg.deadlineMs === undefined ? undefined : cfg.deadlineMs - cfg.plan.reserveMs,
        capsMs: cfg.plan.capsMs,
        backoffMs: cfg.plan.backoffMs,
      });
      stats.listRetries += got.attempts - 1;
      const page = got.data;
      stats.pages++;
      if (offset === 0 && !cfg.wide) stats.listedCount = page.pagination?.count ?? null;
      const bills = page.bills ?? [];
      console.log(`list from ${from} offset=${offset}: ${bills.length} bills`);

      // id → list day; the later day wins if a page names an id twice.
      const entries = new Map<string, string>();
      for (const lb of bills) {
        stats.seen++;
        const id = billId(lb.congress, lb.type, lb.number);
        const listUpdate = effectiveUpdate(lb);
        if (!listUpdate) {
          console.warn(`skip ${id}: list entry has no update date`);
          stats.skipped++;
          continue;
        }
        const day = listUpdate.slice(0, 10);
        const prev = entries.get(id);
        if (prev === undefined || day > prev) entries.set(id, day);
      }
      stats.enqueued += await enqueue(db, entries, cfg.source);

      if (bills.length < PAGE_SIZE) return true;
      offset += PAGE_SIZE - cfg.overlap;
    }
  } catch (err) {
    stats.listRetries += congressAttempts(err) - 1;
    stats.listError = redactSecrets((err as Error).message);
    console.error(`list from ${from} failed at offset=${offset}: ${stats.listError}`);
    return false;
  }
}

// HO 857: the attempt a failed fetch owes its row, which `charge` writes after the drain.
type Charge = { id: string; attempts: number; error: string };

// HO 790: drain one queued bill. HO 857: it writes no attempt itself. It returns the Charge a failed fetch owes,
// `rateLimited` on a 429 past fetchJson's waits, or null for a bill that landed or ran out its clock.
async function drainOne(
  db: ReturnType<typeof getDb>,
  apiKey: string,
  row: { id: string; attempts: number },
  source: QueueSource,
  stats: SyncStats,
  timeoutMs: number,
): Promise<Charge | "rateLimited" | null> {
  const { id } = row;
  const [congress, type, number] = id.split("-");
  let error: string | null = null;
  // HO 116: the detail fetch is bounded by an AbortController, runSummarize's shape: 15s until HO 857, `timeoutMs`
  // since (PER_DETAIL_TIMEOUT_MS on the cron). `ac.signal.aborted` after a throw from the fetch means the timer
  // fired; that bill counts as timedOut (subset of failed), and its queue row stays for the next tick, since HO 857
  // uncharged. The clock is the fetch's alone: it's cleared once the detail is read, so a slow store write after it
  // is charged as a store failure and never reads as a timeout.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let answered = false;
  try {
    const detailRes = await fetchJson<DetailResponse>(
      detailUrl(Number(congress), type ?? "", number ?? "", apiKey),
      ac.signal,
    );
    answered = true;
    clearTimeout(timer);
    const detail = detailRes.bill;
    if (!detail) {
      console.warn(`skip ${id}: detail response missing bill`);
      error = "detail response missing bill";
    } else {
      const result = await upsertBill(db, detail);
      if (result === null) {
        error = "no update date in detail";
      } else {
        stats.upserted++;
        if (result.substantive) stats.resets++;
        if (result.byAction) stats.resetByAction++;
        if (result.byText) stats.resetByText++;
        if (result.crsMoved) stats.crsMoved++;
        if (result.crsMoved && !result.byAction && !result.byText) stats.crsOnly++;
        if (result.titleMoved) stats.titleMoved++;
        // Scoped to the drain's own source: a live listing that took this row over while the bill was in flight
        // keeps it, and the cron fetches it again.
        await db.execute({ sql: "DELETE FROM sync_queue WHERE bill_id = ? AND source = ?", args: [id, source] });
      }
    }
  } catch (err) {
    if (err instanceof SyncRateLimitedError) {
      console.warn(`rate limited on ${id}; the drain stops, and nothing is charged`);
      return "rateLimited";
    }
    if (!answered && ac.signal.aborted) {
      stats.failed++;
      stats.timedOut++;
      console.warn(`timeout ${id}: detail exceeded ${timeoutMs}ms; it stays queued, uncharged`);
      return null;
    }
    console.error(`failed ${id}:`, (err as Error).message);
    error = redactSecrets((err as Error).message);
  } finally {
    clearTimeout(timer);
  }
  if (error === null) return null;
  stats.failed++;
  return { id, attempts: row.attempts + 1, error };
}

// HO 857: one failed fetch's attempt, written after the drain: the third deletes the row, named in the stats.
async function charge(db: ReturnType<typeof getDb>, c: Charge, source: QueueSource, stats: SyncStats): Promise<void> {
  if (c.attempts >= MAX_ATTEMPTS) {
    await db.execute({ sql: "DELETE FROM sync_queue WHERE bill_id = ? AND source = ?", args: [c.id, source] });
    stats.droppedCount++;
    if (stats.dropped.length < DROPPED_CAP) stats.dropped.push(c.id);
    console.warn(`dropped ${c.id} from the queue after ${c.attempts} failed fetches: ${c.error}`);
  } else {
    await db.execute({
      sql: "UPDATE sync_queue SET attempts = ?, last_error = ? WHERE bill_id = ? AND source = ?",
      args: [c.attempts, c.error.slice(0, 300), c.id, source],
    });
  }
}

// HO 790: the drain, in rounds of DRAIN_BATCH until the queue is empty, the deadline arrives or the reset cap is
// reached. Each round reads past the previous one's last row, so a row that failed this tick waits for the next.
// HO 793: first in, first out (`enqueued_at, list_update_day, bill_id`). The frontier listing enqueues before the wide
// listing, so on the wide tick the fresh entries drain ahead of the window's re-reads, which oldest list day first
// would put ahead of them. A backfill run stamps one enqueued_at for all its rows, so they still drain by list day.
async function drain(
  db: ReturnType<typeof getDb>,
  apiKey: string,
  cfg: { source: QueueSource; deadlineMs?: number; maxResets?: number; order?: "fifo" | "listDay"; concurrency?: number; timeoutMs?: number },
  stats: SyncStats,
): Promise<void> {
  const fifo = (cfg.order ?? "fifo") === "fifo";
  const cols = fifo ? "enqueued_at, list_update_day, bill_id" : "list_update_day, enqueued_at, bill_id";
  let cursor: [string, string, string] | null = null;
  let stop = false;
  const charges: Charge[] = [];
  while (!stop) {
    const r = await db.execute(
      cursor === null
        ? {
            sql: `SELECT bill_id, list_update_day, enqueued_at, attempts FROM sync_queue
                  WHERE source = ? AND attempts < ?
                  ORDER BY ${cols} LIMIT ?`,
            args: [cfg.source, MAX_ATTEMPTS, DRAIN_BATCH],
          }
        : {
            sql: `SELECT bill_id, list_update_day, enqueued_at, attempts FROM sync_queue
                  WHERE source = ? AND attempts < ? AND (${cols}) > (?, ?, ?)
                  ORDER BY ${cols} LIMIT ?`,
            args: [cfg.source, MAX_ATTEMPTS, ...cursor, DRAIN_BATCH],
          },
    );
    // HO 857: `concurrency` workers take the round's rows in its order. The deadline, the reset cap and a 429 each set
    // `stop`, which ends the starts, and a bill already in flight in another worker runs to its own end and lands.
    // A round no stop cut started every row, so the next round reads past its last row, as before HO 857.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!stop && next < r.rows.length) {
        // Checked before starting any bill, so what can push us past `deadlineMs` is a bill already in flight: its
        // fetch, which ends by `deadlineMs` plus the per-detail clock, and its store writes after it, which no clock bounds.
        if (cfg.deadlineMs !== undefined && Date.now() >= cfg.deadlineMs) {
          stats.budgetStopped = true;
          stop = true;
          console.log(`budget reached after ${stats.upserted + stats.failed} queued bill(s); the rest wait for the next tick`);
          return;
        }
        if (cfg.maxResets !== undefined && stats.resets >= cfg.maxResets) {
          stop = true;
          console.log(`reset cap ${cfg.maxResets} reached; the drain stops starting bills`);
          return;
        }
        const row = r.rows[next++]!;
        const out = await drainOne(db, apiKey, { id: row.bill_id as string, attempts: Number(row.attempts) }, cfg.source, stats, cfg.timeoutMs ?? PER_DETAIL_TIMEOUT_MS);
        if (out === "rateLimited") {
          stats.rateLimited = true;
          stop = true;
        } else if (out) charges.push(out);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, cfg.concurrency ?? 1) }, worker));
    const last = r.rows[r.rows.length - 1];
    if (last) {
      const id = last.bill_id as string;
      cursor = fifo
        ? [last.enqueued_at as string, last.list_update_day as string, id]
        : [last.list_update_day as string, last.enqueued_at as string, id];
    }
    if (r.rows.length < DRAIN_BATCH) break;
  }
  // HO 857: the attempts are charged here, after the drain, once the outage test has read. A run in which
  // OUTAGE_MIN_FAILURES or more fetches failed and none landed charges none, committees' rule.
  stats.outage = stats.upserted === 0 && stats.failed >= OUTAGE_MIN_FAILURES;
  if (stats.outage) console.warn(`${stats.failed} fetches failed and none landed: an outage, and nothing is charged`);
  else for (const c of charges) await charge(db, c, cfg.source, stats);
}

// HO 839: the previous Congress's tail, run after the current listing. Its frontier is its own sync_state row,
// keyed by the tail's congress, so a row left from an earlier switch starts over. It writes only that row, and
// (HO 840) the look-back's stamp.
async function runTail(
  db: ReturnType<typeof getDb>,
  apiKey: string,
  tailCongress: number,
  frontierAtTickStart: string,
  cfg: { overlap: number; deadlineMs?: number; source: QueueSource; now: Date; wide?: boolean; plan: ListPlan },
  stats: SyncStats,
): Promise<BillsTailStats> {
  const r = await db.execute({
    sql: "SELECT key, value FROM sync_state WHERE key IN (?, ?)",
    args: [TAIL_KEY, TAIL_WIDE_KEY],
  });
  const rowOf = (k: string) => r.rows.find((x) => String(x.key) === k)?.value;
  let stored: { congress?: number; frontier?: string } | null = null;
  try {
    stored = JSON.parse(String(rowOf(TAIL_KEY) ?? "null")) as { congress?: number; frontier?: string } | null;
  } catch {
    stored = null;
  }
  const wideAt = rowOf(TAIL_WIDE_KEY);
  let from: string;
  let initialized = false;
  if (stored && stored.congress === tailCongress && typeof stored.frontier === "string") {
    from = stored.frontier;
  } else {
    from = billsTailStart(frontierAtTickStart, congressTermDates(tailCongress + 1).start.getTime());
    await setSyncState(db, TAIL_KEY, JSON.stringify({ congress: tailCongress, frontier: from }));
    initialized = true;
  }
  console.log(`tail of the ${ordinal(tailCongress)} listed since ${from}${initialized ? " (first in this window)" : ""}`);
  const pagesBefore = stats.pages;
  const enqueuedBefore = stats.enqueued;
  // The tail's own error is what its walk leaves in a cleared listError; the current listing's is put back after.
  const errorBefore = stats.listError;
  stats.listError = null;
  const startedAt = Date.now();
  const complete = await walkList(
    db,
    apiKey,
    from,
    { overlap: cfg.overlap, deadlineMs: cfg.deadlineMs, source: cfg.source, wide: true, congress: tailCongress, name: "tail", plan: cfg.plan },
    stats,
  );
  let frontierAfter = from;
  if (complete) {
    frontierAfter = isoSeconds(startedAt - FRONTIER_MARGIN_MS);
    await setSyncState(db, TAIL_KEY, JSON.stringify({ congress: tailCongress, frontier: frontierAfter }));
  }
  // HO 840: the daily look-back, after a completed tail listing, as the current Congress's wide listing follows its
  // frontier listing: from the tail's frontier at the tick's start less 48 hours. It moves no frontier, and its
  // stamp is written only when it reaches the end of the list, so a cut one runs again on the next tick.
  // `opts.wide` decides it as it decides the wide listing (`npm run sync` passes false without --wide).
  let wide = false;
  let wideFrom: string | null = null;
  let wideComplete = false;
  if (complete && (cfg.wide ?? billsTailLookBackDue(cfg.now, wideAt == null ? null : String(wideAt), TAIL_DAYS))) {
    wide = true;
    wideFrom = isoSeconds(Date.parse(normalizeDateTime(from)) - WIDE_WINDOW_MS);
    console.log(`tail look-back of the ${ordinal(tailCongress)} since ${wideFrom}: every entry it lists`);
    wideComplete = await walkList(
      db,
      apiKey,
      wideFrom,
      { overlap: cfg.overlap, deadlineMs: cfg.deadlineMs, source: cfg.source, wide: true, congress: tailCongress, name: "tail look-back", plan: cfg.plan },
      stats,
    );
    if (wideComplete) await setSyncState(db, TAIL_WIDE_KEY, new Date().toISOString());
  }
  // A failed tail listing returns false, so the look-back doesn't run: the error is one listing's or the other's.
  const error = stats.listError;
  stats.listError = errorBefore;
  return {
    congress: tailCongress,
    from,
    frontierAfter,
    initialized,
    complete,
    wide,
    wideFrom,
    wideComplete,
    pages: stats.pages - pagesBefore,
    enqueued: stats.enqueued - enqueuedBefore,
    error,
  };
}

export async function runSync(opts: RunSyncOptions = {}): Promise<SyncStats> {
  const apiKey = process.env.CONGRESS_API_KEY;
  if (!apiKey) throw new Error("CONGRESS_API_KEY is not set");
  const db = getDb();

  const deadlineMs = opts.deadlineMs;
  const source: QueueSource = opts.source ?? "live";
  const overlap = opts.overlap ?? OVERLAP;
  const plan = opts.listPlan ?? LIST_PLAN;
  // HO 839: one reading of the clock per tick, for the listing's congress and the tail's window.
  const now = new Date();
  const congress = getCurrentCongress(now);
  const stats: SyncStats = {
    seen: 0,
    upserted: 0,
    skipped: 0,
    failed: 0,
    timedOut: 0,
    budgetStopped: false,
    fromDateTime: "",
    frontierBefore: null,
    frontierAfter: null,
    bootstrapped: false,
    listComplete: false,
    listError: null,
    listRetries: 0,
    pages: 0,
    listedCount: null,
    enqueued: 0,
    queueBefore: 0,
    queueAfter: 0,
    dropped: [],
    droppedCount: 0,
    rateLimited: false,
    outage: false,
    wide: false,
    wideComplete: false,
    resets: 0,
    resetByAction: 0,
    resetByText: 0,
    crsMoved: 0,
    crsOnly: 0,
    titleMoved: 0,
  };
  stats.queueBefore = await queueDepth(db, source);

  // RECORD, HO 116's caveat and what retired it. Until HO 790 this function listed `updateDate desc` from
  // MAX(update_date) and wrote each bill as it went, and HO 116 wrote down what that cost: on a partial tick the
  // watermark advanced to the freshest bill written, and the older changes further down that tick's list fell below
  // the next tick's fromDateTime, "skipped until they update again on their own". It named the resolution,
  // `updateDate asc` plus an explicit cursor in `sync_state`, and deferred it "until evidence calls for it". The
  // evidence came at HO 752 (3 of 200 sampled committee-walked bills behind) and at HO 788 (8,287 of 19,127 stored
  // bills behind, 43.3%, 8,021 of them first owed by a tick that stopped). HO 790 built the resolution it named, with
  // a queue between the listing and the writes.
  if (opts.listing ?? true) {
    const explicit = opts.fromDateTime !== undefined;
    const { frontier, wideAt } = await getFrontier(db, stats);
    stats.frontierBefore = frontier;
    stats.frontierAfter = frontier;
    const from = opts.fromDateTime ?? frontier;
    stats.fromDateTime = from;
    console.log(
      `syncing bills listed since ${from}${explicit ? ` (explicit; the frontier ${frontier} stays)` : ""}` +
        (deadlineMs ? ` deadline=${new Date(deadlineMs).toISOString()}` : ""),
    );

    const listingStartedAt = Date.now();
    stats.listComplete = await walkList(db, apiKey, from, { overlap, deadlineMs, source, wide: false, congress, name: "frontier", plan }, stats);
    if (stats.listComplete && !explicit) {
      const next = isoSeconds(listingStartedAt - FRONTIER_MARGIN_MS);
      await setFrontier(db, next);
      stats.frontierAfter = next;
    }

    const today = new Date().toISOString().slice(0, 10);
    const wide = opts.wide ?? (!explicit && (wideAt === null || wideAt.slice(0, 10) < today));
    if (wide && stats.listComplete) {
      stats.wide = true;
      const wideFrom = isoSeconds(Date.parse(normalizeDateTime(from)) - WIDE_WINDOW_MS);
      console.log(`wide listing since ${wideFrom}: every entry it lists`);
      stats.wideComplete = await walkList(db, apiKey, wideFrom, { overlap, deadlineMs, source, wide: true, congress, name: "wide", plan }, stats);
      if (stats.wideComplete) await setSyncState(db, WIDE_KEY, new Date().toISOString());
    }

    // HO 839: the previous Congress's tail, in its window, after the current listing. Not on an explicit
    // fromDateTime (a run by hand), as the wide listing isn't.
    const tail = explicit ? null : previousCongressTail(now, TAIL_DAYS);
    if (tail) {
      stats.tail = await runTail(db, apiKey, tail.congress, frontier, { overlap, deadlineMs, source, now, wide: opts.wide, plan }, stats);
    }
  }

  await drain(db, apiKey, { source, deadlineMs, maxResets: opts.maxResets, order: opts.drainOrder, concurrency: opts.concurrency, timeoutMs: opts.detailTimeoutMs }, stats);
  stats.queueAfter = await queueDepth(db, source);

  console.log(
    `done: seen=${stats.seen} enqueued=${stats.enqueued} upserted=${stats.upserted} resets=${stats.resets} ` +
      `skipped=${stats.skipped} failed=${stats.failed} timeout=${stats.timedOut} dropped=${stats.droppedCount} ` +
      `queue=${stats.queueBefore}→${stats.queueAfter} listComplete=${stats.listComplete} listRetries=${stats.listRetries} wide=${stats.wide} ` +
      `frontier=${stats.frontierBefore}→${stats.frontierAfter} budgetStopped=${stats.budgetStopped}` +
      (stats.listError ? ` listError=${stats.listError}` : ""),
  );
  return stats;
}
