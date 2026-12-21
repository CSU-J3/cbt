import { unstable_cache } from "next/cache";
import { CAUCUS_CONFIG, type CaucusOrg } from "./caucus-config";
import type { CronRunStatus } from "./cron-log";
import { CLUSTER_IDS, CLUSTER_PATTERNS } from "./cluster-patterns";
import {
  enactedLawsSource,
  getCurrentCongress,
  lawsComparisonPair,
  SCORES_CONGRESS_SQL,
  weekOfSession,
} from "./congress";
import { getDb } from "./db";
import { readIncumbentOnBallot, type IncumbentOnBallotReading } from "./incumbent-on-ballot";
import { readRaceResult, type RaceResultReading } from "./race-result";
import { DIRECT_SOURCE_URLS } from "./race-ratings-scrape";
import { RUNOFF_SEAT_JOIN } from "./runoff-seat";
import { readIncumbentQualifiers, type IncumbentQualifier } from "./incumbent-qualifier";
import {
  readBallotNews,
  readGeneralBallots,
  readMemberFacts,
  readPalestinePools,
  readRaceResults,
  readRecentRaceMoves,
  type BallotNewsItem,
  type GeneralBallots,
  type MemberFacts,
  type PalestinePools,
  type RaceResultWithMarks,
} from "./electoral-general";
import { normName } from "./ballot-incumbent";
import { electionDay, formatBillId } from "./format";
import { clockNowMs } from "./clock";
import { SENATE_AMDT_QUESTION_LIKE, parseSenateAmendmentNumber } from "./amendment-vote-key";
import {
  SENATE_MOTION_RESIDUAL,
  classifyMotion,
  parseMotionAmendmentNumber,
  motionOutcome,
  motionFate,
  type MotionClass,
} from "./amendment-motion-key";
import type { NominationDisposition } from "./nominations-sync";
import {
  aggregateBillDrill,
  hydrateFilings,
  LDA_BILL_DRILL_KEY,
  LDA_ROLLUP_KEY,
  LDA_TOP_FIRMS_KEY,
  LDA_TOPIC_CROSSWALK_KEY,
  rowToFilingSummary,
  type BillDrill,
  type BillDrillBlob,
  type FilingSummary,
  type IssueDrill,
  type IssueStat,
  type LobbyingRollup,
  type LobbyingStats,
  type TopFirm,
  type TopFirmsBlob,
  type TopicCrosswalkBlob,
  type TopicCrosswalkRow,
} from "./lda-rollup";
import { senateClassForCycle } from "./derive-term";
import { median } from "./median";
import { RECORDED_VOTE_DOC_SQL } from "./meeting-documents";
import {
  type BallotRow,
  type ContestRow,
  type RosterRow,
  type TargetStatus,
  classifyTarget,
} from "./pac-target-status";
import { auth } from "../auth";
import {
  type EnactedBill,
  queryEnactedPriorWeekCount,
  queryEnactedThisWeek,
} from "./enacted-this-week";
import {
  MARKET_SYMBOLS,
  type MarketCadence,
  type MarketFormat,
  type MarketGroup,
} from "./markets";
import {
  ALLOWED_STAGES_SET,
  ALLOWED_TOPICS,
  ALLOWED_TOPICS_SET,
  type Stage,
  type Topic,
} from "./enums";
import { NEWS_CONFIDENCE_FLOOR } from "./report-generation";
import type { ChamberControl, KalshiOdds } from "./kalshi";
import type { PolymarketOdds } from "./polymarket";
import { SEARCH_TABS, type SearchTab } from "./search-tabs";

// HO 130: media-attention column. JOIN-at-read pattern reused across every
// feed-shaped query (getFeedBills, getStaleBills, getStageChanges,
// getPresidentBills, getWatchlistBills). One subquery materialized per
// statement; trivial at current news_mentions volume (~100 rows). Constants
// live here so a window/floor change is a one-file edit.
const MENTION_WINDOW_DAYS = 7;
const MENTION_SUBQUERY = `LEFT JOIN (
  SELECT bill_id, COUNT(*) AS n
  FROM news_mentions
  WHERE published_at >= datetime('now', '-${MENTION_WINDOW_DAYS} days')
    AND match_confidence >= ${NEWS_CONFIDENCE_FLOOR}
  GROUP BY bill_id
) nm ON nm.bill_id = bills.id`;
const MENTION_SELECT = "COALESCE(nm.n, 0) AS mention_count_7d";

// HO 300: sponsor member-data enrichment for the v2 feed sponsor card — the same
// LEFT JOIN + columns getFeedBills carries (HO 188/192/194), added to the v2 feed
// queries (getStageChanges / getStaleBills / getNewBillsThisWeek) so the MOVERS /
// TOP STALLS / NEW rows get the sponsor's photo, natural name, district, and
// cosponsor count (rowToFeedBill reads these when present). The members PK join is
// 1:1 so it never multiplies rows; it does NOT disturb the bills INDEXED BY hint.
// The other consumers of these queries (/changes, /stale, ActivityTicker) just
// gain the same enrichment, harmlessly.
const SPONSOR_ENRICH_SELECT = `bills.sponsor_bioguide_id, bills.cosponsor_count,
      msp.depiction_url AS sponsor_depiction_url,
      msp.first_name AS sponsor_first_name,
      msp.last_name AS sponsor_last_name,
      msp.district AS sponsor_district`;
const SPONSOR_ENRICH_JOIN =
  "LEFT JOIN members msp ON msp.bioguide_id = bills.sponsor_bioguide_id";

export const STALE_DAYS = 60;
export const STALE_FILTER_STAGES = [
  "introduced",
  "committee",
  "floor",
  "other_chamber",
] as const;
const STALE_FILTER_STAGES_SET = new Set<string>(STALE_FILTER_STAGES);
// HO 833: the stages whose /stale row list walks idx_bills_latest_action in date
// order; every other single stage seeks idx_bills_summary_stage_stale.
// staleBillsQuery's comment gives the rule and the readings.
export const STALE_DATE_WALK_STAGES = ["committee"] as const;
const STALE_DATE_WALK_STAGES_SET = new Set<string>(STALE_DATE_WALK_STAGES);

// HO 350: the /stale DEFAULT group (no explicit ?stage). "Past committee" =
// advanced past the committee wall, enacted excluded (became law, not stalled).
// president is in the legislative-order sort but currently holds 0 bills.
export const STALE_PAST_COMMITTEE_STAGES = [
  "floor",
  "other_chamber",
  "president",
] as const;

export type FeedBill = {
  id: string;
  congress: number;
  bill_type: string;
  bill_number: number;
  title: string;
  sponsor_name: string | null;
  sponsor_party: string | null;
  sponsor_state: string | null;
  introduced_date: string | null;
  latest_action_date: string | null;
  latest_action_text: string | null;
  update_date: string;
  summary: string | null;
  topics: string | null;
  stage: string | null;
  previous_stage?: string | null;
  stage_observed_at?: string | null;
  // HO 130: news-mentions count in the trailing 7d window, gated by
  // NEWS_CONFIDENCE_FLOOR. 0 when the bill has no high-confidence press;
  // every feed-shape query joins news_mentions to populate it.
  mentionCount7d?: number;
  // HO 188: expanded-panel enrichment columns. Optional + undefined-safe in
  // rowToFeedBill, so feed-shape queries that don't SELECT them (/stale,
  // /changes, /watchlist today) degrade to null — the sponsor link / cosponsor
  // count simply don't render there. getFeedBills (/bills) selects both.
  sponsor_bioguide_id?: string | null;
  cosponsor_count?: number | null;
  // HO 192: sponsor photo for the expanded-panel hover card. LEFT JOIN'd from
  // members.depiction_url in getFeedBills only; undefined-safe in rowToFeedBill
  // so other feed-shape queries degrade to null (no card off /bills).
  sponsor_depiction_url?: string | null;
  // HO 194: clean member fields for the refined card's text (natural-order
  // name + district). Same getFeedBills-only JOIN; sponsor_name's "Last, First
  // [bracket]" is too noisy to parse (suffixes/nicknames), so thread the real
  // columns. district is NULL for Senate and House at-large (chamber resolves
  // the two via bill_type).
  sponsor_first_name?: string | null;
  sponsor_last_name?: string | null;
  sponsor_district?: number | null;
  // HO 371: true when the bill has ≥1 committee_bills hearing row. Selected
  // (via a correlated EXISTS) by getStaleBills ONLY, for the /stale momentum
  // overlay's HEARD badge; undefined-safe in rowToFeedBill so every other
  // feed-shape query degrades to undefined (no badge off /stale).
  heard?: boolean;
};

export type BillDetail = FeedBill & {
  raw_json: string;
  summary_model: string | null;
  summary_updated_at: string | null;
};

export const SORT_KEYS = ["action", "introduced"] as const;
export type SortKey = (typeof SORT_KEYS)[number];
const SORT_KEYS_SET = new Set<string>(SORT_KEYS);

export const CHAMBERS = ["house", "senate"] as const;
export type Chamber = (typeof CHAMBERS)[number];
const CHAMBERS_SET = new Set<string>(CHAMBERS);

const HOUSE_BILL_TYPES = "'hr','hjres','hconres','hres'";
const SENATE_BILL_TYPES = "'s','sjres','sconres','sres'";
// HO 823: the types that can become law. A simple or concurrent resolution
// can't, and an adopted one stores at `floor` as finished business, so the
// stale reads take these four only.
const LAW_ELIGIBLE_BILL_TYPES = "'hr','s','hjres','sjres'";

export type FeedFilters = {
  topics?: string[];
  stage?: string;
  q?: string;
  sponsor?: string;
  sort?: SortKey;
  chamber?: Chamber;
  includeCeremonial?: boolean;
  cluster?: string;
  // HO 151: set to "asc" when /bills?stage=president is the sole stage and
  // no explicit ?sort is provided — preserves the legacy /president
  // oldest-at-desk-first ordering. Internal-only; never written by URL
  // params and not surfaced in SortDropdown.
  direction?: "asc";
};

export type PartyKey = "R" | "D" | "I";

// HO 335: types `Sponsor` and `SponsorFilters`, plus buildSponsorWhere and the
// getSponsors / getSponsorCount / getSponsorsRanked / getSponsorPassRates helpers
// (further down), deleted as dead code — orphaned by the HO 328 members/committees
// merge. The live sponsor surface is getSponsorStats / getSponsorTopTopics /
// getSponsorRecentBills (the /members?expanded card) and getSponsorStates.

export function normalizePartyVariant(party: string | null): PartyKey | null {
  if (!party) return null;
  const upper = party.trim().toUpperCase();
  if (upper === "R") return "R";
  if (upper === "D") return "D";
  return "I";
}

function normalizeBillIdQuery(q: string): string {
  return q.toLowerCase().replace(/[\s-]/g, "");
}

// HO 338: `opts.prefix` qualifies every bill-column reference (e.g. "bills.") so
// the same clauses can ride the FTS join in getFeedBills, where `summary` /
// `title` / `sponsor_name` are otherwise ambiguous against bills_fts's shadow
// columns. `opts.skipQ` omits the title/summary LIKE: the q path matches via
// bills_fts MATCH instead (see getFeedBills). Both default off, so every other
// caller (getStaleBills, getStageChanges, the count helpers) is byte-unchanged.
function buildFeedWhere(
  filters: FeedFilters,
  opts: { prefix?: string; skipQ?: boolean } = {},
): {
  clauses: string[];
  args: (string | number)[];
} {
  const p = opts.prefix ?? "";
  // Intentional: feed hides un-summarized rows (they read as broken to users).
  // Header counts derive from this same WHERE, so the displayed total always
  // matches what the feed renders. Don't drop without picking a placeholder UX.
  const clauses: string[] = [`${p}summary IS NOT NULL`];
  const args: (string | number)[] = [];

  if (filters.stage) {
    clauses.push(`${p}stage = ?`);
    args.push(filters.stage);
  }

  if (filters.sponsor) {
    clauses.push(`(${p}sponsor_bioguide_id = ? OR ${p}sponsor_name = ?)`);
    args.push(filters.sponsor, filters.sponsor);
  }

  if (filters.topics && filters.topics.length > 0) {
    const topicClauses = filters.topics.map(() => `${p}topics LIKE ?`);
    clauses.push(`(${topicClauses.join(" OR ")})`);
    for (const t of filters.topics) {
      args.push(`%"${t}"%`);
    }
  }

  const q = filters.q?.trim();
  if (q && !opts.skipQ) {
    const like = `%${q.toLowerCase()}%`;
    const idLike = `%${normalizeBillIdQuery(q)}%`;
    clauses.push(
      `(LOWER(${p}id) LIKE ? OR LOWER(${p}title) LIKE ? OR LOWER(${p}sponsor_name) LIKE ? OR LOWER(${p}summary) LIKE ? OR REPLACE(LOWER(${p}id), '-', '') LIKE ?)`,
    );
    args.push(like, like, like, like, idLike);
  }

  if (filters.chamber === "house") {
    clauses.push(`${p}bill_type IN (${HOUSE_BILL_TYPES})`);
  } else if (filters.chamber === "senate") {
    clauses.push(`${p}bill_type IN (${SENATE_BILL_TYPES})`);
  }

  // Cluster filter bypasses the ceremonial gate: most clusters are mostly
  // ceremonial, and opting into a cluster means asking to see all of it.
  if (filters.cluster) {
    clauses.push(`${p}cluster_id = ?`);
    args.push(filters.cluster);
  } else if (!filters.includeCeremonial) {
    // Hide ceremonial bills by default. NULL (unclassified) treated as visible
    // so the dashboard doesn't go dark during backfill.
    clauses.push(`(${p}is_ceremonial = 0 OR ${p}is_ceremonial IS NULL)`);
  }

  return { clauses, args };
}

export function sanitizeTopics(input: string | undefined): string[] {
  if (!input) return [];
  return input
    .split(",")
    .map((t) => t.trim())
    .filter((t) => ALLOWED_TOPICS_SET.has(t));
}

export function sanitizeStage(input: string | undefined): Stage | undefined {
  if (!input) return undefined;
  return ALLOWED_STAGES_SET.has(input) ? (input as Stage) : undefined;
}

// Single-topic validation for the dashboard's ?topics= param. The feed uses
// sanitizeTopics (plural, comma-split); the dashboard takes one topic for v1.
export function sanitizeTopic(input: string | undefined): Topic | undefined {
  if (!input) return undefined;
  return ALLOWED_TOPICS_SET.has(input) ? (input as Topic) : undefined;
}

export function sanitizeStaleStage(
  input: string | undefined,
): string | undefined {
  if (!input) return undefined;
  return STALE_FILTER_STAGES_SET.has(input) ? input : undefined;
}

export function sanitizeSort(raw: string | null | undefined): SortKey {
  if (raw && SORT_KEYS_SET.has(raw)) return raw as SortKey;
  return "action";
}

export function sanitizeChamber(
  raw: string | null | undefined,
): Chamber | undefined {
  if (raw && CHAMBERS_SET.has(raw)) return raw as Chamber;
  return undefined;
}

export function sanitizeIncludeCeremonial(
  raw: string | null | undefined,
): boolean {
  return raw === "1";
}

// HO 710: the /electoral cycle switch. The toggle's segments and the sanitizer
// read this one constant, so those two cannot drift apart. That is ALL the
// constant buys: a third cycle is NOT a one-line change, because the surface
// branches on `cycle === 2028` in app/electoral/page.tsx and that branch's
// description hard-codes 34, Class 3, the 120th Congress and the 2026 deciding
// contest.
// 2026 is the DEFAULT and the default is the ABSENCE of the param (HO 690) —
// bare /electoral is 2026, so anything unrecognized falls back to it rather
// than erroring or rendering an empty cycle.
export const ELECTORAL_CYCLES = [2026, 2028] as const;
export type ElectoralCycle = (typeof ELECTORAL_CYCLES)[number];

export function sanitizeCycle(raw: string | null | undefined): ElectoralCycle {
  const n = Number(raw);
  return (ELECTORAL_CYCLES as readonly number[]).includes(n)
    ? (n as ElectoralCycle)
    : 2026;
}

// HO 130: validates `?bill=` for the /news filter. Format is
// `<congress>-<billtype>-<number>`, e.g. `119-hr-1234`. Lowercase normalized.
// Invalid → undefined so the page falls back to the unfiltered view.
const BILL_ID_RE = /^[0-9]{1,4}-[a-z]+-[0-9]+$/;
export function sanitizeBillId(
  raw: string | null | undefined,
): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return BILL_ID_RE.test(normalized) ? normalized : undefined;
}

export function sanitizeClusterId(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  return CLUSTER_IDS.has(raw) ? raw : undefined;
}

// HO 350 — stage-led /stale. buildFeedWhere already adds `stage = ?` when the
// user picks a stage from the dropdown; only when NO stage is picked do we apply
// the default PAST COMMITTEE group (floor/other_chamber/president). The 60-day
// staleness gate stays (subtitle: "STALLED 60+ DAYS"). Procedural housekeeping
// is filtered unless includeProcedural — frozen IDs OR the recurring
// "Electing Members…" title pattern, minus the blocklist.
//
// HO 823 — the stall count is bills only. Every stale read (the default group,
// a picked stage, the TOP STALLS badge, /welcome's Stalls panel) takes the four
// types that can become law, LAW_ELIGIBLE_BILL_TYPES. "Stalled" means a measure
// that could become law and hasn't moved; a simple or concurrent resolution
// can't, and an adopted one stores at `floor` as finished business (most of the
// 157 resolutions in the Nov 17 read were). One clause, composed with the
// chamber's, so no surface disagrees with another. The procedural filter above
// is gone: every row it matched was a resolution (13 frozen ids, the "electing
// members%" family, both blocklist ids), so under bills only it matched 0 on
// prod at 66bd819 and INCLUDE PROCEDURAL changed no row. Deleted with it:
// lib/stale-procedural.ts, components/ProceduralToggle.tsx and
// scripts/diagnostic/stale-procedural-350.ts.
export function buildStaleWhere(filters: FeedFilters): {
  clauses: string[];
  args: (string | number)[];
} {
  const { clauses, args } = buildFeedWhere(filters);
  clauses.push("latest_action_date IS NOT NULL");
  clauses.push(`latest_action_date < date('now', '-${STALE_DAYS} days')`);
  clauses.push(`bill_type IN (${LAW_ELIGIBLE_BILL_TYPES})`);

  if (!filters.stage) {
    const placeholders = STALE_PAST_COMMITTEE_STAGES.map(() => "?").join(", ");
    clauses.push(`stage IN (${placeholders})`);
    for (const s of STALE_PAST_COMMITTEE_STAGES) args.push(s);
  }

  return { clauses, args };
}

export type FeedStats = {
  total: number;
  lastUpdated: string | null;
};

// Global "X bills · updated Y" counter shown in HeaderBar on every page.
// Cached for 1h because (a) the sync cron writes every 6h (`0 */6`), and (b) the
// sync route calls revalidateTag("bills") on success so post-sync hits
// see fresh numbers immediately. Step 0 measured this query at 1.5-3s; the
// HeaderBar runs on every page render, so caching it removes the dominant
// per-request cost across the entire dashboard.
export const getFeedStats = unstable_cache(
  async (
    includeCeremonial: boolean = false,
    cluster?: string,
  ): Promise<FeedStats> => {
    const db = getDb();
    const { clauses, args } = buildFeedWhere({ includeCeremonial, cluster });
    // HO 277: force the partial covering index idx_bills_summary_feed
    // (is_ceremonial, update_date) WHERE summary IS NOT NULL. This count runs in
    // HeaderBar on every inner page; the statless Turso planner otherwise drives
    // off idx_bills_is_ceremonial (MULTI-INDEX OR over the fat bills table) —
    // measured 12.1s cold against prod, the residual /members 500 (digest
    // 4101894172). `summary IS NOT NULL` is buildFeedWhere's always-present base
    // clause, so the partial index is always usable. EXCEPTION: a ?cluster=
    // filter bypasses the ceremonial gate and is far more selective on
    // idx_bills_cluster_id, so skip the hint there (don't force a partial-index
    // scan + row-fetch when a selective index exists).
    const fromHint = cluster ? "" : " INDEXED BY idx_bills_summary_feed";
    const r = await db.execute({
      sql: `SELECT COUNT(*) AS total, MAX(update_date) AS last
            FROM bills${fromHint} WHERE ${clauses.join(" AND ")}`,
      args,
    });
    const row = r.rows[0];
    return {
      total: Number(row?.total ?? 0),
      lastUpdated: (row?.last as string | null) ?? null,
    };
  },
  ["getFeedStats"],
  { revalidate: 3600, tags: ["bills"] },
);

// Pipeline order, top-to-bottom, for the dashboard stage funnel.
const FUNNEL_STAGES: Stage[] = [
  "introduced",
  "committee",
  "floor",
  "other_chamber",
  "president",
  "enacted",
];

// Click-to-filter state for the dashboard panes (handoff 56). Single value
// each; the dashboard accepts a strict subset of feed-shaped params.
export type DashboardFilters = {
  stage?: Stage;
  topic?: Topic;
};

export type StageDistribution = {
  stage: Stage;
  count: number;
  percentage: number; // 0-100, of total substantive on-path bills
};

// Feeds the dashboard's stage funnel. Counts substantive (non-ceremonial)
// bills per on-path stage; `offPath` is the substantive bills with stage
// 'other' or NULL. Tagged "bills" so the sync cron's revalidateTag flushes it.
//
// `filters.topic` re-shapes the funnel to the stage distribution *within*
// that topic. `filters.stage` is NOT applied here — a single-bar funnel is
// useless; it only drives the component's selection state. unstable_cache
// keys on the args, so each filter variant gets its own cache slot.
export const getStageDistribution = unstable_cache(
  async (
    filters?: DashboardFilters,
    // HO 253: gate on `summary IS NOT NULL` for the v2 read path so the v2
    // masthead's four stage segments and the v2 body's stage chart sum to the
    // same summary-gated corpus total as getCorpusStats(true). `/` calls this
    // ungated, unchanged. No new args in the SQL — the clause is a literal — so
    // the existing placeholder/arg ordering is untouched.
    summaryGated = false,
  ): Promise<{
    bars: StageDistribution[];
    offPath: number;
    total: number;
  }> => {
    const db = getDb();
    const topic = filters?.topic;
    const topicClause = topic
      ? " AND EXISTS (SELECT 1 FROM json_each(bills.topics) WHERE value = ?)"
      : "";
    const topicArgs = topic ? [topic] : [];
    const summaryClause = summaryGated ? " AND summary IS NOT NULL" : "";
    // HO 278: force the partial covering index idx_bills_summary_stage
    // (stage, is_ceremonial) WHERE summary IS NOT NULL on the v2 gated path. The
    // statless planner otherwise picks idx_bills_dash_stage (no `summary` column →
    // MULTI-INDEX OR + TEMP-B-TREE GROUP BY, row-fetch for summary). The
    // stage-leading partial index makes the GROUP BY index-only AND pre-ordered
    // (no temp b-tree); 860ms → 32ms. Gated-only — the ungated `/` call lacks the
    // `summary IS NOT NULL` clause the partial index requires.
    //
    // HO 382: when a TOPIC filter is active (the /?topics= stage funnel rebasing),
    // the EXISTS(json_each(topics)) clause has no usable column on
    // idx_bills_summary_stage, so topics was row-fetched over the whole ~15k corpus
    // (defense 28s → the /?topics= filtered-view 500). Swap to
    // idx_bills_summary_stage_topics (stage, is_ceremonial, topics): the EXISTS
    // fanout reads topics index-resident while stage still serves the GROUP BY
    // (defense 28s → 0.6s, every topic tens of ms). Topic-absent keeps the bare
    // idx_bills_summary_stage. Both gated-only (partial summary index).
    const fromHint = summaryGated
      ? topic
        ? " INDEXED BY idx_bills_summary_stage_topics"
        : " INDEXED BY idx_bills_summary_stage"
      : "";

    const placeholders = FUNNEL_STAGES.map(() => "?").join(", ");
    const rs = await db.execute({
      sql: `SELECT stage, COUNT(*) AS count
            FROM bills${fromHint}
            WHERE (is_ceremonial = 0 OR is_ceremonial IS NULL)
              AND stage IN (${placeholders})${summaryClause}${topicClause}
            GROUP BY stage`,
      args: [...FUNNEL_STAGES, ...topicArgs],
    });
    const counts = new Map<string, number>();
    for (const r of rs.rows) {
      counts.set(r.stage as string, Number(r.count ?? 0));
    }
    const total = FUNNEL_STAGES.reduce(
      (sum, s) => sum + (counts.get(s) ?? 0),
      0,
    );
    const bars: StageDistribution[] = FUNNEL_STAGES.map((stage) => {
      const count = counts.get(stage) ?? 0;
      return {
        stage,
        count,
        percentage: total > 0 ? (count / total) * 100 : 0,
      };
    });

    const offRs = await db.execute({
      // HO 278: same idx_bills_summary_stage hint (leading stage covers the
      // 'other'/NULL range index-only on the gated path).
      sql: `SELECT COUNT(*) AS n FROM bills${fromHint}
            WHERE (is_ceremonial = 0 OR is_ceremonial IS NULL)
              AND (stage = 'other' OR stage IS NULL)${summaryClause}${topicClause}`,
      args: [...topicArgs],
    });
    return {
      bars,
      offPath: Number(offRs.rows[0]?.n ?? 0),
      total,
    };
  },
  ["getStageDistribution"],
  { revalidate: 3600, tags: ["bills"] },
);

export type CorpusStats = {
  total: number; // total non-ceremonial bills
  // HO 807: the ISO start of the newest /api/sync run that isn't `error` or
  // `orphaned` (it was MAX(update_date), Congress.gov's clock on the newest
  // bill it changed, not the time CT synced).
  lastSync: string | null;
};

// Feeds the dashboard HeaderBar's "N bills tracked · last sync HH:MM MT" line.
//
// HO 807: `lastSync` is CT's own sync, read from cron_runs in the same batch as
// the count. A `running` row counts: the route flushes `bills` mid-run
// (app/api/sync/route.ts, after runSync and before the wrapper writes the row's
// status), so the read that flush triggers sees this run as `running`, and
// reading `success` alone would cache the previous run's time for up to an hour.
// A `timeout` comes after the bills step, so it counts too. An `error` or
// `orphaned` run isn't a sync.
//
// HO 253: `summaryGated` is the v2 corpus-count predicate. `/`'s HomeHeader calls
// this with no arg (non-ceremonial, summary-or-not — the pre-existing dashboard
// number); Dashboard v2 calls getCorpusStats(true) to add `summary IS NOT NULL`,
// matching buildFeedWhere so the v2 readout agrees with the inner pages it links
// to. unstable_cache keys on the arg, so the two variants get separate slots and
// the live `/` number is untouched.
export const getCorpusStats = unstable_cache(
  async (summaryGated = false): Promise<CorpusStats> => {
    const db = getDb();
    const summaryClause = summaryGated ? " AND summary IS NOT NULL" : "";
    // HO 278: the v2 gated path (getCorpusStats(true)) is the same summary-gated
    // COUNT+MAX as getFeedStats — the statless planner otherwise drives off
    // idx_bills_is_ceremonial (MULTI-INDEX OR over the fat table, ~6.9s cold, the
    // v2→`/` swap blocker — v2 is now `/`). Force the 277 partial index idx_bills_summary_feed
    // (is_ceremonial, update_date) WHERE summary IS NOT NULL → index-only COUNT+MAX
    // (6.9s → 34ms; EXPLAIN: SCAN USING INDEX). ONLY on the gated path — the
    // ungated `/` call has no `summary IS NOT NULL` clause, so the partial index
    // is unusable there (would be "no query solution"). HO 807: MAX(update_date)
    // left this statement (lastSync reads cron_runs), so the hint serves the
    // COUNT alone.
    const fromHint = summaryGated ? " INDEXED BY idx_bills_summary_feed" : "";
    const [countRs, syncRs] = await db.batch(
      [
        `SELECT COUNT(*) AS total
         FROM bills${fromHint}
         WHERE (is_ceremonial = 0 OR is_ceremonial IS NULL)${summaryClause}`,
        `SELECT started_at FROM cron_runs
         WHERE route = '/api/sync' AND status NOT IN ('error', 'orphaned')
         ORDER BY started_at DESC LIMIT 1`,
      ],
      "read",
    );
    return {
      total: Number(countRs?.rows[0]?.total ?? 0),
      lastSync: (syncRs?.rows[0]?.started_at as string | null | undefined) ?? null,
    };
  },
  ["getCorpusStats"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 244: non-ceremonial bills introduced in the trailing 7 days — the NEW
// BILLS metric on the dashboard weekly band. Same non-ceremonial convention as
// the other dashboard aggregates; deliberately NOT summary-gated (a brand-new
// introduction is usually unsummarized, and the band counts arrivals, not
// summarized arrivals). Cached, tag "bills".
//
// HO 642: optional trailing `chamber`, for the dashboard feed panel's chamber
// selector. It moves in lockstep with getNewBillsThisWeek below — that helper's
// own comment says its predicate is EXACTLY this one so the tab label can't drift
// from the rows, and changing one is the drift that comment exists to prevent.
// `chamber` joins the unstable_cache key, so house / senate / undefined are three
// entries per query rather than a rewrite of the existing one.
export const getNewBillsThisWeekCount = unstable_cache(
  async (chamber?: Chamber): Promise<number> => {
    const db = getDb();
    // The bill_type predicate is additive to the forced index below, not a
    // replacement for the date constraint the hint depends on (HO 246).
    const chamberClause =
      chamber === "house"
        ? ` AND bill_type IN (${HOUSE_BILL_TYPES})`
        : chamber === "senate"
          ? ` AND bill_type IN (${SENATE_BILL_TYPES})`
          : "";
    // HO 246: forced INDEXED BY idx_bills_introduced_date (introduced_date,
    // is_ceremonial). Turso is statless (no ANALYZE), so without the hint the
    // planner drives off idx_bills_is_ceremonial — the (=0 OR IS NULL) OR
    // matches ~every row, so it post-filters introduced_date over ~16k rows
    // (~6.8s warm, tipping the 10s DB_REQUEST_TIMEOUT cold: the HO 245
    // cold-start 500). The hint range-scans the selective last-7-days slice and
    // reads is_ceremonial from the same index (covering). Safe only because the
    // query always constrains introduced_date — keep that clause if editing.
    const rs = await db.execute(
      `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_introduced_date
       WHERE (is_ceremonial = 0 OR is_ceremonial IS NULL)
         AND introduced_date IS NOT NULL
         AND introduced_date > date('now', '-7 days')${chamberClause}`,
    );
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["getNewBillsThisWeekCount"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 351 — the dashboard WeeklyBand filler bar. ONE pass over the trailing-7-day
// introductions window (the SAME window as getNewBillsThisWeekCount).
//   total   = ALL introductions this week, CEREMONIAL INCLUDED — deliberately
//             NOT the strip's NEW BILLS count (non-ceremonial), which would be
//             the wrong denominator for a filler SHARE.
//   filler  = broad definition: is_ceremonial = 1 OR cluster_id in the four
//             ceremonial patterns. One row per bill, so the SUM is distinct-by-id.
// Forced INDEXED BY idx_bills_introduced_date (introduced_date, is_ceremonial) —
// same statless-planner reason as getNewBillsThisWeekCount; the window narrows to
// ~dozens of rows, so the cluster_id row-fetch for the filler SUM is trivial.
export type WeeklyBandFiller = { total: number; filler: number };

export const getWeeklyBandFiller = unstable_cache(
  async (): Promise<WeeklyBandFiller> => {
    const db = getDb();
    const placeholders = FILLER_WATCH_PATTERNS.map(() => "?").join(",");
    const rs = await db.execute({
      sql: `SELECT
              COUNT(*) AS total,
              SUM(CASE WHEN is_ceremonial = 1 OR cluster_id IN (${placeholders}) THEN 1 ELSE 0 END) AS filler
            FROM bills INDEXED BY idx_bills_introduced_date
            WHERE introduced_date IS NOT NULL
              AND introduced_date > date('now', '-7 days')`,
      args: [...FILLER_WATCH_PATTERNS],
    });
    const row = rs.rows[0];
    return {
      total: Number(row?.total ?? 0),
      filler: Number(row?.filler ?? 0),
    };
  },
  ["getWeeklyBandFiller"],
  { revalidate: 3600, tags: ["bills"] },
);

export const getNewBillsThisWeek = unstable_cache(
  async (limit = 5, chamber?: Chamber): Promise<FeedBill[]> => {
    const db = getDb();
    // HO 642 — the chamber selector's half of the pair. Must move in the same
    // edit as getNewBillsThisWeekCount above (see its comment): the two share one
    // predicate on purpose so the tab label can't disagree with the rows.
    const chamberClause =
      chamber === "house"
        ? ` AND bill_type IN (${HOUSE_BILL_TYPES})`
        : chamber === "senate"
          ? ` AND bill_type IN (${SENATE_BILL_TYPES})`
          : "";
    // HO 249: row list for the NEW THIS WEEK feed tab. EXACT same predicate as
    // getNewBillsThisWeekCount above — non-ceremonial, introduced in the last 7
    // days — so the tab-label count and this list can't drift. Forced INDEXED
    // BY idx_bills_introduced_date for the same reason the count is (HO 246):
    // Turso is statless, so the planner else drives off idx_bills_is_ceremonial
    // and scans the corpus. Safe only because the WHERE always constrains
    // introduced_date — keep that clause if editing. ORDER BY introduced_date
    // DESC rides the same index (reverse range walk), no temp sort.
    const sql = `SELECT id, congress, bill_type, bill_number, title,
      sponsor_name, sponsor_party, sponsor_state, introduced_date,
      latest_action_date, latest_action_text, update_date,
      summary, topics, stage, stage_observed_at,
      ${SPONSOR_ENRICH_SELECT},
      ${MENTION_SELECT}
      FROM bills INDEXED BY idx_bills_introduced_date
      ${MENTION_SUBQUERY}
      ${SPONSOR_ENRICH_JOIN}
      WHERE (is_ceremonial = 0 OR is_ceremonial IS NULL)
        AND introduced_date IS NOT NULL
        AND introduced_date > date('now', '-7 days')${chamberClause}
      ORDER BY introduced_date DESC
      LIMIT ?`;

    const rs = await db.execute({ sql, args: [limit] });
    return rs.rows.map(rowToFeedBill);
  },
  ["getNewBillsThisWeek"],
  { revalidate: 3600, tags: ["bills", "news-breaking", "members"] },
);

export type TopicCount = {
  topic: Topic;
  count: number;
};

// Corpus-wide topic distribution for the dashboard's right pane. `json_each`
// is the standard pattern for aggregating across the `topics` JSON column —
// it UNNESTs the array so each tag becomes its own row before GROUP BY. Any
// future JSON columns should aggregate the same way. Non-ceremonial only;
// NULL ceremonial counts as visible, same convention as buildFeedWhere.
//
// `filters.stage` narrows the counts to bills at that stage. `filters.topic`
// is NOT applied here — it only drives the component's selection state.
export const getTopicDistribution = unstable_cache(
  async (
    filters?: DashboardFilters,
    // HO 253: v2 reads this summary-gated too, so the body's TOPIC panel draws
    // from the same corpus as the gated headline total. HO 496: every live caller
    // passes true — the ungated default is unused/defensive (an earlier comment
    // here wrongly claimed `/` calls it ungated). HO 608 left app/page.tsx as the
    // sole caller (the classic dashboard, the second one, was removed).
    summaryGated = false,
  ): Promise<TopicCount[]> => {
    const db = getDb();
    const stage = filters?.stage;
    const stageClause = stage ? " AND bills.stage = ?" : "";
    const stageArgs = stage ? [stage] : [];
    const summaryClause = summaryGated ? " AND bills.summary IS NOT NULL" : "";
    // HO 278: force the partial covering index idx_bills_summary_topics
    // (is_ceremonial, topics) WHERE summary IS NOT NULL on the v2 gated path, so
    // the bills scan feeding json_each is index-only (reads topics + is_ceremonial
    // from the index, no fat-table fetch) instead of the planner's MULTI-INDEX OR
    // on idx_bills_is_ceremonial; 175ms → 38ms. The json_each GROUP/ORDER temp
    // b-trees remain (24 groups, unavoidable + cheap). Gated-only — the ungated
    // default path lacks the `summary IS NOT NULL` clause the partial index requires.
    //
    // HO 382: when a STAGE filter is active (the /?stage= topic treemap rebasing),
    // idx_bills_summary_topics has no `stage`, so the `bills.stage = ?` predicate
    // row-fetched stage over the whole ~15k corpus before json_each narrowed it
    // (committee 24s, president 36s → the /?stage= filtered-view 500). Swap to
    // idx_bills_summary_stage_topics (stage, is_ceremonial, topics): stage leads
    // (seek to the stage slice) and topics still feeds json_each index-resident
    // (committee 24s → 0.6s, every other stage tens of ms). Stage-absent keeps the
    // full-fanout idx_bills_summary_topics. Both gated-only (partial summary index).
    const fromHint = summaryGated
      ? stage
        ? " INDEXED BY idx_bills_summary_stage_topics"
        : " INDEXED BY idx_bills_summary_topics"
      : "";
    const rs = await db.execute({
      sql: `SELECT je.value AS topic, COUNT(*) AS count
       FROM bills${fromHint}, json_each(bills.topics) je
       WHERE bills.topics IS NOT NULL
         AND (bills.is_ceremonial = 0 OR bills.is_ceremonial IS NULL)${summaryClause}${stageClause}
       GROUP BY je.value
       ORDER BY count DESC`,
      args: [...stageArgs],
    });
    const result: TopicCount[] = [];
    for (const r of rs.rows) {
      const topic = r.topic as string;
      if (!ALLOWED_TOPICS_SET.has(topic)) {
        console.warn(
          `[getTopicDistribution] skipping unknown topic: ${topic}`,
        );
        continue;
      }
      result.push({ topic: topic as Topic, count: Number(r.count ?? 0) });
    }
    return result;
  },
  ["getTopicDistribution"],
  { revalidate: 3600, tags: ["bills"] },
);

export type BillTopicRailCount = { topic: Topic; count: number };

// HO 496: per-topic counts for the /bills two-pane rail. Kept SEPARATE from
// getTopicDistribution on purpose — that helper backs the dashboard treemap
// (app/page.tsx; the classic dashboard was its second caller until HO 608)
// rebasing on STAGE only, and widening
// it to chamber/ceremonial would silently reshape the dashboard treemap (the
// HO 486 riding-regression shape). This rebases on the BOUNDED dims only —
// stage, chamber, ceremonial. `q` is deliberately EXCLUDED (HO 495 PARTIAL: it
// gives zero scan-narrowing because the query GROUP BYs all 24 topics regardless,
// and every distinct search string would become its own unbounded cache key). So
// when a search is active the rail reflects the non-`q` filters — search is a
// needle-finder, the rail is a browse spine.
//
// Self-exclusion: the count NEVER applies the topic selection. With OR semantics
// a rail count must predict what CLICKING a topic does — clicking TAX while HLTH
// is lit ADDS bills, so TAX's count is "TAX bills under the current stage/chamber/
// ceremonial", never "HLTH-and-TAX". (HO 495 confirmed there's no coupling to
// undo — getTopicDistribution never touched filters.topic either.)
//
// Mirrors the LIVE gated getTopicDistribution SQL: `summary IS NOT NULL` + the
// HO 382 partial-covering-index hints. HO 495 Step 5 (MANDATORY): keep the
// stage-branch hint or the stage-absent path regresses to a MULTI-INDEX OR on
// idx_bills_is_ceremonial (the HO 382/335 misplanner). Chamber rides as a
// post-index row filter on bill_type — fine, the query walks the whole topic
// index anyway to GROUP BY (HO 495). No new index is needed (HO 495 verified).
const getBillTopicRailCountsCached = unstable_cache(
  async (
    // Scalars, not a filters object, so the cache key is EXACTLY this bounded
    // tuple — `q`/`topics`/`sponsor` can never leak into it (the HO 495 blowup).
    stage: string,
    chamber: string,
    includeCeremonial: boolean,
  ): Promise<BillTopicRailCount[]> => {
    const db = getDb();
    const stageClause = stage ? " AND bills.stage = ?" : "";
    const ceremonialClause = includeCeremonial
      ? ""
      : " AND (bills.is_ceremonial = 0 OR bills.is_ceremonial IS NULL)";
    const chamberClause =
      chamber === "house"
        ? ` AND bills.bill_type IN (${HOUSE_BILL_TYPES})`
        : chamber === "senate"
          ? ` AND bills.bill_type IN (${SENATE_BILL_TYPES})`
          : "";
    const fromHint = stage
      ? " INDEXED BY idx_bills_summary_stage_topics"
      : " INDEXED BY idx_bills_summary_topics";
    const rs = await db.execute({
      sql: `SELECT je.value AS topic, COUNT(*) AS count
       FROM bills${fromHint}, json_each(bills.topics) je
       WHERE bills.topics IS NOT NULL
         AND bills.summary IS NOT NULL${ceremonialClause}${stageClause}${chamberClause}
       GROUP BY je.value
       ORDER BY count DESC`,
      args: stage ? [stage] : [],
    });
    const counts = new Map<string, number>();
    for (const r of rs.rows) {
      const topic = r.topic as string;
      if (!ALLOWED_TOPICS_SET.has(topic)) {
        console.warn(`[getBillTopicRailCounts] skipping unknown topic: ${topic}`);
        continue;
      }
      counts.set(topic, Number(r.count ?? 0));
    }
    // Zero-pad against the 24-topic vocabulary so a topic with no matches under
    // the current filter renders greyed rather than vanishing + reflowing the
    // rail. Sort VOL-desc (zeros sink to the bottom), tie-break on enum order so
    // the ordering is deterministic across renders.
    return ALLOWED_TOPICS.map((t) => ({ topic: t, count: counts.get(t) ?? 0 }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          ALLOWED_TOPICS.indexOf(a.topic) - ALLOWED_TOPICS.indexOf(b.topic),
      );
  },
  ["billTopicRail"],
  { revalidate: 3600, tags: ["bills"] },
);

// Thin wrapper: normalize the bounded tuple out of the feed filters so ONLY those
// three scalars reach the cached fn (and thus its cache key). Everything else in
// FeedFilters (`q`, `topics`, `sponsor`, sort, cluster) is intentionally dropped.
export function getBillTopicRailCounts(
  filters: FeedFilters,
): Promise<BillTopicRailCount[]> {
  return getBillTopicRailCountsCached(
    filters.stage ?? "",
    filters.chamber ?? "",
    filters.includeCeremonial ?? false,
  );
}

export type TopicChamberCount = {
  topic: Topic;
  houseCount: number;
  senateCount: number;
};

// Chamber-faceted topic distribution (handoff 76). Mirrors getTopic-
// Distribution's conventions: json_each fanout so multi-topic bills count
// once per tag; non-ceremonial only (NULL counts as visible during back-
// fill); corpus-wide (no current-Congress filter). Chamber comes from
// bill_type prefix — every bill has exactly one chamber, so the two
// CASE-WHEN sums don't double-count. Sorted by combined count DESC so the
// two columns share an axis and disagreement reads visually.
export const getTopicMixByChamber = unstable_cache(
  async (): Promise<TopicChamberCount[]> => {
    const db = getDb();
    const rs = await db.execute(`
      SELECT je.value AS topic,
        SUM(CASE WHEN bills.bill_type IN ('hr','hjres','hconres','hres')
              THEN 1 ELSE 0 END) AS house_count,
        SUM(CASE WHEN bills.bill_type IN ('s','sjres','sconres','sres')
              THEN 1 ELSE 0 END) AS senate_count
      -- HO 335: force idx_bills_chamber_topics (is_ceremonial, topics, bill_type)
      -- so the json_each driver is index-only incl. bill_type (else the statless
      -- planner MULTI-INDEX ORs idx_bills_is_ceremonial + row-fetches ~14k rows).
      FROM bills INDEXED BY idx_bills_chamber_topics, json_each(bills.topics) je
      WHERE bills.topics IS NOT NULL
        AND (bills.is_ceremonial = 0 OR bills.is_ceremonial IS NULL)
      GROUP BY je.value
      ORDER BY (house_count + senate_count) DESC
    `);
    const result: TopicChamberCount[] = [];
    for (const r of rs.rows) {
      const topic = r.topic as string;
      if (!ALLOWED_TOPICS_SET.has(topic)) {
        console.warn(
          `[getTopicMixByChamber] skipping unknown topic: ${topic}`,
        );
        continue;
      }
      result.push({
        topic: topic as Topic,
        houseCount: Number(r.house_count ?? 0),
        senateCount: Number(r.senate_count ?? 0),
      });
    }
    return result;
  },
  ["getTopicMixByChamber"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 328: getSponsorProductivity + SponsorProductivityRow deleted here — the
// /members productivity scatter (MemberProductivityScatter) was their only
// consumer and the HO 328 two-pane merge dropped it. The covering index
// idx_bills_sponsor_agg they relied on stays (billsAggCte still uses it).

export type BillsByMonthRow = {
  month: string; // 'YYYY-MM'
  topic: string; // single topic slug; bills counted under their first topic
  count: number;
};

// Feeds the dashboard's bills-per-month time-series chart (handoff 66).
// Bills counted once each, under their first topic (`topics[0]`) — avoids
// double-counting and sidesteps json_each. Scoped to the current Congress
// via `MAX(congress)` rather than a hardcoded number so this keeps working
// across rollovers. Ceremonial excluded by default, matching the rest of
// the dashboard. Tag `bills` — the unified invalidation tag the sync cron
// already calls.
export const getBillsByMonth = unstable_cache(
  async (): Promise<BillsByMonthRow[]> => {
    const db = getDb();
    const rs = await db.execute(`
      SELECT
        substr(introduced_date, 1, 7) AS month,
        COALESCE(json_extract(topics, '$[0]'), 'other') AS topic,
        COUNT(*) AS count
      -- HO 335: force the partial idx_bills_trends_month (congress, is_ceremonial,
      -- introduced_date, topics) WHERE topics IS NOT NULL → index-only congress
      -- scan carrying topics for the topics[0] split (else idx_bills_is_ceremonial
      -- MULTI-INDEX OR + ~14k row-fetch).
      FROM bills INDEXED BY idx_bills_trends_month
      WHERE introduced_date IS NOT NULL
        AND (is_ceremonial = 0 OR is_ceremonial IS NULL)
        AND topics IS NOT NULL
        AND congress = (SELECT MAX(congress) FROM bills)
      GROUP BY month, topic
      ORDER BY month, topic
    `);
    return rs.rows.map((r) => ({
      month: r.month as string,
      topic: r.topic as string,
      count: Number(r.count ?? 0),
    }));
  },
  ["getBillsByMonth"],
  { revalidate: 86400, tags: ["bills"] },
);

// HO 349 — getIntroductionsByMonth + IntroductionsByMonthRow removed with the
// /trends TOTAL INTRODUCTIONS OVER TIME line chart (its sole consumer,
// BillsIntroTimeline). The line redrew the sum of the per-topic stacked bars
// below it. idx_bills_trends_month stays — still used by getBillsByMonth.

export type LawsByWeekRow = {
  congress: number;
  weekOfSession: number; // 0 = first week after the Jan 3 start
  cumulativeLaws: number; // running total at end of that week
};

// HO 838: the reader names the two Congresses it compared, so the chart never
// infers them.
export type LawsEnactedComparisonData = {
  current: number;
  previous: number;
  rows: LawsByWeekRow[];
};

// One Congress's enacted dates, from the table that holds it
// (enactedLawsSource, lib/congress.ts): `historical_laws` for the 118th and
// earlier, `bills` for the 119th on.
async function enactedLawDates(
  db: ReturnType<typeof getDb>,
  congress: number,
): Promise<Array<Record<string, unknown>>> {
  if (enactedLawsSource(congress) === "historical_laws") {
    const rs = await db.execute({
      sql: "SELECT enacted_date AS d FROM historical_laws WHERE congress = ?",
      args: [congress],
    });
    return rs.rows as Array<Record<string, unknown>>;
  }
  // HO 335: force the partial idx_bills_enacted (congress, latest_action_date)
  // WHERE stage='enacted'. Unhinted this was a full SCAN of 16k for ~95 rows
  // (the audit's worst plan); the partial makes it a covering congress lookup.
  const rs = await db.execute({
    sql: `SELECT latest_action_date AS d FROM bills INDEXED BY idx_bills_enacted
            WHERE congress = ? AND stage = 'enacted'
              AND latest_action_date IS NOT NULL`,
    args: [congress],
  });
  return rs.rows as Array<Record<string, unknown>>;
}

// Cumulative enacted-law count by week of session, the current Congress
// against the previous one (HO 101; HO 838 made the pair follow
// getCurrentCongress, as HO 712 ruled). It backs the LawsEnactedComparison
// chart on /reports. Each series comes from its own table: `historical_laws`
// (static backfill) for the 118th and earlier, `bills` where stage='enacted'
// (kept fresh by the sync cron, every 6h) for the 119th on. One row per
// session week from 0 to the last week with data, carrying the running total
// forward across quiet weeks, so a chart can plot a continuous cumulative
// line. The week math is done in TypeScript rather than SQL — the row counts
// are tiny (~274 + ~150) and a libSQL window-function CTE buys nothing here.
// Tagged "bills" so the sync cron's revalidateTag refreshes the current line.
//
// The current Congress is the cached function's argument, so it is part of
// the cache key: an entry made on Jan 2 (119 against 118) can't answer on
// Jan 3 (120 against 119).
const getLawsEnactedBySessionWeekFor = unstable_cache(
  async (current: number): Promise<LawsEnactedComparisonData> => {
    const db = getDb();
    const previous = current - 1;
    const prevRows = await enactedLawDates(db, previous);
    const curRows = await enactedLawDates(db, current);

    const series = (
      rows: Array<Record<string, unknown>>,
      congress: number,
    ): LawsByWeekRow[] => {
      const perWeek = new Map<number, number>();
      let maxWeek = -1;
      for (const r of rows) {
        const d = r.d as string | null;
        if (!d) continue;
        const w = weekOfSession(d, congress);
        if (w === null) continue;
        perWeek.set(w, (perWeek.get(w) ?? 0) + 1);
        if (w > maxWeek) maxWeek = w;
      }
      const out: LawsByWeekRow[] = [];
      let cum = 0;
      for (let w = 0; w <= maxWeek; w++) {
        cum += perWeek.get(w) ?? 0;
        out.push({ congress, weekOfSession: w, cumulativeLaws: cum });
      }
      return out;
    };

    return {
      current,
      previous,
      rows: [...series(prevRows, previous), ...series(curRows, current)],
    };
  },
  ["getLawsEnactedBySessionWeek"],
  { revalidate: 86400, tags: ["bills"] },
);

export function getLawsEnactedBySessionWeek(
  now: Date = new Date(),
): Promise<LawsEnactedComparisonData> {
  return getLawsEnactedBySessionWeekFor(lawsComparisonPair(now).current);
}

// RECORD (HO 667): `getDashboardLead` lived here — it read the cron-generated
// 3-sentence lead from dashboard_state under key 'weekly_lead'. It was orphaned
// at HO 244 (the masthead became the stat readout) and carried a
// "deprecated-candidate, do NOT remove" note pending a design call on re-homing
// a glance one-liner. Corey ruled RETIRE on 2026-08-15, so the helper, the
// generator (lib/dashboard-lead.ts) and the row itself are gone. Restoring a
// lead surface is a NEW entry, not a revert.

export type ReportListItem = {
  slug: string;
  title: string;
  weekStart: string;
  weekEnd: string;
};

export type Report = ReportListItem & {
  contentMd: string;
  createdAt: string;
};

// Weekly cron-generated reports (handoff 58). Tagged "reports" — a separate
// tag from "bills" because the cron's report step revalidates independently
// of the sync/summarize steps. The list helpers that surface a derived
// lead live further down (getReportsWithLead, getDashboardReportSnapshot,
// HO 153); both supersede the pre-HO-153 lightweight getReports and
// getReportsList helpers, which were removed in HO 154.1 as dead code.
export const getReportCount = unstable_cache(
  async (): Promise<number> => {
    const db = getDb();
    const rs = await db.execute("SELECT COUNT(*) AS n FROM reports");
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["getReportCount"],
  { revalidate: 3600, tags: ["reports"] },
);

// HO 153: list helper that carries a derived 1-2-line lead per row.
// Separate from getReports so existing callers keep their lighter
// ReportListItem shape; the lead is extracted at read time from
// content_md (lib/report-lead.ts) so the generation pipeline stays
// untouched per the handoff's "don't add a field for a display concern"
// discipline. Selecting content_md per row is cheap at the table's
// scale (weekly cadence, <60 rows in practice; the page caps at 20).
// HO 242: the per-week counts ride the index row for the LAWS·INTRO·MOVES
// strip. Each is `number | null` — NULL on rows not yet backfilled
// (scripts/backfill-report-counts.ts); the row hides the strip on any NULL.
export type ReportListItemWithLead = ReportListItem & {
  lead: string;
  lawsCount: number | null;
  introCount: number | null;
  movesCount: number | null;
};

export const getReportsWithLead = unstable_cache(
  async (
    limit: number,
    offset: number,
  ): Promise<ReportListItemWithLead[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT slug, title, week_start, week_end, content_md,
                   laws_count, intro_count, moves_count
            FROM reports
            ORDER BY week_start DESC
            LIMIT ? OFFSET ?`,
      args: [limit, offset],
    });
    const { extractReportLead } = await import("./report-lead");
    const num = (v: unknown): number | null =>
      v === null || v === undefined ? null : Number(v);
    return rs.rows.map((r) => ({
      slug: r.slug as string,
      title: r.title as string,
      weekStart: r.week_start as string,
      weekEnd: r.week_end as string,
      lead: extractReportLead(r.content_md as string),
      lawsCount: num(r.laws_count),
      introCount: num(r.intro_count),
      movesCount: num(r.moves_count),
    }));
  },
  ["getReportsWithLead"],
  { revalidate: 3600, tags: ["reports"] },
);

// HO 153: backs the dashboard snapshot strip — latest report's date +
// derived lead. HO 159 dropped the prior-date list (the "PREVIOUS · …"
// archive row left the dashboard for /reports, which already lists past
// weeks). Returns null when zero reports exist so the slot can stay empty
// rather than render a placeholder.
// HO 689 — the three-sentence week summary rides this snapshot rather than a
// query of its own, so the dashboard reads it for ZERO extra round trips: the
// two correlated subqueries below resolve inside the single statement this
// helper already ran, over a table with well under a hundred rows.
//
// IT IS A SEPARATE ROW LOOKUP FROM `latest`, AND THAT IS THE POINT. The newest
// report may have no summary — the grounding gate or the sentence cap can
// refuse a week (lib/week-summary.ts) — so the newest SUMMARY can be older than
// the newest REPORT. `summaryWeekStart` carries whichever week the text
// actually describes, and the band compares it against `latest.weekStart` to
// decide whether to mark the line stale. Reading the summary off `latest` and
// assuming the weeks match is exactly how a stale line would pass as current.
export type DashboardWeekSummary = {
  text: string;
  weekStart: string;
};

export type DashboardReportSnapshot = {
  latest: ReportListItemWithLead;
  summary: DashboardWeekSummary | null;
};

export const getDashboardReportSnapshot = unstable_cache(
  async (): Promise<DashboardReportSnapshot | null> => {
    const db = getDb();
    const rs = await db.execute(
      `SELECT slug, title, week_start, week_end, content_md,
              laws_count, intro_count, moves_count,
              (SELECT summary_text FROM reports
                WHERE summary_text IS NOT NULL
                ORDER BY week_start DESC LIMIT 1) AS summary_text,
              (SELECT week_start FROM reports
                WHERE summary_text IS NOT NULL
                ORDER BY week_start DESC LIMIT 1) AS summary_week_start
       FROM reports
       ORDER BY week_start DESC
       LIMIT 1`,
    );
    if (rs.rows.length === 0) return null;
    const { extractReportLead } = await import("./report-lead");
    const num = (v: unknown): number | null =>
      v === null || v === undefined ? null : Number(v);
    const [head] = rs.rows;
    return {
      latest: {
        slug: head!.slug as string,
        title: head!.title as string,
        weekStart: head!.week_start as string,
        weekEnd: head!.week_end as string,
        lead: extractReportLead(head!.content_md as string),
        lawsCount: num(head!.laws_count),
        introCount: num(head!.intro_count),
        movesCount: num(head!.moves_count),
      },
      summary:
        head!.summary_text && head!.summary_week_start
          ? {
              text: head!.summary_text as string,
              weekStart: head!.summary_week_start as string,
            }
          : null,
    };
  },
  ["getDashboardReportSnapshot"],
  { revalidate: 3600, tags: ["reports"] },
);

// ---- Members (handoff 60) ------------------------------------------------

export type Member = {
  bioguideId: string;
  name: string;
  firstName: string | null;
  lastName: string | null;
  party: PartyKey | null;
  state: string | null;
  stateName: string | null;
  district: number | null;
  chamber: "house" | "senate" | null;
  birthYear: number | null;
  depictionUrl: string | null;
  currentTermEndYear: number | null;
  nextElectionYear: number | null;
};

export type MemberStats = {
  billsSponsored: number;
  billsEnacted: number;
  enactedRate: number; // 0-1, 0 when billsSponsored is 0
  avgCosponsorCount: number | null;
};

function rowToMember(r: Record<string, unknown>): Member {
  const party = r.party as string | null;
  return {
    bioguideId: r.bioguide_id as string,
    name: r.name as string,
    firstName: (r.first_name as string | null) ?? null,
    lastName: (r.last_name as string | null) ?? null,
    party:
      party === "R" || party === "D" || party === "I"
        ? (party as PartyKey)
        : null,
    state: (r.state as string | null) ?? null,
    stateName: (r.state_name as string | null) ?? null,
    district:
      r.district === null || r.district === undefined
        ? null
        : Number(r.district),
    chamber:
      r.chamber === "house" || r.chamber === "senate"
        ? (r.chamber as "house" | "senate")
        : null,
    birthYear:
      r.birth_year === null || r.birth_year === undefined
        ? null
        : Number(r.birth_year),
    depictionUrl: (r.depiction_url as string | null) ?? null,
    currentTermEndYear:
      r.current_term_end_year === null || r.current_term_end_year === undefined
        ? null
        : Number(r.current_term_end_year),
    nextElectionYear:
      r.next_election_year === null || r.next_election_year === undefined
        ? null
        : Number(r.next_election_year),
  };
}

export const getMember = unstable_cache(
  async (bioguideId: string): Promise<Member | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT bioguide_id, name, first_name, last_name, party, state, state_name,
              district, chamber, birth_year, depiction_url,
              current_term_end_year, next_election_year
            FROM members WHERE bioguide_id = ? LIMIT 1`,
      args: [bioguideId],
    });
    const r = rs.rows[0];
    return r ? rowToMember(r) : null;
  },
  ["getMember"],
  { revalidate: 86400, tags: ["members"] },
);

// HO 838 (the HO 838 ruling 2): the member hub's read, getMember's row plus
// `is_current`. The hub's election cell needs it, since a past election year
// reads *Former member* only for a member who isn't current. It's kept apart
// from getMember so the Member object the hub and the race page hand their
// client components (MemberHeader, RaceIncumbentCard) keeps its shape and
// their payloads don't change.
export const getMemberWithStatus = unstable_cache(
  async (
    bioguideId: string,
  ): Promise<{ member: Member; isCurrent: boolean } | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT bioguide_id, name, first_name, last_name, party, state, state_name,
              district, chamber, birth_year, depiction_url,
              current_term_end_year, next_election_year, is_current
            FROM members WHERE bioguide_id = ? LIMIT 1`,
      args: [bioguideId],
    });
    const r = rs.rows[0];
    return r
      ? { member: rowToMember(r), isCurrent: Number(r.is_current) === 1 }
      : null;
  },
  ["getMemberWithStatus"],
  { revalidate: 86400, tags: ["members"] },
);

// Excludes ceremonial bills from the enacted rate so the number reflects
// substantive work (a renaming counts toward "bills sponsored" elsewhere,
// but enacted-rate is a quality signal, not a volume signal).
export const getMemberStats = unstable_cache(
  async (bioguideId: string): Promise<MemberStats> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT
              COUNT(*) AS bills_sponsored,
              SUM(CASE WHEN stage = 'enacted' THEN 1 ELSE 0 END) AS bills_enacted,
              AVG(cosponsor_count) AS avg_cosponsor_count
            FROM bills
            WHERE sponsor_bioguide_id = ?
              AND (is_ceremonial = 0 OR is_ceremonial IS NULL)`,
      args: [bioguideId],
    });
    const r = rs.rows[0];
    const billsSponsored = Number(r?.bills_sponsored ?? 0);
    const billsEnacted = Number(r?.bills_enacted ?? 0);
    const avgRaw = r?.avg_cosponsor_count;
    return {
      billsSponsored,
      billsEnacted,
      enactedRate: billsSponsored > 0 ? billsEnacted / billsSponsored : 0,
      avgCosponsorCount:
        avgRaw === null || avgRaw === undefined ? null : Number(avgRaw),
    };
  },
  ["getMemberStats"],
  { revalidate: 86400, tags: ["members"] },
);

export type MemberAffiliation = {
  org: CaucusOrg;
  category: string;
  source_url: string | null;
  last_verified: string;
};

// Hand-curated caucus affiliations for a member (handoff 61). Sorted by
// CAUCUS_CONFIG.priority asc so the highest-signal badge renders first
// everywhere (header truncation, full affiliations row). Unknown orgs are
// filtered out — protects against renames in CAUCUS_CONFIG leaving orphan
// rows in the affiliations table. Tagged "members" so the member-bio sync
// invalidation flushes it; affiliations themselves change via the seed
// script, which the user re-runs manually after editing the JSON.
export const getMemberAffiliations = unstable_cache(
  async (bioguideId: string): Promise<MemberAffiliation[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT org, category, source_url, last_verified
            FROM affiliations
            WHERE bioguide_id = ?`,
      args: [bioguideId],
    });
    const rows: MemberAffiliation[] = [];
    for (const r of rs.rows) {
      const org = r.org as string;
      if (!(org in CAUCUS_CONFIG)) continue;
      rows.push({
        org: org as CaucusOrg,
        category: r.category as string,
        source_url: (r.source_url as string | null) ?? null,
        last_verified: r.last_verified as string,
      });
    }
    rows.sort(
      (a, b) => CAUCUS_CONFIG[a.org].priority - CAUCUS_CONFIG[b.org].priority,
    );
    return rows;
  },
  ["getMemberAffiliations"],
  { revalidate: 86400, tags: ["members"] },
);

// Ceremonial bills included — the member hub is about a person's full output,
// not a substantive-only feed. The UI can dim ceremonial rows via the
// existing is_ceremonial signal threaded through FeedBill.
export const getMemberBills = unstable_cache(
  async (bioguideId: string, limit: number = 10): Promise<FeedBill[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT id, congress, bill_type, bill_number, title,
              sponsor_name, sponsor_party, sponsor_state, introduced_date,
              latest_action_date, latest_action_text, update_date,
              summary, topics, stage, stage_observed_at
            FROM bills
            WHERE sponsor_bioguide_id = ?
            ORDER BY latest_action_date DESC NULLS LAST, id DESC
            LIMIT ?`,
      args: [bioguideId, limit],
    });
    return rs.rows.map(rowToFeedBill);
  },
  ["getMemberBills"],
  { revalidate: 86400, tags: ["members", "bills"] },
);

export type PalestineScorecard = {
  grade: string;
  rank: number | null;
  sponsor_score: string | null;
  voting_score: string | null;
  total_score: string | null;
  votes: Record<string, string>;
};

// The Palestine Tracker's grade for a member, scored on USCPR's metric
// (handoff 90; its House tab since HO 768). Returns null for anyone not on the
// tracker — Republicans, and any member absent from the sheet or unmatched on
// it — so the member hub renders the section only when this is non-null.
// Synced by hand via `npm run sync:palestine -- --write`; tagged "members" to
// ride the member-bio cache invalidation surface, and since HO 768
// "palestine", the flush after a write.
export const getPalestineScorecard = unstable_cache(
  async (bioguideId: string): Promise<PalestineScorecard | null> => {
    const db = getDb();
    const result = await db.execute({
      sql: `SELECT grade, rank, sponsor_score, voting_score, total_score, votes_json
            FROM palestine_scorecard WHERE bioguide_id = ?`,
      args: [bioguideId],
    });
    const row = result.rows[0];
    if (!row) return null;
    return {
      grade: row.grade as string,
      rank:
        row.rank === null || row.rank === undefined ? null : Number(row.rank),
      sponsor_score: (row.sponsor_score as string | null) ?? null,
      voting_score: (row.voting_score as string | null) ?? null,
      total_score: (row.total_score as string | null) ?? null,
      votes: JSON.parse(row.votes_json as string) as Record<string, string>,
    };
  },
  ["getPalestineScorecard"],
  { revalidate: 86400, tags: ["members", "palestine"] },
);

// ---- Primaries (handoff 91) ---------------------------------------------

export type PrimaryCandidate = {
  id: number;
  name: string;
  party: string;
  incumbent: boolean;
  bioguide_id: string | null;
  status: string;
  vote_pct: number | null;
};

export type PrimaryWithCandidates = {
  id: string;
  state: string;
  district: string | null;
  chamber: string;
  party: string;
  primary_date: string | null;
  runoff_date: string | null;
  primary_type: string | null;
  race_id: string | null;
  candidates: PrimaryCandidate[];
  // HO 203: bioguide of the member who CURRENTLY holds this seat (house seat
  // matched by state+district against `members`, is_current). Used to mark the
  // actual seat incumbent with ★ — distinct from the per-candidate `incumbent`
  // flag, which is "is a sitting member of Congress" (true for >1 candidate in
  // top-two / redraw contests like CA-40 Calvert+Kim or TX-18 Menefee+Green).
  // NULL for at-large (members.district is NULL), senate, and open seats — the
  // render falls back to the `incumbent` flag there (≤1 in those, no bug).
  seat_incumbent_bioguide: string | null;
};

// Candidate rows are folded into one string per primary by GROUP_CONCAT:
// fields joined by '|', rows by '~~'. The row separator is '~~' rather than
// the default comma so a candidate name containing a comma can't corrupt the
// split (rosters land in the handoff 91 Step 3 follow-up).
const PRIMARY_CANDIDATE_FIELDS =
  "pc.id || '|' || pc.name || '|' || pc.party || '|' || " +
  "pc.incumbent || '|' || COALESCE(pc.bioguide_id,'') || '|' || " +
  "pc.status || '|' || COALESCE(pc.vote_pct,'')";

function parseCandidatesRaw(raw: string | null): PrimaryCandidate[] {
  if (!raw) return [];
  return raw.split("~~").map((c) => {
    const [id, name, party, incumbent, bioguideId, status, votePct] =
      c.split("|");
    return {
      id: Number(id ?? 0),
      name: name ?? "",
      party: party ?? "",
      incumbent: incumbent === "1",
      bioguide_id: bioguideId || null,
      status: status ?? "running",
      vote_pct: votePct ? Number(votePct) : null,
    };
  });
}

function rowToPrimary(r: Record<string, unknown>): PrimaryWithCandidates {
  return {
    id: r.id as string,
    state: r.state as string,
    district: (r.district as string | null) ?? null,
    chamber: r.chamber as string,
    party: r.party as string,
    primary_date: (r.primary_date as string | null) ?? null,
    runoff_date: (r.runoff_date as string | null) ?? null,
    primary_type: (r.primary_type as string | null) ?? null,
    race_id: (r.race_id as string | null) ?? null,
    candidates: parseCandidatesRaw(
      (r.candidates_raw as string | null) ?? null,
    ),
    seat_incumbent_bioguide:
      (r.seat_incumbent_bioguide as string | null) ?? null,
  };
}

const PRIMARY_SELECT =
  `SELECT p.id, p.state, p.district, p.chamber, p.party,
     p.primary_date, p.runoff_date, p.primary_type, p.race_id,
     GROUP_CONCAT(${PRIMARY_CANDIDATE_FIELDS}, '~~') AS candidates_raw,
     (SELECT m.bioguide_id FROM members m
        WHERE m.is_current = 1 AND m.chamber = 'house'
          AND m.state = p.state
          AND m.district = CAST(p.district AS INTEGER)
        LIMIT 1) AS seat_incumbent_bioguide
   FROM primaries p
   LEFT JOIN primary_candidates pc ON pc.primary_id = p.id`;

// SPECIAL_ROW_MARKER (HO 576) — the ONLY thing that marks a Senate-special row is
// the id substring `-special-`; no column distinguishes it (STEP 0 measured that
// `primary_type` is NULL for non-special rows too). This is the SINGLE site to
// change if a real "is_special" column is ever added. The predicate lets a Senate
// member see specials and keeps them out for a House member (the `?` binds the
// caller's memberChamber). The coupling to the id string is deliberate.
const NOT_SPECIAL_UNLESS_SENATE = "(? = 'senate' OR p.id NOT LIKE '%-special-%')";

// The "next primary" chip lookup for a member on the member hub. TWO branches
// (HO 586), both over structured columns (the HO 576 rewrite that replaced string
// id-reconstruction, which missed the `-special-` and `-open` id shapes):
//
//  1. DISTRICT-FIRST (every House member; at-large district=NULL → "00") — prefer the member's OWN
//     house-{ST}-{DD}-2026 row over the statewide proxy, matching their party OR the
//     all-party 'open'/jungle contest. ORDERING: future-first is the PRIMARY key (the
//     chip's "next primary" semantic); exact-party-over-'open' is a tie-break WITHIN a
//     temporal class, NEVER across one — a stale PAST exact-party row must not outrank
//     a live FUTURE 'open' row (both deterministic in the SQL, not left to LIMIT 1).
//     This is what makes a
//     LA House chip read its own Nov-3 jungle row instead of the May-16 senate proxy,
//     and it also fills the top-two (`-open`) and no-2026-Senate-seat states that a
//     party-keyed statewide proxy structurally can't serve (the HO 576 carry-forward,
//     closed here). Do NOT widen this by dropping the district restriction — HO 576
//     M3a proved a district-blind widening leaks per-district rows and "fixes" ~127
//     chips with arbitrary dates; it is safe ONLY because it keys on the member's OWN
//     district. It falls back to branch 2 ONLY when NO district row is found — NEVER
//     on a found-but-empty-roster row (HO 586 M5: 77 of 560 past house rows carry 0
//     candidates; falling back on empty would silently paper over that pre-existing
//     gap. The chip renders the DATE, not the roster, so an empty district row is the
//     correct answer to show, not a reason to reach back to the senate contest).
//
//  2. STATEWIDE SENATE PROXY (Senate members; House members with no district row —
//     the 6 territories, coverage gaps): the HO 576 path, UNCHANGED. A member reads
//     the senate-prefixed statewide row (`district IS NULL`) as a proxy for their own
//     primary DATE, which works because regular Senate and House primaries share a
//     date. A Senate SPECIAL is a Senate-only contest, never a valid proxy for a
//     House member's primary in ANY state — the coincidence that makes the proxy work
//     is exactly what a special breaks — so Senate members see specials and House
//     members don't (`NOT_SPECIAL_UNLESS_SENATE`). `memberChamber` carries the chamber
//     for THAT ONE decision only — there is deliberately NO `p.chamber = ?` in the
//     statewide WHERE, which would empty most House chips (they read senate rows by
//     design).
//
// Ordering in both branches: soonest FUTURE first, most-recent PAST as fallback, so a
// member whose primary already happened keeps a chip. `election_round = 'primary'`
// keeps HO 107 runoff rows out of both. Returns null when neither branch finds a row.
export async function getPrimaryForRace(
  state: string,
  district: number | null, // HO 586: the caller now passes member.district (House uses it; Senate is null)
  party: string,
  memberChamber: "house" | "senate",
): Promise<PrimaryWithCandidates | null> {
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);

  // Branch 1 — district-first for a House member (at-large included).
  if (memberChamber === "house") {
    // At-large House seats store district=NULL in `members` but "00" in `primaries`
    // (all 6: AK/DE/ND/SD/VT/WY — HO 586 M6), so a null district is AT-LARGE → "00",
    // not "no district": firing branch 1 for it is the point. A stray null in a
    // multi-district state finds no "00" row and falls through to the proxy — a safe
    // degrade, never a wrong match. (district=0 already pads to "00" on its own.)
    const dd = district == null ? "00" : String(district).padStart(2, "0"); // primaries.district is zero-padded TEXT ("07")
    const houseRs = await db.execute({
      sql: `${PRIMARY_SELECT}
            WHERE p.state = ? AND p.chamber = 'house' AND p.district = ?
              AND (p.party = ? OR p.party = 'open')
              AND p.election_round = 'primary'
              AND p.id NOT LIKE '%-special-%'
            GROUP BY p.id
            -- future-first is the PRIMARY key ("next primary"); exact-party-over-'open'
            -- is a tie-break WITHIN a temporal class, never across it (a stale PAST row
            -- must not outrank a live FUTURE one).
            ORDER BY (CASE WHEN p.primary_date >= ? THEN 0 ELSE 1 END),
                     (CASE WHEN p.party = ? THEN 0 ELSE 1 END),
                     (CASE WHEN p.primary_date >= ? THEN p.primary_date END) ASC,
                     p.primary_date DESC
            LIMIT 1`,
      args: [state, dd, party, today, party, today],
    });
    const houseRow = houseRs.rows[0];
    if (houseRow) return rowToPrimary(houseRow);
    // No district row found → fall through to the statewide proxy. NOT reached on a
    // found-but-empty-roster row (that row is returned above), so the M5 gap stays visible.
  }

  // Branch 2 — statewide senate-row proxy (HO 576), unchanged.
  const rs = await db.execute({
    sql: `${PRIMARY_SELECT}
          WHERE p.state = ? AND p.party = ? AND p.district IS NULL
            AND p.election_round = 'primary'
            AND ${NOT_SPECIAL_UNLESS_SENATE}
          GROUP BY p.id
          ORDER BY (CASE WHEN p.primary_date >= ? THEN 0 ELSE 1 END),
                   (CASE WHEN p.primary_date >= ? THEN p.primary_date END) ASC,
                   p.primary_date DESC
          LIMIT 1`,
    args: [state, party, memberChamber, today, today],
  });
  const row = rs.rows[0];
  return row ? rowToPrimary(row) : null;
}

// Runoff contests for a race (handoff 107). A race can have more than one —
// Louisiana's closed-primary system runs a separate runoff per party, so
// `S-LA-2026` returns both the Republican and Democratic runoffs. Ordered by
// party, then date, for stable rendering. Returns [] when the race had no
// runoff. Reuses PRIMARY_SELECT / rowToPrimary — a runoff row is a `primaries`
// row with `election_round = 'runoff'`.
//
// HO 763: keyed on the seat (lib/runoff-seat.ts: state, chamber, cycle and the
// House district), not on `primaries.race_id`, which the sync never writes; it
// read `p.race_id = ?` until then, so the 30 runoff rounds HO 762's repair
// wrote drew nowhere and only the three seeded rows did.
export async function getRunoffsForRace(
  raceId: string,
): Promise<PrimaryWithCandidates[]> {
  const db = getDb();
  const rs = await db.execute({
    sql: `${PRIMARY_SELECT}
          WHERE p.election_round = 'runoff'
            AND EXISTS (SELECT 1 FROM races r WHERE r.id = ? AND ${RUNOFF_SEAT_JOIN})
          GROUP BY p.id
          ORDER BY p.party ASC, p.primary_date ASC`,
    args: [raceId],
  });
  return rs.rows.map((r) => rowToPrimary(r));
}

// ---- Full-cycle primary calendar (HO 333) -------------------------------

export type PrimaryCalendarDate = {
  date: string; // ISO primary date
  states: string[]; // postal codes voting that date (distinct, sorted)
  contestCount: number; // SUM of contests that date (Sen + House COMBINED)
};

// The WHOLE cycle window, past AND future — one row per primary date. Backs the
// Electoral surface's primary-calendar timeline (the cyan VOTED / amber UPCOMING
// bars). NOT forward-filtered: passed dates are required for the VOTED half.
// VOTED-vs-UPCOMING is a render-time `date <= today` comparison in the timeline,
// so this returns raw dates and lets the component color them.
//
// UNCACHED plain db.execute — the primaries surfaces are deliberately untagged
// (no revalidate tag exists, verified live; CLAUDE.md: the primaries helpers use
// plain db.execute so the cron does no revalidateTag), so this matches
// getDashboardPrimaries / getUpcomingPrimaries rather than inventing a tag.
// `election_round = 'primary'` keeps runoff rows out, same as the index helpers.
export async function getPrimaryCalendar(
  cycle = 2026,
): Promise<PrimaryCalendarDate[]> {
  const db = getDb();
  const rs = await db.execute({
    sql: `SELECT primary_date AS date,
                 COUNT(*) AS contest_count,
                 GROUP_CONCAT(DISTINCT state) AS states
          FROM primaries
          WHERE election_round = 'primary'
            AND primary_date IS NOT NULL
            AND primary_date >= ? AND primary_date < ?
          GROUP BY primary_date
          ORDER BY primary_date ASC`,
    args: [`${cycle}-01-01`, `${cycle + 1}-01-01`],
  });
  return rs.rows.map((r) => ({
    date: r.date as string,
    contestCount: Number(r.contest_count),
    states: ((r.states as string | null) ?? "")
      .split(",")
      .filter(Boolean)
      .sort(),
  }));
}

// ---- Dashboard primaries rollup (HO 233) --------------------------------

export type PrimaryStripPoint = { date: string; count: number; soon: boolean };
export type DashboardPrimaryCardSeat = { label: string; rated: boolean };
export type DashboardPrimaryCard = {
  date: string;
  states: string[];
  count: number;
  seats: DashboardPrimaryCardSeat[];
  moreSeats: number;
};
export type DashboardPrimariesData = {
  windowStart: string;
  windowEnd: string;
  strip: PrimaryStripPoint[];
  cards: DashboardPrimaryCard[];
};

const DASH_PRIMARY_WINDOW_MONTHS = 6;
const DASH_PRIMARY_CARDS = 4;
const DASH_PRIMARY_SEATS_PER_CARD = 3;

// Derived seat id (state+district), matching the races.id / race_ratings.race_id
// shape — NOT primaries.race_id, which is a dead link (3/907). Used to mark a
// contest as "rated" (its seat carries a race_ratings row) for marquee ranking.
function dashPrimarySeatId(p: PrimaryWithCandidates): string {
  return p.chamber === "senate"
    ? `S-${p.state}-2026`
    : `${p.state}-${p.district ?? "00"}-2026`;
}
function dashPrimarySeatLabel(p: PrimaryWithCandidates): string {
  const base =
    p.chamber === "senate" ? `${p.state} SEN` : `${p.state}-${p.district ?? "00"}`;
  return p.party === "open" ? base : `${base} ${p.party}`;
}

// HO 233: one rollup, two shapes, for the dashboard races panel's PRIMARIES tab.
// Uncached plain db.execute — the primaries surfaces are deliberately uncached
// (no revalidate tag exists to hang this on, verified live), so this matches
// getUpcomingPrimaries et al. rather than inventing a tag. election_round =
// 'primary' keeps runoffs out, same as the index helpers.
export async function getDashboardPrimaries(): Promise<DashboardPrimariesData> {
  const db = getDb();
  const today = new Date();
  const windowStart = today.toISOString().slice(0, 10);
  const endDate = new Date(today);
  endDate.setMonth(endDate.getMonth() + DASH_PRIMARY_WINDOW_MONTHS);
  const windowEnd = endDate.toISOString().slice(0, 10);

  // Windowed upcoming contests — same select shape the HO 226 card uses.
  const rs = await db.execute({
    sql: `${PRIMARY_SELECT}
          WHERE p.primary_date >= ? AND p.primary_date <= ?
            AND p.election_round = 'primary'
          GROUP BY p.id
          ORDER BY p.primary_date ASC, p.state ASC, p.party ASC`,
    args: [windowStart, windowEnd],
  });
  const contests = rs.rows.map((r) => rowToPrimary(r));

  // Rated-seat set for the 2026 cycle (marquee ranking signal).
  const ratedRs = await db.execute(
    "SELECT DISTINCT race_id FROM race_ratings WHERE cycle = 2026",
  );
  const ratedSet = new Set(ratedRs.rows.map((r) => r.race_id as string));

  // Group contests by date (one tick / one card per date).
  const byDate = new Map<string, PrimaryWithCandidates[]>();
  for (const c of contests) {
    if (!c.primary_date) continue;
    const arr = byDate.get(c.primary_date) ?? [];
    arr.push(c);
    byDate.set(c.primary_date, arr);
  }
  const dates = [...byDate.keys()].sort();
  const soonDates = new Set(dates.slice(0, DASH_PRIMARY_CARDS));

  // (a) strip: contest count per date; the soonest DASH_PRIMARY_CARDS dates
  // (= the card dates) are flagged `soon` so the strip's amber ticks line up
  // with the cards below.
  const strip: PrimaryStripPoint[] = dates.map((date) => ({
    date,
    count: byDate.get(date)!.length,
    soon: soonDates.has(date),
  }));

  // (b) cards: the soonest dates, marquee seats rated-first then by field size.
  const cards: DashboardPrimaryCard[] = dates
    .slice(0, DASH_PRIMARY_CARDS)
    .map((date) => {
      const onDate = byDate.get(date)!;
      const states = [...new Set(onDate.map((c) => c.state))].sort();
      const ranked = [...onDate].sort(
        (a, b) =>
          Number(ratedSet.has(dashPrimarySeatId(b))) -
            Number(ratedSet.has(dashPrimarySeatId(a))) ||
          b.candidates.length - a.candidates.length ||
          dashPrimarySeatLabel(a).localeCompare(dashPrimarySeatLabel(b)),
      );
      const seats = ranked
        .slice(0, DASH_PRIMARY_SEATS_PER_CARD)
        .map((c) => ({
          label: dashPrimarySeatLabel(c),
          rated: ratedSet.has(dashPrimarySeatId(c)),
        }));
      return {
        date,
        states,
        count: onDate.length,
        seats,
        moreSeats: onDate.length - seats.length,
      };
    });

  return { windowStart, windowEnd, strip, cards };
}

// ---- Races (handoff 62) -------------------------------------------------

export type Race = {
  id: string;
  cycle: number;
  chamber: "house" | "senate";
  state: string;
  district: number | null;
  rating: string | null;
  rating_source: string | null;
  rating_updated_at: string | null;
  incumbent_bioguide_id: string | null;
  source_url: string | null;
  last_verified: string;
};

export type RaceCandidate = {
  race_id: string;
  name: string;
  party: PartyKey | null;
  bioguide_id: string | null;
  status: string | null;
  source_url: string | null;
};

// HO 757: the race page roster's row. Its party keeps L (Libertarian), G
// (Green) and O (any other party), which normalizePartyVariant folds into I
// for every other reader: the others' letters, and any stored row's (AK-AL's
// curated Jim McDermott, L, showed I before). It carries the ballot's print:
// a fusion print whole, or an O row's single-line party.
export type RosterPartyKey = PartyKey | "L" | "G" | "O";
export type RosterCandidate = Omit<RaceCandidate, "party"> & {
  party: RosterPartyKey | null;
  printed_party: string | null;
  // HO 758: Ballotpedia marked this row the winner (general_ballot.marked for a
  // ballot-sourced row; for a Louisiana jungle row, the one winner marked in the
  // Nov-3 box, never either of a runoff's two), and when the mark was read. The
  // page shows the mark only once election day has passed. HO 780: a Louisiana
  // seat's ballot-sourced rows take the jungle box's mark until its box (the
  // Dec-12 general) carries one. HO 783: a race with a general runoff box takes
  // that box's one mark, and no other.
  marked: boolean;
  read_at: string | null;
};
function normalizeRosterParty(party: string | null): RosterPartyKey | null {
  if (!party) return null;
  const upper = party.trim().toUpperCase();
  if (upper === "L" || upper === "G" || upper === "O") return upper;
  return normalizePartyVariant(party);
}

// Tagged "races" — separate from "bills" because the seed script
// refreshes independently from the 6-hourly sync. The /api/revalidate route
// accepts ?tag=races so future cron or webhook integrations can flush.
export const getRace = unstable_cache(
  async (id: string): Promise<Race | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT id, cycle, chamber, state, district, rating, rating_source,
              rating_updated_at, incumbent_bioguide_id, source_url, last_verified
            FROM races WHERE id = ? LIMIT 1`,
      args: [id],
    });
    const r = rs.rows[0];
    if (!r) return null;
    const chamber = r.chamber as string;
    if (chamber !== "house" && chamber !== "senate") return null;
    return {
      id: r.id as string,
      cycle: Number(r.cycle),
      chamber,
      state: r.state as string,
      district:
        r.district === null || r.district === undefined
          ? null
          : Number(r.district),
      rating: (r.rating as string | null) ?? null,
      rating_source: (r.rating_source as string | null) ?? null,
      rating_updated_at: (r.rating_updated_at as string | null) ?? null,
      incumbent_bioguide_id:
        (r.incumbent_bioguide_id as string | null) ?? null,
      source_url: (r.source_url as string | null) ?? null,
      last_verified: r.last_verified as string,
    };
  },
  ["getRace"],
  { revalidate: 86400, tags: ["races"] },
);

export const getRaceCandidates = unstable_cache(
  async (raceId: string): Promise<RaceCandidate[]> => {
    const db = getDb();
    const rs = await db.execute({
      // HO 757: `on_ballot` rows (the others on a party-primary ballot, ruled
      // C) are the race page roster's alone (getRaceRoster). This read feeds
      // the competitive block's matchup, where an un-nominated active row would
      // cost a decided seat its general shape (lib/race-matchup.ts), so it
      // keeps the field it read before HO 757. IS NOT, so a NULL status stays.
      sql: `SELECT race_id, name, party, bioguide_id, status, source_url
            FROM race_candidates
            WHERE race_id = ? AND status IS NOT 'on_ballot'
            ORDER BY
              CASE
                -- HO 638: 'nominee' (convention / ballot-vacancy replacement)
                -- ranks WITH 'won_primary' — both mean "the party's general
                -- candidate". HO 736 adds 'advanced' (a top-four / top-two
                -- advancer): a different HOW again, the same WHAT — on the
                -- November ballot. A status missing here falls to ELSE 4 and
                -- sorts BELOW withdrawn candidates. Mirrored in
                -- lib/race-matchup.ts's NOMINATED set, in
                -- lib/pac-target-status.ts's ROSTER_NOMINATED, and in
                -- getRaceCandidatesForCycle below, and (HO 757) in
                -- getRaceRoster, the race page's own ladder: a rung-0 status
                -- goes into all three. 'on_ballot' is left out of rung 0 and
                -- never reaches this ladder (the WHERE excludes it);
                -- getRaceRoster ranks it at 3.
                WHEN status IN ('won_primary', 'nominee', 'advanced') THEN 0
                WHEN status = 'running' THEN 1
                WHEN status = 'declared' THEN 2
                WHEN status = 'withdrew' THEN 3
                ELSE 4
              END,
              name ASC`,
      args: [raceId],
    });
    return rs.rows.map((r) => ({
      race_id: r.race_id as string,
      name: r.name as string,
      party: normalizePartyVariant(r.party as string | null),
      bioguide_id: (r.bioguide_id as string | null) ?? null,
      status: (r.status as string | null) ?? null,
      source_url: (r.source_url as string | null) ?? null,
    }));
  },
  ["getRaceCandidates"],
  { revalidate: 86400, tags: ["races"] },
);

// HO 757 — THE RACE PAGE'S ROSTER, the one reader of `on_ballot` rows (ruled
// C: majors as today, then "Also on the ballot"). getRaceCandidates' ladder,
// with `on_ballot` ranked after the majors and before `withdrew`: it is on the
// ballot and not nominated. The page splits on `on_ballot` and keeps
// `withdrew` with the majors ("majors as today", the ruled mock), so rungs 3
// and 4 order the flat list, not the page. Its party keeps L, G and O (normalizeRosterParty),
// and it reads the ballot's print (a fusion print, or an O row's party). The page's stub test and header count read
// this roster too, so a race whose only published rows are others is not a
// stub (four at HO 757's STEP 0: AZ-03, MA-01, NJ-08, S-SD).
export const getRaceRoster = unstable_cache(
  async (raceId: string): Promise<RosterCandidate[]> => {
    const db = getDb();
    // HO 758: the marks come from the race's ballot rows and, for a Louisiana
    // seat, its jungle box, merged here rather than JOINed: a name can repeat
    // within a race (S-AK-2026 prints the senator and a second Dan Sullivan), so
    // a ballot row is matched on name AND bioguide (the identity HO 750 copied
    // into race_candidates), and no join can multiply a roster row.
    const [rs, gbRs, jungleRs, roRs] = await db.batch(
      [
        {
          sql: `SELECT race_id, name, party, bioguide_id, status, source_url, printed_party
                FROM race_candidates
                WHERE race_id = ?
                ORDER BY
                  CASE
                    WHEN status IN ('won_primary', 'nominee', 'advanced') THEN 0
                    WHEN status = 'running' THEN 1
                    WHEN status = 'declared' THEN 2
                    WHEN status = 'on_ballot' THEN 3
                    WHEN status = 'withdrew' THEN 4
                    ELSE 5
                  END,
                  name ASC`,
          args: [raceId],
        },
        {
          sql: `SELECT g.name, g.bioguide_id, g.marked, g.read_at
                FROM general_ballot g
                JOIN general_ballot_reads rd ON rd.race_id = g.race_id AND rd.status = 'box'
               WHERE g.race_id = ? AND g.on_ballot = 1`,
          args: [raceId],
        },
        {
          sql: `SELECT pc.name, pc.status, p.updated_at,
                     (SELECT COUNT(*) FROM primary_candidates w WHERE w.primary_id = p.id AND w.status = 'winner') AS winners
                FROM races r
                JOIN primaries p
                  ON p.state = r.state AND p.chamber = r.chamber
                 AND ( r.chamber = 'senate' OR CAST(p.district AS INTEGER) = r.district )
                 AND p.primary_type = 'jungle' AND p.election_round IS NOT 'runoff'
                JOIN primary_candidates pc ON pc.primary_id = p.id
               WHERE r.id = ?`,
          args: [raceId],
        },
        {
          // HO 783: the race's general runoff box, its printed rows.
          sql: `SELECT name, bioguide_id, marked, read_at FROM general_runoff WHERE race_id = ? AND on_ballot = 1`,
          args: [raceId],
        },
      ],
      "read",
    );
    // Exactly one marked row is a result; two or more are a runoff (HO 758's
    // review), and no row reads Elected.
    const ballotRows = gbRs!.rows.map((g) => ({ name: String(g.name), bioguide: g.bioguide_id == null ? null : String(g.bioguide_id), marked: Number(g.marked ?? 0) === 1, readAt: g.read_at == null ? null : String(g.read_at) }));
    const oneMarked = ballotRows.filter((b) => b.marked).length === 1;
    const ballot = ballotRows.map((b) => ({ ...b, marked: b.marked && oneMarked }));
    const jungle = jungleRs!.rows.map((j) => ({ name: String(j.name), marked: j.status === "winner" && Number(j.winners) === 1, readAt: j.updated_at == null ? null : String(j.updated_at) }));
    // HO 780: a Louisiana seat's box decides only once it carries a mark
    // (lib/race-result.ts resultFromRows); until then the marks are its jungle
    // box's, as with no box, so a Nov-3 winner on an unmarked box reads Elected.
    const boxDecides = jungle.length === 0 || ballotRows.some((b) => b.marked);
    // HO 783: a race with a general runoff box: its one marked row is the result
    // (lib/race-result.ts resultFromRows), the general box's two marks only its
    // advancers; with none marked, no row reads Elected.
    const runoffRows = roRs!.rows.map((g) => ({ name: String(g.name), bioguide: g.bioguide_id == null ? null : String(g.bioguide_id), marked: Number(g.marked ?? 0) === 1, readAt: g.read_at == null ? null : String(g.read_at) }));
    const runoffOne = runoffRows.filter((b) => b.marked).length === 1;
    // A curated row may print differently from the ballot (S-ME's curated "Troy
    // Jackson", the ballot's "Troy Dale Jackson", until HO 760 retired it): without
    // an exact match, the one ballot row with the same first and last name. Since
    // HO 760 only a curated `withdrew` row survives, and no mark reaches one.
    const firstLast = (s: string) => {
      const t = normName(s).split(" ").filter((x) => x && !["jr", "sr", "ii", "iii", "iv"].includes(x));
      return `${t[0] ?? ""} ${t[t.length - 1] ?? ""}`;
    };
    return rs!.rows.map((r) => {
      const name = r.name as string;
      const bioguide = (r.bioguide_id as string | null) ?? null;
      const byName = ballot.filter((b) => firstLast(b.name) === firstLast(name));
      const g = boxDecides ? (ballot.find((b) => b.name === name && b.bioguide === bioguide) ?? (byName.length === 1 ? byName[0]! : null)) : null;
      const j = g ? null : (jungle.find((x) => x.name === name) ?? null);
      const roByName = runoffRows.filter((b) => firstLast(b.name) === firstLast(name));
      const ro = runoffRows.find((b) => b.name === name && b.bioguide === bioguide) ?? (roByName.length === 1 ? roByName[0]! : null);
      return {
        race_id: r.race_id as string,
        name,
        party: normalizeRosterParty(r.party as string | null),
        bioguide_id: bioguide,
        status: (r.status as string | null) ?? null,
        source_url: (r.source_url as string | null) ?? null,
        printed_party: (r.printed_party as string | null) ?? null,
        marked: runoffRows.length ? !!ro?.marked && runoffOne : g ? g.marked : !!j?.marked,
        read_at: ro?.readAt ?? g?.readAt ?? j?.readAt ?? null,
      };
    });
  },
  ["getRaceRoster"],
  { revalidate: 86400, tags: ["races", "general-ballot"] },
);

// HO 758: the race's result as Ballotpedia marks it (lib/race-result.ts), for
// the race page's decided state. The page applies raceResultView, which is
// dormant until election day has passed.
export const getRaceResult = unstable_cache(
  async (raceId: string): Promise<RaceResultReading> => readRaceResult(getDb(), raceId),
  ["getRaceResult"],
  { revalidate: 86400, tags: ["general-ballot", "races", "members"] },
);

// HO 758: the battlefield band's results line, once election day has passed.
//   rated / ratedCalled  the rated index, and its seats with a marked row;
//   house                marked House rows by party letter (a fusion print by
//                        its first party; any other letter is "other");
//   houseSeats / houseCalled  the cycle's House seats and those with a mark;
//   latestReadAt         the newest Ballotpedia read behind the marks.
// A Louisiana seat counts when exactly one winner is marked in its jungle box
// and (HO 780) its box, if it has one, carries no mark; once it does, the box
// counts it, as lib/race-result.ts resultFromRows reads it. HO 783: a race with a
// general runoff box is counted by that box's one mark, and only by it.
export type ElectionResults = {
  rated: number;
  ratedCalled: number;
  house: { R: number; D: number; other: number };
  houseSeats: number;
  houseCalled: number;
  latestReadAt: string | null;
};
export const getElectionResults = unstable_cache(
  async (cycle: number): Promise<ElectionResults> => {
    const db = getDb();
    const [markedRs, ratedRs, seatsRs, readRs] = await db.batch(
      [
        {
          sql: `SELECT g.race_id, r.chamber, g.party,
                       EXISTS (SELECT 1 FROM race_ratings rr WHERE rr.race_id = r.id AND rr.cycle = r.cycle) AS rated
                  FROM general_ballot g
                  JOIN general_ballot_reads rd ON rd.race_id = g.race_id AND rd.status = 'box'
                  JOIN races r ON r.id = g.race_id
                 WHERE r.cycle = ? AND g.marked = 1 AND g.on_ballot = 1
                   -- HO 758's review: one mark is a call; two or more are a runoff.
                   AND (SELECT COUNT(*) FROM general_ballot g2 WHERE g2.race_id = g.race_id AND g2.marked = 1 AND g2.on_ballot = 1) = 1
                   -- HO 783: a race with a general runoff box is counted by that box.
                   AND g.race_id NOT IN (SELECT ro0.race_id FROM general_runoff ro0 WHERE ro0.on_ballot = 1)
                UNION ALL
                SELECT r.id, r.chamber, pc.party,
                       EXISTS (SELECT 1 FROM race_ratings rr WHERE rr.race_id = r.id AND rr.cycle = r.cycle)
                  FROM races r
                  JOIN primaries p
                    ON p.state = r.state AND p.chamber = r.chamber
                   AND ( r.chamber = 'senate' OR CAST(p.district AS INTEGER) = r.district )
                   AND p.primary_type = 'jungle' AND p.election_round IS NOT 'runoff'
                  JOIN primary_candidates pc ON pc.primary_id = p.id AND pc.status = 'winner'
                 WHERE r.cycle = ?
                   AND (SELECT COUNT(*) FROM primary_candidates w WHERE w.primary_id = p.id AND w.status = 'winner') = 1
                   -- HO 780: a box with no mark yet leaves the seat to its jungle box.
                   AND r.id NOT IN (SELECT g3.race_id FROM general_ballot g3
                                      JOIN general_ballot_reads rd3 ON rd3.race_id = g3.race_id AND rd3.status = 'box'
                                     WHERE g3.marked = 1 AND g3.on_ballot = 1)
                   AND r.id NOT IN (SELECT ro1.race_id FROM general_runoff ro1 WHERE ro1.on_ballot = 1)
                UNION ALL
                -- HO 783: one marked printed row of a general runoff box decides the race.
                SELECT ro.race_id, r.chamber, ro.party,
                       EXISTS (SELECT 1 FROM race_ratings rr WHERE rr.race_id = r.id AND rr.cycle = r.cycle)
                  FROM general_runoff ro
                  JOIN races r ON r.id = ro.race_id
                 WHERE r.cycle = ? AND ro.marked = 1 AND ro.on_ballot = 1
                   AND (SELECT COUNT(*) FROM general_runoff ro2 WHERE ro2.race_id = ro.race_id AND ro2.marked = 1 AND ro2.on_ballot = 1) = 1`,
          args: [cycle, cycle, cycle],
        },
        {
          sql: `SELECT COUNT(*) AS n FROM races r
                 WHERE r.cycle = ? AND EXISTS (SELECT 1 FROM race_ratings rr WHERE rr.race_id = r.id AND rr.cycle = r.cycle)`,
          args: [cycle],
        },
        { sql: `SELECT COUNT(*) AS n FROM races WHERE cycle = ? AND chamber = 'house'`, args: [cycle] },
        {
          sql: `SELECT MAX(t) AS t FROM (
                  SELECT MAX(read_at) AS t FROM general_ballot_reads WHERE status = 'box'
                  UNION ALL
                  SELECT MAX(updated_at) FROM primaries WHERE primary_type = 'jungle'
                  UNION ALL
                  SELECT MAX(read_at) FROM general_runoff
                )`,
          args: [],
        },
      ],
      "read",
    );
    const called = new Set<string>();
    const ratedCalled = new Set<string>();
    const houseCalled = new Set<string>();
    const house = { R: 0, D: 0, other: 0 };
    for (const r of markedRs!.rows) {
      const id = String(r.race_id);
      called.add(id);
      if (Number(r.rated) === 1) ratedCalled.add(id);
      if (r.chamber === "house") {
        houseCalled.add(id);
        const p = String(r.party ?? "").trim().toUpperCase();
        if (p === "R") house.R++;
        else if (p === "D") house.D++;
        else house.other++;
      }
    }
    return {
      rated: Number(ratedRs!.rows[0]?.n ?? 0),
      ratedCalled: ratedCalled.size,
      house,
      houseSeats: Number(seatsRs!.rows[0]?.n ?? 0),
      houseCalled: houseCalled.size,
      latestReadAt: readRs!.rows[0]?.t == null ? null : String(readRs!.rows[0]!.t),
    };
  },
  ["getElectionResults"],
  { revalidate: 3600, tags: ["general-ballot", "races"] },
);

// HO 767 — /electoral's general-window reads (lib/electoral-general.ts has the
// SQL and the rules). Each is one batch for the page; the page joins them onto
// getRacesIndex's rows. Every return is JSON-plain (unstable_cache serializes).
export type {
  BallotEntry,
  BallotNewsItem,
  GeneralBallots,
  GeneralRace,
  MemberFacts,
  PalestinePools,
  RaceResultWithMarks,
} from "./electoral-general";

// Every rated seat's ballot as the race page prints it, the members on it, and
// the box's special-election words. The roster, the box and the rounds are
// the `races` / `general-ballot` reads (the race-challengers run expires both).
export const getGeneralBallots = unstable_cache(
  async (cycle: number): Promise<GeneralBallots> => readGeneralBallots(getDb(), cycle),
  ["getGeneralBallots"],
  { revalidate: 86400, tags: ["races", "general-ballot", "race-ratings", "members"] },
);

// What the member page prints for each of those members, batched. The key is
// the page's sorted id list, which only a roster change moves. R10: the
// missed-votes figure is member_votes, the member page's own read.
// HO 839 (row 4): the votes' Congress is the caller's argument, so it's part of
// the key, and each member's facts carry it (`votesCongress`) for the label.
export const getBallotMemberFacts = unstable_cache(
  async (bioguideIds: string[], congress: number): Promise<Record<string, MemberFacts>> =>
    readMemberFacts(getDb(), bioguideIds, congress),
  ["getBallotMemberFacts"],
  { revalidate: 3600, tags: ["members", "member-fundraising", "member-ideology", "votes", "palestine"] },
);

// The observations about those members over the last 31 days (the page shows
// 30 and 7), unfiltered (R2). The window is taken here, so the cache key is the
// id list alone and an hour's entry is at most an hour behind its edge.
export const BALLOT_NEWS_DAYS = 31;
export const getBallotNews = unstable_cache(
  async (bioguideIds: string[]): Promise<BallotNewsItem[]> =>
    readBallotNews(getDb(), bioguideIds, new Date(Date.now() - BALLOT_NEWS_DAYS * 86_400_000).toISOString()),
  ["getBallotNews"],
  { revalidate: 3600, tags: ["member-news", "race-news"] },
);

// The tracker's pool per chamber ("#23 of 47") and its last sync, for the
// grade's card and the three badge sites that used to type 47.
export const getPalestinePools = unstable_cache(
  async (): Promise<PalestinePools> => readPalestinePools(getDb()),
  ["getPalestinePools"],
  { revalidate: 86400, tags: ["members", "palestine"] },
);

// HO 758's reading for every rated seat, with its marked rows. Read only once
// election day has passed (the page's gate); getRaceResult's tags.
export const getRaceResults = unstable_cache(
  async (cycle: number): Promise<Record<string, RaceResultWithMarks>> => readRaceResults(getDb(), cycle),
  ["getRaceResults"],
  { revalidate: 3600, tags: ["general-ballot", "races", "members"] },
);

// HO 750 — is the seat's stored incumbent printed on the race's November
// ballot? The race page's stub said "Incumbent running for re-election." for
// every unrated seat with an incumbent and no roster, and nothing checked it.
// Now it says so only when this is true.
//   true   the rule in lib/ballot-incumbent.ts finds the incumbent on a row
//          (identity, or the underline-and-surname fallback);
//   false  the race has a `box` read and the incumbent is on no row;
//   null   no `box` read (Louisiana's jungle seats, FL-10's canceled general, a
//          race not read yet), or no stored incumbent.
// It says nothing about WHY an incumbent is off the ballot: what a card says
// for a moved, retiring or Senate-running incumbent is the backlog line "A race
// card names a stored incumbent who is not on that seat's 2026 ballot…"
// (HO 747), Corey's. Tagged `general-ballot`, which generalBallotTick expires
// once per tick that wrote a READ, and `races`, because it also reads the
// race's stored incumbent and their `members.last_name`, which the races
// backfill and seed re-derive and then flush under `races`.
export type { IncumbentOnBallotReading };
export const getIncumbentOnBallot = unstable_cache(
  async (raceId: string): Promise<IncumbentOnBallotReading> => readIncumbentOnBallot(getDb(), raceId),
  ["getIncumbentOnBallot"],
  { revalidate: 86400, tags: ["general-ballot", "races", "members"] },
);

// HO 759 (the class line above, ruled C): what a card says of a stored
// incumbent the race's ballot doesn't carry, by kind (RUNNING IN <seat>,
// RUNNING FOR SENATE) and otherwise by reason (RETIRING, WITHDREW, LOST
// PRIMARY, else NOT ON THE BALLOT); lib/incumbent-qualifier.ts has the rule and
// its order. One read for the whole cycle, race id → qualifier, holding only
// the races that have one: the race page picks its own row and the compact
// surfaces merge it onto theirs (getRacesIndex and getMostCompetitiveRaces keep
// their own tags). Tagged `general-ballot` (the rows it reads) and `races` (the
// stored incumbent, the curated flag, and primary_candidates, whose writer
// flushes nothing itself: the race-challengers run after it expires `races`
// unconditionally).
export type { IncumbentQualifier };
export const getIncumbentQualifiers = unstable_cache(
  async (cycle: number): Promise<Record<string, IncumbentQualifier>> => readIncumbentQualifiers(getDb(), cycle),
  ["getIncumbentQualifiers"],
  { revalidate: 86400, tags: ["general-ballot", "races", "members"] },
);

// HO 210 Pass 2: all candidates for a cycle in one query so the pinned map card
// can show challenger rosters without an N+1 of getRaceCandidates. Returns a
// FLAT array (not a Map) because unstable_cache JSON-serializes its result and a
// Map would round-trip to {} — the builder groups by race_id. Same precedence
// + party normalization as getRaceCandidates.
//
// COVERAGE, RE-MEASURED 2026-09-20 (HO 741). This said "only ~4 of the 137
// rated races carry rows (the hand-seeded strip races)", which was true when
// the harvest was new and has not been since HO 660 wired it to a daily cron.
// Today: 257 rows over 181 races — 246 harvested over 177, plus 11 curated over
// 4 — against a rated index of 190 and 470 race rows for the cycle. The rest
// still fall back to the card's null-safe placeholder. Figures are a reading,
// not a standing claim: re-derive them rather than trusting this line.
export const getRaceCandidatesForCycle = unstable_cache(
  async (cycle: number): Promise<RaceCandidate[]> => {
    const db = getDb();
    const rs = await db.execute({
      // HO 757: `on_ballot` rows excluded, as in getRaceCandidates: the index,
      // the cartogram and the strip keep the field they read before HO 757.
      sql: `SELECT rc.race_id, rc.name, rc.party, rc.bioguide_id, rc.status,
                   rc.source_url
            FROM race_candidates rc
            JOIN races r ON r.id = rc.race_id
            WHERE r.cycle = ? AND rc.status IS NOT 'on_ballot'
            ORDER BY
              CASE
                -- HO 638 / HO 736: see getRaceCandidates above — 'nominee'
                -- and 'advanced' rank with 'won_primary'; keep the two CASE
                -- ladders in step.
                WHEN rc.status IN ('won_primary', 'nominee', 'advanced') THEN 0
                WHEN rc.status = 'running' THEN 1
                WHEN rc.status = 'declared' THEN 2
                WHEN rc.status = 'withdrew' THEN 3
                ELSE 4
              END,
              rc.name ASC`,
      args: [cycle],
    });
    return rs.rows.map((r) => ({
      race_id: r.race_id as string,
      name: r.name as string,
      party: normalizePartyVariant(r.party as string | null),
      bioguide_id: (r.bioguide_id as string | null) ?? null,
      status: (r.status as string | null) ?? null,
      source_url: (r.source_url as string | null) ?? null,
    }));
  },
  ["getRaceCandidatesForCycle"],
  { revalidate: 86400, tags: ["races"] },
);

// ---- Race ratings (handoff 71) ------------------------------------------

export const RATING_SOURCES = ["cook", "sabato", "inside_elections"] as const;
export type RatingSource = (typeof RATING_SOURCES)[number];
const RATING_SOURCES_SET = new Set<string>(RATING_SOURCES);

export type RaceRating = {
  id: string;
  raceId: string;
  source: RatingSource;
  rating: string;
  ratingScore: number;
  ratingDate: string | null;
  sourceUrl: string | null;
  cycle: number;
  updatedAt: string;
};

function rowToRaceRating(r: Record<string, unknown>): RaceRating | null {
  const source = r.source as string;
  if (!RATING_SOURCES_SET.has(source)) return null;
  return {
    id: r.id as string,
    raceId: r.race_id as string,
    source: source as RatingSource,
    rating: r.rating as string,
    ratingScore: Number(r.rating_score),
    ratingDate: (r.rating_date as string | null) ?? null,
    sourceUrl: (r.source_url as string | null) ?? null,
    cycle: Number(r.cycle),
    updatedAt: r.updated_at as string,
  };
}

// Tagged "race-ratings", separate from "races". The ratings sync
// (/api/sync-race-ratings, daily) writes a rating only when it changes, and
// expires this tag at the end of a run that doesn't throw; a run that throws
// (either leg failing) expires nothing, so whatever its other leg wrote waits on
// the day-long revalidate below. /api/revalidate?tag=race-ratings flushes it by
// hand. (HO 784: this said the seed refreshed it quarterly; the seed has been a
// first fill since HO 782.)
export const getRaceRatings = unstable_cache(
  async (raceId: string): Promise<RaceRating[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT id, race_id, source, rating, rating_score, rating_date,
              source_url, cycle, updated_at
            FROM race_ratings
            WHERE race_id = ?
            ORDER BY updated_at DESC`,
      args: [raceId],
    });
    return rs.rows
      .map((row) => rowToRaceRating(row as Record<string, unknown>))
      .filter((x): x is RaceRating => x !== null);
  },
  ["getRaceRatings"],
  { revalidate: 86400, tags: ["race-ratings"] },
);

// HO 784: each rater's freshness, for the ratings sources line
// (components/RatingSourcesLine.tsx). AS OF is MAX(rating_date) over the
// rater's cycle-2026 rows: the reader's own stamp (Ballotpedia's widget caption
// date, else the scrape date; for Sabato, the race's newest change), written
// only when a rating changes (lib/race-ratings-sync.ts), so it is the rater's
// newest rating date, not its last read. VIA is where the rater's most recently
// updated row was read: Ballotpedia by host (RatingChip's own test), a direct
// reader by its URL (DIRECT_SOURCE_URLS), and unsaid for anything else, such as
// a seed row citing the rater's own page. A rater with no 2026 rows is absent;
// the line still names and links it.
export type RaterFreshness = Partial<
  Record<RatingSource, { asOf: string | null; via: "ballotpedia" | "direct" | null }>
>;

function ratingVia(sourceUrl: string | null): "ballotpedia" | "direct" | null {
  if (!sourceUrl) return null;
  try {
    if (new URL(sourceUrl).hostname === "ballotpedia.org") return "ballotpedia";
  } catch {
    return null;
  }
  return DIRECT_SOURCE_URLS.has(sourceUrl) ? "direct" : null;
}

export const getRaterFreshness = unstable_cache(
  async (): Promise<RaterFreshness> => {
    const db = getDb();
    const rs = await db.execute(
      `SELECT r.source,
              MAX(r.rating_date) AS as_of,
              (SELECT n.source_url FROM race_ratings n
                WHERE n.source = r.source AND n.cycle = 2026
                ORDER BY n.updated_at DESC LIMIT 1) AS newest_url
         FROM race_ratings r
        WHERE r.cycle = 2026
        GROUP BY r.source`,
    );
    const out: RaterFreshness = {};
    for (const row of rs.rows) {
      const source = String(row.source);
      if (!RATING_SOURCES_SET.has(source)) continue;
      out[source as RatingSource] = {
        asOf: row.as_of == null ? null : String(row.as_of),
        via: ratingVia(row.newest_url == null ? null : String(row.newest_url)),
      };
    }
    return out;
  },
  ["getRaterFreshness"],
  { revalidate: 86400, tags: ["race-ratings"] },
);

export type CompetitiveRace = {
  raceId: string;
  ratings: RaceRating[];
  // The most competitive rating across sources for this race. Negative is
  // bluer; 0 is toss-up; positive is redder. ABS is the competitiveness sort
  // key — toss-ups first, then leans, then likely / safe.
  competitivenessScore: number;
  // Joined from races + members. Null when no race row exists yet (rating
  // can land ahead of the race surface) or when the seat is open. The
  // dashboard renders the name column empty in that case rather than crash.
  chamber: "house" | "senate" | null;
  incumbentName: string | null;
  incumbentParty: PartyKey | null;
  incumbentBioguideId: string | null;
};

// Ranks races by the minimum |rating_score| across all sources (so a single
// "Toss Up" rating from any forecaster floats the race to the top). Ties
// break on the most recently updated rating per race so freshly-moved
// races surface ahead of stale ones at the same lean.
// HO 272: latest real rating-MOVE per race, for the v2 RACES-tab MOVES badge
// and (HO 684) the per-card MOVED chip's content. rating_history (HO 220)
// appends a row only when a (race_id, source)'s rating actually changes, BUT the
// first run logs a baseline row per pair — so a "move" is any row whose
// observed_at is later than that pair's earliest observed_at. Races that have
// never moved are absent → no chip, no badge.
//
// HO 684 RESHAPED THE RETURN, and the reason is that the chip was lying. It
// rendered `row.consensusRating` — the seat's CURRENT CONSENSUS, not the move —
// so when one source moved and the consensus did not, the chip echoed an
// unchanged value and called it a move. This now returns the actual latest
// post-baseline move: `{ date, source, to, from }`.
//   - baseline exclusion is unchanged in meaning, expressed as a window
//     (`MIN(observed_at) OVER (PARTITION BY race_id, source)`) rather than a
//     correlated subquery, so one pass yields both it and the LAG below;
//   - `from` is `LAG(rating) OVER (PARTITION BY race_id, source ORDER BY
//     observed_at)` — the same pair's previous rating;
//   - `rn = 1` took the latest row per RACE (several sources may have moved;
//     the ratings line under the score bar carries all three current values
//     regardless, so showing the latest one here loses nothing).
// Parity was measured before anything was built on it (HO 684 STEP 0): 64 races
// both shapes, 0 date mismatches against the query this replaces.
//
// HO 768: the read moved into readRecentRaceMoves (lib/electoral-general.ts,
// pure of Next), and `rn = 1` gave way to the MOVED guard (lib/move-freshness.ts):
// a race shows its newest move that the guard passes, so a rater's first run
// after a gap no longer reads as that week's moves, and a race with no passing
// move has no entry. Same key, same tag, same return.
//
// `from` is the baseline rating for a pair's FIRST real move, so it should never
// be null — measured 0 of 64 at HO 684. The null branch in the renderer is
// therefore SHIPPED UNEXERCISED, i.e. unproven rather than protection.
//
// Return stays JSON-plain (Record of plain objects) — the unstable_cache
// authoring rule; a Map would round-trip to {} on a cache HIT. Tagged `races` so
// a ratings refresh flushes it alongside the rest of the races surface.
export type RaceMove = {
  /** ISO date (day granularity) of the move. */
  date: string;
  /** Raw source key: 'cook' | 'sabato' | 'inside_elections'. */
  source: string;
  /** Rating moved TO, verbatim from rating_history ("Toss Up", "Tilt R", …). */
  to: string;
  /** Rating moved FROM; null only if a pair's first row is somehow post-baseline. */
  from: string | null;
};

export const getRecentRaceMoves = unstable_cache(
  async (raceIds: string[]): Promise<Record<string, RaceMove>> => readRecentRaceMoves(getDb(), raceIds),
  ["getRecentRaceMoves"],
  { revalidate: 3600, tags: ["races"] },
);

// HO 393 — pro-Israel-PAC independent-expenditure DIRECTION per race, for the
// competitive race card's PAC SPENDING line. One row per (spender, target,
// support/oppose); grouped by race_id so a card can render every direction on a
// seat (e.g. KY-04 backing Gallrein + opposing Massie). Rides the `races` tag
// (the sync revalidates it) and, since HO 765, `general-ballot`, which a ballot
// read that READ a page expires (rung 0 reads the ballot). `support_oppose DESC` puts 'S'
// (backing) before 'O' (opposing) — the card's intended read order.
export type PacIeRow = {
  raceId: string;
  committeeId: string;
  candidateId: string;
  candidateName: string;
  supportOppose: "S" | "O";
  earliestDate: string | null;
  // HO 691 — is this target still in the race? Computed here, once, so both
  // render variants read a decided value instead of each re-deriving one.
  // `unknown` is NOT a soft `lost`: it renders exactly as the line always has,
  // present tense and undimmed. A classifier's silence is never a reason to hide
  // a stored fact, and that asymmetry is the whole safety property of the rule —
  // the failure mode of a missing status is a line that is merely out of date,
  // not a spent dollar the reader can no longer see.
  targetStatus: TargetStatus;
};

export const getPacIeSpending = unstable_cache(
  async (cycle: number): Promise<Record<string, PacIeRow[]>> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT race_id, committee_id, candidate_id, candidate_name,
                   support_oppose, earliest_date
            FROM pac_ie_spending
            WHERE cycle = ?
            ORDER BY race_id, support_oppose DESC, earliest_date ASC`,
      args: [cycle],
    });
    if (rs.rows.length === 0) return {};

    // The seat set is the DISTINCT race_ids on the table — 11 today (HO 691,
    // was 7 before that HO's refresh). Three small reads over one IN list, and
    // all are bounded by that set rather than by the corpus: the contest read
    // returned ~120 rows across the 11 seats. Says "three", not "one", because it
    // is three statements — the contest, roster and ballot shapes don't fold
    // into a single result set, and a comment that undercounts its own reads is
    // how a cost claim goes stale (the measured-number rule). HO 765 added the
    // ballot read (rung 0, lib/pac-target-status.ts).
    const seatIds = [...new Set(rs.rows.map((r) => r.race_id as string))];
    const marks = seatIds.map(() => "?").join(",");

    // Contests are joined through races on (state, chamber, district) — the same
    // shape backfill:race-challengers uses — because primaries.race_id is a dead
    // link (3 of 907 populated, HO 233). Districts: primaries.district is a
    // zero-padded TEXT ("07"), races.district an INTEGER, so CAST is required.
    //
    // THE CTE + CROSS JOINs ARE LOAD-BEARING, NOT STYLE. Written as a plain
    // 3-way JOIN the statless planner drives from `primary_candidates` — a SCAN
    // of every candidate row in the corpus, then two index seeks per row — and
    // ignores the 11-row `IN` list that is the only selective predicate in the
    // statement. CROSS JOIN is SQLite's documented way to pin join order, so the
    // seat set drives and the rest is seeks. Measured 2026-09-04 at 2,536
    // `primary_candidates` / 876 `primaries` rows, 11 seats, from the laptop
    // (so each figure carries an unquantified network component, and the
    // pre-existing pac_ie_spending read's own 29ms warm median is roughly the
    // floor that component sets):
    //   plain JOIN   cold 387ms · warm median 277ms · warm WORST 326ms
    //   this shape   cold  60ms · warm median  30ms · warm WORST  33ms
    // Adding `AND p.state IN (…)` was also tried and only halved it (151ms
    // worst) — it gives the planner a better filter, not a better drive order.
    // If this is ever "simplified" back to a flat JOIN, that 8x returns.
    //
    // HO 836: the three seat reads run together, since each takes only `seatIds`.
    // They were awaited one after another, 4 serial round trips with the read
    // above, where now it's 2 (C9 in HO 835's probe,
    // docs/probes/835-cold-home-plan.md).
    const [contestRs, rosterRs, ballotRs] = await Promise.all([
      db.execute({
        sql: `WITH seat AS (
              SELECT id, state, chamber, district FROM races WHERE id IN (${marks})
            )
            SELECT r.id AS race_id, p.id AS primary_id, p.primary_date,
                   p.runoff_date, p.election_round, pc.name, pc.status, pc.vote_pct
            FROM seat r
            CROSS JOIN primaries p
              ON p.state = r.state AND p.chamber = r.chamber
             AND ((p.district IS NULL AND r.district IS NULL)
                  OR CAST(p.district AS INTEGER) = r.district)
            CROSS JOIN primary_candidates pc ON pc.primary_id = p.id`,
        args: seatIds,
      }),
      db.execute({
        // HO 757: `on_ballot` rows excluded, as defence in depth. classifyTarget's
        // roster rungs are allow-lists (ROSTER_NOMINATED, ROSTER_WITHDRAWN) and
        // already skip the status, so leg 2 reads the rungs the same with or
        // without this; it keeps the roster this read hands on the one it handed
        // on before HO 757.
        sql: `SELECT race_id, name, status FROM race_candidates
            WHERE race_id IN (${marks}) AND status IS NOT 'on_ballot'`,
        args: seatIds,
      }),
      // HO 765 — rung 0's evidence: the November ballot of each seat whose page
      // reads a `box` (general_ballot_reads). The LEFT JOIN keeps a box seat with no
      // rows (name NULL), so "has a box read" and "names this target" stay two facts;
      // a seat absent here has no box read and gets no rung 0.
      db.execute({
        sql: `SELECT r.race_id, g.name, g.on_ballot, g.withdrawn, g.write_in, g.marked
            FROM general_ballot_reads r
            LEFT JOIN general_ballot g ON g.race_id = r.race_id
            WHERE r.race_id IN (${marks}) AND r.status = 'box'`,
        args: seatIds,
      }),
    ]);

    const contestsBySeat: Record<string, ContestRow[]> = {};
    for (const c of contestRs.rows)
      (contestsBySeat[c.race_id as string] ??= []).push({
        primaryId: c.primary_id as string,
        primaryDate: (c.primary_date as string | null) ?? null,
        runoffDate: (c.runoff_date as string | null) ?? null,
        round: c.election_round as string,
        name: c.name as string,
        status: (c.status as string | null) ?? null,
        votePct: (c.vote_pct as number | null) ?? null,
      });
    const rosterBySeat: Record<string, RosterRow[]> = {};
    for (const c of rosterRs.rows)
      (rosterBySeat[c.race_id as string] ??= []).push({
        name: c.name as string,
        status: (c.status as string | null) ?? null,
      });
    const ballotBySeat: Record<string, BallotRow[]> = {};
    for (const b of ballotRs.rows) {
      const rows = (ballotBySeat[b.race_id as string] ??= []);
      if (b.name == null) continue; // a box seat with no rows: [] still means "box"
      rows.push({
        name: b.name as string,
        onBallot: Number(b.on_ballot) === 1,
        withdrawn: Number(b.withdrawn) === 1,
        writeIn: Number(b.write_in) === 1,
        marked: Number(b.marked) === 1,
      });
    }

    // Wall clock of the render, not a request param: this read is cached under
    // the `races` tag, which sync:pac-ie and EVERY Kalshi tick (`15 */2`) flush,
    // so a primary result backfilled at noon is reflected within ~2h with no new
    // wiring, and (HO 765) under `general-ballot`, which a ballot read that READ a
    // page expires. The 3600s TTL is the backstop under that, not the refresh
    // path. HO 765: the clock is lib/clock.ts's clockNowMs (HO 758), the one now
    // election-day logic reads, so a leg can move it on a file: copy.
    const today = new Date(clockNowMs()).toISOString().slice(0, 10);
    const electionDate = electionDay(cycle).toISOString().slice(0, 10);

    const out: Record<string, PacIeRow[]> = {};
    for (const row of rs.rows) {
      const raceId = row.race_id as string;
      const so = (row.support_oppose as string) === "O" ? "O" : "S";
      const name = row.candidate_name as string;
      (out[raceId] ??= []).push({
        raceId,
        committeeId: row.committee_id as string,
        candidateId: row.candidate_id as string,
        candidateName: name,
        supportOppose: so,
        earliestDate: (row.earliest_date as string | null) ?? null,
        targetStatus: classifyTarget(
          name,
          contestsBySeat[raceId] ?? [],
          rosterBySeat[raceId] ?? [],
          today,
          ballotBySeat[raceId] ?? null,
          electionDate,
        ).status,
      });
    }
    return out;
  },
  ["getPacIeSpending"],
  { revalidate: 3600, tags: ["races", "general-ballot"] },
);

// HO 398 — race → news, the first surface off the observation join (HO 394/395).
// `observation_entities` links each news observation to the people it names; a
// race's incumbent is keyed by `entity_value = incumbent_bioguide_id` at
// `entity_type='person'`. Honest v1: the join is by bioguide, so this catches
// news mentioning the INCUMBENT (a challenger only if they're a sitting member,
// rare) — the surface labels/empties reflect that. `source` and the article url
// live in the observation's JSON `source` blob (ObsSource: publisher/url), so
// they're json_extract-ed. GROUP BY o.obs_id dedupes the rare case where one
// article resolves the same member twice. Plan (EXPLAIN, live Turso): driver is
// SEARCH oe USING idx_obs_entities_type_value → PK lookup on observations; the
// GROUP BY/ORDER temp b-trees are over the ~handful of matched rows, not a scan
// — the planner doesn't stray, so no INDEXED BY hint (HO 398 gate).
export type RaceNewsItem = {
  obsId: string;
  title: string;
  publisher: string;
  url: string;
  observedAt: string;
};

// HO 718 — the observation-news read, folded. getRaceNews, getMemberNews and
// the seat outlook's getSeatNews are the same projection over different person
// sets, so the SQL lives once here and each export is a cached wrapper. The
// HO 414 debt note ("fold on the 3rd obs-consumer") is discharged by this
// fold, 2026-09-12. `entity_value IN (…)` takes one placeholder per id, so a
// single id plans exactly as the old `= ?` did (the drive stays
// idx_obs_entities_type_value; re-EXPLAINed at HO 718 over the 34 Class 3
// ids).
export type ObservationNewsItem = RaceNewsItem & { bioguides: string[] };

async function readObservationNews(
  bioguides: string[],
  limit: number,
  titleTerms: readonly string[] = [],
): Promise<ObservationNewsItem[]> {
  if (bioguides.length === 0) return [];
  const db = getDb();
  // HO 718: `titleTerms`, when given, ANDs one `title LIKE '%term%'` OR-group.
  const termSql =
    titleTerms.length > 0
      ? `AND (${titleTerms.map(() => "o.title LIKE ?").join(" OR ")})`
      : "";
  const rs = await db.execute({
    sql: `SELECT o.obs_id,
                 o.title AS title,
                 json_extract(o.source, '$.publisher') AS publisher,
                 json_extract(o.source, '$.url') AS url,
                 o.observed_at AS observed_at,
                 GROUP_CONCAT(DISTINCT oe.entity_value) AS entity_values
          FROM observation_entities oe
          JOIN observations o ON o.obs_id = oe.obs_id
          WHERE oe.entity_type = 'person'
            AND oe.entity_value IN (${bioguides.map(() => "?").join(",")})
            ${termSql}
          GROUP BY o.obs_id
          ORDER BY o.observed_at DESC
          LIMIT ?`,
    args: [...bioguides, ...titleTerms.map((t) => `%${t}%`), limit],
  });
  return rs.rows
    .map((r) => ({
      obsId: r.obs_id as string,
      title: r.title as string,
      publisher: (r.publisher as string | null) ?? "",
      url: (r.url as string | null) ?? "",
      observedAt: r.observed_at as string,
      bioguides: String(r.entity_values ?? "")
        .split(",")
        .filter((b) => b.length > 0),
    }))
    // A well-formed news observation always carries a url; guard anyway so a
    // malformed source blob can't render a dead headline link.
    .filter((n) => n.url.length > 0);
}

// The wrappers keep their names, signatures, return type, cache keys and tags,
// so no caller moves; the `bioguides` field is dropped to keep RaceNewsItem's
// shape exactly.
function toRaceNewsItem(n: ObservationNewsItem): RaceNewsItem {
  return {
    obsId: n.obsId,
    title: n.title,
    publisher: n.publisher,
    url: n.url,
    observedAt: n.observedAt,
  };
}

export const getRaceNews = unstable_cache(
  async (
    incumbentBioguideId: string,
    limit = 8,
  ): Promise<RaceNewsItem[]> =>
    (await readObservationNews([incumbentBioguideId], limit)).map(toRaceNewsItem),
  ["getRaceNews"],
  { revalidate: 3600, tags: ["race-news"] },
);

// HO 414 — member→news: the sibling of getRaceNews keyed on the member's own
// bioguide (the member hub is the second consumer of the observation join).
// Cold-EXPLAINed clean: same idx_obs_entities_type_value drive + PK join +
// two small temp b-trees, GROUP BY doesn't replan the drive order.
export const getMemberNews = unstable_cache(
  async (bioguideId: string, limit = 8): Promise<RaceNewsItem[]> =>
    (await readObservationNews([bioguideId], limit)).map(toRaceNewsItem),
  ["getMemberNews"],
  { revalidate: 3600, tags: ["member-news"] },
);

// HO 718 — the seat outlook's NEWS panel: person-resolved observations about
// the cycle's incumbents, filtered to electoral titles (ruling B, 2026-09-12).
// Each term is matched as `title LIKE '%term%'` (ASCII case-insensitive).
//
// THE MISS IS INVISIBLE: a LIKE on titles has no recall figure. An electoral
// story whose headline uses none of these words never renders, and nothing on
// the page says so. The durable fix is an `electoral` tag in the observation
// extraction (backlog OPEN LOOPS), at which point this constant is deleted.
//
// Measured against the corpus at HO 718 STEP 0 over the 34 Class 3 ids: the
// handoff's first list returned 7 items, 2 electoral. `announce` matched any
// announcement (a Rotunda tribute) and `appoint` matched "disappoint", so
// `announce` is gone and `appoint` is ` appointed` with its leading space
// (bare `appointed` still matches "disappointed"; the cost is a title that
// OPENS with "Appointed", which misses). `won_t run` uses LIKE's `_` wildcard
// because the corpus carries both apostrophes (won't ×29, won’t ×8 across all
// titles); the curly `won’t run` form has no instance yet, and `will not run`
// reads 0 — both are untested, not proven. This list returned exactly the 2
// electoral items.
export const SEAT_NEWS_TERMS = [
  "retir",
  "re-election",
  "reelection",
  "won_t run",
  "will not run",
  "not seek",
  "candidacy",
  "special election",
  " appointed",
  "2028",
] as const;

export const getSeatNews = unstable_cache(
  async (bioguideIds: string[], limit = 5): Promise<ObservationNewsItem[]> =>
    readObservationNews(bioguideIds, limit, SEAT_NEWS_TERMS),
  ["getSeatNews"],
  { revalidate: 3600, tags: ["member-news"] },
);

// HO 718 — the 2028 ODDS line's three counts. Scalar subqueries on the cycle
// column of each table; 0 · 0 · 0 at 2028 against 469 · 34 · 407 at 2026,
// read 2026-09-12. A non-zero flips the line from its `none` form to counts.
export type CycleMarketCoverage = {
  kalshi: number;
  polymarket: number;
  ratings: number;
};

export const getCycleMarketCoverage = unstable_cache(
  async (cycle: number): Promise<CycleMarketCoverage> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT (SELECT COUNT(*) FROM kalshi_odds WHERE cycle = ?) AS kalshi,
                   (SELECT COUNT(*) FROM polymarket_odds WHERE cycle = ?) AS polymarket,
                   (SELECT COUNT(*) FROM race_ratings WHERE cycle = ?) AS ratings`,
      args: [cycle, cycle, cycle],
    });
    const r = rs.rows[0];
    return {
      kalshi: Number(r?.kalshi ?? 0),
      polymarket: Number(r?.polymarket ?? 0),
      ratings: Number(r?.ratings ?? 0),
    };
  },
  ["getCycleMarketCoverage"],
  { revalidate: 3600, tags: ["races", "race-ratings"] },
);

export const getMostCompetitiveRaces = unstable_cache(
  async (cycle: number, limit: number): Promise<CompetitiveRace[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `WITH race_summary AS (
              SELECT race_id,
                     MIN(ABS(rating_score)) AS competitiveness,
                     MAX(updated_at) AS latest_updated_at
              FROM race_ratings
              WHERE cycle = ?
              GROUP BY race_id
            )
            SELECT race_id FROM race_summary
            ORDER BY competitiveness ASC, latest_updated_at DESC
            LIMIT ?`,
      args: [cycle, limit],
    });
    const raceIds = rs.rows.map((row) => row.race_id as string);
    if (raceIds.length === 0) return [];

    // Detail fetch: ratings + incumbent join, each ONE read over the whole pool,
    // the two run together. HO 836: these were two reads per race in a serial
    // loop, 60 statements in 30 round trips for the 30-race pool on a cold `/`
    // (61 in 31 with the first read above: HO 835's probe,
    // docs/probes/835-cold-home-plan.md, C1). The ratings sort
    // race by race as the per-race read did; `rowid ASC` breaks `updated_at`
    // ties (13 of the 30 races held one at HO 836's STEP 0) in the order the
    // per-race read returned them, which came off idx_ratings_race in rowid
    // order. Without it the order of tied ratings was SQLite's to choose. LEFT
    // JOIN because the rating may exist before the race row (race_ratings has
    // no FK), and the race row may exist without an incumbent (open seat).
    // races.id is the primary key, so each race has at most one row.
    const marks = raceIds.map(() => "?").join(", ");
    const [detail, raceRows] = await Promise.all([
      db.execute({
        sql: `SELECT id, race_id, source, rating, rating_score, rating_date,
                source_url, cycle, updated_at
              FROM race_ratings
              WHERE race_id IN (${marks})
              ORDER BY race_id, updated_at DESC, rowid ASC`,
        args: raceIds,
      }),
      db.execute({
        sql: `SELECT r.id AS race_id, r.chamber, m.name AS incumbent_name,
                m.party AS incumbent_party,
                m.bioguide_id AS incumbent_bioguide_id
              FROM races r
              LEFT JOIN members m
                ON m.bioguide_id = r.incumbent_bioguide_id
              WHERE r.id IN (${marks})`,
        args: raceIds,
      }),
    ]);
    const ratingRowsByRace = new Map<string, Record<string, unknown>[]>();
    for (const r of detail.rows) {
      const k = r.race_id as string;
      const list = ratingRowsByRace.get(k);
      if (list) list.push(r as Record<string, unknown>);
      else ratingRowsByRace.set(k, [r as Record<string, unknown>]);
    }
    const metaByRace = new Map<string, Record<string, unknown>>();
    for (const r of raceRows.rows) {
      const k = r.race_id as string;
      if (!metaByRace.has(k)) metaByRace.set(k, r as Record<string, unknown>);
    }

    // Assembled in the first read's order.
    const out: CompetitiveRace[] = [];
    for (const raceId of raceIds) {
      const ratings = (ratingRowsByRace.get(raceId) ?? [])
        .map((r) => rowToRaceRating(r))
        .filter((x): x is RaceRating => x !== null);
      const first = ratings[0];
      if (!first) continue;
      const competitivenessScore = ratings.reduce(
        (best, r) =>
          Math.abs(r.ratingScore) < Math.abs(best) ? r.ratingScore : best,
        first.ratingScore,
      );
      const meta = metaByRace.get(raceId);
      const chamberRaw = (meta?.chamber as string | undefined) ?? null;
      const chamber =
        chamberRaw === "house" || chamberRaw === "senate" ? chamberRaw : null;
      out.push({
        raceId,
        ratings,
        competitivenessScore,
        chamber,
        incumbentName: (meta?.incumbent_name as string | null) ?? null,
        incumbentParty: normalizePartyVariant(
          (meta?.incumbent_party as string | null) ?? null,
        ),
        incumbentBioguideId:
          (meta?.incumbent_bioguide_id as string | null) ?? null,
      });
    }
    return out;
  },
  ["getMostCompetitiveRaces"],
  { revalidate: 86400, tags: ["race-ratings", "members"] },
);

// ---- Races index (handoff 84) -------------------------------------------

export type RaceIndexRow = {
  raceId: string;
  chamber: "house" | "senate";
  state: string;
  district: number | null;
  cycle: number;
  incumbentName: string | null;
  incumbentParty: PartyKey | null;
  incumbentBioguideId: string | null;
  // HO 225: earliest term startYear from members.terms_json (min across terms).
  // Drives the district-modal card's tenure / FIRST ELECTED. null when the
  // incumbent is unmapped or terms_json is missing/unparseable.
  incumbentFirstElected: number | null;
  // HO 221: retirement flag. 0 = incumbent not running (OPEN seat → amber OPEN
  // tag + ○ glyph + cash suppressed); NULL/1 = render as a normal defended
  // incumbent. NULL is NOT open (the honest uncurated default). Hand-seeded
  // from Ballotpedia via races-seed.json; distinct from incumbent_bioguide_id
  // IS NULL (vacancy/unmapped, which can't express a retirement).
  incumbentRunning: number | null;
  // HO 759: the tag for an incumbent this seat's ballot doesn't carry. Never
  // set by getRacesIndex: the page merges it from getIncumbentQualifiers
  // (lib/incumbent-tag.ts withIncumbentTags), whose cache tags differ.
  incumbentTag?: IncumbentQualifier | null;
  // HO 210 Pass 2: incumbent photo for the pinned map card (member-photo
  // pattern; onError → initials). 137/137 rated incumbents have one.
  incumbentDepictionUrl: string | null;
  // HO 212: incumbent cash-on-hand in CENTS, from member_fundraising (FEC,
  // HO 83), joined 1:1 on (bioguide_id, cycle). null when the incumbent has
  // no filing on record (9/137 today); a real filed-but-empty account is 0.
  // Challenger cash is structurally unavailable (table is bioguide-keyed).
  incumbentCashOnHand: number | null;
  // HO 214: 2024 House general margin, SIGNED pct points (R-won positive,
  // D-won negative). House-only — null for Senate (no 2024 general), RCV
  // states (ME/AK), and unresolved pages. Lives on races.margin_2024.
  margin2024: number | null;
  // HO 218: per-seat Kalshi market odds for the card line, LEFT JOIN'd 1:1 from
  // kalshi_odds. null when Kalshi runs no general market for the seat (e.g.
  // S-KY, which has only primary markets) — render nothing, same null-safe
  // absence as cash/margin.
  kalshiOdds: KalshiOdds | null;
  // HO 260: per-seat Polymarket market odds (Senate seats — HO 256 writes 34/35),
  // LEFT JOIN'd 1:1 from polymarket_odds. null when Polymarket runs no live seat
  // market (every House seat — Polymarket only covers Senate — and the one
  // uncovered Senate seat). Drives the v2 rich card's Polymarket diamond + cell.
  polymarketOdds: PolymarketOdds | null;
  // HO 826: when the odds cron last wrote each venue's row (`updated_at`, one
  // ISO stamp per tick for every seat the feed returned). Each is null when its
  // odds are. The cron upserts and never deletes, so a market that leaves the
  // feed keeps its last price; lib/electoral-rows.ts's withoutStaleOdds reads
  // these to take a price the sync hasn't written in 24 hours.
  kalshiUpdatedAt: string | null;
  polymarketUpdatedAt: string | null;
  // Per-source ratings; null when that rater rated it Solid/Safe (and
  // therefore wasn't seeded) or hasn't rated the seat at all.
  cookRating: string | null;
  sabatoRating: string | null;
  ieRating: string | null;
  // Most competitive rating across sources, with its signed score. Negative
  // is bluer; 0 is toss-up; positive is redder. Drives the sort.
  consensusRating: string | null;
  consensusScore: number | null;
};

// HO 225: earliest term startYear across a member's terms_json (the raw terms
// array stored by sync:members). Returns null on missing/unparseable JSON or no
// numeric startYear — the card degrades (no FIRST ELECTED) rather than fakes.
function firstElectedFromTerms(termsJson: string | null): number | null {
  if (!termsJson) return null;
  try {
    const terms = JSON.parse(termsJson) as Array<{ startYear?: number | string }>;
    if (!Array.isArray(terms)) return null;
    let min: number | null = null;
    for (const t of terms) {
      const y = typeof t.startYear === "string" ? Number(t.startYear) : t.startYear;
      if (typeof y === "number" && Number.isFinite(y) && (min === null || y < min)) {
        min = y;
      }
    }
    return min;
  } catch {
    return null;
  }
}

// Index of every race with at least one rating row. INNER JOIN excludes
// the 432 House stubs from backfill:races that have no ratings yet —
// surfacing them all would be 90% noise on the page. Pivot the three
// sources into columns via MAX(CASE WHEN ...) so each race renders one row.
// Sort: chamber DESC (Senate before House — Senate is the smaller pane and
// reads as the lead), then |consensus_score| ASC so toss-ups float to the
// top of each section, then state/district as tiebreak.
export const getRacesIndex = unstable_cache(
  async (cycle: number): Promise<RaceIndexRow[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT r.id, r.chamber, r.state, r.district, r.cycle,
                   r.incumbent_bioguide_id, r.margin_2024, r.incumbent_running,
                   m.name AS incumbent_name,
                   m.party AS incumbent_party,
                   m.depiction_url AS incumbent_depiction_url,
                   m.terms_json AS incumbent_terms_json,
                   mf.cash_on_hand AS incumbent_cash_on_hand,
                   ko.event_ticker AS ko_event_ticker,
                   ko.implied_pct AS ko_implied_pct,
                   ko.favorite_label AS ko_favorite_label,
                   ko.favorite_is_party AS ko_favorite_is_party,
                   ko.favorite_party AS ko_favorite_party,
                   ko.open_interest AS ko_open_interest,
                   ko.close_time AS ko_close_time,
                   ko.updated_at AS ko_updated_at,
                   pm.implied_pct AS pm_implied_pct,
                   pm.slug AS pm_slug,
                   pm.favorite_label AS pm_favorite_label,
                   pm.favorite_is_party AS pm_favorite_is_party,
                   pm.favorite_party AS pm_favorite_party,
                   pm.volume AS pm_volume,
                   pm.liquidity AS pm_liquidity,
                   pm.end_date AS pm_end_date,
                   pm.updated_at AS pm_updated_at,
                   MAX(CASE WHEN rr.source = 'cook' THEN rr.rating END) AS cook_rating,
                   MAX(CASE WHEN rr.source = 'cook' THEN rr.rating_score END) AS cook_score,
                   MAX(CASE WHEN rr.source = 'sabato' THEN rr.rating END) AS sabato_rating,
                   MAX(CASE WHEN rr.source = 'sabato' THEN rr.rating_score END) AS sabato_score,
                   MAX(CASE WHEN rr.source = 'inside_elections' THEN rr.rating END) AS ie_rating,
                   MAX(CASE WHEN rr.source = 'inside_elections' THEN rr.rating_score END) AS ie_score
            FROM races r
            INNER JOIN race_ratings rr ON rr.race_id = r.id AND rr.cycle = r.cycle
            LEFT JOIN members m ON m.bioguide_id = r.incumbent_bioguide_id
            LEFT JOIN member_fundraising mf
                   ON mf.bioguide_id = r.incumbent_bioguide_id AND mf.cycle = r.cycle
            LEFT JOIN kalshi_odds ko ON ko.race_id = r.id
            LEFT JOIN polymarket_odds pm ON pm.race_id = r.id
            WHERE r.cycle = ?
            GROUP BY r.id`,
      args: [cycle],
    });

    const out: RaceIndexRow[] = [];
    for (const row of rs.rows) {
      const chamberRaw = row.chamber as string;
      const chamber =
        chamberRaw === "senate" ? "senate" : ("house" as const);

      const cookRating = (row.cook_rating as string | null) ?? null;
      const sabatoRating = (row.sabato_rating as string | null) ?? null;
      const ieRating = (row.ie_rating as string | null) ?? null;
      const cookScore = row.cook_score as number | null;
      const sabatoScore = row.sabato_score as number | null;
      const ieScore = row.ie_score as number | null;

      // Pick the most competitive (smallest |score|) rating across sources
      // as the "consensus" for sort + display. Tie-break: prefer Cook
      // (most established forecaster) when |score| matches.
      const candidates: Array<{ rating: string; score: number }> = [];
      if (cookRating !== null && cookScore !== null)
        candidates.push({ rating: cookRating, score: cookScore });
      if (sabatoRating !== null && sabatoScore !== null)
        candidates.push({ rating: sabatoRating, score: sabatoScore });
      if (ieRating !== null && ieScore !== null)
        candidates.push({ rating: ieRating, score: ieScore });
      let consensusRating: string | null = null;
      let consensusScore: number | null = null;
      if (candidates.length > 0) {
        const winner = candidates.reduce((best, c) =>
          Math.abs(c.score) < Math.abs(best.score) ? c : best,
        );
        consensusRating = winner.rating;
        consensusScore = winner.score;
      }

      out.push({
        raceId: row.id as string,
        chamber,
        state: row.state as string,
        district: (row.district as number | null) ?? null,
        cycle: Number(row.cycle),
        incumbentName: (row.incumbent_name as string | null) ?? null,
        incumbentParty: normalizePartyVariant(
          (row.incumbent_party as string | null) ?? null,
        ),
        incumbentBioguideId:
          (row.incumbent_bioguide_id as string | null) ?? null,
        incumbentFirstElected: firstElectedFromTerms(
          row.incumbent_terms_json as string | null,
        ),
        incumbentRunning:
          row.incumbent_running == null ? null : Number(row.incumbent_running),
        incumbentDepictionUrl:
          (row.incumbent_depiction_url as string | null) ?? null,
        incumbentCashOnHand:
          row.incumbent_cash_on_hand == null
            ? null
            : Number(row.incumbent_cash_on_hand),
        margin2024:
          row.margin_2024 == null ? null : Number(row.margin_2024),
        kalshiOdds:
          row.ko_implied_pct == null
            ? null
            : {
                raceId: row.id as string,
                eventTicker: (row.ko_event_ticker as string | null) ?? "",
                impliedPct: Number(row.ko_implied_pct),
                favoriteLabel: (row.ko_favorite_label as string | null) ?? "",
                favoriteIsParty: Number(row.ko_favorite_is_party) === 1,
                favoriteParty:
                  (row.ko_favorite_party as "D" | "R" | "I" | null) ?? null,
                openInterest:
                  row.ko_open_interest == null
                    ? null
                    : Number(row.ko_open_interest),
                closeTime: (row.ko_close_time as string | null) ?? null,
              },
        polymarketOdds:
          row.pm_implied_pct == null
            ? null
            : {
                raceId: row.id as string,
                slug: (row.pm_slug as string | null) ?? "",
                impliedPct: Number(row.pm_implied_pct),
                favoriteLabel: (row.pm_favorite_label as string | null) ?? "",
                favoriteIsParty: Number(row.pm_favorite_is_party) === 1,
                favoriteParty:
                  (row.pm_favorite_party as "D" | "R" | "I" | null) ?? null,
                volume: row.pm_volume == null ? null : Number(row.pm_volume),
                liquidity:
                  row.pm_liquidity == null ? null : Number(row.pm_liquidity),
                endDate: (row.pm_end_date as string | null) ?? null,
              },
        kalshiUpdatedAt:
          row.ko_implied_pct == null
            ? null
            : ((row.ko_updated_at as string | null) ?? null),
        polymarketUpdatedAt:
          row.pm_implied_pct == null
            ? null
            : ((row.pm_updated_at as string | null) ?? null),
        cookRating,
        sabatoRating,
        ieRating,
        consensusRating,
        consensusScore,
      });
    }

    // In-JS sort because rating-score columns come from a CASE inside the
    // same GROUP BY and the engine treats them as nullable. Sorting in JS
    // is also where the chamber-first ordering lives.
    out.sort((a, b) => {
      if (a.chamber !== b.chamber) {
        return a.chamber === "senate" ? -1 : 1;
      }
      const aAbs = a.consensusScore === null ? 99 : Math.abs(a.consensusScore);
      const bAbs = b.consensusScore === null ? 99 : Math.abs(b.consensusScore);
      if (aAbs !== bAbs) return aAbs - bAbs;
      if (a.state !== b.state) return a.state.localeCompare(b.state);
      const ad = a.district ?? 0;
      const bd = b.district ?? 0;
      return ad - bd;
    });

    return out;
  },
  // HO 826: the "826" part says, in the key, that no render after the deploy
  // reads an entry cached in the old shape. Such an entry carries no write
  // times, and withoutStaleOdds reads a missing time as stale, so it would
  // blank every price for up to an hour. Next 16 also keys an entry on the
  // callback's source (`cb.toString()`, unstable-cache.js:58), which the two new
  // columns change, so the part is the stated reason rather than the only
  // guard. No other key here carries a version part.
  ["getRacesIndex", "826"],
  { revalidate: 3600, tags: ["race-ratings", "races", "members"] },
);

// ---- Battlefield axis (HO 254) ------------------------------------------

export type BattlefieldSeat = {
  raceId: string;
  chamber: "house" | "senate";
  // Compact seat label for the axis marker / band popover: "PA-SEN" / "NC-13".
  label: string;
  // Rater-consensus lean on the [-3, +3] fine scale (D negative, R positive),
  // averaged across the sources present. Drives the marker's x position.
  consensus: number;
  // Marker fill. From races.incumbent_bioguide_id → members.party (the per-seat
  // incumbent), so on an OPEN seat this is the party that held it going in —
  // exactly the handoff's "party that held the seat going in"; null = neutral.
  incumbentParty: PartyKey | null;
  // HO 221 retirement flag surfaced for the marker's open treatment.
  isOpen: boolean;
};

// Bucket string → signed fine-scale numeric (D negative / R positive). Read
// from the LIVE rating string, NOT race_ratings.rating_score: the stored score
// flattens IE's Tilt to ±1, but the battlefield wants Tilt at ±0.5 (it sits
// between Toss-up and Lean). Mapping (verified against the live vocab, HO 254):
//   Toss Up → 0 · Tilt D/R → ∓0.5 · Lean D/R → ∓1 · Likely D/R → ∓2 ·
//   Solid D/R (Cook, IE) / Safe D/R (Sabato) → ∓3.
function battlefieldScale(rating: string): number | null {
  if (rating === "Toss Up") return 0;
  const dir = rating.endsWith(" D") ? -1 : rating.endsWith(" R") ? 1 : null;
  if (dir === null) return null;
  if (rating.startsWith("Tilt")) return dir * 0.5;
  if (rating.startsWith("Lean")) return dir * 1;
  if (rating.startsWith("Likely")) return dir * 2;
  if (rating.startsWith("Solid") || rating.startsWith("Safe")) return dir * 3;
  return null;
}

// Compact axis label from a deterministic race id: S-PA-2026 → "PA-SEN",
// PA-13-2026 → "PA-13". Falls back to the raw id for any other shape.
function battlefieldLabel(raceId: string): string {
  if (raceId.startsWith("S-")) {
    const state = raceId.split("-")[1];
    return state ? `${state}-SEN` : raceId;
  }
  const m = raceId.match(/^([A-Z]{2})-(\d{2})-\d{4}$/);
  if (m) return `${m[1]}-${m[2]}`;
  return raceId;
}

// HO 254: every seat with ≥1 rating, mapped to a consensus lean for the D↔R
// battlefield axis. Additive — does NOT touch getMostCompetitiveRaces or
// getRacesIndex. Same INNER JOIN universe as getRacesIndex (rated seats only,
// 137-ish), but returns the AVERAGED fine-scale consensus rather than the
// pick-most-competitive score. Seats whose ratings don't map (none today) drop.
export const getBattlefieldSeats = unstable_cache(
  async (cycle: number): Promise<BattlefieldSeat[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT r.id, r.chamber, r.incumbent_running,
                   m.party AS incumbent_party,
                   MAX(CASE WHEN rr.source = 'cook' THEN rr.rating END) AS cook_rating,
                   MAX(CASE WHEN rr.source = 'sabato' THEN rr.rating END) AS sabato_rating,
                   MAX(CASE WHEN rr.source = 'inside_elections' THEN rr.rating END) AS ie_rating
            FROM races r
            INNER JOIN race_ratings rr ON rr.race_id = r.id AND rr.cycle = r.cycle
            LEFT JOIN members m ON m.bioguide_id = r.incumbent_bioguide_id
            WHERE r.cycle = ?
            GROUP BY r.id`,
      args: [cycle],
    });

    const out: BattlefieldSeat[] = [];
    for (const row of rs.rows) {
      const mapped = [row.cook_rating, row.sabato_rating, row.ie_rating]
        .filter((x): x is string => typeof x === "string")
        .map(battlefieldScale)
        .filter((x): x is number => x !== null);
      if (mapped.length === 0) continue; // unmappable ratings → drop the seat
      const consensus = mapped.reduce((a, b) => a + b, 0) / mapped.length;
      const chamberRaw = row.chamber as string;
      const raceId = row.id as string;
      out.push({
        raceId,
        chamber: chamberRaw === "senate" ? "senate" : "house",
        label: battlefieldLabel(raceId),
        consensus,
        incumbentParty: normalizePartyVariant(
          (row.incumbent_party as string | null) ?? null,
        ),
        // HO 221 rule: NULL is NOT open (the honest uncurated default) — only an
        // explicit 0 lights it. Number(null) === 0 would wrongly flag every
        // uncurated seat, so guard the null first.
        isOpen: row.incumbent_running != null && Number(row.incumbent_running) === 0,
      });
    }
    return out;
  },
  ["getBattlefieldSeats"],
  { revalidate: 3600, tags: ["race-ratings", "races", "members"] },
);

// HO 710: the seat outlook for a cycle that has no ratings yet — every seat up
// in `cycle`, with the facts-on-the-name axes (HO 718). Deliberately NOT a
// variant of getRacesIndex or getBattlefieldSeats: both INNER JOIN race_ratings
// (:2556, :2750) and `data/` carries rating files for 2026 only, so either
// would return zero rows for 2028 by construction.
export type SeatOutlookRow = {
  bioguideId: string;
  name: string;
  party: string | null;
  state: string;
  district: number | null;
  chamber: "senate" | "house";
  nextElectionYear: number | null;
  // The derived race id for THIS cycle, null when the seat can't have one (an
  // at-large House seat — see the district note in the query below).
  raceId: string | null;
  incumbentRunning: number | null;
  openSignal: string | null;
  openSignalDate: string | null;
  openSignalUrl: string | null;
  // HO 718: the row's `races.last_verified` — the seed stamp, so the dateline's
  // "retirement statements last checked" derives from the rows that carry one.
  lastVerified: string | null;
  // For an appointee, the contest that decides who holds the seat first, when
  // that row exists; null means the qualifier renders as plain text, no link.
  decidingRaceId: string | null;
  // HO 718: the APPOINTEE axis — `nextElectionYear` when it is not this cycle
  // (an appointee whose special comes first), else null.
  awaitingSpecial: number | null;
  // The STATEMENT axis: "open" = incumbent_running 0 (NOT RUNNING), "likely" =
  // open_signal 'indicated' (MAY NOT RUN), "none" = no statement.
  status: "open" | "likely" | "none";
};

// MEMBERS-FIRST, and the reason is a measurement rather than a preference. The
// Class 3 seat set is a fact of law (34 seats, read 2026-09-10); `races` at a
// given cycle is whatever `backfill:races` has minted and NEVER RETRACTED. At
// cycle 2028 that is 38 rows, six of which no sitting Class 3 member holds:
// S-FL and S-OH still carry Rubio and Vance, who left for the executive branch,
// and S-MN / S-MS / S-NE / S-NJ belong to other classes entirely. A races-first
// list would render six phantom seats. (The retraction gap is its own backlog
// line; nothing here waits on it, because the six cannot appear when the member
// roster drives the list.)
//
// The `r` join therefore supplies SIGNAL COLUMNS ONLY — never the incumbent,
// who comes from `m`. That is what makes a stale row harmless: S-FL-2028 exists
// and is joined, but only its (NULL) open_signal / incumbent_running are read,
// and Rubio never reaches the render.
export const getSeatOutlook = unstable_cache(
  async (cycle: number): Promise<SeatOutlookRow[]> => {
    const db = getDb();
    const senateClass = senateClassForCycle(cycle);
    // The cycle is bound TWICE over, as a number for the integer comparisons and
    // as a STRING for the two id expressions. A JS number arrives as SQLite REAL,
    // and `||` renders a REAL as "2028.0" — so binding the number here builds
    // 'S-FL-2028.0', an id that matches no row. The LEFT JOIN then finds nothing
    // and every seat reads "no signal on file", which is exactly what a correct
    // pre-seed run also looks like. `backfill-races.ts` does not hit this because
    // it concatenates the INTEGER column `m.next_election_year` directly.
    const cycleText = String(cycle);

    // The derived-id expression is the THIRD copy of raceIdFromMember's format
    // (lib/race-id.ts:17, scripts/backfill-races.ts:34-37) — all three carry
    // the same keep-in-sync note. At-large House seats (district IS NULL) get
    // NULL, matching raceIdFromMember, which returns null for exactly that case.
    // HO 711: the at-large arm. Before it, a district-NULL House member got a
    // NULL id here and rendered with no race link at all. The delegate carve is
    // already applied in the WHERE below, so a NULL district reaching this CASE
    // is an at-large seat by construction.
    const derivedId = `CASE
        WHEN m.chamber = 'senate' THEN 'S-' || m.state || '-' || ?
        WHEN m.district IS NULL THEN m.state || '-AL-' || ?
        ELSE m.state || '-' || printf('%02d', m.district) || '-' || ?
      END`;

    const rs = await db.execute({
      sql: `SELECT m.bioguide_id, m.name, m.party, m.state, m.district, m.chamber,
                   m.next_election_year,
                   ${derivedId} AS race_id,
                   r.incumbent_running, r.open_signal, r.open_signal_date,
                   r.open_signal_url, r.last_verified,
                   d.id AS deciding_race_id
              FROM members m
              LEFT JOIN races r
                ON r.cycle = ? AND r.id = ${derivedId}
              LEFT JOIN races d
                ON m.chamber = 'senate' AND m.next_election_year <> ?
               AND d.id = 'S-' || m.state || '-' || m.next_election_year
             WHERE m.is_current = 1
               AND (
                     (m.chamber = 'senate' AND m.senate_class = ?)
                     -- HO 710 ruling section 2: the territorial carve is the
                     -- ONLY House filter. A district IS NOT NULL clause would
                     -- silently drop the six at-large voting seats (AK, DE, ND,
                     -- SD, VT, WY), which store district NULL — a list of a
                     -- cycle's seats that omits six states is not a seat list.
                  OR (m.chamber = 'house' AND m.next_election_year = ?
                      AND m.state NOT IN ('DC','AS','GU','MP','PR','VI'))
                   )`,
      args: [
        // The derived-id CASE carries THREE placeholders (senate / at-large /
        // numbered) and is interpolated twice, so six cycleText binds precede
        // the first integer one. All six are the STRING form — see cycleText.
        cycleText,
        cycleText,
        cycleText, // the SELECTed derived id
        cycle, // r.cycle
        cycleText,
        cycleText,
        cycleText, // the derived id repeated inside the r join
        cycle, // the <> guard on the deciding join
        senateClass, // senate arm
        cycle, // house arm
      ],
    });

    const rows: SeatOutlookRow[] = rs.rows.map((row) => {
      const chamber = row.chamber === "senate" ? "senate" : "house";
      const nextElectionYear =
        row.next_election_year == null ? null : Number(row.next_election_year);
      const openSignal = (row.open_signal as string | null) ?? null;
      const incumbentRunning =
        row.incumbent_running == null ? null : Number(row.incumbent_running);

      // HO 718: TWO INDEPENDENT AXES, NO PRECEDENCE. The HO 710 rule (TBD >
      // OPEN > LIKELY) ordered tiers of ONE status column; the tiers are gone
      // and each fact now rides on the incumbent's name, so there is no column
      // for one fact to outrank another in. A row can carry both.
      //   statement: incumbent_running 0 → "open" (NOT RUNNING); else
      //              open_signal 'indicated' → "likely" (MAY NOT RUN); else none.
      //   appointee: next_election_year ≠ cycle → awaitingSpecial = that year.
      //
      // `incumbentRunning !== null` guards Number(null) === 0, which would flag
      // every uncurated seat as NOT RUNNING (the HO 221 rule).
      let status: SeatOutlookRow["status"] = "none";
      if (incumbentRunning !== null && incumbentRunning === 0) {
        status = "open";
      } else if (openSignal === "indicated") {
        status = "likely";
      }
      const awaitingSpecial =
        nextElectionYear !== null && nextElectionYear !== cycle
          ? nextElectionYear
          : null;

      return {
        bioguideId: row.bioguide_id as string,
        name: row.name as string,
        party: (row.party as string | null) ?? null,
        state: row.state as string,
        district: row.district == null ? null : Number(row.district),
        chamber,
        nextElectionYear,
        raceId: (row.race_id as string | null) ?? null,
        incumbentRunning,
        openSignal,
        openSignalDate: (row.open_signal_date as string | null) ?? null,
        openSignalUrl: (row.open_signal_url as string | null) ?? null,
        lastVerified: (row.last_verified as string | null) ?? null,
        decidingRaceId: (row.deciding_race_id as string | null) ?? null,
        awaitingSpecial,
        status,
      };
    });

    // The query's default order: chamber, then state, then district. Grouping
    // by party and qualified-first ordering are the component's (HO 718). No
    // new index — both tables are small (34 senate + 0 house rows at 2028; 433
    // current House members is the ceiling once the 120th roster lands,
    // measured 2026-09-10).
    rows.sort(
      (a, b) =>
        (a.chamber === b.chamber ? 0 : a.chamber === "senate" ? -1 : 1) ||
        a.state.localeCompare(b.state) ||
        (a.district ?? 0) - (b.district ?? 0),
    );
    return rows;
  },
  ["getSeatOutlook"],
  // No new cache wiring: "races" is already flushed by the Kalshi cron and by a
  // manual POST /api/revalidate?tag=races after a seed. The TTL is the backstop.
  { revalidate: 3600, tags: ["races", "members"] },
);

// HO 219: Kalshi chamber-control (House/Senate balance of power) for the /races
// hero band. Reads the single dashboard_state JSON blob the Kalshi cron writes;
// null (or a null chamber) when no blob exists yet → the band cell degrades.
// Tag "races" so the cron's revalidateTag("races") flushes it.
// HO 827: returns the row's write time with the blob, so the page can treat a
// blob the cron hasn't written in 24 hours as gone (lib/electoral-rows.ts,
// unlessStale), as HO 826 treats a seat's price.
export type ChamberControlRead = { control: ChamberControl; updatedAt: string | null };
export const getChamberControl = unstable_cache(
  async (): Promise<ChamberControlRead | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: "SELECT value, updated_at FROM dashboard_state WHERE key = 'kalshi_chamber_control' LIMIT 1",
      args: [],
    });
    const raw = rs.rows[0]?.value as string | undefined;
    if (!raw) return null;
    try {
      return {
        control: JSON.parse(raw) as ChamberControl,
        updatedAt: (rs.rows[0]?.updated_at as string | null | undefined) ?? null,
      };
    } catch {
      return null;
    }
  },
  ["getChamberControl"],
  { revalidate: 3600, tags: ["races"] },
);

export const getReport = unstable_cache(
  async (slug: string): Promise<Report | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT slug, title, week_start, week_end, content_md, created_at
            FROM reports WHERE slug = ? LIMIT 1`,
      args: [slug],
    });
    const r = rs.rows[0];
    if (!r) return null;
    return {
      slug: r.slug as string,
      title: r.title as string,
      weekStart: r.week_start as string,
      weekEnd: r.week_end as string,
      contentMd: r.content_md as string,
      createdAt: r.created_at as string,
    };
  },
  ["report"],
  { revalidate: 3600, tags: ["reports"] },
);

// ---- Stock trades (handoff 70) ------------------------------------------

export type StockTrade = {
  id: string;
  bioguideId: string | null;
  memberNameRaw: string;
  // HO 806: `members.name` when the filer is matched, the disclosed name
  // otherwise (a feed's filer spelling can carry credentials or legal first
  // names, so the readers show the member's own name).
  memberName: string;
  chamber: "senate" | "house";
  ticker: string | null;
  assetDescription: string | null;
  transactionType: string | null;
  transactionDate: string | null;
  disclosureDate: string;
  amount: string | null;
  owner: string | null;
};

function rowToStockTrade(r: Record<string, unknown>): StockTrade {
  const chamber = r.chamber as string;
  return {
    id: r.id as string,
    bioguideId: (r.bioguide_id as string | null) ?? null,
    memberNameRaw: r.member_name_raw as string,
    memberName: String(r.member_name ?? r.member_name_raw ?? ""),
    chamber: chamber === "senate" || chamber === "house" ? chamber : "house",
    ticker: (r.ticker as string | null) ?? null,
    assetDescription: (r.asset_description as string | null) ?? null,
    transactionType: (r.transaction_type as string | null) ?? null,
    transactionDate: (r.transaction_date as string | null) ?? null,
    disclosureDate: (r.disclosure_date as string | null) ?? "",
    amount: (r.amount as string | null) ?? null,
    owner: (r.owner as string | null) ?? null,
  };
}

// Tagged `member-trades` separately from `bills` — trade data refreshes on its
// own cron step and we want a tight invalidation surface so unrelated bills
// writes don't bust the trade cache. HO 806 adds `members`, since the row
// carries the joined member name. 1-hour backstop: the feed rebuilds every two
// hours and the sync reads it every six.
export const getMemberTrades = unstable_cache(
  async (bioguideId: string, limit = 20): Promise<StockTrade[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT t.id, t.bioguide_id, t.member_name_raw, t.chamber, t.ticker,
              t.asset_description, t.transaction_type, t.transaction_date,
              t.disclosure_date, t.amount, t.owner,
              COALESCE(m.name, t.member_name_raw) AS member_name
            FROM stock_trades t
            LEFT JOIN members m ON m.bioguide_id = t.bioguide_id
            WHERE t.bioguide_id = ?
            ORDER BY t.disclosure_date DESC, t.transaction_date DESC, t.id DESC
            LIMIT ?`,
      args: [bioguideId, limit],
    });
    return rs.rows.map(rowToStockTrade);
  },
  ["getMemberTrades"],
  { revalidate: 3600, tags: ["member-trades", "members"] },
);

export const getMemberTradeCount = unstable_cache(
  async (bioguideId: string): Promise<number> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM stock_trades WHERE bioguide_id = ?`,
      args: [bioguideId],
    });
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["getMemberTradeCount"],
  { revalidate: 3600, tags: ["member-trades"] },
);

// HO 389 — the corpus-wide /trades index. Shares the `member-trades` tag so the
// trades cron's revalidateTag("member-trades") (app/api/sync/route.ts) flushes
// these too. The recency feed forces idx_trades_disclosure_date on the unfiltered
// path (pre-ordered walk down the date index, LIMIT short-circuits); the
// member-scoped path drops the hint so the planner uses idx_trades_bioguide.
// Amount bands stay raw strings — no min/max parse in v1 (schema note).
export const getRecentTrades = unstable_cache(
  async (
    opts: { bioguideId?: string; page?: number; pageSize?: number } = {},
  ): Promise<{
    trades: StockTrade[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  }> => {
    const db = getDb();
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = opts.pageSize ?? 50;
    const offset = (page - 1) * pageSize;
    // HO 806: the member's own name beside the disclosed one (StockTrade.memberName).
    const cols = `t.id, t.bioguide_id, t.member_name_raw, t.chamber, t.ticker,
        t.asset_description, t.transaction_type, t.transaction_date,
        t.disclosure_date, t.amount, t.owner,
        COALESCE(m.name, t.member_name_raw) AS member_name`;

    const [rs, countRs] = opts.bioguideId
      ? await Promise.all([
          db.execute({
            sql: `SELECT ${cols} FROM stock_trades t
                  LEFT JOIN members m ON m.bioguide_id = t.bioguide_id
                  WHERE t.bioguide_id = ?
                  ORDER BY t.disclosure_date DESC, t.transaction_date DESC, t.id DESC
                  LIMIT ? OFFSET ?`,
            args: [opts.bioguideId, pageSize, offset],
          }),
          db.execute({
            sql: `SELECT COUNT(*) AS n FROM stock_trades WHERE bioguide_id = ?`,
            args: [opts.bioguideId],
          }),
        ])
      : await Promise.all([
          db.execute({
            sql: `SELECT ${cols} FROM stock_trades t INDEXED BY idx_trades_disclosure_date
                  LEFT JOIN members m ON m.bioguide_id = t.bioguide_id
                  ORDER BY t.disclosure_date DESC, t.id DESC
                  LIMIT ? OFFSET ?`,
            args: [pageSize, offset],
          }),
          db.execute("SELECT COUNT(*) AS n FROM stock_trades"),
        ]);

    const total = Number(countRs.rows[0]?.n ?? 0);
    return {
      trades: rs.rows.map(rowToStockTrade),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  },
  ["getRecentTrades"],
  { revalidate: 3600, tags: ["member-trades", "members"] },
);

// HO 389 — most-traded tickers over a trailing window, for the /trades index
// rollup. memberCount = COUNT(DISTINCT bioguide_id), so NULL-bioguide (unmatched)
// trades lift tradeCount but not the member tally — an honest cut. N/A/NULL
// tickers (cash, options shells) dropped. stock_trades holds a few thousand rows
// a year, and the date-index hint keeps the windowed scan disciplined.
export const getMostTradedTickers = unstable_cache(
  async (
    days = 90,
    limit = 12,
  ): Promise<{ ticker: string; tradeCount: number; memberCount: number }[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT UPPER(ticker) AS ticker,
              COUNT(*) AS trade_count,
              COUNT(DISTINCT bioguide_id) AS member_count
            FROM stock_trades INDEXED BY idx_trades_disclosure_date
            WHERE disclosure_date >= date('now', ?)
              AND ticker IS NOT NULL
              AND UPPER(ticker) <> 'N/A'
            GROUP BY UPPER(ticker)
            ORDER BY trade_count DESC, member_count DESC
            LIMIT ?`,
      args: [`-${days} days`, limit],
    });
    return rs.rows.map((r) => ({
      ticker: String(r.ticker ?? "").toUpperCase(),
      tradeCount: Number(r.trade_count ?? 0),
      memberCount: Number(r.member_count ?? 0),
    }));
  },
  ["getMostTradedTickers"],
  { revalidate: 3600, tags: ["member-trades"] },
);

// ---- LDA lobbying / the /lobbying surface (handoff 437) ------------------

// Re-export the rollup types so the surface imports everything from @/lib/queries
// (the page/component convention), not two modules. The per-issue drill is served
// from the blob (rollup.drill[code]) — there is no live drill query (bounded-per-
// code was measured >25s cold for the top codes; see lib/lda-rollup.ts).
export type {
  BillDrill,
  FilingSummary,
  IssueDrill,
  IssueStat,
  LobbyingRollup,
  LobbyingStats,
  TopFirm,
  TopFirmsBlob,
  TopicCrosswalkBlob,
  TopicCrosswalkRow,
};

// The issue-code-first aggregate (stats + issue bars + per-issue drill) is
// PRECOMPUTED into dashboard_state by the LDA cron / `npm run lda:rollup` — NOT
// queried at request time: COUNT(DISTINCT) over the 108k/233k-row LDA tables is
// 30-90s cold on this Turso (HO 437), which would blow the 10s boundedFetch every
// hour the cache expires. This read is an O(1) blob parse. Returns null before the
// first rollup lands (the page renders an empty state). Tag "lda" is flushed by
// the cron after each recompute; the 1h TTL is the fallback.
export const getLobbyingRollup = unstable_cache(
  async (): Promise<LobbyingRollup | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: "SELECT value FROM dashboard_state WHERE key = ? LIMIT 1",
      args: [LDA_ROLLUP_KEY],
    });
    const raw = rs.rows[0]?.value as string | undefined;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as LobbyingRollup;
    } catch {
      return null;
    }
  },
  ["getLobbyingRollup"],
  { revalidate: 3600, tags: ["lda"] },
);

// PRECOMPUTED into dashboard_state by the LDA cron / `npm run lda:rollup` — an
// O(1) blob parse, NOT a request-time aggregate (HO 442). Separate key from the
// /lobbying rollup so this small blob is the only thing the leaderboard section
// reads. null before the first rollup lands (section omitted). Tag "lda" flushed
// by the cron; 1h TTL fallback.
export const getTopFirms = unstable_cache(
  async (): Promise<TopFirmsBlob | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: "SELECT value FROM dashboard_state WHERE key = ? LIMIT 1",
      args: [LDA_TOP_FIRMS_KEY],
    });
    const raw = rs.rows[0]?.value as string | undefined;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as TopFirmsBlob;
    } catch {
      return null;
    }
  },
  ["getTopFirms"],
  { revalidate: 3600, tags: ["lda"] },
);

// PRECOMPUTED into dashboard_state by the LDA cron / `npm run lda:rollup` — an
// O(1) blob parse, NOT a request-time aggregate (HO 444). The corpus re-bucketed
// from LDA issue codes into CBT's 24 topics, a parallel lens beside the native
// issue bars. Separate key so this small blob is the only thing the crosswalk
// section reads. null before the first rollup lands (section omitted). Tag "lda"
// flushed by the cron; 1h TTL fallback.
export const getTopicCrosswalk = unstable_cache(
  async (): Promise<TopicCrosswalkBlob | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: "SELECT value FROM dashboard_state WHERE key = ? LIMIT 1",
      args: [LDA_TOPIC_CROSSWALK_KEY],
    });
    const raw = rs.rows[0]?.value as string | undefined;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as TopicCrosswalkBlob;
    } catch {
      return null;
    }
  },
  ["getTopicCrosswalk"],
  { revalidate: 3600, tags: ["lda"] },
);

// The corpus-wide "what's new in lobbying" feed — the ONE LDA read that's cold-safe
// live: a clean idx_lda_filings_dt_posted ordered walk that short-circuits at
// LIMIT, then a bounded batched hydration (PK-seek IN() over ≤pageSize uuids). No
// COUNT here — pagination total comes from the rollup's stats.filings, so the
// page never runs the (marginal, 5s-cold) full-table COUNT.
// HO 598 — the search COUNT's bound. It MUST equal the caller's pager clamp
// (app/lobbying/page.tsx: PAGE_SIZE x MAX_FEED_PAGES), which is why the caller
// passes it rather than this module hardcoding a copy that can drift out of step
// with the constant that actually governs the UI. This default is a fallback only.
const DEFAULT_SEARCH_COUNT_CAP = 520;
// Fallback only — app/lobbying/page.tsx passes the live figure from the rollup
// blob. A stale value here would only shift the routing threshold slightly, and
// routing affects WHICH equivalent query runs, never the result.
const DEFAULT_CORPUS_SIZE = 129_401;

type RecentFilingsOpts = {
  page?: number;
  pageSize?: number;
  sort?: "recent" | "volume";
  billLinked?: boolean;
  q?: string;
  /** Stop counting past this many matches; the caller's pager clamp. */
  countCap?: number;
  /** Corpus row count, for the derived routing threshold. The caller owns it
   *  (the rollup blob's stats.filings is free); this module must not re-query it. */
  corpusSize?: number;
};
type RecentFilingsResult = {
  items: FilingSummary[];
  page: number;
  pageSize: number;
  total?: number;
  /** true when `total` is the cap rather than the real count — render "N+". */
  totalCapped?: boolean;
  /**
   * HO 598 — the read FAILED and this is a degraded empty, NOT a genuine empty
   * result. The two are indistinguishable in `items` and always have been, which
   * is the actual user-facing defect: `?q=boeing` renders "No filings match"
   * against 78 real matches. Consumers MUST branch on this before rendering an
   * empty state.
   */
  failed?: boolean;
};

// The CACHED half. It THROWS on a read failure and catches nothing — that is the
// whole point of the HO 597 split (see the exported wrapper below). Cache key
// shape is unchanged from HO 544/547 (same one-arg signature, same defaults
// applied inside), so no cache entry is orphaned by the split.
const getRecentFilingsCached = unstable_cache(
  async (opts: RecentFilingsOpts = {}): Promise<RecentFilingsResult> => {
    const db = getDb();
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = opts.pageSize ?? 25;
    const offset = (page - 1) * pageSize;
    const billLinked = opts.billLinked ?? false;
    const SEARCH_COUNT_CAP = opts.countCap ?? DEFAULT_SEARCH_COUNT_CAP;

    // HO 547 — registrant/client substring search, AS THIS BLOCK LEFT IT. What
    // it describes is history: the cost figures below were measured on 112k rows
    // in 2026-07 and the shape it calls current was replaced at HO 598. The
    // shipped read is the routed one documented ~25 lines down; read that one.
    //
    // WHY THIS PARAGRAPH IS KEPT RATHER THAN DELETED. Two of its claims still
    // govern the code immediately under it: **SEARCH FORCES RECENT** (adding the
    // LIKE to VOLUME's agg-driven join defeats the LIMIT short-circuit and spiked
    // to ~7.8s cold over a TEMP B-TREE of the whole materialized agg, so the UI
    // disables the VOLUME segment while a term is active), and the % / _ escape
    // on `likeArg`, without which a literal wildcard matches everything.
    //
    // WHAT WAS FALSE AND IS CORRECTED (HO 737, backlog line opened HO 599). This
    // paragraph used to end by naming a distinct-name lookup table (5,201
    // registrants / 21,549 clients) as the hypothetical fallback should `%term%`
    // cost ever climb, and by ruling out full-text search in the same breath.
    // That fallback is not hypothetical — **it is the path that shipped**, as
    // `lda_names` (4fd9b48 / e7fdf30 / 85a173f, routed at e4f09ba), so the file
    // contradicted itself and the stale half read first. A code comment outranks
    // a doc for anyone working in the file, and the same claim in SKILL.md is
    // what sent HO 598 hunting for a fallback that already existed (HO 599 fixed
    // the SKILL copy and filed this one).
    //
    // FTS remains rejected, but on HO 598's ROUTING reason rather than the
    // expired cost one: the routed read already meets the bound, so the 22×
    // over-index and a trigger on the FLUSH_AT=100-tuned sync write path (probed
    // and rejected at HO 546) buy nothing. The 5,201 / 21,549 distinct-name
    // figures are HO 547-era (2026-07) and are kept as the sizing that produced
    // the decision, not as a current census.
    const term = opts.q?.trim();
    const hasQ = term != null && term.length > 0;
    const likeArg = hasQ ? `%${term.replace(/[\\%_]/g, "\\$&")}%` : "";
    const nameLike = `(f.registrant_name LIKE ? ESCAPE '\\' OR f.client_name LIKE ? ESCAPE '\\')`;
    const sort = hasQ ? "recent" : (opts.sort ?? "recent");

    // -------------------------------------------------------------------------
    // HO 598 — SEARCH IS ROUTED, and the routing runs BEFORE the page query.
    //
    // The shipped predicate was a leading-% LIKE straight at lda_filings, which
    // cannot seek, so it dragged the whole 129k-row / 22.9 MB table: co-located
    // 19.8s for a sparse term and 91.3s for a zero-match one. It breached on BOTH
    // lib/db.ts attempts, so the page rendered "No filings match" against real
    // matches — a wrong answer, which was the actual defect.
    //
    // LEG 1 resolves the term against lda_names (~33,620 short rows, read
    // index-only off idx_lda_names_kind_name) and gets BOTH the candidate ids and
    // the density out of that ONE scan. Paying a separate query just to learn the
    // density is what made an earlier draft slower than the disease.
    //
    // Three regimes, 8 co-located runs each — all 24 under the bound, median
    // 3.29s, worst 7.74s:
    //   EMPTY id set -> return empty WITHOUT touching lda_filings. A PROOF, not a
    //     shortcut: lda_names is complete (0 of 129,401 unreachable, and re-checked
    //     every sync tick — `names_unreachable` in lib/lda-sync.ts), so if no NAME
    //     matches the term then no FILING can. The 91.3s case is structurally gone.
    //   SPARSE (density <= m*) -> seek by the literal ids from leg 1. No second
    //     name scan; charging leg 2 for leg 1's work is what an earlier pricing
    //     got wrong.
    //   DENSE (density > m*) -> hand back to the dt_posted walk, which short-
    //     circuits almost at once exactly where the seek path collapses (the seek
    //     path measured 182.5s on a dense term).
    //
    // m* = sqrt(pageSize x corpusSize) is DERIVED, not tuned: the walk short-
    // circuits once the page fills so it touches ~k*N/m rows, the seek path touches
    // ~m, and they are equal at m = sqrt(k*N). A formula over two LIVE quantities,
    // so it re-derives as the corpus grows instead of going stale — and every
    // measured term sits >15x from the crossover, so the exact value is not
    // load-bearing. That distance is the property PAGE_SIZE=13 lacked.
    //
    // The name LIKE is RE-APPLIED on the sparse path, and it is not belt-and-
    // braces: the candidate set is by ID and the id/name mapping is many-to-many
    // (70 registrant ids and 91 client ids carry more than one spelling), so an id
    // whose OTHER spelling matched would over-match without it. The re-check is
    // what makes this exactly equivalent to the old predicate, verified row-for-row.
    let searchClause = nameLike;
    let searchArgsOverride: (number | string)[] | null = null;
    let routedSparse = false;
    if (hasQ) {
      const namesRs = await db.execute({
        sql: `SELECT kind, entity_id, filing_count FROM lda_names
               WHERE (kind='r' AND name LIKE ? ESCAPE '\\')
                  OR (kind='c' AND name LIKE ? ESCAPE '\\')`,
        args: [likeArg, likeArg],
      });
      const rIds: number[] = [];
      const cIds: number[] = [];
      let density = 0;
      for (const row of namesRs.rows) {
        density += Number(row.filing_count ?? 0);
        if (String(row.kind) === "r") rIds.push(Number(row.entity_id));
        else cIds.push(Number(row.entity_id));
      }
      if (rIds.length === 0 && cIds.length === 0) {
        // Provably empty. A GENUINE zero-result, so `failed` stays unset and the
        // page renders "No filings match" rather than the timeout copy.
        return { items: [], page, pageSize, total: 0, totalCapped: false };
      }
      const threshold = Math.round(
        Math.sqrt(pageSize * (opts.corpusSize ?? DEFAULT_CORPUS_SIZE)),
      );
      if (density <= threshold) {
        routedSparse = true;
        const rPh = rIds.map(() => "?").join(",") || "NULL";
        const cPh = cIds.map(() => "?").join(",") || "NULL";
        searchClause = `((f.registrant_id IN (${rPh}) OR f.client_id IN (${cPh})) AND ${nameLike})`;
        searchArgsOverride = [...rIds, ...cIds, likeArg, likeArg];
      }
    }
    // -------------------------------------------------------------------------

    // HO 544 — the corpus fbar's sort × filter (STEP 0 HO 543). The DEFAULT path
    // (recent + unfiltered + no query) is the exact pre-HO-544 SQL — same
    // idx_lda_filings_dt_posted ordered-walk plan, same output — so the untouched
    // common case can't regress.
    let sql: string;
    let pageArgs: (number | string)[];
    let countSql: string | null = null;
    if (sort === "recent" && !billLinked && !hasQ) {
      sql = `SELECT filing_uuid, registrant_name, client_name, dt_posted,
                    filing_type, filing_period, income, expenses
             FROM lda_filings INDEXED BY idx_lda_filings_dt_posted
             ORDER BY dt_posted DESC LIMIT ? OFFSET ?`;
      pageArgs = [pageSize, offset];
    } else {
      // Branched paths. The bill-linked EXISTS rides lda_activity_bills' PK
      // (filing_uuid is the PK leading column — no new index; HO 543 EXPLAIN); the
      // search clause is an OR over the two unindexed name columns.
      const cols = `f.filing_uuid, f.registrant_name, f.client_name, f.dt_posted,
                    f.filing_type, f.filing_period, f.income, f.expenses`;
      const clauses: string[] = [];
      if (billLinked) clauses.push(`EXISTS (SELECT 1 FROM lda_activity_bills ab WHERE ab.filing_uuid = f.filing_uuid)`);
      if (hasQ) clauses.push(searchClause);
      const linkedClause = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ``;
      const searchArgs: (number | string)[] =
        hasQ ? (searchArgsOverride ?? [likeArg, likeArg]) : [];
      // HO 547 — a searched result set has no blob total, so the pager rides a LIVE
      // COUNT with the same predicate, run in parallel with the page query below.
      //
      // HO 598 — IT IS BOUNDED TO SEARCH_COUNT_CAP, because an exact total past the
      // cap is DISCARDED BY THE CODE THAT ASKS FOR IT. app/lobbying/page.tsx caps
      // totalPages at MAX_FEED_PAGES (40) x PAGE_SIZE (13) = 520, so any total above
      // that produces the identical 40 pages. The unbounded form measured 58.1s
      // co-located for a common term; bounded it short-circuits at 521 and measured
      // 2.25s (~26x). HO 547's "≤67ms" was true when written at 112k filings and is
      // not true now — the comment carried the number without its corpus or date,
      // which is the SKILL authoring rule this arc added.
      //
      // WHAT THIS DOES NOT FIX, stated here so the next reader does not mistake it
      // for the fix: a RARE term never reaches the cap, so it still walks the whole
      // table (60.2s unbounded vs 55.1s bounded for "boeing", 78 matches). And the
      // PAGE query beside it walks too (19.8s "boeing", 91.3s zero-match). This
      // removes one of two breaching queries on the common path; the walk itself is
      // a separate fix.
      if (hasQ) {
        countSql = `SELECT COUNT(*) AS n FROM (
                      SELECT 1 FROM lda_filings f ${linkedClause} LIMIT ${SEARCH_COUNT_CAP + 1}
                    )`;
      }
      if (sort === "volume") {
        // VOLUME = per-filing activity count ("meatiest filings"). HO 597
        // MATERIALIZED the count onto lda_filings.activity_count, so this is now a
        // SINGLE-TABLE pre-ordered index walk that short-circuits at LIMIT — no
        // subquery, no join, no aggregate on the request path.
        //
        // What it replaced, because the shape is the lesson: the count was computed
        // per request as `SELECT filing_uuid, COUNT(*) FROM lda_activities GROUP BY
        // filing_uuid` — an unbounded aggregate reading all 278,095 lda_activities
        // rows to return 128,909 groups (2026-08-04). Co-located and cold
        // that measured 20.0s on ALL THREE runs of the full page query — i.e. both
        // lib/db.ts attempts lost every time (HO 597 M3). HO 544 had tuned the JOIN
        // DIRECTION (agg-driven, because a LEFT JOIN from lda_filings forced an
        // AUTOMATIC COVERING INDEX and spiked to ~18s) which was the right call for
        // a join that had to exist — but no join direction saves a request-time
        // aggregate over a large table. Materialize it. Do NOT reintroduce either
        // join shape here.
        //
        // The INNER JOIN used to drop the filings with zero lda_activities rows —
        // 421 of them, NOT the "~295" this comment claimed until HO 597 measured it
        // (the corpus grew; a stale number in a comment justifying a join shape is
        // how this family of defects gets through). A single-table sort brings them
        // back, which is safe and PROVEN, not assumed: they carry activity_count 0,
        // the last visible row (rank 1000 = MAX_FEED_PAGES 40 x pageSize 25) carries
        // 11, so they sort below the clamp and stay invisible. HO 597 CONTROL
        // fingerprinted the visible feed either side of the change, page 40
        // boundary included.
        //
        // INDEXED BY is MANDATORY (the HO 241/406/407 statless-planner rule) — the
        // index column order mirrors this ORDER BY exactly so the walk is
        // pre-ordered; unhinted the planner will not pick it.
        sql = `SELECT ${cols}
               FROM lda_filings f INDEXED BY idx_lda_filings_activity
               ${linkedClause}
               ORDER BY f.activity_count DESC, f.dt_posted DESC LIMIT ? OFFSET ?`;
        // Reached only when !hasQ (search forces recent), so searchArgs is empty.
        pageArgs = [...searchArgs, pageSize, offset];
      } else {
        // recent + (bill-linked and/or search).
        //
        // HO 598 — THE HINT IS DROPPED ON THE ROUTED SPARSE PATH AND THAT IS
        // LOAD-BEARING. Forcing idx_lda_filings_dt_posted makes the planner walk
        // the date index and test the predicate per row — which is the 19.8s walk
        // this fix exists to avoid. The sparse path must be free to ride
        // idx_lda_filings_registrant_id / _client_id as a MULTI-INDEX OR and sort
        // the handful of hits. Every OTHER path keeps the hint (HO 547 EXPLAIN:
        // the dense search stays a plain SCAN under the forced index, which is
        // exactly what short-circuits fast when matches are common).
        const walkHint = routedSparse ? "" : "INDEXED BY idx_lda_filings_dt_posted";
        sql = `SELECT ${cols}
               FROM lda_filings f ${walkHint}
               ${linkedClause}
               ORDER BY f.dt_posted DESC LIMIT ? OFFSET ?`;
        pageArgs = [...searchArgs, pageSize, offset];
      }
    }
    // NO try/catch HERE — a failure must propagate out of the cached function so
    // nothing is stored. The degrade lives in the exported wrapper below.
    //
    // Page query + the search COUNT run in parallel (Promise.all). countSql is null
    // unless hasQ, so the default path issues ONE query.
    // HO 598 — the bounded COUNT interpolates the SAME (possibly routed) predicate
    // as the page query, so it must bind the SAME args. These were hardcoded to the
    // two LIKE args, which is correct only while the predicate is the bare name
    // LIKE; the routed sparse clause carries the id list too, and prod threw
    // "Number of arguments mismatch: expected 17, got 2". Derive them from one place.
    const countArgs: (number | string)[] =
      searchArgsOverride ?? [likeArg, likeArg];
    const [rs, countRs] = await Promise.all([
      db.execute({ sql, args: pageArgs }),
      countSql
        ? db.execute({ sql: countSql, args: countArgs })
        : Promise.resolve(null),
    ]);
    // The bounded count returns at most SEARCH_COUNT_CAP + 1; that extra row is the
    // signal that more exist, never a displayed value.
    const rawCount = countRs
      ? Number((countRs.rows[0] as { n?: number } | undefined)?.n ?? 0)
      : undefined;
    const totalCapped = rawCount !== undefined && rawCount > SEARCH_COUNT_CAP;
    const total = rawCount === undefined ? undefined : Math.min(rawCount, SEARCH_COUNT_CAP);
    const uuids = rs.rows.map((r) => String(r.filing_uuid));
    const { codes, bills } = uuids.length
      ? await hydrateFilings(db, uuids)
      : { codes: new Map<string, string[]>(), bills: new Map<string, string[]>() };
    const items = rs.rows.map((r) => rowToFilingSummary(r, codes, bills));
    return { items, page, pageSize, total, totalCapped };
  },
  ["getRecentFilings"],
  { revalidate: 3600, tags: ["lda"] },
);

// HO 440/448 guard — the feed read is the ONE live LDA query on /lobbying, so an
// abort here would 500 the WHOLE page (rollup, rail, crosswalk, firms — all of
// it), not just the feed. Degrade to an empty feed so the rest of the page still
// renders (the getBillLobbying try/catch → null precedent). Keep this — do NOT
// strip it as defensive noise; the HO 597 materialization removes the NEED for it,
// not the guard.
//
// HO 597 — THE GUARD IS OUTSIDE THE CACHE WRAPPER, AND THAT PLACEMENT IS LOAD-
// BEARING. It used to sit INSIDE the unstable_cache callback, so the degraded
// `{ items: [], … }` was the callback's RETURN VALUE and got CACHED FOR AN HOUR:
// one cold miss poisoned VOLUME for 60 minutes, and the retry that would have
// succeeded never ran. That is the HO 552 class — a transient failure persisted
// into a durable one by an exit path that records instead of deferring. With the
// catch out here the cached function throws, unstable_cache stores nothing, and
// the NEXT request re-queries. Same user-visible behaviour on failure, opposite
// recovery behaviour after it. Do not "tidy" this back inside the callback.
//
// The instrument is deliberately greppable and carries the KEY (the HO 595
// `[participation] refresh-failed:` precedent) — a silent degrade reads identical
// to an empty result set, and a browser-side crawler cannot see either (backlog:
// this WATCH's own finding).
export async function getRecentFilings(
  opts: RecentFilingsOpts = {},
): Promise<RecentFilingsResult> {
  try {
    return await getRecentFilingsCached(opts);
  } catch (err) {
    // Recomputed rather than threaded out of the cached function: the failure path
    // has no return value to read them from, and the cached signature stays
    // byte-identical so its cache keys don't move.
    const page = Math.max(1, opts.page ?? 1);
    const pageSize = opts.pageSize ?? 25;
    const hasQ = (opts.q?.trim() ?? "").length > 0;
    const sort = hasQ ? "recent" : (opts.sort ?? "recent");
    console.error(
      `[getRecentFilings] read failed — feed hidden: sort=${sort} linked=${opts.billLinked ?? false} q=${hasQ} page=${page}:`,
      err,
    );
    // hasQ → total 0 keeps the page rendering (degrade-to-empty). `failed: true` is
    // what lets the caller say so out loud instead of rendering a lie — the guard
    // has always KNOWN the difference between "timed out" and "no matches"; it just
    // never told anyone.
    return { items: [], page, pageSize, total: hasQ ? 0 : undefined, failed: true };
  }
}

// HO 486 — the per-activity LD-2 detail for ONE filing, the live read behind the
// /lobbying expand panel (?expanded=). Two PK-prefix seeks (both HO 485-timed
// sub-100ms cold, worst-case 75ms — lda_activities PK is (filing_uuid,
// activity_ordinal)), run in parallel, joined in JS. The ONLY new query in the
// redesign; everything else the pane needs is O(1) off the rollup blob.
//
// Bill chips come from the RESOLVED set (lda_activity_bills), NOT lda_activities'
// raw bill_ids JSON — that raw field is a superset (up to 44 ids on the heaviest
// activity, HO 485 finding #5) including ids that don't resolve to a tracked bill,
// so chipping it would deep-link to dead /bill/[id] routes.
export type FilingActivity = {
  ordinal: number;
  code: string | null;
  display: string | null;
  description: string | null;
  bills: string[]; // resolved bill ids for this activity
};

export function getFilingActivities(
  filingUuid: string,
): Promise<FilingActivity[] | null> {
  return unstable_cache(
    async (): Promise<FilingActivity[] | null> => {
      try {
        const db = getDb();
        const [acts, bills] = await Promise.all([
          db.execute({
            sql: `SELECT activity_ordinal, general_issue_code,
                         general_issue_code_display, description
                  FROM lda_activities WHERE filing_uuid = ?
                  ORDER BY activity_ordinal`,
            args: [filingUuid],
          }),
          db.execute({
            sql: `SELECT activity_ordinal, bill_id
                  FROM lda_activity_bills WHERE filing_uuid = ?`,
            args: [filingUuid],
          }),
        ]);
        const byOrdinal = new Map<number, string[]>();
        for (const r of bills.rows) {
          const o = Number(r.activity_ordinal);
          let arr = byOrdinal.get(o);
          if (!arr) {
            arr = [];
            byOrdinal.set(o, arr);
          }
          arr.push(String(r.bill_id));
        }
        return acts.rows.map((r) => {
          const ordinal = Number(r.activity_ordinal);
          return {
            ordinal,
            code: (r.general_issue_code as string | null) ?? null,
            display: (r.general_issue_code_display as string | null) ?? null,
            description: (r.description as string | null) ?? null,
            bills: byOrdinal.get(ordinal) ?? [],
          };
        });
      } catch {
        // A bad read hides the panel, never 500s the page (the honest-gap rule).
        return null;
      }
    },
    ["filing-activities", filingUuid],
    { revalidate: 3600, tags: ["lda"] },
  )();
}

// The per-bill drill blob (HO 440) — the fat-tail bills (>=BILL_DRILL_MIN_FILINGS
// distinct filings) precomputed by the cron. Parsed once per hour, shared across
// every bill lookup below. Separate key from the /lobbying rollup so this ~560KB
// read only lands on bill pages. {} before the first rollup — every bill then
// falls through to the live path.
const getBillDrillBlob = unstable_cache(
  async (): Promise<Record<string, BillDrill>> => {
    const db = getDb();
    const rs = await db.execute({
      sql: "SELECT value FROM dashboard_state WHERE key = ? LIMIT 1",
      args: [LDA_BILL_DRILL_KEY],
    });
    const raw = rs.rows[0]?.value as string | undefined;
    if (!raw) return {};
    try {
      return (JSON.parse(raw) as BillDrillBlob).drill;
    } catch {
      return {};
    }
  },
  ["getBillDrillBlob"],
  { revalidate: 3600, tags: ["lda"] },
);

// Lobbying for one bill — the /bill/[id] LOBBYING section. Hybrid (HO 440, off
// the cost probe): the fat tail (>=threshold filings, worst case 44.5s cold —
// blows the 10s getDb cap) is served O(1) from the precomputed blob; everything
// below threshold is served LIVE through getDb (<=1 hydrate chunk, measured 2.3s
// cold for the 149-filing boundary). Zero-link bills return null and the section
// hides. Same bounded-IN hydration pattern as getRecentFilings.
export const getBillLobbying = unstable_cache(
  async (billId: string): Promise<BillDrill | null> => {
    const blob = await getBillDrillBlob();
    const precomputed = blob[billId];
    if (precomputed) return precomputed; // fat-tail bill, O(1)

    // Miss → below-threshold-with-links or zero-link. The live drill is bounded
    // by getDb's 10s cap and, below threshold, is fast (~2.3s cold at the 149
    // boundary — HO 440). But this runs inside the bill page's Promise.all, so
    // any throw here (a getDb timeout, a transient DB error) would 500 the whole
    // page. The real trigger: on a quarterly burst the rollup gate skips (stale
    // blob) while a bill crosses 150 filings — that freshly-heavy bill isn't in
    // the blob yet and hits the 44s path → cap. Degrade to a hidden section
    // (null), never propagate. Not cap-and-show: a top-200-of-8,048 ranking is
    // wrong, worse than absent.
    try {
      const db = getDb();
      const seek = await db.execute({
        sql: "SELECT filing_uuid FROM lda_activity_bills WHERE bill_id = ?",
        args: [billId],
      });
      const uuids = [...new Set(seek.rows.map((r) => String(r.filing_uuid)))];
      if (uuids.length === 0) return null; // zero-link → section hides

      // Fetch filing rows (bounded PK-IN, chunked) + hydrate codes/bills, then
      // aggregate with the shared helper so the shape matches the precomputed blob.
      const HYDRATE_CHUNK = 400;
      const rows: FilingSummary[] = [];
      const { codes, bills } = await hydrateFilings(db, uuids);
      for (let i = 0; i < uuids.length; i += HYDRATE_CHUNK) {
        const chunk = uuids.slice(i, i + HYDRATE_CHUNK);
        const ph = chunk.map(() => "?").join(",");
        const rs = await db.execute({
          sql: `SELECT filing_uuid, registrant_name, client_name, dt_posted,
                       filing_type, filing_period, income, expenses
                FROM lda_filings WHERE filing_uuid IN (${ph})`,
          args: chunk,
        });
        for (const r of rs.rows) rows.push(rowToFilingSummary(r, codes, bills));
      }
      return aggregateBillDrill(billId, rows);
    } catch (e) {
      console.error(`[lda] getBillLobbying live miss for ${billId}: ${(e as Error).message}`);
      return null;
    }
  },
  ["getBillLobbying"],
  { revalidate: 3600, tags: ["lda"] },
);

// HO 448 — the /bill/[id] AMENDMENTS section. One row per amendment along the
// bill spine. Unlike lobbying (108k rows, cost-probed into a precompute blob),
// amendments is bills-scale (~6,800 total; worst magnet ~1,100), so a single
// indexed seek behind idx_amendments_bill hydrates live — no blob, no cron step.
export interface BillAmendment {
  id: string;
  label: string; // "SAMDT 2137" — `${amendment_type} ${amendment_number}`
  amendmentType: string; // SAMDT | HAMDT | SUAMDT
  sponsorBioguideId: string | null;
  sponsorName: string | null;
  sponsorParty: PartyKey | null; // members.party, normalized; feeds partyColor()
  sponsorState: string | null;
  purpose: string | null;
  description: string | null;
  latestActionText: string | null;
  latestActionDate: string | null;
  submittedDate: string;
  amendsLabel: string | null; // resolved parent label for sub-amendments, e.g. "SAMDT 8"
  disposition: "agreed" | "failed" | "other"; // display-only — see deriveDisposition
}

// Display-only disposition from the TOP-LEVEL latest_action_text ONLY — NOT the
// deferred persisted status model, which needs the per-amendment actions
// sub-resource the sync doesn't walk. A light keyword scan of the unambiguous
// cases; everything else is neutral ("other"). Failed-family tested FIRST — the
// ordering is load-bearing: "not agreed to" must not read as "agreed to", a
// tabling-agreed stays a kill, and (HO 555) "SA N fell when ... agreed to" reads
// as the amendment's OWN fate (fell = killed), NOT the trailing subordinate clause
// about another motion (119-samdt-3963, where the old classifier mis-read agreed).
//
// HO 555 widened the failed-family to the MEASURED Senate kill vocabulary
// (scripts/diagnostic/disposition-vocabulary-555.ts clustered the `other` bucket,
// 80/115 rescued): "ruled out of order by the chair" (the point-of-order kill after
// a failed budget waiver) and "fell" (an amendment that fell with its parent, when
// cloture was invoked, or when tabled). Both state the amendment's own fate. NOT
// added, all still `other`: "withdrawn" (the amendment survived the vote and was
// pulled later — genuinely neither), "rendered moot" (describes the cloture motion,
// not the amendment — 119-samdt-3849), and "cloture not invoked" (orthogonal
// procedure). Anchored to "ruled out of order" (not bare "out of order") and
// word-boundaried "fell"; "stricken" is NOT a kill token (a "…stricken by SA N
// withdrawn" row is a withdrawal). Honest rather than mislabeled — "wrong is worse
// than absent". M2 measured zero collision with the votes.result vocabulary (4
// strings), so this one function is shared across both input families.
function deriveDisposition(text: string | null): "agreed" | "failed" | "other" {
  if (!text) return "other";
  const t = text.toLowerCase();
  if (/\bnot agreed to\b|\brejected\b|\bfailed\b|motion to table.*\bagreed to\b|ruled out of order|\bfell\b/.test(t))
    return "failed";
  if (/\bagreed to\b|\badopted\b|\bpassed\b/.test(t)) return "agreed";
  return "other";
}

// Live query (mirrors getBillLobbying's try/catch → null discipline: it runs
// inside the bill page's Promise.all, so a throw would 500 the whole page —
// degrade to a hidden section instead). Zero-amendment bills return null and the
// section hides. COALESCE(latest_action_date, submitted_date) recency puts
// acted amendments (the ~9% with top-level action) by action date, the rest by
// filing date — both ISO text, so lexicographic == chronological.
export const getBillAmendments = unstable_cache(
  async (billId: string): Promise<BillAmendment[] | null> => {
    try {
      const db = getDb();
      const rs = await db.execute({
        sql: `SELECT a.id, a.amendment_type, a.amendment_number,
                     a.sponsor_bioguide_id, a.sponsor_name, a.purpose, a.description,
                     a.latest_action_text, a.latest_action_date, a.submitted_date,
                     a.amends_amendment_id,
                     m.party  AS sponsor_party,
                     m.state  AS sponsor_state,
                     pa.amendment_type   AS parent_type,
                     pa.amendment_number AS parent_number
              FROM amendments a
              LEFT JOIN members    m  ON m.bioguide_id = a.sponsor_bioguide_id
              LEFT JOIN amendments pa ON pa.id = a.amends_amendment_id
              WHERE a.amended_bill_id = ?
              ORDER BY COALESCE(a.latest_action_date, a.submitted_date) DESC, a.amendment_number DESC`,
        args: [billId],
      });
      if (rs.rows.length === 0) return null; // no amendments → section hides

      return rs.rows.map((r) => {
        const amendmentType = String(r.amendment_type);
        const parentType = r.parent_type as string | null;
        const parentNumber = r.parent_number as number | null;
        const latestActionText = (r.latest_action_text as string | null) ?? null;
        return {
          id: String(r.id),
          label: `${amendmentType} ${r.amendment_number}`,
          amendmentType,
          sponsorBioguideId: (r.sponsor_bioguide_id as string | null) ?? null,
          sponsorName: (r.sponsor_name as string | null) ?? null,
          sponsorParty: normalizePartyVariant(r.sponsor_party as string | null),
          sponsorState: (r.sponsor_state as string | null) ?? null,
          purpose: (r.purpose as string | null) ?? null,
          description: (r.description as string | null) ?? null,
          latestActionText,
          latestActionDate: (r.latest_action_date as string | null) ?? null,
          submittedDate: String(r.submitted_date),
          amendsLabel:
            parentType && parentNumber != null ? `${parentType} ${parentNumber}` : null,
          disposition: deriveDisposition(latestActionText),
        };
      });
    } catch (e) {
      console.error(`[amendments] getBillAmendments live miss for ${billId}: ${(e as Error).message}`);
      return null;
    }
  },
  ["getBillAmendments"],
  { revalidate: 3600, tags: ["amendments", "members"] },
);

// HO 530 — Senate amendment vote outcomes for /bill/[id]. A SEPARATE cached query,
// NOT a widening of getBillAmendments (which stays byte-identical — the HO 496/512
// "new sibling, don't reshape the shared query" discipline; the parse can't live in
// its SQL). Query-only, zero backfill: the HO 529 probe found Senate amendment votes
// join FREE through the `votes.question` text — "On the Amendment S.Amdt. 14 to ..."
// — NOT the amendment_designation column (dead for amendments). Bill scope comes from
// amendments.amended_bill_id, the vote from the `votes` row, the party split from
// member_votes (all present). House is out of scope (its question has no number —
// banked HO 531 /actions walk). Returns Map<amendmentId, AmendmentVote[]> — a LIST
// per amendment (usually 1, rarely 2: motion-to-table + substantive), date DESC.
export type AmendmentVote = {
  voteId: string; // votes.id, TEXT composite e.g. "senate-119-1-3"
  result: string | null; // votes.result (authoritative outcome text)
  disposition: "agreed" | "failed" | "other"; // deriveDisposition(result) — the DOT authority where a vote exists
  yea: number;
  nay: number;
  present: number;
  notVoting: number;
  date: string | null; // votes.vote_date
  party: {
    D: { yea: number; nay: number };
    R: { yea: number; nay: number };
    I: { yea: number; nay: number };
  };
};

// The Senate amendment-question parser (SENATE_AMDT_Q / parseSenateAmendmentNumber)
// + its LIKE pre-filter now live in the leaf lib/amendment-vote-key.ts (HO 537), so
// this request-time parse and the sync-time materializer (lib/amendment-votes-senate.ts)
// share ONE matcher and can't drift. The leaf documents WHY it matches only the
// up-or-down "On the Amendment S.Amdt. N" form (procedural votes are excluded).

export const getBillAmendmentVotes = unstable_cache(
  // Returns a PLAIN object keyed by amendmentId — NOT a Map. unstable_cache
  // serializes its return, and a Map round-trips to {} on a cache hit (all entries
  // lost + `.get` gone → a 500 in the consumer), so a Map is unsafe here (HO 533 —
  // the live-500 fix). A plain Record<amendmentId, AmendmentVote[]> serializes
  // cleanly; the consumer reads votes[a.id].
  async (billId: string): Promise<Record<string, AmendmentVote[]>> => {
    const empty: Record<string, AmendmentVote[]> = {};
    try {
      const db = getDb();
      // 1. this bill's SAMDT + HAMDT amendments. SAMDT → key (congress, number)
      //    for the question-parse path (Senate); HAMDT ids → the amendment_votes
      //    linkage path (House, HO 532 — House questions carry no number).
      const amdRs = await db.execute({
        sql: `SELECT id, amendment_type, amendment_number, congress
                FROM amendments
               WHERE amended_bill_id = ? AND amendment_type IN ('SAMDT','HAMDT')`,
        args: [billId],
      });
      if (amdRs.rows.length === 0) return empty; // no S/H amendments → no vote lines
      const amdByKey = new Map<string, string>(); // `${congress}~${number}` → SAMDT amendmentId
      const congresses = new Set<number>();
      const hamdtIds: string[] = [];
      for (const r of amdRs.rows) {
        if (String(r.amendment_type) === "HAMDT") {
          hamdtIds.push(String(r.id));
          continue;
        }
        const c = Number(r.congress);
        congresses.add(c);
        amdByKey.set(`${c}~${Number(r.amendment_number)}`, String(r.id));
      }

      // A `votes` row → AmendmentVote (empty party skeleton — filled in Step 3).
      // Shared by both chambers so the tally extraction can't drift.
      const rowToVote = (r: (typeof amdRs.rows)[number]): AmendmentVote => {
        const result = (r.result as string | null) ?? null;
        return {
          voteId: String(r.id),
          result,
          disposition: deriveDisposition(result),
          yea: Number(r.yea_count ?? 0),
          nay: Number(r.nay_count ?? 0),
          present: Number(r.present_count ?? 0),
          notVoting: Number(r.not_voting_count ?? 0),
          date: (r.vote_date as string | null) ?? null,
          party: { D: { yea: 0, nay: 0 }, R: { yea: 0, nay: 0 }, I: { yea: 0, nay: 0 } },
        };
      };

      const matched: { amdId: string; vote: AmendmentVote }[] = [];

      // 2. Senate: parse the number out of votes.question, match to the SAMDT keys.
      //    Guarded — a HAMDT-only bill has no SAMDT congresses (empty IN () is invalid).
      const congList = [...congresses];
      if (congList.length > 0) {
        const voteRs = await db.execute({
          sql: `SELECT id, congress, question, result, vote_date,
                       yea_count, nay_count, present_count, not_voting_count
                  FROM votes
                 WHERE chamber = 'senate'
                   AND congress IN (${congList.map(() => "?").join(",")})
                   AND question LIKE ?`,
          args: [...congList, SENATE_AMDT_QUESTION_LIKE],
        });
        for (const r of voteRs.rows) {
          const num = parseSenateAmendmentNumber(String(r.question ?? ""));
          if (num == null) continue;
          const amdId = amdByKey.get(`${Number(r.congress)}~${num}`);
          if (!amdId) continue;
          matched.push({ amdId, vote: rowToVote(r) });
        }
      }

      // 2b. House: the amendment_votes linkage table (HO 532). The link was recovered
      //     from each HAMDT's /actions.recordedVotes; JOIN votes for the tally (a
      //     link with no votes row yet self-heals — surface only resolved ones). Same
      //     rowToVote extraction; Step 3's party split is chamber-agnostic.
      if (hamdtIds.length > 0) {
        const houseRs = await db.execute({
          sql: `SELECT av.amendment_id, v.id, v.result, v.vote_date,
                       v.yea_count, v.nay_count, v.present_count, v.not_voting_count
                  FROM amendment_votes av
                  JOIN votes v ON v.id = av.vote_id
                 WHERE av.amendment_id IN (${hamdtIds.map(() => "?").join(",")})`,
          args: hamdtIds,
        });
        for (const r of houseRs.rows) {
          matched.push({ amdId: String(r.amendment_id), vote: rowToVote(r) });
        }
      }

      if (matched.length === 0) return empty;

      // 3. Party split (D/R/I × yea/nay) for the matched vote ids. present/not_voting
      //    are ignored in the split — the tally already carries them.
      const voteIds = matched.map((x) => x.vote.voteId);
      const splitRs = await db.execute({
        sql: `SELECT mv.vote_id, m.party, mv.position, COUNT(*) AS c
                FROM member_votes mv
                JOIN members m ON m.bioguide_id = mv.bioguide_id
               WHERE mv.vote_id IN (${voteIds.map(() => "?").join(",")})
               GROUP BY mv.vote_id, m.party, mv.position`,
        args: voteIds,
      });
      const voteById = new Map(matched.map((x) => [x.vote.voteId, x.vote]));
      for (const r of splitRs.rows) {
        const v = voteById.get(String(r.vote_id));
        if (!v) continue;
        const key = normalizePartyVariant(r.party as string | null);
        if (!key) continue;
        const pos = String(r.position);
        const c = Number(r.c ?? 0);
        if (pos === "yea") v.party[key].yea += c;
        else if (pos === "nay") v.party[key].nay += c;
      }

      // 4. Assemble Record<amendmentId, AmendmentVote[]> (plain object — Map is
      //    unstable_cache-unsafe, see the signature note), each list date DESC.
      const out: Record<string, AmendmentVote[]> = {};
      for (const { amdId, vote } of matched) {
        (out[amdId] ??= []).push(vote);
      }
      for (const list of Object.values(out)) {
        list.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
      }
      return out;
    } catch (e) {
      console.error(`[amendments] getBillAmendmentVotes live miss for ${billId}: ${(e as Error).message}`);
      return empty; // degrade to no vote lines, never 500 the page
    }
  },
  ["getBillAmendmentVotes"],
  // `votes` flushes on a votes re-sync; `amendments` flushes on the amendments
  // cron's walk step adding House links (HO 532).
  { revalidate: 3600, tags: ["votes", "amendments", "members"] },
);

// HO 450 — the /members/[bioguideId] AMENDMENTS SPONSORED section. The inverse
// projection of getBillAmendments: sponsor is fixed (the page's member), so rows
// lead with the amended BILL (linked to /bill/[id]) instead of the sponsor. Same
// bills-scale seek — idx_amendments_sponsor — so no blob, no probe. Reuses the
// module-level deriveDisposition. Zero-amendment members return null (section hides).
export interface MemberAmendment {
  id: string;
  label: string; // "SAMDT 2137" — `${amendment_type} ${amendment_number}`
  amendmentType: string; // SAMDT | HAMDT | SUAMDT
  amendedBillId: string | null; // /bill/{amendedBillId} link target
  amendedBillLabel: string | null; // "HR 1" via formatBillId
  amendedBillTitle: string | null; // bills.title, nullable
  purpose: string | null;
  description: string | null;
  latestActionText: string | null;
  latestActionDate: string | null;
  submittedDate: string;
  amendsLabel: string | null; // resolved parent label for sub-amendments
  disposition: "agreed" | "failed" | "other";
}

export const getMemberAmendments = unstable_cache(
  async (bioguideId: string): Promise<MemberAmendment[] | null> => {
    try {
      const db = getDb();
      const rs = await db.execute({
        sql: `SELECT a.id, a.amendment_type, a.amendment_number, a.amended_bill_id,
                     a.purpose, a.description, a.latest_action_text, a.latest_action_date,
                     a.submitted_date, a.amends_amendment_id,
                     b.bill_type   AS amended_bill_type,
                     b.bill_number AS amended_bill_number,
                     b.title       AS amended_bill_title,
                     pa.amendment_type   AS parent_type,
                     pa.amendment_number AS parent_number
              FROM amendments a
              LEFT JOIN bills      b  ON b.id = a.amended_bill_id
              LEFT JOIN amendments pa ON pa.id = a.amends_amendment_id
              WHERE a.sponsor_bioguide_id = ?
              ORDER BY COALESCE(a.latest_action_date, a.submitted_date) DESC, a.amendment_number DESC`,
        args: [bioguideId],
      });
      if (rs.rows.length === 0) return null; // member authored none → section hides

      return rs.rows.map((r) => {
        const amendmentType = String(r.amendment_type);
        const billType = r.amended_bill_type as string | null;
        const billNumber = r.amended_bill_number as number | null;
        const parentType = r.parent_type as string | null;
        const parentNumber = r.parent_number as number | null;
        const latestActionText = (r.latest_action_text as string | null) ?? null;
        return {
          id: String(r.id),
          label: `${amendmentType} ${r.amendment_number}`,
          amendmentType,
          amendedBillId: (r.amended_bill_id as string | null) ?? null,
          amendedBillLabel:
            billType && billNumber != null ? formatBillId(billType, billNumber) : null,
          amendedBillTitle: (r.amended_bill_title as string | null) ?? null,
          purpose: (r.purpose as string | null) ?? null,
          description: (r.description as string | null) ?? null,
          latestActionText,
          latestActionDate: (r.latest_action_date as string | null) ?? null,
          submittedDate: String(r.submitted_date),
          amendsLabel:
            parentType && parentNumber != null ? `${parentType} ${parentNumber}` : null,
          disposition: deriveDisposition(latestActionText),
        };
      });
    } catch (e) {
      console.error(`[amendments] getMemberAmendments live miss for ${bioguideId}: ${(e as Error).message}`);
      return null;
    }
  },
  ["getMemberAmendments"],
  { revalidate: 3600, tags: ["amendments"] },
);

// HO 461 — the standalone /amendments aggregate surface (the third + final
// amendments fork, the /lobbying + /nominations class). LIVE, no dashboard_state
// blob: amendments is bills-scale (6,788 rows, 15× smaller than the lda_* tables
// that forced precompute), and the Step-0 cold-cost gate confirmed all three
// summary cuts clear well under the 2s bar — by-bill/by-sponsor index-only
// (idx_amendments_bill/sponsor, 90/138ms), and the disposition scan covered by the
// HO 461 partial idx_amendments_acted (4065ms SCAN → 40ms COVERING INDEX). Reuses
// the module-level deriveDisposition (display-only, HO 452 — the persisted status
// model is closed NO-GO, not reopened here).
export interface AmendmentsSummary {
  total: number; // COUNT(*) — all amendments
  acted: number; // latest_action_text present (~8.6%)
  agreed: number;
  failed: number;
  otherActed: number; // acted − agreed − failed (withdrawn / OOO / pending-with-text)
  filedOnly: number; // total − acted (the ~91% never called up)
  byChamber: { senate: number; house: number }; // SAMDT+SUAMDT → senate, HAMDT → house
  // HO 537 — the "voted" cut: distinct amendments that drew a RESOLVED recorded
  // floor vote (amendment_votes ⋈ votes, both chambers now that Senate links are
  // materialized). A strict subset of `acted` (STEP-0 containment: 0 voted with
  // NULL action). agreed/failed/other are from the CANONICAL (latest) vote's
  // votes.result via deriveDisposition — the same "latest vote is the outcome" rule
  // the hub renders via list[0]. Procedural votes are EXCLUDED at the matcher (the
  // leaf's scope doc); this counts up-or-down amendment votes only.
  voted: number;
  votedAgreed: number;
  votedFailed: number;
  votedOther: number;
  votedByChamber: { senate: number; house: number };
  topBills: { billId: string; billLabel: string; billTitle: string | null; count: number }[];
  topSponsors: { bioguideId: string; name: string; party: PartyKey | null; state: string | null; count: number }[];
}

const AMENDMENTS_TOP_N = 15; // store == render
const AMENDMENTS_PAGE_SIZE = 25;

export const getAmendmentsSummary = unstable_cache(
  async (): Promise<AmendmentsSummary | null> => {
    try {
      const db = getDb();
      // Independent reads together: total, the covered disposition scan, the
      // chamber split, and the two ranked aggregates (≤15 rows each).
      const [totalRs, dispRs, chamberRs, votedRs, billAgg, sponAgg] = await Promise.all([
        db.execute("SELECT COUNT(*) AS n FROM amendments"),
        db.execute("SELECT latest_action_text FROM amendments WHERE latest_action_text IS NOT NULL"),
        db.execute("SELECT amendment_type, COUNT(*) AS n FROM amendments GROUP BY amendment_type"),
        // Voted cut: ONE canonical (latest) vote per amendment via ROW_NUMBER, then
        // deriveDisposition(result) in JS — the list[0] rule. INNER JOIN votes so a
        // House link to a not-yet-synced roll call doesn't count (resolved only).
        db.execute(
          `WITH ranked AS (
             SELECT av.amendment_id AS amendment_id, v.result AS result,
                    ROW_NUMBER() OVER (PARTITION BY av.amendment_id ORDER BY v.vote_date DESC, v.id DESC) AS rn
               FROM amendment_votes av JOIN votes v ON v.id = av.vote_id
           )
           SELECT r.amendment_id, r.result, a.amendment_type
             FROM ranked r JOIN amendments a ON a.id = r.amendment_id
            WHERE r.rn = 1`,
        ),
        db.execute(
          `SELECT amended_bill_id, COUNT(*) AS n FROM amendments WHERE amended_bill_id IS NOT NULL GROUP BY amended_bill_id ORDER BY n DESC LIMIT ${AMENDMENTS_TOP_N}`,
        ),
        db.execute(
          `SELECT sponsor_bioguide_id, COUNT(*) AS n FROM amendments WHERE sponsor_bioguide_id IS NOT NULL GROUP BY sponsor_bioguide_id ORDER BY n DESC LIMIT ${AMENDMENTS_TOP_N}`,
        ),
      ]);

      const total = Number(totalRs.rows[0]?.n ?? 0);
      let agreed = 0;
      let failed = 0;
      for (const r of dispRs.rows) {
        const d = deriveDisposition((r.latest_action_text as string | null) ?? null);
        if (d === "agreed") agreed++;
        else if (d === "failed") failed++;
      }
      const acted = dispRs.rows.length;
      const otherActed = acted - agreed - failed;
      const filedOnly = total - acted;

      let senate = 0;
      let house = 0;
      for (const r of chamberRs.rows) {
        const t = String(r.amendment_type);
        const n = Number(r.n ?? 0);
        if (t === "HAMDT") house += n;
        else senate += n; // SAMDT + SUAMDT
      }

      // Voted cut: one row per voted amendment (canonical vote's result + chamber).
      let votedAgreed = 0;
      let votedFailed = 0;
      let votedSenate = 0;
      let votedHouse = 0;
      for (const r of votedRs.rows) {
        const d = deriveDisposition((r.result as string | null) ?? null);
        if (d === "agreed") votedAgreed++;
        else if (d === "failed") votedFailed++;
        if (String(r.amendment_type) === "HAMDT") votedHouse++;
        else votedSenate++;
      }
      const voted = votedRs.rows.length;
      const votedOther = voted - votedAgreed - votedFailed;

      // Hydrate the ≤15 ranked ids with display labels (one IN-join each).
      const billIds = billAgg.rows.map((r) => String(r.amended_bill_id));
      const sponIds = sponAgg.rows.map((r) => String(r.sponsor_bioguide_id));
      const [billMeta, sponMeta] = await Promise.all([
        billIds.length
          ? db.execute({
              sql: `SELECT id, bill_type, bill_number, title FROM bills WHERE id IN (${billIds.map(() => "?").join(",")})`,
              args: billIds,
            })
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
        sponIds.length
          ? db.execute({
              sql: `SELECT bioguide_id, name, party, state FROM members WHERE bioguide_id IN (${sponIds.map(() => "?").join(",")})`,
              args: sponIds,
            })
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      ]);
      const billById = new Map(billMeta.rows.map((r) => [String(r.id), r]));
      const sponById = new Map(sponMeta.rows.map((r) => [String(r.bioguide_id), r]));

      // Re-sort by the aggregate's count-desc order (the IN-join doesn't preserve it).
      const topBills = billAgg.rows.map((r) => {
        const id = String(r.amended_bill_id);
        const b = billById.get(id);
        return {
          billId: id,
          billLabel: b ? formatBillId(String(b.bill_type), Number(b.bill_number)) : id,
          billTitle: (b?.title as string | null) ?? null,
          count: Number(r.n ?? 0),
        };
      });
      const topSponsors = sponAgg.rows.map((r) => {
        const id = String(r.sponsor_bioguide_id);
        const m = sponById.get(id);
        return {
          bioguideId: id,
          name: (m?.name as string | null) ?? id,
          party: normalizePartyVariant((m?.party as string | null) ?? null),
          state: (m?.state as string | null) ?? null,
          count: Number(r.n ?? 0),
        };
      });

      return {
        total,
        acted,
        agreed,
        failed,
        otherActed,
        filedOnly,
        byChamber: { senate, house },
        voted,
        votedAgreed,
        votedFailed,
        votedOther,
        votedByChamber: { senate: votedSenate, house: votedHouse },
        topBills,
        topSponsors,
      };
    } catch (e) {
      console.error(`[amendments] getAmendmentsSummary failed: ${(e as Error).message}`);
      return null;
    }
  },
  ["getAmendmentsSummary"],
  // `votes` too (HO 537): the voted block reads amendment_votes / votes / member_votes,
  // so a votes re-sync must flush this or the readout goes stale to the backstop (the
  // HO 535 getMembersRanked/getCommitteeRoster precedent).
  { revalidate: 3600, tags: ["amendments", "votes", "members"] },
);

export interface AmendmentListRow {
  id: string;
  label: string; // "SAMDT 2137"
  amendmentType: string;
  amendedBillId: string | null;
  amendedBillLabel: string | null; // formatBillId
  sponsorBioguideId: string | null;
  sponsorName: string | null; // stored, already carries the "[D-CT]" bracket
  sponsorParty: PartyKey | null;
  sponsorState: string | null;
  purpose: string | null;
  latestActionText: string | null;
  latestActionDate: string | null;
  submittedDate: string;
  amendsLabel: string | null; // sub-amendment parent, via the pa self-join
  disposition: "agreed" | "failed" | "other";
  // HO 537 — the row's recorded floor votes (empty for the ~99% never voted).
  // Plain objects/numbers/strings only, so the getAmendments return round-trips
  // through unstable_cache cleanly (the HO 533 no-Map/Set/Date-in-a-cached-return
  // rule). list[0] is the canonical (latest) vote; render head + "+N earlier".
  votes: AmendmentVote[];
}

// HO 537 — hydrate the recorded votes for a PAGE's amendment ids (≤25). Reads the
// amendment_votes link table (BOTH chambers now that Senate links are materialized,
// HO 537 Commit 1) ⋈ votes for the tally, then the D/R/I party split from
// member_votes — the same two queries getBillAmendmentVotes runs at steps 2b + 3,
// scoped to the page. A NEW sibling, not a getBillAmendmentVotes call (that one
// still live-parses its Senate path + returns a bill-keyed shape; this is page-
// scoped + amendment-keyed). Party split is FETCHED even when it may be all-zero:
// VoteLine suppresses an all-zero split to mean "positions not yet synced" (HO 533),
// so NOT fetching it would render the not-fetched case identically to not-yet-synced
// and quietly lie.
async function hydratePageAmendmentVotes(
  db: ReturnType<typeof getDb>,
  amendmentIds: string[],
): Promise<Record<string, AmendmentVote[]>> {
  const out: Record<string, AmendmentVote[]> = {};
  if (amendmentIds.length === 0) return out;
  const voteRs = await db.execute({
    sql: `SELECT av.amendment_id, v.id, v.result, v.vote_date,
                 v.yea_count, v.nay_count, v.present_count, v.not_voting_count
            FROM amendment_votes av JOIN votes v ON v.id = av.vote_id
           WHERE av.amendment_id IN (${amendmentIds.map(() => "?").join(",")})`,
    args: amendmentIds,
  });
  const byVoteId = new Map<string, AmendmentVote>();
  for (const r of voteRs.rows) {
    const result = (r.result as string | null) ?? null;
    const vote: AmendmentVote = {
      voteId: String(r.id),
      result,
      disposition: deriveDisposition(result),
      yea: Number(r.yea_count ?? 0),
      nay: Number(r.nay_count ?? 0),
      present: Number(r.present_count ?? 0),
      notVoting: Number(r.not_voting_count ?? 0),
      date: (r.vote_date as string | null) ?? null,
      party: { D: { yea: 0, nay: 0 }, R: { yea: 0, nay: 0 }, I: { yea: 0, nay: 0 } },
    };
    byVoteId.set(vote.voteId, vote);
    (out[String(r.amendment_id)] ??= []).push(vote);
  }
  const voteIds = [...byVoteId.keys()];
  if (voteIds.length > 0) {
    const splitRs = await db.execute({
      sql: `SELECT mv.vote_id, m.party, mv.position, COUNT(*) AS c
              FROM member_votes mv JOIN members m ON m.bioguide_id = mv.bioguide_id
             WHERE mv.vote_id IN (${voteIds.map(() => "?").join(",")})
             GROUP BY mv.vote_id, m.party, mv.position`,
      args: voteIds,
    });
    for (const r of splitRs.rows) {
      const v = byVoteId.get(String(r.vote_id));
      if (!v) continue;
      const key = normalizePartyVariant(r.party as string | null);
      if (!key) continue;
      const pos = String(r.position);
      const c = Number(r.c ?? 0);
      if (pos === "yea") v.party[key].yea += c;
      else if (pos === "nay") v.party[key].nay += c;
    }
  }
  for (const list of Object.values(out)) list.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return out;
}

// The filtered, paginated corpus feed — BOUNDED (LIMIT + small facets), the
// low-risk class, ordered update_date DESC (idx_amendments_update). The corpus feed
// fixes neither bill nor sponsor, so it carries the merged getBillAmendments +
// getMemberAmendments join set (members + bills + the pa self-join). Disposition
// filter is COARSE only (acted / filed) — deriveDisposition is JS keyword logic, a
// SQL LIKE mirror would drift, so the fine grain (agreed/failed/other) stays on the
// per-row dot; fine-grained filtering is a banked follow-up.
export const getAmendments = unstable_cache(
  async (opts: { type?: string; disposition?: string; bill?: string; page?: number }): Promise<{
    rows: AmendmentListRow[];
    total: number;
    page: number;
  }> => {
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.type && ["SAMDT", "HAMDT", "SUAMDT"].includes(opts.type)) {
      where.push("a.amendment_type = ?");
      args.push(opts.type);
    }
    if (opts.bill) {
      where.push("a.amended_bill_id = ?");
      args.push(opts.bill);
    }
    if (opts.disposition === "acted") where.push("a.latest_action_text IS NOT NULL");
    else if (opts.disposition === "filed") where.push("a.latest_action_text IS NULL");
    // HO 537 — voted: a resolved recorded floor vote exists. INNER JOIN votes so an
    // unresolved House link doesn't qualify; the composite PK gives a leading-column
    // seek (STEP-0 measurement 4 EXPLAIN — clean, no new index).
    else if (opts.disposition === "voted")
      where.push(
        "EXISTS (SELECT 1 FROM amendment_votes av JOIN votes v ON v.id = av.vote_id WHERE av.amendment_id = a.id)",
      );
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    try {
      const db = getDb();
      const total = Number(
        (await db.execute({ sql: `SELECT COUNT(*) AS n FROM amendments a ${whereSql}`, args })).rows[0]?.n ?? 0,
      );
      const rs = await db.execute({
        sql: `SELECT a.id, a.amendment_type, a.amendment_number, a.amended_bill_id,
                     a.sponsor_bioguide_id, a.sponsor_name, a.purpose,
                     a.latest_action_text, a.latest_action_date, a.submitted_date,
                     a.amends_amendment_id,
                     m.party AS sponsor_party, m.state AS sponsor_state,
                     b.bill_type AS amended_bill_type, b.bill_number AS amended_bill_number,
                     pa.amendment_type AS parent_type, pa.amendment_number AS parent_number
              FROM amendments a
              LEFT JOIN members    m  ON m.bioguide_id = a.sponsor_bioguide_id
              LEFT JOIN bills      b  ON b.id = a.amended_bill_id
              LEFT JOIN amendments pa ON pa.id = a.amends_amendment_id
              ${whereSql}
              ORDER BY a.update_date DESC
              LIMIT ? OFFSET ?`,
        args: [...args, AMENDMENTS_PAGE_SIZE, (page - 1) * AMENDMENTS_PAGE_SIZE],
      });
      const rows: AmendmentListRow[] = rs.rows.map((r) => {
        const amendmentType = String(r.amendment_type);
        const billType = r.amended_bill_type as string | null;
        const billNumber = r.amended_bill_number as number | null;
        const parentType = r.parent_type as string | null;
        const parentNumber = r.parent_number as number | null;
        const latestActionText = (r.latest_action_text as string | null) ?? null;
        return {
          id: String(r.id),
          label: `${amendmentType} ${r.amendment_number}`,
          amendmentType,
          amendedBillId: (r.amended_bill_id as string | null) ?? null,
          amendedBillLabel: billType && billNumber != null ? formatBillId(billType, billNumber) : null,
          sponsorBioguideId: (r.sponsor_bioguide_id as string | null) ?? null,
          sponsorName: (r.sponsor_name as string | null) ?? null,
          sponsorParty: normalizePartyVariant(r.sponsor_party as string | null),
          sponsorState: (r.sponsor_state as string | null) ?? null,
          purpose: (r.purpose as string | null) ?? null,
          latestActionText,
          latestActionDate: (r.latest_action_date as string | null) ?? null,
          submittedDate: String(r.submitted_date),
          amendsLabel: parentType && parentNumber != null ? `${parentType} ${parentNumber}` : null,
          disposition: deriveDisposition(latestActionText),
          votes: [],
        };
      });
      // Hydrate recorded votes for the page's rows only (≤25 ids); empty for the ~99%.
      const voteMap = await hydratePageAmendmentVotes(db, rows.map((r) => r.id));
      for (const row of rows) row.votes = voteMap[row.id] ?? [];
      return { rows, total, page };
    } catch (e) {
      console.error(`[amendments] getAmendments failed: ${(e as Error).message}`);
      return { rows: [], total: 0, page };
    }
  },
  ["getAmendments"],
  // `votes` too (HO 537): hydratePageAmendmentVotes reads amendment_votes / votes /
  // member_votes, so a votes re-sync must flush the per-row vote lines.
  { revalidate: 3600, tags: ["amendments", "votes", "members"] },
);

// HO 557 — the Senate motion-model surface (lib/amendment-motion-key.ts). A SECOND
// line under an amendment whose only floor roll call is a MOTION about it (tabling /
// cloture / chair / budget waiver), NOT an up-or-down vote — distinct from the
// AmendmentVote/VoteLine path. A DISTINCT type from AmendmentVote deliberately: `fate`
// is kill-direction-only vocabulary that must NOT be assignable to a disposition, and
// the render is motion-framed, not amendment-framed.
export type AmendmentMotion = {
  voteId: string; // votes.id (TEXT composite) → /vote/[id]
  motion: MotionClass;
  result: string | null; // votes.result verbatim
  outcome: "agreed" | "failed" | "other"; // the MOTION's own outcome (the render verb)
  fate: "killed" | "undecided" | "orthogonal"; // the AMENDMENT's implied fate (kill-direction only)
  yea: number;
  nay: number;
  present: number;
  notVoting: number;
  date: string | null;
  party: { D: { yea: number; nay: number }; R: { yea: number; nay: number }; I: { yea: number; nay: number } };
};

// Corpus-wide, NO arguments — the residual is 64 rows total, so a single cache entry
// serves both consumers (the bill hub + the /amendments feed) with no per-bill or
// per-page key surface. Keyed by `${congress}-samdt-${n}` (the amendment id).
export const getSenateAmendmentMotions = unstable_cache(
  async (): Promise<Record<string, AmendmentMotion[]>> => {
    try {
      const db = getDb();
      // Statement 1 — the residual select (HO 554 M4: rides idx_votes_chamber_date,
      // 31ms/64 rows, no new index). The residual pre-filter PAIR comes as one const so
      // the LIKE and NOT-LIKE can't be applied apart.
      const residual = await db.execute({
        sql: `SELECT id, congress, question, result, vote_date,
                     yea_count, nay_count, present_count, not_voting_count
                FROM votes
               WHERE chamber='senate' AND question LIKE ? AND question NOT LIKE ?`,
        args: [SENATE_MOTION_RESIDUAL.like, SENATE_MOTION_RESIDUAL.notLike],
      });
      const out: Record<string, AmendmentMotion[]> = {};
      const byVoteId = new Map<string, AmendmentMotion>();
      for (const r of residual.rows) {
        const question = String(r.question ?? "");
        const cls = classifyMotion(question);
        if (!cls) continue; // tail drop (measured 0) — droppable by type, never rendered
        const n = parseMotionAmendmentNumber(cls, question);
        if (n == null) continue;
        // Key from votes.congress per row (multi-congress safe) — NO MAX(congress), and
        // NO per-amendment existence lookup: an unresolvable number just makes a record
        // key nobody reads. So this query never touches `amendments` — the `amendments`
        // cache tag below is for CONSUMER coherence, not a FROM clause (HO 537, honest).
        const amendmentId = `${Number(r.congress ?? 0)}-samdt-${n}`;
        const result = (r.result as string | null) ?? null;
        const outcome = motionOutcome(result);
        const motion: AmendmentMotion = {
          voteId: String(r.id),
          motion: cls,
          result,
          outcome,
          fate: motionFate(cls, outcome),
          yea: Number(r.yea_count ?? 0),
          nay: Number(r.nay_count ?? 0),
          present: Number(r.present_count ?? 0),
          notVoting: Number(r.not_voting_count ?? 0),
          date: (r.vote_date as string | null) ?? null,
          party: { D: { yea: 0, nay: 0 }, R: { yea: 0, nay: 0 }, I: { yea: 0, nay: 0 } },
        };
        byVoteId.set(motion.voteId, motion);
        (out[amendmentId] ??= []).push(motion);
      }
      // Statement 2 — the D/R/I party split (member_votes ⋈ members), the same shape
      // hydratePageAmendmentVotes uses. FETCHED unconditionally so an all-zero split
      // reads as "positions not yet synced" (HO 533), never as not-fetched. Guard the
      // empty IN () (SQLite syntax error).
      const voteIds = [...byVoteId.keys()];
      if (voteIds.length > 0) {
        const splitRs = await db.execute({
          sql: `SELECT mv.vote_id, m.party, mv.position, COUNT(*) AS c
                  FROM member_votes mv JOIN members m ON m.bioguide_id = mv.bioguide_id
                 WHERE mv.vote_id IN (${voteIds.map(() => "?").join(",")})
                 GROUP BY mv.vote_id, m.party, mv.position`,
          args: voteIds,
        });
        for (const r of splitRs.rows) {
          const v = byVoteId.get(String(r.vote_id));
          if (!v) continue;
          const key = normalizePartyVariant(r.party as string | null);
          if (!key) continue;
          const pos = String(r.position);
          const c = Number(r.c ?? 0);
          if (pos === "yea") v.party[key].yea += c;
          else if (pos === "nay") v.party[key].nay += c;
        }
      }
      // Canonical-first (date DESC, voteId DESC) — the hub/feed list[0] convention. M3
      // measured MAX(motions/amendment)=1, so no +N-earlier counter (unreachable code);
      // the render maps the whole list, so a future 2nd motion shows as a 2nd line.
      for (const list of Object.values(out)) {
        list.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.voteId.localeCompare(a.voteId));
      }
      return out;
    } catch (e) {
      // Rides the bill page's Promise.all AND the /amendments page — must never 500 either.
      console.error(`[amendments] getSenateAmendmentMotions live miss: ${(e as Error).message}`);
      return {};
    }
  },
  ["senate-amendment-motions"],
  { revalidate: 3600, tags: ["amendments", "votes", "members"] },
);

// HO 456 — the /nominations surface. Standalone pillar (no bill spine, no member
// sponsor — probe-confirmed), CIVILIAN-scoped (is_military = 0): the ~1,049 bulk
// military service PNs are excluded and disclosed, not shown. Live aggregation —
// the corpus is ~1,879 rows (smaller than bills), so a GROUP BY computes live, no
// rollup blob (the amendments/bills-scale call, not the lda_* precompute one).
const NOMINATION_PIPELINE_ORDER: NominationDisposition[] = [
  "confirmed", "returned", "withdrawn", "rejected", "calendar", "reported", "hearings", "referred", "received",
];
const NOMINATION_DISPOSITION_SET = new Set<string>(NOMINATION_PIPELINE_ORDER);
const NOMINATIONS_PAGE_SIZE = 25;

export interface NominationsSummary {
  // HO 839: the Congress these counts are, the label's own number.
  congress: number;
  byDisposition: { disposition: NominationDisposition; count: number }[]; // civilian, pipeline order
  byAgency: { organization: string; count: number }[]; // civilian, count desc
  civilianTotal: number;
  militaryTotal: number;
}

// HO 839 (838-ff-go.md ruling 2, scope-table row 1): one Congress's nominations.
// A nomination belongs to one Congress, and an unconfirmed one goes back to the
// President at its end, so the page counts the current Congress only. The
// congress is the cached function's argument, so it's part of the key. A Congress
// with no nominations yet returns zero totals (the page's own empty copy). Null
// means the read failed.
export const getNominationsSummary = unstable_cache(
  async (congress: number): Promise<NominationsSummary | null> => {
    try {
      const db = getDb();
      const [dispRs, agencyRs, totalsRs] = await Promise.all([
        db.execute({
          sql: "SELECT disposition, COUNT(*) AS n FROM nominations WHERE is_military = 0 AND congress = ? GROUP BY disposition",
          args: [congress],
        }),
        db.execute({
          sql: "SELECT organization, COUNT(*) AS n FROM nominations WHERE is_military = 0 AND congress = ? AND organization IS NOT NULL GROUP BY organization ORDER BY n DESC",
          args: [congress],
        }),
        db.execute({
          sql: "SELECT is_military, COUNT(*) AS n FROM nominations WHERE congress = ? GROUP BY is_military",
          args: [congress],
        }),
      ]);
      const dispMap = new Map<string, number>();
      for (const r of dispRs.rows) dispMap.set(String(r.disposition), Number(r.n));
      // Pipeline order (confirmed → … → received), NOT alphabetical or count.
      const byDisposition = NOMINATION_PIPELINE_ORDER.filter((d) => dispMap.has(d)).map((d) => ({
        disposition: d,
        count: dispMap.get(d)!,
      }));
      const byAgency = agencyRs.rows.map((r) => ({
        organization: String(r.organization),
        count: Number(r.n),
      }));
      let civilianTotal = 0;
      let militaryTotal = 0;
      for (const r of totalsRs.rows) {
        if (Number(r.is_military) === 1) militaryTotal = Number(r.n);
        else civilianTotal = Number(r.n);
      }
      return { congress, byDisposition, byAgency, civilianTotal, militaryTotal };
    } catch (e) {
      console.error(`[nominations] getNominationsSummary failed: ${(e as Error).message}`);
      return null;
    }
  },
  ["getNominationsSummary"],
  { revalidate: 3600, tags: ["nominations"] },
);

export interface NominationListRow {
  id: string;
  citation: string;
  description: string | null;
  organization: string | null;
  disposition: NominationDisposition;
  latestActionText: string | null;
  latestActionDate: string | null;
  receivedDate: string;
}
export interface NominationsPage {
  rows: NominationListRow[];
  total: number;
  page: number;
  pageSize: number;
}

// The filtered civilian list, paginated. Equality filters bound as args
// (injection-safe); `disposition` is enum-validated, `agency` is a plain equality
// filter. No MAX_FEED_PAGES clamp — 830 civilian rows have no deep-OFFSET tail
// problem. try/catch → an empty page so a bad read degrades, never 500s.
// HO 839: one Congress's, as the summary (the congress is in the options, so in the key).
export const getNominations = unstable_cache(
  async (opts: { congress: number; agency?: string; disposition?: string; committee?: string; page?: number }): Promise<NominationsPage> => {
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const pageSize = NOMINATIONS_PAGE_SIZE;
    const where = ["is_military = 0", "congress = ?"];
    const args: (string | number)[] = [opts.congress];
    if (opts.agency) {
      where.push("organization = ?");
      args.push(opts.agency);
    }
    if (opts.disposition && NOMINATION_DISPOSITION_SET.has(opts.disposition)) {
      where.push("disposition = ?");
      args.push(opts.disposition);
    }
    if (opts.committee) {
      where.push("committee_system_code = ?");
      args.push(opts.committee);
    }
    const whereSql = where.join(" AND ");
    try {
      const db = getDb();
      const total = Number(
        (await db.execute({ sql: `SELECT COUNT(*) AS n FROM nominations WHERE ${whereSql}`, args })).rows[0]?.n ?? 0,
      );
      const rs = await db.execute({
        sql: `SELECT id, citation, description, organization, disposition,
                     latest_action_text, latest_action_date, received_date
              FROM nominations WHERE ${whereSql}
              ORDER BY COALESCE(latest_action_date, received_date) DESC, pn_number DESC
              LIMIT ? OFFSET ?`,
        args: [...args, pageSize, (page - 1) * pageSize],
      });
      const rows = rs.rows.map((r) => ({
        id: String(r.id),
        citation: String(r.citation),
        description: (r.description as string | null) ?? null,
        organization: (r.organization as string | null) ?? null,
        disposition: String(r.disposition) as NominationDisposition,
        latestActionText: (r.latest_action_text as string | null) ?? null,
        latestActionDate: (r.latest_action_date as string | null) ?? null,
        receivedDate: String(r.received_date ?? ""),
      }));
      return { rows, total, page, pageSize };
    } catch (e) {
      console.error(`[nominations] getNominations failed: ${(e as Error).message}`);
      return { rows: [], total: 0, page, pageSize };
    }
  },
  ["getNominations"],
  { revalidate: 3600, tags: ["nominations"] },
);

// HO 459: the inverse projection — a committee's referred civilian nominations,
// newest-first, for the /committee/[systemCode] NOMINATIONS section. `code` is
// passed already lowercased (the page does systemCode.toLowerCase()), matching the
// stored lowercase committee_system_code. A non-Senate committee returns empty →
// the section omits itself; a read error degrades to empty, never 500s.
export interface CommitteeNominations {
  rows: NominationListRow[];
  total: number;
  confirmed: number;
}
// HO 839: one Congress's, as the /nominations summary (the congress is an argument, so in the key).
export const getCommitteeNominations = unstable_cache(
  async (systemCode: string, limit: number, congress: number): Promise<CommitteeNominations> => {
    try {
      const db = getDb();
      const agg = (
        await db.execute({
          sql: `SELECT COUNT(*) AS total, SUM(disposition = 'confirmed') AS confirmed
                FROM nominations WHERE is_military = 0 AND committee_system_code = ? AND congress = ?`,
          args: [systemCode, congress],
        })
      ).rows[0];
      const total = Number(agg?.total ?? 0);
      const confirmed = Number(agg?.confirmed ?? 0);
      if (total === 0) return { rows: [], total: 0, confirmed: 0 };
      const rs = await db.execute({
        sql: `SELECT id, citation, description, organization, disposition,
                     latest_action_text, latest_action_date, received_date
              FROM nominations
              WHERE is_military = 0 AND committee_system_code = ? AND congress = ?
              ORDER BY COALESCE(latest_action_date, received_date) DESC, pn_number DESC
              LIMIT ?`,
        args: [systemCode, congress, limit],
      });
      const rows = rs.rows.map((r) => ({
        id: String(r.id),
        citation: String(r.citation),
        description: (r.description as string | null) ?? null,
        organization: (r.organization as string | null) ?? null,
        disposition: String(r.disposition) as NominationDisposition,
        latestActionText: (r.latest_action_text as string | null) ?? null,
        latestActionDate: (r.latest_action_date as string | null) ?? null,
        receivedDate: String(r.received_date ?? ""),
      }));
      return { rows, total, confirmed };
    } catch (e) {
      console.error(`[nominations] getCommitteeNominations failed: ${(e as Error).message}`);
      return { rows: [], total: 0, confirmed: 0 };
    }
  },
  ["getCommitteeNominations"],
  { revalidate: 3600, tags: ["nominations"] },
);

// Validate `?issue=` — LDA general_issue_codes are 2-8 uppercase letters (BUD,
// TAX, HCR, TRD…). Invalid → null so the page auto-selects the top code.
export function sanitizeIssueCode(
  raw: string | null | undefined,
): string | null {
  if (!raw || typeof raw !== "string") return null;
  const up = raw.trim().toUpperCase();
  return /^[A-Z]{2,8}$/.test(up) ? up : null;
}

// HO 547 — the ?q= registrant/client search term for the /lobbying corpus feed.
// Trim + cap at 64 chars; empty/whitespace → undefined (treated as no search). The
// LIKE %/_ escaping is done in getRecentFilings (where the clause is built), not
// here — this only cleans the human term for the URL + display.
export function sanitizeSearchQuery(
  raw: string | null | undefined,
): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const t = raw.trim().slice(0, 64);
  return t.length > 0 ? t : undefined;
}

// HO 486 — the ?expanded= filing id for the /lobbying expand panel. filing_uuid
// is a canonical 8-4-4-4-12 lowercase UUID (Congress LDA source); anything else
// is rejected so a junk param never reaches getFilingActivities as a bind arg.
export function sanitizeFilingUuid(
  raw: string | null | undefined,
): string | null {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)
    ? s
    : null;
}

// ---- FEC fundraising (handoff 83) ---------------------------------------

export type MemberFundraising = {
  cycle: number;
  totalRaised: number | null; // cents
  totalSpent: number | null;
  cashOnHand: number | null;
  debts: number | null;
  coverageEndDate: string | null;
  sourceUrl: string | null;
  ingestedAt: string;
  smallDollar: number | null; // cents, <$200 unitemized (FEC by_size bucket 0)
  largeDollar: number | null; // cents, itemized $200+ buckets summed
  // HO 416 — true when the resolved committee is a Senate one (S-prefix id) but
  // the member sits in the House: a race-switcher whose fundraising is their
  // Senate-campaign money. Drives the "Senate <cycle> campaign" tag on the hub.
  // Derived from members.chamber + members.fec_candidate_id, not a stored flag.
  isSenateCampaign: boolean;
};

// Single most-recent cycle's fundraising row for a member. Returns null
// when the member has never resolved to an FEC candidate or didn't file
// for the cycle — the hub treats absent rows as "no fundraising shown,"
// not as an error. Tag is its own scope so the (manual) `sync:fec` cron
// flushes the member-hub line without churning `members`.
export const getMemberFundraising = unstable_cache(
  async (bioguideId: string): Promise<MemberFundraising | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT mf.cycle, mf.total_raised, mf.total_spent, mf.cash_on_hand,
                   mf.debts, mf.coverage_end_date, mf.source_url, mf.ingested_at,
                   mf.small_dollar, mf.large_dollar,
                   m.chamber, m.fec_candidate_id
            FROM member_fundraising mf
            JOIN members m ON m.bioguide_id = mf.bioguide_id
            WHERE mf.bioguide_id = ?
            ORDER BY mf.cycle DESC
            LIMIT 1`,
      args: [bioguideId],
    });
    const row = rs.rows[0];
    if (!row) return null;
    // HO 416 switcher tag: House member whose resolved committee is a Senate one.
    const chamber = (row.chamber as string | null) ?? "";
    const candidateId = (row.fec_candidate_id as string | null) ?? "";
    const isSenateCampaign = chamber === "house" && candidateId.startsWith("S");
    return {
      cycle: Number(row.cycle),
      totalRaised: (row.total_raised as number | null) ?? null,
      totalSpent: (row.total_spent as number | null) ?? null,
      cashOnHand: (row.cash_on_hand as number | null) ?? null,
      debts: (row.debts as number | null) ?? null,
      coverageEndDate: (row.coverage_end_date as string | null) ?? null,
      sourceUrl: (row.source_url as string | null) ?? null,
      ingestedAt: row.ingested_at as string,
      smallDollar: (row.small_dollar as number | null) ?? null,
      largeDollar: (row.large_dollar as number | null) ?? null,
      isSenateCampaign,
    };
  },
  ["getMemberFundraising"],
  { revalidate: 86400, tags: ["member-fundraising", "members"] },
);

// HO 421: DW-NOMINATE ideology readout for the member hub. `dim1` is the
// headline economic left/right axis (DW-NOMINATE domain ≈ −1..+1, negative =
// left; NULL when a member has too few votes to estimate). `demMedian`/
// `repMedian` are the member's-chamber party medians, computed app-side (an
// honest center for a skewed distribution — NOT AVG). Both null if that party's
// dim1 set is somehow empty.
export type MemberIdeology = {
  dim1: number | null;
  dim2: number | null;
  numberOfVotes: number | null;
  conditional: number | null;
  chamber: string; // Voteview's 'House' | 'Senate'
  demMedian: number | null;
  repMedian: number | null;
};

export const getMemberIdeology = unstable_cache(
  async (bioguideId: string): Promise<MemberIdeology | null> => {
    const db = getDb();

    // The member's own row (PK lookup). No row → no ideology surface at all.
    const own = await db.execute({
      sql: `SELECT nominate_dim1, nominate_dim2, number_of_votes, conditional, chamber
            FROM member_ideology WHERE bioguide_id = ?`,
      args: [bioguideId],
    });
    const row = own.rows[0];
    if (!row) return null;
    const chamber = row.chamber as string;

    // The chamber's D/R dim1 sets, for the two party medians. Joins to members
    // for party (Voteview's numeric party_code isn't stored). Filters on the
    // member's OWN chamber value (member_ideology.chamber) so it's one source.
    // ~535-row scan — no INDEXED BY, no new index (small-table judgment).
    // HO 839 (838-ff-go.md ruling 4): only the scores' Congress
    // (SCORES_CONGRESS_SQL, lib/congress.ts), as the strip and the band read
    // since HO 838, so these medians keep matching the band's rails once the
    // next Congress's scores land and a departed member's row stays on the old one.
    const context = await db.execute({
      sql: `SELECT mi.nominate_dim1 AS dim1, m.party AS party
            FROM member_ideology mi
            JOIN members m ON m.bioguide_id = mi.bioguide_id
            WHERE mi.chamber = ?
              AND mi.nominate_dim1 IS NOT NULL
              AND m.party IN ('D','R')
              AND ${SCORES_CONGRESS_SQL}`,
      args: [chamber],
    });
    const dem: number[] = [];
    const rep: number[] = [];
    for (const r of context.rows) {
      const v = r.dim1 as number | null;
      if (v == null) continue;
      if (r.party === "D") dem.push(v);
      else if (r.party === "R") rep.push(v);
    }

    return {
      dim1: (row.nominate_dim1 as number | null) ?? null,
      dim2: (row.nominate_dim2 as number | null) ?? null,
      numberOfVotes: (row.number_of_votes as number | null) ?? null,
      conditional: (row.conditional as number | null) ?? null,
      chamber,
      demMedian: median(dem),
      repMedian: median(rep),
    };
  },
  ["getMemberIdeology"],
  { revalidate: 86400, tags: ["member-ideology", "members"] },
);

// HO 525 (B2): a member's LIFETIME roll-call participation, from member_career_votes
// (built by sync:career-votes off Voteview's per-Congress votes files). Surfaced on
// the hub beside B1's 119th missed-vote figure. Null when the member has no rollup
// row (Graham / any Voteview-missing) → the hero renders no career stat, gracefully.
// PK point lookup; missedPct is stored (career_missed / career_eligible).
export type MemberCareerVotes = {
  missedPct: number | null;
  eligible: number;
  missed: number;
  firstCongress: number | null;
  congressesServed: number | null;
};

export const getMemberCareerVotes = unstable_cache(
  async (bioguideId: string): Promise<MemberCareerVotes | null> => {
    const db = getDb();
    const res = await db.execute({
      sql: `SELECT career_eligible, career_missed, career_missed_pct,
                   first_congress, congresses_served
            FROM member_career_votes WHERE bioguide_id = ?`,
      args: [bioguideId],
    });
    const row = res.rows[0];
    if (!row) return null;
    return {
      missedPct: (row.career_missed_pct as number | null) ?? null,
      eligible: Number(row.career_eligible ?? 0),
      missed: Number(row.career_missed ?? 0),
      firstCongress: (row.first_congress as number | null) ?? null,
      congressesServed: (row.congresses_served as number | null) ?? null,
    };
  },
  ["getMemberCareerVotes"],
  { revalidate: 86400, tags: ["member-career-votes"] },
);

// HO 424: chamber polarization band (ideology surface 1 of 3). Party-median
// distance on DW-NOMINATE dim1, per chamber — the aggregate cousin of the HO 421
// member readout. `getMemberIdeology` is member-CHAMBER-scoped (one D/R pair for
// the member's own chamber), so the band needs its own query for all four
// medians. Medians are computed app-side (an honest center for a skewed
// distribution — NOT AVG), reusing the HO 421 `median()` helper. Two ~535-row
// scans folded into one (grouped by chamber in JS), no INDEXED BY / no new index
// (the small-table `member_ideology` regime, as in HO 421). `gap` = |rep − dem|.
export type PolarizationRail = {
  dem: number | null;
  rep: number | null;
  gap: number | null;
};
export type PolarizationBand = {
  house: PolarizationRail;
  senate: PolarizationRail;
  scored: number;
  unscored: number;
  // HO 839: the scores' Congress the rows are (SCORES_CONGRESS_SQL); the chart's
  // gap label, line end and dot year come from it. Null on an empty table.
  congress: number | null;
};

function rail(dem: number[], rep: number[]): PolarizationRail {
  const d = median(dem);
  const r = median(rep);
  return { dem: d, rep: r, gap: d != null && r != null ? Math.abs(r - d) : null };
}

export const getPolarizationBand = unstable_cache(
  async (): Promise<PolarizationBand> => {
    const db = getDb();
    // One scan over member_ideology joined to members for party. `scored` /
    // `unscored` (too few votes → NULL dim1) come off the same table without the
    // NOT-NULL filter, so a separate count query isn't needed. HO 838: only the
    // scores' Congress (SCORES_CONGRESS_SQL, lib/congress.ts), the same
    // condition the ideology strip takes, so the strip's ticks keep agreeing
    // with these rails.
    const res = await db.execute(
      `SELECT mi.chamber AS chamber, mi.nominate_dim1 AS dim1, m.party AS party,
              mi.congress AS congress
         FROM member_ideology mi
         JOIN members m ON m.bioguide_id = mi.bioguide_id
        WHERE ${SCORES_CONGRESS_SQL}`,
    );

    const houseDem: number[] = [];
    const houseRep: number[] = [];
    const senateDem: number[] = [];
    const senateRep: number[] = [];
    let scored = 0;
    let unscored = 0;

    for (const r of res.rows) {
      const v = r.dim1 as number | null;
      if (v == null) {
        unscored += 1;
        continue;
      }
      scored += 1;
      const party = r.party as string | null;
      if (party !== "D" && party !== "R") continue;
      const house = r.chamber === "House";
      if (party === "D") (house ? houseDem : senateDem).push(v);
      else (house ? houseRep : senateRep).push(v);
    }

    const congressRaw = res.rows[0]?.congress;
    return {
      house: rail(houseDem, houseRep),
      senate: rail(senateDem, senateRep),
      scored,
      unscored,
      congress: congressRaw == null ? null : Number(congressRaw),
    };
  },
  ["getPolarizationBand"],
  { revalidate: 86400, tags: ["member-ideology", "members"] },
);

// HO 425: the scored DW-NOMINATE population for the /members polarization dotplot
// (ideology surface 2 of 3). Every member with a dim1 estimate — the cloud the
// strip draws. Returns the full BOTH-chamber population once (chamber-independent
// → one cache entry); the page scopes to the live chamber toggle and the strip
// component derives the strict-D/R medians from exactly the dots it draws, so the
// ticks agree with the HO 424 band's rails by construction (same method, same
// data). ~552 rows, no index (the small-table member_ideology regime, as HO 421/
// 424). `chamber` is members.chamber (lowercase), aligned to the ?chamber param.
export type IdeologyDot = {
  bioguideId: string;
  name: string;
  party: string | null; // normalized 'R' | 'D' | 'I'
  chamber: string; // 'house' | 'senate'
  dim1: number;
};

// HO 712: the Congress Voteview actually analysed comes back beside the dots,
// off `member_ideology.congress` (NOT NULL on every row), so the tooltip names
// the data's Congress rather than today's. These diverge for weeks at every
// rollover — Voteview publishes a Congress's member file long after it convenes,
// and until it does `sync:ideology` skips and the stored rows stay put.
// MAX() rather than the first row, because unlike member_participation this
// table is upserted per member, so a member who has left keeps an older row.
// HO 838: the dots are that Congress's only (SCORES_CONGRESS_SQL,
// lib/congress.ts). A member who served it keeps a dot on its strip, and when
// the next Congress's scores land, a member who left drops off with the old
// rows. The band takes the same condition.
export const getIdeologyStrip = unstable_cache(
  async (): Promise<{ congress: number | null; dots: IdeologyDot[] }> => {
    const db = getDb();
    const res = await db.execute(
      `SELECT mi.bioguide_id AS bioguideId, m.name AS name, m.party AS party,
              m.chamber AS chamber, mi.nominate_dim1 AS dim1,
              (SELECT MAX(congress) FROM member_ideology) AS congress
         FROM member_ideology mi
         JOIN members m ON m.bioguide_id = mi.bioguide_id
        WHERE mi.nominate_dim1 IS NOT NULL
          AND ${SCORES_CONGRESS_SQL}`,
    );
    const dots = res.rows.map((r) => ({
      bioguideId: r.bioguideId as string,
      name: r.name as string,
      party: (r.party as string | null) ?? null,
      chamber: r.chamber as string,
      dim1: r.dim1 as number,
    }));
    const raw = res.rows[0]?.congress;
    return { congress: raw == null ? null : Number(raw), dots };
  },
  ["getIdeologyStrip"],
  { revalidate: 86400, tags: ["member-ideology", "members"] },
);

// HO 527: /members participation dotplot — the population twin of getIdeologyStrip,
// on the 119th missed-vote rate. Same population + metric as
// getChamberParticipationContext (is_current, HAVING total >= PARTICIPATION_FLOOR,
// not_voting/total) so the strip's client-computed chamber medians echo B1's hub
// context to displayed precision. Returns EVERY floored member incl. the ~6
// non-voting delegates + an is_delegate flag; the component carves delegates out of
// the cloud/median but needs the flag + count to disclose the exclusion (never a
// silent drop). Tag `votes` + revalidate 3600 to match
// getChamberParticipationContext (refreshes with the votes sync, not the daily
// ideology cadence).
//
// HO 595 — READS THE MATERIALIZED TABLE. member_votes is no longer on this
// request path at all.
//
// The history, because it is the reason this is a table and not a cleverer query:
// the comment that used to sit here read "Small grouped aggregate (~537 rows) — no
// INDEXED BY / no new index" and shipped the query unhinted. ~537 is what it
// RETURNED; what it READ was all 365,996 member_votes rows (683x), and cold that
// measured 24.5s median / 37.0s worst against the 10s DB_REQUEST_TIMEOUT_MS — the
// /members 500, digest 4101894172. HO 594 added a covering index and got steady
// state to ~1s, which was NOT enough: co-located, the first touch after a >60s gap
// still cost 8.2-14.1s (worst 20.005s, both retry attempts lost) because page
// residency is under 60s. Indexing cannot fix a cold read, and cron warming cannot
// beat sub-60s residency. Hence HO 595: a ~554-row table that is permanently
// resident, rebuilt by the only writer of member_votes (/api/sync-votes).
//
// `total` + `not_voting` are stored as exact integers and this query keeps
// deriving missedPct the same way it always did (nv/total*100, in the mapper
// below) — do not "simplify" by storing a pre-divided rate; the CTE next door
// needs the same numbers as a 0-1 fraction.
export type ParticipationDot = {
  bioguideId: string;
  name: string;
  party: string | null; // normalized 'R' | 'D' | 'I'
  chamber: string; // 'house' | 'senate'
  missedPct: number; // 0–100, not_voting/total * 100
  isDelegate: boolean; // house + territorial state (structurally non-voting)
};

// HO 712: the strip's Congress LABEL comes back beside its dots, read from
// `member_participation.congress` — the row that produced the number — and not
// from the clock. The table is rebuilt atomically so every row carries the same
// value, so the first row's is every row's. NULL (a pre-migration row set)
// means the label is omitted rather than guessed.
export const getParticipationStrip = unstable_cache(
  async (): Promise<{ congress: number | null; dots: ParticipationDot[] }> => {
    const db = getDb();
    const res = await db.execute({
      sql: `SELECT p.bioguide_id AS bioguideId, m.name AS name, m.party AS party,
                   m.chamber AS chamber, p.congress AS congress,
                   CASE WHEN m.chamber = 'house'
                         AND m.state IN ('DC','AS','GU','MP','PR','VI')
                        THEN 1 ELSE 0 END AS isDelegate,
                   p.total AS total,
                   p.not_voting AS nv
              FROM member_participation p
              JOIN members m ON m.bioguide_id = p.bioguide_id
             WHERE m.is_current = 1
               AND p.total >= ?`,
      args: [PARTICIPATION_FLOOR],
    });
    const dots = res.rows.map((r) => {
      const total = Number(r.total ?? 0);
      const nv = Number(r.nv ?? 0);
      return {
        bioguideId: r.bioguideId as string,
        name: r.name as string,
        party: (r.party as string | null) ?? null,
        chamber: r.chamber as string,
        missedPct: total > 0 ? (nv / total) * 100 : 0,
        isDelegate: Number(r.isDelegate ?? 0) === 1,
      };
    });
    const raw = res.rows[0]?.congress;
    return { congress: raw == null ? null : Number(raw), dots };
  },
  ["getParticipationStrip"],
  { revalidate: 3600, tags: ["votes", "members"] },
);

// ---------------------------------------------------------------------------
// HO 622 — Absence Watch: who has stopped voting entirely.
//
// THE RULE, and why it is a STREAK and not a rate (HO 621 ruled this from the
// probe's own numbers, so the reasoning is recorded where the predicate lives):
// a cumulative missed-rate trigger makes a PRESENT-TENSE claim off a CAREER
// statistic, and in the 621 corpus that was wrong 6 times and right once. Six
// House members sat above 15% cumulative while having missed 0-2 of the last 30
// roll calls — five of them voted on the final pre-recess roll call — so a rate
// rule would have named members who are demonstrably present. One member (Biggs,
// 26 of 30 missed at 9.0% cumulative) was invisible to it. Sticky failure beat
// blind failure 6:1. So the trigger is the thing the claim is actually about:
// CONSECUTIVE MISSED ROLL CALLS, chamber-scoped.
//
// DIVISION OF LABOUR, so a future HO does not "fix" one surface into the other:
// this band is ACUTE (gone). The /members participation dot-plot (HO 527) and the
// MISSED sort (HO 535) are CHRONIC (spotty). A 26-of-30-with-streak-0 member is
// CORRECTLY absent here and correctly present there. They are not two views of
// one signal.
//
// THE COPY IS DATED, NEVER "NOW" — the consumer renders "no vote cast since
// {date}", which stays true through a recess. As of this writing the House has
// not voted in 15 days; a "currently absent" phrasing would be a false claim
// about every member of that chamber the moment it recesses. The date is the one
// framing that survives it.
//
// TWO TIERS SINCE HO 645, one query. MIA is streak >= ABSENCE_STREAK_MIN (30);
// AT RISK is [ABSENCE_WARN_MIN, 30). The chronic/acute division above is
// unaffected — both tiers are acute, they differ in how far gone.
//
// SHAPE — candidate filter first, walk second. Phase A is the probe's M3b window
// query per chamber, aggregated DB-side: a member with a >= W streak necessarily
// has EVERY explicit position in the last W rolls equal to 'not_voting', so that
// cheap bounded aggregate is a NECESSARY condition and bounds the expensive walk.
// It is not sufficient (a member with NO-DATA gaps can be all-not_voting over 3
// rows), which is what Phase B is for.
//
// NARROWING W MADE PHASE A CHEAPER, WHICH IS THE OPPOSITE OF THE INTUITION AND
// WORTH STATING: the window is an `IN (...)` over vote ids, so W IS the scan, and
// a wider window reads more rows to return fewer candidates. Measured on the
// current corpus (rows_read off the libsql ResultSet, W=30 vs W=8, both chambers,
// 2026-08-11): see scripts/diagnostic/absence-payload-645.ts, which is the
// standing instrument for this and re-runnable.
//
// The Phase A predicate is `nv = n AND nv > 0`, deliberately NOT `nv >= W`: a
// genuine W-streak member with NO-DATA rows inside the window has fewer than W
// rows there, so the tighter-looking filter would DROP exactly the member this
// band exists to name. Coverage is near-total today (~434 rows per House roll
// against 437 floored members), so the loose predicate still returns a handful of
// candidates per chamber — the bound comes from the window, not from the count.
//
// Phase B walks newest -> oldest under the 588 streak rule, verbatim: an explicit
// 'not_voting' extends, any other explicit position breaks, a MISSING row is
// NO-DATA and is skipped (neither extends nor breaks). Bounded at 120 rolls; a
// walk that reaches the bound without a break reports `atBound` and the consumer
// renders "{streak}+" against the OLDEST roll in the bound window rather than
// inventing a date it did not observe.
//
// Population is the strip's, verbatim (queries.ts:4734-4750): member_participation
// + PARTICIPATION_FLOOR applied at read time + the delegate carve. The carve is
// population-correctness, not outlier-trimming (HO 527) — a non-voting delegate is
// ineligible on final passage, so a 30-roll "streak" is their job description, not
// absence. The consumer discloses the exclusion in its footer for that reason.
export const ABSENCE_STREAK_MIN = 30;
// HO 645 — W = 8, and the SAME number is Phase A's window and the at-risk floor.
// That is by construction, not coincidence: Phase A's `nv = n` over the last W
// rolls is a NECESSARY condition for a streak of W, so the window can never be
// wider than the smallest streak the band reports or it filters that member out
// before Phase B ever sees them. It was 30 while 30 was the only floor.
//
// W was RULED at HO 642 P2, by a criterion fixed before the numbers existed:
// the smallest W in [6,20] with a pooled max <= 6 and a median >= 1. Do not
// re-tune it against a day's population — that is what fixing the criterion
// first was for.
export const ABSENCE_WARN_MIN = 8;
const ABSENCE_WINDOW = ABSENCE_WARN_MIN; // Phase A candidate window, in roll calls
// Exported since HO 645: the card's back prints the bound in its footnote
// ("streak counted back to a 120-roll bound"), and a second literal in the
// component would be a number that can go quietly false when this one moves.
export const ABSENCE_WALK_BOUND = 120; // Phase B walk ceiling, in roll calls
// HO 647 — what the 330px back prints; the assembly slices to it. Shared rather
// than local because the projection below and the render must cap at the same
// number: the payload now carries exactly what the card draws, so a render cap
// larger than the slice would silently print fewer bills than it claims to cap
// at. AbsenceCardBack is a server component and already imports from this
// module, so this needs no leaf — the constraint that produced
// lib/member-card-caps.ts was SponsorExpandedPanel's "use client", and it does
// not apply here. The committee cap deliberately stays local to the component;
// see the projection's own note on why committees are not sliced.
export const ABSENCE_BACK_BILLS_CAP = 3;
const ABSENCE_CHAMBERS = ["house", "senate"] as const;

// HO 647 — what AbsenceCardBack actually reads, and nothing else. The band used
// to cache the whole MemberCardExpansion (a FeedBill[] with title+summary on every
// row) to print three bill numbers and a committee list. The shape is the contract:
// if the back ever needs another field, it is added here deliberately rather than
// found already sitting in the blob.
//
// stats is narrowed to { total } for SHAPE HONESTY, not bytes — the six unread
// numbers it drops are worth roughly seventy bytes, and no byte figure should
// ever be cited for this clause. Carrying them would re-open this same question
// in six months.
export type AbsenceCardPayload = {
  stats: { total: number };
  recentBills: { bill_type: string; bill_number: number }[];
  committees: { name: string }[];
};

// HO 714 — WHAT THE BAND RETURNS, AND WHY IT IS NOT A BARE ARRAY.
// Until here the function returned `AbsentMember[]` and the guard below returned
// `[]` on a throw — which is byte-identical to the GOOD-NEWS state, the one this
// surface exists to be able to report. Two different facts ("nobody is absent"
// and "we could not find out") reached `/` as the same value and rendered as the
// same nothing, so no gate, no log line and no reader could tell them apart. The
// incident that raised it (HO 713) was false; the property was not — the tree
// said so in its own words, in the guard comment below.
//
// `window` carries the Phase-A window's oldest roll-call date per chamber, which
// is what makes the good-news line a CLAIM rather than a reassurance: "no member
// has missed the last 8 roll calls" is only meaningful beside the dates those
// eight rolls span. It is not a new read — the per-chamber roll query below
// already fetches these dates and was throwing them away.
//
// THE TWO NULLS MEAN DIFFERENT THINGS AND MUST NOT BE COLLAPSED:
//   - `window === null`       — the read FAILED (the guard's return). The band
//                               renders the failed line.
//   - `window.house === null` — that chamber has no roll calls in the table at
//     (or `.senate`)            all, which is a real state at a Congress
//                               rollover. The band renders the good-news line
//                               minus that chamber's "through" clause.
export type AbsenceWatch = {
  members: AbsentMember[];
  window: { house: string | null; senate: string | null } | null;
};

export type AbsentMember = {
  bioguideId: string;
  name: string;
  // HO 847: the stored members.depiction_url, the card's photo. Null where none
  // is stored, and the card draws initials.
  depictionUrl: string | null;
  party: string | null; // normalized 'R' | 'D' | 'I'
  state: string;
  chamber: string; // 'house' | 'senate'
  streak: number; // consecutive missed roll calls, newest -> oldest
  // HO 645 — the tier, bucketed off the streak Phase B already computes:
  // >= ABSENCE_STREAK_MIN is "mia" (gone), [ABSENCE_WARN_MIN, MIN) is "warn"
  // (going). They are ONE population under two headings, not two queries — and
  // the consumer must keep them visibly distinct, because a band that renders
  // five names under one alarm heading claims five people are missing when two
  // are.
  tier: "mia" | "warn";
  atBound: boolean; // the walk hit ABSENCE_WALK_BOUND without observing a cast vote
  // 'YYYY-MM-DD'. The date of the last roll call this member CAST a vote on;
  // when atBound, the oldest roll in the bound window (the consumer says "since
  // before" in that branch). Sliced from votes.vote_date rather than parsed —
  // the House stores a -04:00 offset and the Senate a Z, so a Date round-trip
  // would shift a late-evening House vote onto the next calendar day. The
  // recorded local date is the honest one and needs no timezone handling.
  lastCastDate: string;
  missedPct: number; // cumulative 119th rate, 0-100 (the evidence clause)
  // HO 656 — the two COUNTS behind missedPct, carried so the card can show the
  // denominator. NOT a new read: the population pass below already SELECTs
  // `p.total` and `p.not_voting` and was throwing both away after dividing.
  // Counts rather than a formatted string because the consumer picks the units
  // (the card prints `missed/total`); a pre-divided figure is what forced the
  // percentage-alone render in the first place.
  missedVotes: number; // = member_participation.not_voting
  totalVotes: number; // = member_participation.total (>= PARTICIPATION_FLOOR)
  // HO 712: the Congress those two counts cover, straight off the row that
  // produced them. The card's MISSED label reads this, not the clock — the two
  // disagree for a window at every rollover, and the clock is the wrong one.
  // NULL on a pre-migration row set; the card then omits the ordinal.
  congress: number | null;
  // ── HO 630: the expand-in-place card, prefetched ───────────────────────────
  // The band expands the member's card inline instead of navigating (the HO 627
  // ruling: the drill moves one level in, not away). /members' own expand is URL
  // state and server-renders the selected member — borrowing that here would BE
  // navigation, the exact defect — so the band prefetches instead and the client
  // wrapper only toggles.
  //
  // `card === null` is the DEGRADED case and it is a real render state, not an
  // error: the row still shows from the base query and simply carries no expand
  // affordance (see the band's card read below, HO 836). "Card data missing" must
  // never collapse into "nobody is absent" — that is the HO 622 silent-wrong
  // answer one level up, and on this surface empty is the good-news state.
  card: AbsenceCardPayload | null;
  // Identity scalars SponsorExpandedPanel needs that the participation join does
  // not carry. Nullable throughout: only 47 members are scored.
  palestineGrade: string | null;
  palestineRank: number | null;
  palestineScore: string | null;
};

// HO 836 — the band's cards, read for the whole band at once: three SELECTs over
// every band member, run together. They replace getMemberCardExpansion per
// member, which was five cached readers a member (60 statements for 12 members on
// a cold `/`, two of the five read and dropped: HO 835's probe,
// docs/probes/835-cold-home-plan.md, C2). Not cached on its own, since it runs
// inside absenceWatchCached, whose entry holds the result. Each read keeps the
// predicates, forced index and order of the reader it stands in for:
//   - stats.total: getSponsorStats' COUNT, every non-ceremonial bill, no summary
//     gate. A member with no bills has no row and reads 0, as getSponsorStats'
//     `Number(r?.total ?? 0)` did;
//   - the first ABSENCE_BACK_BILLS_CAP bills: getSponsorRecentBills' rows and
//     order (summary'd, non-ceremonial, latest action first, a tie broken on the
//     forced index's columns then rowid, the tiebreak both gained at HO 836),
//     numbered per sponsor;
//   - committee names: getMemberCommittees' current committees, in its roster
//     order, unsliced.
// The cards come back in the projection's shape and key order (HO 647, below).
async function readAbsenceCards(bios: string[]): Promise<Map<string, AbsenceCardPayload>> {
  const db = getDb();
  const marks = bios.map(() => "?").join(",");
  const ceremonialClause = " AND (is_ceremonial = 0 OR is_ceremonial IS NULL)";
  const [statsRs, billsRs, cmteRs] = await Promise.all([
    db.execute({
      sql: `SELECT sponsor_bioguide_id AS bio, COUNT(*) AS total
              FROM bills INDEXED BY idx_bills_sponsor_agg
             WHERE sponsor_bioguide_id IN (${marks})${ceremonialClause}
             GROUP BY sponsor_bioguide_id`,
      args: bios,
    }),
    db.execute({
      sql: `SELECT bio, bill_type, bill_number, rn FROM (
              SELECT sponsor_bioguide_id AS bio, bill_type, bill_number,
                     ROW_NUMBER() OVER (PARTITION BY sponsor_bioguide_id
                                        ORDER BY latest_action_date DESC NULLS LAST, is_ceremonial ASC, stage ASC, congress ASC, rowid ASC) AS rn
                FROM bills INDEXED BY idx_bills_sponsor_agg
               WHERE sponsor_bioguide_id IN (${marks})
                 AND summary IS NOT NULL${ceremonialClause}
            ) WHERE rn <= ? ORDER BY bio, rn`,
      args: [...bios, ABSENCE_BACK_BILLS_CAP],
    }),
    db.execute({
      sql: `SELECT cm.bioguide_id AS bio, c.name AS name
              FROM committee_members cm
              JOIN committees c ON c.system_code = cm.committee_system_code
              LEFT JOIN committees p ON p.system_code = c.parent_system_code
             WHERE cm.bioguide_id IN (${marks}) AND c.is_current = 1
             ORDER BY cm.bioguide_id,
               c.parent_system_code IS NOT NULL ASC,
               CASE c.committee_type
                 WHEN 'Standing' THEN 1
                 WHEN 'Select' THEN 2
                 WHEN 'Joint' THEN 3
                 WHEN 'Task Force' THEN 4
                 ELSE 5
               END,
               COALESCE(p.name, '') ASC,
               c.name ASC`,
      args: bios,
    }),
  ]);
  const cards = new Map<string, AbsenceCardPayload>();
  for (const bio of bios) cards.set(bio, { stats: { total: 0 }, recentBills: [], committees: [] });
  for (const r of statsRs.rows) {
    const c = cards.get(String(r.bio ?? ""));
    if (c) c.stats.total = Number(r.total ?? 0);
  }
  for (const r of billsRs.rows) {
    const c = cards.get(String(r.bio ?? ""));
    if (c) c.recentBills.push({ bill_type: r.bill_type as string, bill_number: r.bill_number as number });
  }
  for (const r of cmteRs.rows) {
    const c = cards.get(String(r.bio ?? ""));
    if (c) c.committees.push({ name: r.name as string });
  }
  return cards;
}

async function queryAbsenceWatch(): Promise<AbsenceWatch> {
  const db = getDb();

  // The strip's population, with the delegate carve applied in SQL (this surface
  // has no reason to carry delegates through — unlike the dot-plot, which needs
  // the flag to disclose a count it renders alongside).
  const popRes = await db.execute({
    sql: `SELECT p.bioguide_id AS bioguideId, m.name AS name, m.party AS party,
                 m.state AS state, m.chamber AS chamber,
                 m.depiction_url AS depictionUrl,
                 p.total AS total, p.not_voting AS nv, p.congress AS congress
            FROM member_participation p
            JOIN members m ON m.bioguide_id = p.bioguide_id
           WHERE m.is_current = 1
             AND p.total >= ?
             AND NOT (m.chamber = 'house'
                      AND m.state IN ('DC','AS','GU','MP','PR','VI'))`,
    args: [PARTICIPATION_FLOOR],
  });

  type Pop = { name: string; depictionUrl: string | null; party: string | null; state: string; chamber: string; missedPct: number; missedVotes: number; totalVotes: number; congress: number | null };
  const pop = new Map<string, Pop>();
  for (const r of popRes.rows) {
    const total = Number(r.total ?? 0);
    if (total <= 0) continue;
    pop.set(String(r.bioguideId ?? ""), {
      name: String(r.name ?? ""),
      depictionUrl: (r.depictionUrl as string | null) ?? null,
      party: (r.party as string | null) ?? null,
      state: String(r.state ?? ""),
      chamber: String(r.chamber ?? ""),
      missedPct: (Number(r.nv ?? 0) / total) * 100,
      missedVotes: Number(r.nv ?? 0),
      totalVotes: total,
      // HO 712: the Congress this member's rate covers, carried per row so the
      // card's label derives from the number it prints rather than the clock.
      congress: r.congress == null ? null : Number(r.congress),
    });
  }

  const out: AbsentMember[] = [];
  // HO 714 — the Phase-A window's oldest roll-call date per chamber, filled from
  // the roll query below. HO 836: each chamber's work returns its date beside its
  // members, and both are filled in after the two chambers' reads.
  // Named `windowOldest` rather than `window` so it cannot shadow the DOM global
  // in a module that is imported by both server and client trees.
  const windowOldest: { house: string | null; senate: string | null } = {
    house: null,
    senate: null,
  };

  // HO 836 — the two chambers run together (C8 in HO 835's probe,
  // docs/probes/835-cold-home-plan.md). Each chamber's three reads stay in
  // sequence, since each takes the one before's result. Each chamber collects
  // its own members and window date. They're appended below in
  // ABSENCE_CHAMBERS order, never pushed from inside the concurrent work, so
  // `out` and `windowOldest` come out as the serial loop left them.
  const chamberResults = await Promise.all(ABSENCE_CHAMBERS.map(async (chamber) => {
    const found: AbsentMember[] = [];
    // One roll-call read per chamber serves both phases: Phase A takes the first
    // ABSENCE_WINDOW, Phase B the whole bound. Rides idx_votes_chamber_date.
    // `id DESC` is a deterministic tiebreak only — same-timestamp rolls have no
    // real order, and without it the walk could differ run to run.
    const rollsRes = await db.execute({
      sql: `SELECT id, vote_date FROM votes
             WHERE chamber = ?
             ORDER BY vote_date DESC, id DESC
             LIMIT ?`,
      args: [chamber, ABSENCE_WALK_BOUND],
    });
    const rollIds = rollsRes.rows.map((r) => String(r.id ?? ""));
    const rollDates = rollsRes.rows.map((r) => String(r.vote_date ?? "").slice(0, 10));
    // HO 714 — the oldest roll in the PHASE-A SLICE, not in the query's result:
    // the LIMIT above binds ABSENCE_WALK_BOUND (120, Phase B's ceiling) and
    // Phase A takes the first ABSENCE_WINDOW of it a few lines down. Indexed off
    // whichever is smaller so a chamber holding fewer than W rolls reports the
    // oldest it actually has, and a chamber holding none reports null — both
    // real states at a Congress rollover, and neither is a failed read. Set
    // BEFORE the zero guard below so every return carries it.
    const oldest =
      rollDates[Math.min(ABSENCE_WINDOW, rollDates.length) - 1] ?? null;
    if (rollIds.length === 0) return { oldest, found };

    // ── Phase A — candidates ────────────────────────────────────────────────
    const windowIds = rollIds.slice(0, ABSENCE_WINDOW);
    const windowPh = windowIds.map(() => "?").join(",");
    const candRes = await db.execute({
      sql: `SELECT bioguide_id AS bio,
                   COUNT(*) AS n,
                   SUM(CASE WHEN position = 'not_voting' THEN 1 ELSE 0 END) AS nv
              FROM member_votes
             WHERE vote_id IN (${windowPh})
             GROUP BY bioguide_id
            HAVING nv = n AND nv > 0`,
      args: windowIds,
    });
    const candidates = candRes.rows
      .map((r) => String(r.bio ?? ""))
      .filter((bio) => pop.get(bio)?.chamber === chamber);
    if (candidates.length === 0) return { oldest, found };

    // ── Phase B — the bounded walk, ONE query for every candidate ───────────
    const candPh = candidates.map(() => "?").join(",");
    const boundPh = rollIds.map(() => "?").join(",");
    const walkRes = await db.execute({
      sql: `SELECT bioguide_id AS bio, vote_id AS voteId, position AS position
              FROM member_votes
             WHERE bioguide_id IN (${candPh})
               AND vote_id IN (${boundPh})`,
      args: [...candidates, ...rollIds],
    });
    const byMember = new Map<string, Map<string, string>>();
    for (const r of walkRes.rows) {
      const bio = String(r.bio ?? "");
      let m = byMember.get(bio);
      if (!m) {
        m = new Map();
        byMember.set(bio, m);
      }
      m.set(String(r.voteId ?? ""), String(r.position ?? ""));
    }

    for (const bio of candidates) {
      const positions = byMember.get(bio);
      const meta = pop.get(bio);
      if (!positions || !meta) continue;

      let streak = 0;
      let breakIndex = -1;
      for (let i = 0; i < rollIds.length; i++) {
        const pos = positions.get(rollIds[i]!);
        if (pos === undefined) continue; // NO DATA — neither extends nor breaks
        if (pos === "not_voting") {
          streak++;
          continue;
        }
        breakIndex = i; // an explicit cast vote — the streak ends here
        break;
      }
      if (streak < ABSENCE_WARN_MIN) continue;
      const tier = streak >= ABSENCE_STREAK_MIN ? "mia" : "warn";

      const atBound = breakIndex === -1;
      const lastCastDate = atBound
        ? (rollDates[rollDates.length - 1] ?? "")
        : (rollDates[breakIndex] ?? "");

      found.push({
        bioguideId: bio,
        name: meta.name,
        depictionUrl: meta.depictionUrl,
        party: meta.party,
        state: meta.state,
        chamber,
        streak,
        tier,
        atBound,
        lastCastDate,
        missedPct: meta.missedPct,
        missedVotes: meta.missedVotes,
        totalVotes: meta.totalVotes,
        congress: meta.congress,
        card: null, // filled below from the band's one card read
        palestineGrade: null,
        palestineRank: null,
        palestineScore: null,
      });
    }
    return { oldest, found };
  }));
  ABSENCE_CHAMBERS.forEach((chamber, i) => {
    const r = chamberResults[i]!;
    windowOldest[chamber] = r.oldest;
    out.push(...r.found);
  });

  // TIER FIRST, then longest absence, then name as the deterministic tiebreak.
  // Tier leads rather than streak because the two tiers are different claims: a
  // pure streak sort would interleave an amber 29 above a red 30 and the rack
  // would read as one graded list instead of two populations. Within a tier the
  // ordering is unchanged (streak desc, name).
  const TIER_RANK = { mia: 0, warn: 1 } as const;
  out.sort(
    (a, b) =>
      TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
      b.streak - a.streak ||
      a.name.localeCompare(b.name),
  );

  // ── HO 630 — card prefetch, AFTER the sort ─────────────────────────────────
  // Bounded by band membership, which the streak floor holds to a handful: 30 at
  // HO 630 (2 members), ABSENCE_WARN_MIN (8) since HO 645's at-risk tier (12 at
  // HO 836, 1 of them at >= 30). Until HO 836 each member was assembled
  // independently from five cached readers, and a failure degraded ONLY that
  // member to identity-only. HO 836: the band's cards are one read
  // (readAbsenceCards, above), so its failure degrades EVERY member to
  // identity-only at once. Each row still renders and the band still names
  // everyone it found, the render each member's own failure gave before. The
  // try/catch sits around that one read, and hoisting it any further would let it
  // cost the band itself.
  //
  // `includeCeremonial: false` is the app-wide default and the dashboard's framing
  // — this surface has no ceremonial toggle to honor.
  //
  // Everything added here is plain objects/arrays/scalars, which is load-bearing:
  // the return crosses an unstable_cache boundary and a Map or Set would round-trip
  // to `{}` on a cache HIT only (HO 533).
  if (out.length > 0) {
    const scoreRes = await db.execute({
      sql: `SELECT bioguide_id AS bio, grade, rank, total_score AS score
              FROM palestine_scorecard
             WHERE bioguide_id IN (${out.map(() => "?").join(",")})`,
      args: out.map((m) => m.bioguideId),
    });
    const scores = new Map<string, { grade: string | null; rank: number | null; score: string | null }>();
    for (const r of scoreRes.rows) {
      scores.set(String(r.bio ?? ""), {
        grade: (r.grade as string | null) ?? null,
        rank:
          r.rank === null || r.rank === undefined ? null : Number(r.rank),
        score: r.score === null || r.score === undefined ? null : String(r.score),
      });
    }

    let cards: Map<string, AbsenceCardPayload> | null = null;
    try {
      cards = await readAbsenceCards(out.map((m) => m.bioguideId));
    } catch (err) {
      console.error(`[absence-watch] card read failed for the band's ${out.length} members:`, err);
    }
    for (const m of out) {
      const s = scores.get(m.bioguideId);
      if (s) {
        m.palestineGrade = s.grade;
        m.palestineRank = s.rank;
        m.palestineScore = s.score;
      }
      // HO 647 — PROJECT AT THE CONSUMER, not in the shared helper. The band
      // caches exactly the six values AbsenceCardBack prints and nothing else.
      //
      // It used to spread the whole MemberCardExpansion and slice one key.
      // Measured on the cached blob (HO 645 probe M4, 2026-08-11): 29,520 B
      // for two members, of which `recentBills` was 23,098 B / 78.2% — ten
      // FeedBills carrying title and summary, serialized so that three bill
      // numbers could be joined with a "·" — while `topics` and `affiliations`
      // were cached for no consumer at all. A spread carries whatever the
      // shared helper happens to return; naming the fields is what stops the
      // next field added to MemberCardExpansion from silently landing here.
      //
      // COMMITTEES ARE PROJECTED BUT NOT SLICED, and the asymmetry against
      // recentBills is deliberate: the back's "+N" closer counts off
      // `cmtes.length - CMTE_CAP`, i.e. the FULL array, so slicing here would
      // make that closer silently under-report. recentBills is safe to slice
      // only because its closer counts off stats.total instead (HO 631 moved
      // it there) — and Math.min(CAP, bills.length) is unchanged for a member
      // with fewer than CAP sponsored bills.
      //
      // HO 836: readAbsenceCards reads exactly these six values, in this shape.
      // The bills cap is its window's `rn <= ABSENCE_BACK_BILLS_CAP`, and the
      // committees come unsliced.
      m.card = cards?.get(m.bioguideId) ?? null; // null: identity-only; the row survives, the band survives
    }
  }

  return { members: out, window: windowOldest };
}

const absenceWatchCached = unstable_cache(queryAbsenceWatch, ["getAbsenceWatch"], {
  revalidate: 3600,
  tags: ["votes", "palestine", "members"],
});

// The degradation guard sits OUTSIDE the cache boundary, deliberately (HO 598):
// a try/catch returning the empty value from INSIDE unstable_cache would persist
// it for the full hour, where outside the boundary a throw is simply not cached
// and the next request retries.
//
// HO 714 — AND THE EMPTY VALUE IT RETURNS IS NO LONGER THE GOOD-NEWS VALUE.
// This comment used to end by explaining that `[]` on this surface IS the
// good-news state, "which renders nothing at all (C4)", and that caching a
// failure as "nobody is absent" would be a silent wrong answer with no tell.
// Every word of that was true, and it described the UNCACHED path just as
// accurately as the cached one: moving the catch outside the boundary stopped
// the wrong answer from lasting an hour, not from being given. `window: null` is
// the tell — it is unreachable from a successful read, since `queryAbsenceWatch`
// always returns an object literal, so the band can render a third thing here
// and a gate can assert it never reaches production.
export async function getAbsenceWatch(): Promise<AbsenceWatch> {
  try {
    return await absenceWatchCached();
  } catch (err) {
    console.error("[absence-watch] read failed:", err);
    return { members: [], window: null };
  }
}

// HO 428: the polarization-over-time chart (ideology surface 3 of 3). Every
// `polarization_history` row (both chambers, ~190) — the client island filters to
// the toggled chamber and draws the historical D/R median lines, so no refetch on
// toggle. `year` is derived from `congress` (1789 + 2*(congress-1)). Caucus-based
// (party_code 100/200) per HO 427; the page pairs this history with the live
// `getPolarizationBand` (registration) for the current-Congress dot — the two agree
// to three decimals at the 119th (Kiley the only differing member). Small-table
// read (~190 rows), PK-covered, no index. Same daily-TTL + `member-ideology` tag as
// the band/strip (nothing flushes it on a cron either way).
export type PolarizationHistoryRow = {
  congress: number;
  chamber: string; // 'house' | 'senate'
  year: number;
  demMedian: number | null;
  repMedian: number | null;
};

export const getPolarizationHistory = unstable_cache(
  async (): Promise<PolarizationHistoryRow[]> => {
    const db = getDb();
    const res = await db.execute(
      `SELECT congress, chamber, dem_median AS demMedian, rep_median AS repMedian
         FROM polarization_history
        ORDER BY congress ASC`,
    );
    return res.rows.map((r) => ({
      congress: r.congress as number,
      chamber: r.chamber as string,
      year: 1789 + 2 * ((r.congress as number) - 1),
      demMedian: (r.demMedian as number | null) ?? null,
      repMedian: (r.repMedian as number | null) ?? null,
    }));
  },
  ["getPolarizationHistory"],
  { revalidate: 86400, tags: ["member-ideology"] },
);

// ---- Breaking news (handoff 69) -----------------------------------------

export type NewsMention = {
  id: number;
  billId: string;
  billTitle: string;
  billSponsorName: string | null;
  billSponsorParty: string | null;
  source: string;
  title: string;
  url: string;
  publishedAt: string;
  // Companion bill IDs matched to the same article (HO 118). Populated by
  // getBreakingNewsForHome where rows are deduped by article so a single
  // headline matched to multiple bills shows once with a [+N] pill. Empty
  // for getNewsForBill / searchNews, which keep the one-row-per-mention shape.
  otherBills: string[];
  // HO 241: true when the row meets the "breaking" predicate (confidence
  // >= NEWS_FEED_MIN_CONFIDENCE AND within BREAKING_WINDOW_HOURS). Only
  // getNewsFeed populates it; other NewsMention producers leave it
  // undefined, so the NEWS SIGNAL rail+pill render only on the NEWS feed.
  isBreaking?: boolean;
};

// HO 335: getBreakingNews deleted as dead code — no callers (the live home block
// is getBreakingNewsForHome; the /news route is getNewsFeed). Same call HO 331
// made on the dead `OR sponsor_name` branch: remove, don't optimize.

// HO 130 /news?bill=<id> filter. Returns all mentions for a single bill,
// ignoring the trailing-hours window since the user has explicitly opted
// into a specific bill via the media-attention chip on a feed row. Same
// ceremonial gate as getBreakingNews so we don't surface mentions for a
// bill that's hidden everywhere else.
export const getNewsForBill = unstable_cache(
  async (billId: string, limit = 50): Promise<NewsMention[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT m.id, m.bill_id, m.source, m.article_title, m.article_url,
              m.published_at,
              b.title AS bill_title,
              b.sponsor_name AS bill_sponsor_name,
              b.sponsor_party AS bill_sponsor_party
            FROM news_mentions m
            INNER JOIN bills b ON b.id = m.bill_id
            WHERE m.bill_id = ?
              AND (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)
            ORDER BY m.published_at DESC, m.id DESC
            LIMIT ?`,
      args: [billId, limit],
    });
    return rs.rows.map((r) => ({
      id: Number(r.id),
      billId: r.bill_id as string,
      billTitle: r.bill_title as string,
      billSponsorName: (r.bill_sponsor_name as string | null) ?? null,
      billSponsorParty: (r.bill_sponsor_party as string | null) ?? null,
      source: r.source as string,
      title: r.article_title as string,
      url: r.article_url as string,
      publishedAt: r.published_at as string,
      otherBills: [],
    }));
  },
  ["getNewsForBill"],
  { revalidate: 600, tags: ["news-breaking"] },
);

// Backs the home-page BreakingNewsBlock (handoff 114, flipped HO 118).
// Distinct from getBreakingNews on four axes:
//   - wider window (72h default — 24h is structurally too sparse on this
//     corpus, see HO 114 Phase 1 diagnostic)
//   - a confidence floor (the home block is the premium surface, so only
//     high-confidence LLM matches earn a slot; 0.7 also drops NULL-confidence
//     rows via SQL three-valued logic, and matches the weekly report's bar)
//   - dedup by article, not by bill_id: one article matched to N bills
//     surfaces once with the highest-confidence bill as primary and the
//     others returned in `otherBills` for a [+N] pill (HO 118). Tie-break
//     is alphabetical bill_id — arbitrary but stable; companion-resolution
//     articles like the Wicker/Iran example land on the alphabetically
//     first id (HCONRES 95 over HJRES 176 over SJRES 184)
//   - INNER JOIN on bills lets the row render bill id + title + sponsor
//     without a second query, with ceremonial bills excluded
//
// Shares the `news-breaking` cache tag with getBreakingNews so the existing
// revalidateTag("news-breaking") in /api/cron/news flushes both.
//
// article_key prefers article_url and falls back to a (title|source|
// published_at) composite for the rare row where url is NULL; HO 118
// pre-flight showed url at 100% on the live 72h window, so the fallback
// is defensive rather than load-bearing.
export const getBreakingNewsForHome = unstable_cache(
  async ({
    limit = 3,
    hours = 72,
    minConfidence = 0.7,
    filters,
  }: {
    limit?: number;
    hours?: number;
    minConfidence?: number;
    /** Dashboard click-to-filter state. Stage matches `bills.stage = ?`;
     * topic narrows via `json_each` EXISTS. Each filter combination gets
     * its own cache slot (args are part of unstable_cache's key). */
    filters?: DashboardFilters;
  } = {}): Promise<NewsMention[]> => {
    const db = getDb();
    const stage = filters?.stage;
    const topic = filters?.topic;
    const stageClause = stage ? " AND b.stage = ?" : "";
    const topicClause = topic
      ? " AND EXISTS (SELECT 1 FROM json_each(b.topics) WHERE value = ?)"
      : "";
    const filterArgs: (string | number)[] = [];
    if (stage) filterArgs.push(stage);
    if (topic) filterArgs.push(topic);
    const rs = await db.execute({
      sql: `WITH ranked AS (
              SELECT
                m.id,
                m.bill_id,
                m.source,
                m.published_at,
                m.article_url,
                m.article_title,
                m.match_confidence,
                b.title         AS bill_title,
                b.sponsor_name  AS bill_sponsor_name,
                b.sponsor_party AS bill_sponsor_party,
                COALESCE(
                  m.article_url,
                  m.article_title || '|' || m.source || '|' || m.published_at
                ) AS article_key,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(
                    m.article_url,
                    m.article_title || '|' || m.source || '|' || m.published_at
                  )
                  ORDER BY m.match_confidence DESC, m.bill_id ASC
                ) AS rn
              FROM news_mentions m INDEXED BY idx_news_mentions_published
              -- HO 241: forced — drive from the ~200-row news table (always constrained on published_at), not a ~16k bills scan (Turso blocks ANALYZE).
              INNER JOIN bills b ON b.id = m.bill_id
              WHERE m.published_at >= datetime('now', '-' || ? || ' hours')
                AND m.match_confidence >= ?
                AND (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)${stageClause}${topicClause}
            ),
            others AS (
              SELECT
                article_key,
                json_group_array(bill_id) AS other_bill_ids
              FROM ranked
              WHERE rn > 1
              GROUP BY article_key
            )
            SELECT
              pm.id,
              pm.bill_id,
              pm.bill_title,
              pm.bill_sponsor_name,
              pm.bill_sponsor_party,
              pm.source,
              pm.article_title,
              pm.article_url,
              pm.published_at,
              COALESCE(o.other_bill_ids, '[]') AS other_bill_ids
            FROM ranked pm
            LEFT JOIN others o ON o.article_key = pm.article_key
            WHERE pm.rn = 1
            ORDER BY pm.published_at DESC, pm.id DESC
            LIMIT ?`,
      args: [hours, minConfidence, ...filterArgs, limit],
    });
    return rs.rows.map((r) => {
      const otherBillsRaw = r.other_bill_ids as string;
      let otherBills: string[] = [];
      try {
        const parsed = JSON.parse(otherBillsRaw);
        if (Array.isArray(parsed)) {
          otherBills = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        otherBills = [];
      }
      return {
        id: Number(r.id),
        billId: r.bill_id as string,
        billTitle: r.bill_title as string,
        billSponsorName: (r.bill_sponsor_name as string | null) ?? null,
        billSponsorParty: (r.bill_sponsor_party as string | null) ?? null,
        source: r.source as string,
        title: r.article_title as string,
        url: r.article_url as string,
        publishedAt: r.published_at as string,
        otherBills,
      };
    });
  },
  ["getBreakingNewsForHome"],
  { revalidate: 600, tags: ["news-breaking"] },
);

// HO 133: deduped count of breaking-news articles inside the home-block
// window + confidence floor. Drives the `[ + N MORE → ]` expander chrome
// under the BREAKING tab (N = total - cap). Mirrors getBreakingNewsForHome's
// dedup-by-article-key so the count matches the same article universe the
// rows visualize.
export const getBreakingNewsForHomeCount = unstable_cache(
  async ({
    hours = 72,
    minConfidence = 0.7,
    filters,
  }: {
    hours?: number;
    minConfidence?: number;
    /** Dashboard click-to-filter state. Must match getBreakingNewsForHome's
     * filter shape exactly so the count and the rows refer to the same
     * article universe. */
    filters?: DashboardFilters;
  } = {}): Promise<number> => {
    const db = getDb();
    const stage = filters?.stage;
    const topic = filters?.topic;
    const stageClause = stage ? " AND b.stage = ?" : "";
    const topicClause = topic
      ? " AND EXISTS (SELECT 1 FROM json_each(b.topics) WHERE value = ?)"
      : "";
    const filterArgs: (string | number)[] = [];
    if (stage) filterArgs.push(stage);
    if (topic) filterArgs.push(topic);
    const rs = await db.execute({
      sql: `SELECT COUNT(DISTINCT COALESCE(
              m.article_url,
              m.article_title || '|' || m.source || '|' || m.published_at
            )) AS n
            FROM news_mentions m INDEXED BY idx_news_mentions_published
            -- HO 241: forced — drive from the ~200-row news table (always constrained on published_at), not a ~16k bills scan (Turso blocks ANALYZE).
            INNER JOIN bills b ON b.id = m.bill_id
            WHERE m.published_at >= datetime('now', '-' || ? || ' hours')
              AND m.match_confidence >= ?
              AND (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)${stageClause}${topicClause}`,
      args: [hours, minConfidence, ...filterArgs],
    });
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["getBreakingNewsForHomeCount"],
  { revalidate: 600, tags: ["news-breaking"] },
);

// ---- HO 151 NEWS-mode feed -------------------------------------------- //
// The /bills?mode=news view's data layer. Modeled on getBreakingNewsForHome
// (same dedup-by-article-key + confidence floor + ceremonial gate), with
// SOURCE / WINDOW / per-bill filters plus pagination so the same article
// universe the dashboard BREAKING block shows can be browsed in full.

export const NEWS_WINDOW_HOURS = [24, 72, 168, 720] as const;
export type NewsWindowHours = (typeof NEWS_WINDOW_HOURS)[number];
const NEWS_WINDOW_HOURS_SET = new Set<number>(NEWS_WINDOW_HOURS);
export const NEWS_DEFAULT_WINDOW: NewsWindowHours = 72;
export const NEWS_FEED_PAGE_SIZE = 50;
const NEWS_FEED_MIN_CONFIDENCE = 0.7;

// HO 515 — the dedup identity for one news article across the several bills a
// single article can match (HO 133). ONE constant so getNewsFeed's
// distinct-article count/dedup and getNewsTopicRailCounts's rail count CAN'T
// drift: a rail that counted raw mentions would print e.g. HLTH 41, you'd click
// it, and the feed (which counts distinct articles) would say 28 — the HO 442
// masthead-incoherence class, made impossible here by construction. Uses the
// `m.` alias, so every consumer must alias news_mentions as `m`.
const NEWS_ARTICLE_KEY_SQL =
  "COALESCE(m.article_url, m.article_title || '|' || m.source || '|' || m.published_at)";

// HO 241 — the NEWS SIGNAL (ALL · BREAKING) filter. "Breaking" is a FIXED
// 72h ceiling, deliberately equal to NEWS_DEFAULT_WINDOW so the word means
// the same thing here as in the dashboard BREAKING block (BreakingNewsBlock,
// getBreakingNews*). It is NOT the spec's 48h and NOT driven by the WINDOW
// chip — the WINDOW chip still ANDs in, so the effective breaking window is
// min(WINDOW, 72h) with confidence >= NEWS_FEED_MIN_CONFIDENCE always.
const BREAKING_WINDOW_HOURS = NEWS_DEFAULT_WINDOW;
// One predicate, reused three ways: the per-row is_breaking flag (so ALL
// view marks qualifying rows), the signal=breaking filter, and the BREAKING
// chip count. Both operands are trusted numeric module constants, so string
// interpolation here is injection-safe and literally reuses the constants
// (no fresh 0.7 / 72 literals, no extra bound params to order).
const BREAKING_PREDICATE_SQL = `m.match_confidence >= ${NEWS_FEED_MIN_CONFIDENCE} AND m.published_at >= datetime('now', '-${BREAKING_WINDOW_HOURS} hours')`;

export type NewsSignal = "breaking";

export function sanitizeNewsSignal(
  raw: string | null | undefined,
): NewsSignal | undefined {
  return raw === "breaking" ? "breaking" : undefined;
}

const NEWS_SOURCE_SLUGS: ReadonlySet<string> = new Set([
  "politico",
  "the_hill",
  "roll_call",
]);

export function sanitizeNewsSource(
  raw: string | null | undefined,
): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return NEWS_SOURCE_SLUGS.has(lower) ? lower : undefined;
}

export function sanitizeWindowHours(
  raw: string | null | undefined,
): NewsWindowHours | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n)) return undefined;
  return NEWS_WINDOW_HOURS_SET.has(n) ? (n as NewsWindowHours) : undefined;
}

export type NewsFeedFilters = {
  source?: string;
  topic?: string;
  windowHours?: NewsWindowHours;
  billId?: string;
  signal?: NewsSignal;
};

function buildNewsFeedWhere(filters: NewsFeedFilters): {
  whereExtra: string;
  args: (string | number)[];
} {
  const parts: string[] = [];
  const args: (string | number)[] = [];
  if (filters.source) {
    parts.push("AND m.source = ?");
    args.push(filters.source);
  }
  if (filters.topic) {
    parts.push(
      "AND EXISTS (SELECT 1 FROM json_each(b.topics) WHERE value = ?)",
    );
    args.push(filters.topic);
  }
  if (filters.billId) {
    // Bill-scoped NEWS view bypasses the global confidence floor and the
    // window so a per-bill chip click still shows every mention the bill
    // ever got — same intent as HO 130's /news?bill=<id> shortcut.
    parts.push("AND m.bill_id = ?");
    args.push(filters.billId);
  }
  return { whereExtra: parts.join(" "), args };
}

export type NewsFeedPage = {
  mentions: NewsMention[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  // HO 241 — size of the breaking set within the current SOURCE/WINDOW/TOPIC
  // scope (independent of whether signal=breaking is active), for the
  // BREAKING chip count.
  breakingCount: number;
};

export const getNewsFeed = unstable_cache(
  async (
    filters: NewsFeedFilters,
    {
      page = 1,
      pageSize = NEWS_FEED_PAGE_SIZE,
    }: { page?: number; pageSize?: number } = {},
  ): Promise<NewsFeedPage> => {
    const db = getDb();
    const windowHours = filters.windowHours ?? NEWS_DEFAULT_WINDOW;
    const isBillScoped = !!filters.billId;
    const { whereExtra, args: filterArgs } = buildNewsFeedWhere(filters);

    // HO 241 — when signal=breaking, AND the fixed-72h breaking predicate
    // onto the feed. It stacks with WINDOW (→ min(WINDOW, 72h)) and with
    // SOURCE/TOPIC/bill. No bound params: BREAKING_PREDICATE_SQL inlines the
    // trusted numeric constants.
    const signalClause =
      filters.signal === "breaking" ? ` AND ${BREAKING_PREDICATE_SQL}` : "";

    // When the view is scoped to a single bill, drop the window + confidence
    // gates so a bill's full mention history is reachable (same as HO 130
    // /news?bill=). The base where clause keeps the ceremonial gate either
    // way — ceremonial bills are hidden everywhere else, no reason to
    // surface their news in NEWS mode.
    const baseWhere = isBillScoped
      ? "(b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)"
      : `m.published_at >= datetime('now', '-' || ? || ' hours')
         AND m.match_confidence >= ?
         AND (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)`;
    const baseArgs: (string | number)[] = isBillScoped
      ? []
      : [windowHours, NEWS_FEED_MIN_CONFIDENCE];

    // HO 335: drive from the news_mentions side (726 rows, HO 514 re-measure;
    // was 227 at HO 335), not the 16k bills side.
    // The windowed (non-bill-scoped) form filters on m.published_at, so force
    // idx_news_mentions_published — the same hint getBreakingNewsForHome carries;
    // without it the stateless planner drives from bills via idx_bills_is_ceremonial
    // (MULTI-INDEX OR over ~every non-ceremonial row, the HO 332 cold-abort class).
    // The bill-scoped form has m.bill_id = ? (selective) and keeps the natural
    // idx_news_mentions_bill point lookup, so it takes NO hint.
    const mHint = isBillScoped ? "" : " INDEXED BY idx_news_mentions_published";

    // Count uses the same dedup-by-article-key shape so the page-count
    // matches the visible rows when an article gets matched to several
    // bills (HO 133's distinct-article counting convention).
    const distinctArticleExpr = `COUNT(DISTINCT ${NEWS_ARTICLE_KEY_SQL})`;
    const countSql = `SELECT ${distinctArticleExpr} AS n
      FROM news_mentions m${mHint}
      INNER JOIN bills b ON b.id = m.bill_id
      WHERE ${baseWhere} ${whereExtra}${signalClause}`;
    // BREAKING chip count: same SOURCE/WINDOW/TOPIC/bill scope, but the
    // breaking predicate is ALWAYS applied (and signalClause is NOT) so the
    // count is stable whether or not BREAKING is the active signal.
    const breakingCountSql = `SELECT ${distinctArticleExpr} AS n
      FROM news_mentions m${mHint}
      INNER JOIN bills b ON b.id = m.bill_id
      WHERE ${baseWhere} ${whereExtra} AND ${BREAKING_PREDICATE_SQL}`;
    const [countRs, breakingCountRs] = await Promise.all([
      db.execute({ sql: countSql, args: [...baseArgs, ...filterArgs] }),
      db.execute({ sql: breakingCountSql, args: [...baseArgs, ...filterArgs] }),
    ]);
    const total = Number(countRs.rows[0]?.n ?? 0);
    const breakingCount = Number(breakingCountRs.rows[0]?.n ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const clampedPage = Math.min(Math.max(1, Math.trunc(page)), totalPages);
    const offset = (clampedPage - 1) * pageSize;

    const rowSql = `WITH ranked AS (
        SELECT
          m.id,
          m.bill_id,
          m.source,
          m.published_at,
          m.article_url,
          m.article_title,
          m.match_confidence,
          CASE WHEN ${BREAKING_PREDICATE_SQL} THEN 1 ELSE 0 END AS is_breaking,
          b.title         AS bill_title,
          b.sponsor_name  AS bill_sponsor_name,
          b.sponsor_party AS bill_sponsor_party,
          ${NEWS_ARTICLE_KEY_SQL} AS article_key,
          ROW_NUMBER() OVER (
            PARTITION BY ${NEWS_ARTICLE_KEY_SQL}
            ORDER BY m.match_confidence DESC, m.bill_id ASC
          ) AS rn
        FROM news_mentions m${mHint}
        INNER JOIN bills b ON b.id = m.bill_id
        WHERE ${baseWhere} ${whereExtra}${signalClause}
      ),
      others AS (
        SELECT
          article_key,
          json_group_array(bill_id) AS other_bill_ids
        FROM ranked
        WHERE rn > 1
        GROUP BY article_key
      )
      SELECT
        pm.id,
        pm.bill_id,
        pm.bill_title,
        pm.bill_sponsor_name,
        pm.bill_sponsor_party,
        pm.source,
        pm.article_title,
        pm.article_url,
        pm.published_at,
        pm.is_breaking,
        COALESCE(o.other_bill_ids, '[]') AS other_bill_ids
      FROM ranked pm
      LEFT JOIN others o ON o.article_key = pm.article_key
      WHERE pm.rn = 1
      ORDER BY pm.published_at DESC, pm.id DESC
      LIMIT ? OFFSET ?`;
    const rs = await db.execute({
      sql: rowSql,
      args: [...baseArgs, ...filterArgs, pageSize, offset],
    });

    const mentions: NewsMention[] = rs.rows.map((r) => {
      const otherBillsRaw = r.other_bill_ids as string;
      let otherBills: string[] = [];
      try {
        const parsed = JSON.parse(otherBillsRaw);
        if (Array.isArray(parsed)) {
          otherBills = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        otherBills = [];
      }
      return {
        id: Number(r.id),
        billId: r.bill_id as string,
        billTitle: r.bill_title as string,
        billSponsorName: (r.bill_sponsor_name as string | null) ?? null,
        billSponsorParty: (r.bill_sponsor_party as string | null) ?? null,
        source: r.source as string,
        title: r.article_title as string,
        url: r.article_url as string,
        publishedAt: r.published_at as string,
        otherBills,
        isBreaking: Number(r.is_breaking) === 1,
      };
    });

    return {
      mentions,
      total,
      page: clampedPage,
      pageSize,
      totalPages,
      breakingCount,
    };
  },
  ["getNewsFeed"],
  { revalidate: 600, tags: ["news-breaking"] },
);

export type NewsTopicRailCount = { topic: Topic; count: number };

// HO 515 — per-topic distinct-ARTICLE counts for the /news topic rail (Axis A),
// the 4th application of the .mc-* two-pane pattern (committees → LDA codes →
// bills-topics → news-topics). A NEW sibling of getNewsFeed, NOT an extension —
// same reasoning as getBillTopicRailCounts vs getTopicDistribution (HO 496).
//   - REBASES on the bounded dims only: source / windowHours / signal. Scalars,
//     not the filters object, so the cache key is EXACTLY this tuple — `topic`
//     and `billId` can never leak in (the HO 495 blowup).
//   - SELF-EXCLUDING: never applies the `topic` clause, or selecting a topic
//     collapses the rail to one row (HO 496's rule).
//   - HINT MANDATORY (HO 514): INDEXED BY idx_news_mentions_published, always —
//     unhinted the stateless planner drives the 16.8k bills side via
//     idx_bills_is_ceremonial (MULTI-INDEX OR, 2231ms cold bare); hinted 29–64ms
//     across every combo, and forcing it on the source path costs nothing.
//   - Counts DISTINCT ARTICLES via NEWS_ARTICLE_KEY_SQL so the rail count equals
//     the feed total exactly (HO 442 coherence — see the constant).
//   - Bill-scoped is out of scope: the page hides the rail in that mode.
const getNewsTopicRailCountsCached = unstable_cache(
  async (
    source: string,
    windowHours: number,
    signal: string,
  ): Promise<NewsTopicRailCount[]> => {
    const db = getDb();
    const sourceClause = source ? " AND m.source = ?" : "";
    const signalClause =
      signal === "breaking" ? ` AND ${BREAKING_PREDICATE_SQL}` : "";
    const rs = await db.execute({
      sql: `SELECT je.value AS topic,
                   COUNT(DISTINCT ${NEWS_ARTICLE_KEY_SQL}) AS count
              FROM news_mentions m INDEXED BY idx_news_mentions_published
              INNER JOIN bills b ON b.id = m.bill_id, json_each(b.topics) je
             WHERE m.published_at >= datetime('now','-' || ? || ' hours')
               AND m.match_confidence >= ?
               AND (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)${sourceClause}${signalClause}
               AND b.topics IS NOT NULL
             GROUP BY je.value
             ORDER BY count DESC`,
      args: source
        ? [windowHours, NEWS_FEED_MIN_CONFIDENCE, source]
        : [windowHours, NEWS_FEED_MIN_CONFIDENCE],
    });
    const counts = new Map<string, number>();
    for (const r of rs.rows) {
      const topic = r.topic as string;
      if (!ALLOWED_TOPICS_SET.has(topic)) {
        console.warn(`[getNewsTopicRailCounts] skipping unknown topic: ${topic}`);
        continue;
      }
      counts.set(topic, Number(r.count ?? 0));
    }
    // Zero-pad against the 24-topic vocabulary (greyed, not vanished), VOL-desc,
    // enum-order tiebreak — the /bills + /lobbying rail convention.
    return ALLOWED_TOPICS.map((t) => ({ topic: t, count: counts.get(t) ?? 0 }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          ALLOWED_TOPICS.indexOf(a.topic) - ALLOWED_TOPICS.indexOf(b.topic),
      );
  },
  ["newsTopicRail"],
  { revalidate: 3600, tags: ["news-breaking"] },
);

// Thin wrapper: normalize the bounded tuple out of the feed filters (so ONLY
// those three scalars reach the cache key), and try/catch → null so a bad read
// HIDES the rail rather than 500-ing the page.
export async function getNewsTopicRailCounts(
  filters: NewsFeedFilters,
): Promise<NewsTopicRailCount[] | null> {
  try {
    return await getNewsTopicRailCountsCached(
      filters.source ?? "",
      filters.windowHours ?? NEWS_DEFAULT_WINDOW,
      filters.signal ?? "",
    );
  } catch (e) {
    console.error("[getNewsTopicRailCounts] failed, hiding rail:", e);
    return null;
  }
}

export type NewsMemberRailItem = {
  bioguide: string;
  name: string;
  party: string | null;
  count: number;
};
export type NewsMemberRail = { rows: NewsMemberRailItem[]; total: number };

// HO 517 — the FIXED window of the "IN THE NEWS" member rail group (Axis B).
// Exported so the rail's `IN THE NEWS · 30d` header label and the query can't
// drift. 30d NOT "all-time": they're equal today (the HO 394 observation layer
// is ~30d old) but "30d" stays correct as the corpus accrues where "all-time"
// would silently become wrong (the HO 456 disclose-the-exclusion posture).
export const NEWS_MEMBER_RAIL_WINDOW_DAYS = 30;

// HO 517 — the "IN THE NEWS" member rail group (Axis B), off the HO 394
// observation layer. **FIXED 30d window, NOT rebased on source/window/signal** —
// the member group has its OWN window (the HO 514 constraint: at 24h the head
// collapses to 6 members, so rebasing on the page ?window= would empty it).
// **Unit match:** HO 394 writes one observation per fetched article, so these
// counts are ARTICLE counts — the same unit as the topic group's distinct-article
// counts, which is why two count columns coexist in one rail without the HO 442
// incoherence problem. INNER JOIN members (100% of resolved bioguides hit a live
// row, HO 514); the ~35 unjoinable person rows (no bioguide) stay excluded (the
// HO 398 challenger edge). Drives idx_obs_entities_type_value (EXPLAIN-confirmed:
// SEARCH oe USING INDEX idx_obs_entities_type_value). Returns ALL ranked rows +
// total (for the header's "15 of N"); the page slices the shown top-15.
const getNewsMemberRailCountsCached = unstable_cache(
  async (): Promise<NewsMemberRail> => {
    const db = getDb();
    const rs = await db.execute(
      `SELECT oe.entity_value AS bioguide, m.name AS name, m.party AS party,
              COUNT(DISTINCT oe.obs_id) AS count
         FROM observation_entities oe
         JOIN observations o ON o.obs_id = oe.obs_id
         JOIN members m ON m.bioguide_id = oe.entity_value
        WHERE oe.entity_type = 'person' AND oe.entity_value IS NOT NULL
          AND o.observed_at >= datetime('now','-${NEWS_MEMBER_RAIL_WINDOW_DAYS} days')
        GROUP BY oe.entity_value
        ORDER BY count DESC, m.name ASC`,
    );
    const rows: NewsMemberRailItem[] = rs.rows.map((r) => ({
      bioguide: r.bioguide as string,
      name: (r.name as string | null) ?? (r.bioguide as string),
      party: (r.party as string | null) ?? null,
      count: Number(r.count ?? 0),
    }));
    return { rows, total: rows.length };
  },
  ["newsMemberRail"],
  { revalidate: 3600, tags: ["member-news", "members"] },
);

// try/catch → null hides ONLY this group (the topic group + feed still render) —
// the same graceful-degrade shape as getNewsTopicRailCounts.
export async function getNewsMemberRailCounts(): Promise<NewsMemberRail | null> {
  try {
    return await getNewsMemberRailCountsCached();
  } catch (e) {
    console.error("[getNewsMemberRailCounts] failed, hiding member group:", e);
    return null;
  }
}

// HO 517 — resolve ONE member for the PIN. The member-hub Press tab out-link
// (HO 512) can send any of ~535 members here, but only 15 are shown, so an
// arriving member outside the top-15 must still get a lit rail row (else the
// HO 492 selection-invisibility failure, reached through a different door).
// Returns their name/party + 30d article count — which may be **0** (a member
// with only >30d-old coverage still pins; the pane below shows their coverage,
// so the rail must agree they're the active scope). null when the bioguide isn't
// a real member → no pin, the pane shows its own empty state. UNCACHED (rare
// path, tiny) so no per-member cache entry proliferates (the HO 514 note).
export async function getNewsMemberRailPin(
  bioguideId: string,
): Promise<NewsMemberRailItem | null> {
  const db = getDb();
  const rs = await db.execute({
    sql: `SELECT m.bioguide_id AS bioguide, m.name AS name, m.party AS party,
                 (SELECT COUNT(DISTINCT oe.obs_id)
                    FROM observation_entities oe
                    JOIN observations o ON o.obs_id = oe.obs_id
                   WHERE oe.entity_type = 'person' AND oe.entity_value = m.bioguide_id
                     AND o.observed_at >= datetime('now','-${NEWS_MEMBER_RAIL_WINDOW_DAYS} days')
                 ) AS count
            FROM members m WHERE m.bioguide_id = ?`,
    args: [bioguideId],
  });
  const r = rs.rows[0];
  if (!r) return null;
  return {
    bioguide: r.bioguide as string,
    name: (r.name as string | null) ?? bioguideId,
    party: (r.party as string | null) ?? null,
    count: Number(r.count ?? 0),
  };
}

// ---- News matcher candidate pool (handoff 86) ---------------------------

export type CandidateBill = {
  id: string;
  title: string;
  summary: string | null;
};

// Bills in active play, fed to the LLM matcher in `lib/news-matcher.ts`.
// Pre-filter is keyword overlap (article words ∩ bill-title words), so the
// pool can be larger than the per-article cap without paying LLM cost on
// every bill. Cap defends against a runaway query on weeks with huge
// floor activity. Not cached: the matcher runs once per cron tick, the
// query is cheap, and cycling daily-changing rows through unstable_cache
// would just churn the cache without benefit.
export async function getCandidateBills(
  daysBack = 30,
  limit = 500,
): Promise<CandidateBill[]> {
  const db = getDb();
  const rs = await db.execute({
    // HO 369: force idx_bills_latest_action. Without the hint the
    // `(is_ceremonial = 0 OR is_ceremonial IS NULL)` clause lures the statless
    // Turso planner into a MULTI-INDEX OR over idx_bills_is_ceremonial
    // (is_ceremonial=0 ≈ the whole 16.5k-row corpus) + a temp-b-tree sort —
    // ~20s, past the HO 238 abort, which timed out the news cron 5 days
    // straight. The hint drives the ~30-day window off the date index in its
    // own DESC order (no temp sort); is_ceremonial/summary become residual
    // filters. Same gated-aggregate mis-plan family as HO 277–279/329/335.
    sql: `SELECT id, title, summary
          FROM bills INDEXED BY idx_bills_latest_action
          WHERE latest_action_date >= date('now', ?)
            AND summary IS NOT NULL
            AND (is_ceremonial = 0 OR is_ceremonial IS NULL)
          ORDER BY latest_action_date DESC
          LIMIT ?`,
    args: [`-${daysBack} days`, limit],
  });
  return rs.rows.map((r) => ({
    id: r.id as string,
    title: r.title as string,
    summary: (r.summary as string | null) ?? null,
  }));
}

// HO 187: 100 → 25 (~4 pages of the substantive corpus) — endless-scroll-ish
// 100 was too long, 15 too choppy given the real starting point. Bills-scoped
// (BILLS mode only; NEWS uses NEWS_FEED_PAGE_SIZE).
export const FEED_PAGE_SIZE = 25;

// HO 382: above this matched-row count, the feed SELECT drives the pre-ordered
// date index instead of the planner's natural (selective stage-index + TEMP-
// B-TREE sort) plan. The only stage bucket this large is `committee` (~94% of
// the corpus): its natural plan sorts all ~14.8k matched rows (~26s warm → the
// /bills?stage=committee 500). When the matched set is a large fraction of the
// corpus, walking the date index in sort order and short-circuiting at the page
// LIMIT is far cheaper (committee 26s → 0.7s). The threshold gates this to the
// giant bucket ONLY — forcing the date index on a SELECTIVE stage walks the
// whole 16k index row-filtering for the few matches (president, 0 rows → 25s),
// so those keep the natural plan. 2000 sits well clear of the next-largest
// bucket (floor, ~800) with headroom for corpus growth.
//
// Margin (live corpus ~16.6k): committee ~14.8k is the ONLY bucket above 2000;
// next-largest floor ~0.8k sits well below it, so the threshold can't misfire.
const FEED_DATE_DRIVE_MIN = 2000;

export type FeedPage = {
  bills: FeedBill[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

// HO 833: getFeedBills' two COUNT statements, built here and exported so
// check:bills-plans (scripts/check-bills-plans.ts) reads the plan of the SQL the
// app runs, not a copy of it. getFeedBills executes exactly these.
function feedCountGates(filters: FeedFilters): {
  bareGated: boolean;
  chamberOnly: boolean;
} {
  // HO 279: the BARE feed COUNT (no user filter) is the summary-gated mis-plan
  // the 278 scout flagged — buildFeedWhere always carries `summary IS NOT NULL`,
  // and with no narrower predicate the statless planner drives off
  // idx_bills_is_ceremonial (MULTI-INDEX OR over the fat bills table, 44s cold,
  // the every-/bills-load 500 risk). Force the 277 partial idx_bills_summary_feed
  // there → index-only COUNT (44s → 30ms). ONLY when bare: with a user filter the
  // planner already picks a better index (stage → a stage index; cluster →
  // idx_bills_cluster_id at HO 279, dropped at HO 340 for
  // idx_bills_cluster_agg), and forcing summary_feed would make
  // it SCAN the whole partial set + row-fetch the filter column (measured 8.5s
  // cold for ?stage= — a regression). HO 335 closes the chamber case below via
  // idx_bills_chamber_feed; ?q has no usable index (LIKE) and stays a WATCH.
  // includeCeremonial only DROPS the ceremonial clause, so it stays bare-eligible.
  //
  // HO 833: the stage index was idx_bills_summary_stage_topics until HO 831 and
  // has been idx_bills_summary_stage_stale since (HO 832 read both on prod).
  // This comment named the 278 idx_bills_summary_stage (152ms) until HO 833. A
  // stage with a topic or a cluster is pinned to _topics in feedCountQuery.
  const bareGated =
    !filters.stage &&
    !filters.sponsor &&
    !filters.q &&
    !filters.chamber &&
    !filters.cluster &&
    (!filters.topics || filters.topics.length === 0);
  // HO 335: chamber as the SOLE filter — force the partial idx_bills_chamber_feed
  // (bill_type, is_ceremonial) WHERE summary IS NOT NULL for an index-only count
  // (else idx_bills_is_ceremonial MULTI-INDEX OR). Excludes the stage/cluster
  // combos so a more selective index (summary_stage / cluster_id) still wins.
  const chamberOnly =
    !!filters.chamber &&
    !filters.stage &&
    !filters.sponsor &&
    !filters.q &&
    !filters.cluster &&
    (!filters.topics || filters.topics.length === 0);
  return { bareGated, chamberOnly };
}

// The q-absent path's COUNT.
//
// HO 833: a stage with a topic, or a stage with a cluster, and no search term
// takes idx_bills_summary_stage_topics (stage, is_ceremonial, topics) WHERE
// summary IS NOT NULL. Until HO 831 the planner took that index for every
// stage-filtered COUNT. Once idx_bills_summary_stage_stale landed it took that
// one, which has no `topics`, so the COUNT under a stage and a topic read
// `topics` from the table for every non-ceremonial row of the stage: 16,257 at
// committee, about 30 ms warm against 75 to 102
// (docs/probes/832-index-plans.md, § 1, shape 4). On _topics every term that
// COUNT names is in the index, so it reads no table row (check:bills-plans,
// case 3). A cluster drops the ceremonial gate and its COUNT reads cluster_id
// from the table for every row of the stage on either index (shape 6), so it
// takes the same hint at no cost. Every other filtered combination stays
// unhinted.
export function feedCountQuery(filters: FeedFilters): {
  sql: string;
  args: (string | number)[];
} {
  const { clauses, args } = buildFeedWhere(filters);
  const where = clauses.join(" AND ");
  const { bareGated, chamberOnly } = feedCountGates(filters);
  const stageTopics =
    !!filters.stage &&
    !filters.q &&
    ((!!filters.topics && filters.topics.length > 0) || !!filters.cluster);
  const countHint = bareGated
    ? " INDEXED BY idx_bills_summary_feed"
    : chamberOnly
      ? " INDEXED BY idx_bills_chamber_feed"
      : stageTopics
        ? " INDEXED BY idx_bills_summary_stage_topics"
        : "";
  return {
    sql: `SELECT COUNT(*) AS n FROM bills${countHint} WHERE ${where}`,
    args: [...args],
  };
}

// The search path's COUNT (HO 338), for a MATCH string buildBillsFtsMatch made.
// HO 833: `CROSS JOIN` makes bills_fts the outer loop; getFeedBills' comment on
// the search path says why.
export function feedSearchCountQuery(
  filters: FeedFilters,
  match: string,
): { sql: string; args: (string | number)[] } {
  const { clauses: qClauses, args: qArgs } = buildFeedWhere(filters, {
    prefix: "bills.",
    skipQ: true,
  });
  const qWhere = qClauses.join(" AND ");
  return {
    sql: `SELECT COUNT(*) AS n FROM bills_fts CROSS JOIN bills ON bills.rowid = bills_fts.rowid
              WHERE bills_fts MATCH ? AND ${qWhere}`,
    args: [match, ...qArgs],
  };
}

// Wrapped in unstable_cache because revalidate=300 does nothing for a route
// that awaits searchParams (Next.js 15 treats that as a dynamic API and
// disables the Full Route Cache). Caching at the query level instead means
// the dominant default feed view (unfiltered, page 1) serves from cache for
// every user. Sync cron calls revalidateTag("bills") on write.
//
// Cache key includes filters + page + pageSize via unstable_cache's
// argument-derived keying. Filter combinations that vary order (e.g. topics)
// produce distinct keys; that's a hit-rate cost we accept for simplicity.
export const getFeedBills = unstable_cache(
  async (
    filters: FeedFilters,
    {
      page = 1,
      pageSize = FEED_PAGE_SIZE,
    }: { page?: number; pageSize?: number } = {},
  ): Promise<FeedPage> => {
    const db = getDb();

    // HO 338: when q is present, drive from the bills_fts FTS5 MATCH (the narrow,
    // selective side) instead of the leading-`%` LIKE that full-scanned title/
    // summary and 500'd `/bills?q=` (~20s, the /search 500 class — HO 335/336).
    // Join bills by rowid, AND the other feed filters (qualified "bills." + skipQ
    // so buildFeedWhere drops the LIKE), date-sort + paginate the matched set, and
    // count off the match (no second scan). **No HO 335 sort-index hint on this
    // path** — a forced INDEXED BY makes the planner drive from the sort index,
    // which blocks the FTS join from driving and lands back on a scan. The
    // q-ABSENT path below keeps HO 335's hints (its COUNT's are
    // feedCountQuery's since HO 833).
    //
    // HO 833: the COUNT joins `bills_fts CROSS JOIN bills`. In SQLite, CROSS
    // JOIN keeps the tables in the order written, so bills_fts is the outer
    // loop: the MATCH finds its rows, and bills is read by rowid for each. The
    // plain JOIN let the planner choose, and under ?stage= it chose bills: it
    // walked the stage's rows on a stage index and probed bills_fts once per row
    // (`SCAN bills_fts VIRTUAL TABLE INDEX 0:=M3`), 0.89 to 5.8 s at committee
    // against 27 to 133 ms driving from bills_fts, with equal counts on five
    // terms (docs/probes/832-index-plans.md, § 3). With no stage it already
    // drove from bills_fts. The row SELECT below drives from bills_fts under
    // every stage (read on prod at 3eb0291), so it keeps the plain JOIN.
    const ftsQ = filters.q?.trim();
    if (ftsQ) {
      const match = buildBillsFtsMatch(ftsQ);
      // No usable (alphanumeric) tokens (e.g. q="!!!") → no matches, no DB hit.
      if (!match) {
        return { bills: [], total: 0, page: 1, pageSize, totalPages: 1 };
      }
      const { clauses: qClauses, args: qArgs } = buildFeedWhere(filters, {
        prefix: "bills.",
        skipQ: true,
      });
      const qWhere = qClauses.join(" AND ");
      const countRs = await db.execute(feedSearchCountQuery(filters, match));
      const total = Number(countRs.rows[0]?.n ?? 0);
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const clampedPage = Math.min(Math.max(1, Math.trunc(page)), totalPages);
      const offset = (clampedPage - 1) * pageSize;
      const sortColumn =
        filters.sort === "introduced"
          ? "bills.introduced_date"
          : "bills.latest_action_date";
      const sortDir = filters.direction === "asc" ? "ASC" : "DESC";
      const sql = `SELECT bills.id, bills.congress, bills.bill_type, bills.bill_number, bills.title,
        bills.sponsor_name, bills.sponsor_party, bills.sponsor_state, bills.introduced_date,
        bills.latest_action_date, bills.latest_action_text, bills.update_date,
        bills.summary, bills.topics, bills.stage, bills.stage_observed_at,
        bills.sponsor_bioguide_id, bills.cosponsor_count,
        msp.depiction_url AS sponsor_depiction_url,
        msp.first_name AS sponsor_first_name,
        msp.last_name AS sponsor_last_name,
        msp.district AS sponsor_district,
        ${MENTION_SELECT}
        FROM bills_fts JOIN bills ON bills.rowid = bills_fts.rowid
        ${MENTION_SUBQUERY}
        LEFT JOIN members msp ON msp.bioguide_id = bills.sponsor_bioguide_id
        WHERE bills_fts MATCH ? AND ${qWhere}
        ORDER BY ${sortColumn} ${sortDir} NULLS LAST, bills.id DESC
        LIMIT ? OFFSET ?`;
      const rs = await db.execute({ sql, args: [match, ...qArgs, pageSize, offset] });
      return {
        bills: rs.rows.map(rowToFeedBill),
        total,
        page: clampedPage,
        pageSize,
        totalPages,
      };
    }

    const { clauses, args } = buildFeedWhere(filters);
    const where = clauses.join(" AND ");

    // The COUNT's hints (HO 279, HO 335) are feedCountGates' and
    // feedCountQuery's, above; the row SELECT below reads the same two gates.
    const { bareGated, chamberOnly } = feedCountGates(filters);
    const countRs = await db.execute(feedCountQuery(filters));
    const total = Number(countRs.rows[0]?.n ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const clampedPage = Math.min(Math.max(1, Math.trunc(page)), totalPages);
    const offset = (clampedPage - 1) * pageSize;

    const sortColumn =
      filters.sort === "introduced" ? "introduced_date" : "latest_action_date";
    // HO 151: filters.direction === "asc" flips the order for the
    // /president alias case (oldest at desk first). NULLS LAST keeps
    // dateless rows out of the way regardless of direction.
    const sortDir = filters.direction === "asc" ? "ASC" : "DESC";

    // HO 335: the bare /bills SELECT (and the chamber-only SELECT) otherwise
    // MULTI-INDEX OR idx_bills_is_ceremonial + TEMP-B-TREE sort ~14k rows (HO 279
    // left the bare row-SELECT as WATCH; the count above was already hinted). Force
    // the index matching the active sort so the walk is pre-ordered (DESC) and the
    // LIMIT short-circuits — idx_bills_latest_action / idx_bills_introduced_date
    // both serve `<col> DESC NULLS LAST` via a reverse walk, row-filtering
    // summary/ceremonial(/bill_type) as they go. Only when bare or chamber-only: a
    // ?stage/?cluster filter already plans GOOD on its own selective index and
    // forcing this would regress it. These paths are always sortDir=DESC
    // (direction='asc' only rides the /president alias, which is ?stage= → neither).
    //
    // HO 382: a high-cardinality FILTERED bucket (only `committee`) gets the
    // SAME pre-ordered date-index drive. Its natural plan (idx_bills_summary_stage
    // + sort all ~14.8k matched rows) is the /bills?stage=committee 500; the date
    // walk + LIMIT short-circuit is 0.7s. Gated on `total` (the matched count,
    // computed just above) so it ONLY fires for the giant bucket — a selective
    // stage stays on its fast natural plan (forcing the date index there scans the
    // whole 16k index for the few matches, e.g. president 0 rows -> 25s). Excluded
    // when direction='asc' (the /president alias, always low-card) since the
    // DESC-defined index can't short-circuit an ASC walk.
    const highCardSelect =
      total > FEED_DATE_DRIVE_MIN && filters.direction !== "asc";
    const selectHint =
      bareGated || chamberOnly || highCardSelect
        ? filters.sort === "introduced"
          ? " INDEXED BY idx_bills_introduced_date"
          : " INDEXED BY idx_bills_latest_action"
        : "";

    const sql = `SELECT id, congress, bill_type, bill_number, title,
      sponsor_name, sponsor_party, sponsor_state, introduced_date,
      latest_action_date, latest_action_text, update_date,
      summary, topics, stage, stage_observed_at,
      sponsor_bioguide_id, cosponsor_count,
      msp.depiction_url AS sponsor_depiction_url,
      msp.first_name AS sponsor_first_name,
      msp.last_name AS sponsor_last_name,
      msp.district AS sponsor_district,
      ${MENTION_SELECT}
      FROM bills${selectHint}
      ${MENTION_SUBQUERY}
      LEFT JOIN members msp ON msp.bioguide_id = bills.sponsor_bioguide_id
      WHERE ${where}
      ORDER BY ${sortColumn} ${sortDir} NULLS LAST, id DESC
      LIMIT ? OFFSET ?`;

    const rs = await db.execute({ sql, args: [...args, pageSize, offset] });
    return {
      bills: rs.rows.map(rowToFeedBill),
      total,
      page: clampedPage,
      pageSize,
      totalPages,
    };
  },
  ["getFeedBills"],
  // HO 279: daily revalidate (was hourly), aligned to the sync of its time, which
  // was daily (every 6h since). The `bills` + `news-breaking` tags are the real
  // freshness trigger (the 6-hourly sync + 30-minute news crons revalidateTag
  // these), so the timer is just a backstop —
  // lengthening it keeps the cache the default rather than letting a per-hour
  // expiry land a cold COUNT+SELECT inside a user request. Mirrors /members
  // (getMembersRanked). The HO 279 index makes the cold COUNT sub-second anyway;
  // this keeps the slow path out of requests even if the feed regrows.
  { revalidate: 86400, tags: ["bills", "news-breaking", "members"] },
);

export type FeedCount = {
  total: number;
  filtered: number;
};

// HO 831: the two stalled-bill counts' statements, built here and exported so
// check:bills-plans (scripts/check-bills-plans.ts; check:stale-count-plan until
// HO 833) reads the plan of the SQL the app runs, not a copy of it. getStaleBillsCount and
// getStaleCommitteeCount execute exactly these. Both force
// idx_bills_summary_stage_stale, which covers the unfiltered gate;
// getStaleCommitteeCount's comment says why.
export function staleBillsCountQuery(chamber?: Chamber): {
  sql: string;
  args: (string | number)[];
} {
  const { clauses, args } = buildStaleWhere({ chamber });
  return {
    sql: `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_summary_stage_stale
            WHERE ${clauses.join(" AND ")}`,
    args,
  };
}

export function staleCommitteeCountQuery(filters: FeedFilters): {
  sql: string;
  args: (string | number)[];
} {
  const { clauses, args } = buildStaleWhere({ ...filters, stage: "committee" });
  return {
    sql: `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_summary_stage_stale
            WHERE ${clauses.join(" AND ")}`,
    args,
  };
}

// HO 807: the TOP STALLS badge's count, the set getStaleBills draws its rows
// from, so the badge reads the set the way MOVERS and NEW THIS WEEK read theirs
// (the tab still renders up to its 60-row ceiling). It takes the chamber only.
// Until HO 831 its hint was the one getStaleBills takes with no stage
// (idx_bills_summary_stage); since HO 831 it forces
// idx_bills_summary_stage_stale through staleBillsCountQuery
// (getStaleCommitteeCount's comment says why). HO 823: the
// set is bills only (buildStaleWhere says why); on prod at 66bd819 it read 959,
// 802 of them bills and 157 resolutions, so the badge reads 802 on that corpus.
export const getStaleBillsCount = unstable_cache(
  async (chamber?: Chamber): Promise<number> => {
    const db = getDb();
    const rs = await db.execute(staleBillsCountQuery(chamber));
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["getStaleBillsCount"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 833: getStaleBills' statement, built here and exported so check:bills-plans
// (scripts/check-bills-plans.ts) reads the plan of the SQL the app runs, not a
// copy of it. getStaleBills executes exactly this.
export function staleBillsQuery(
  filters: FeedFilters,
  limit = 50,
): { sql: string; args: (string | number)[] } {
  const { clauses, args } = buildStaleWhere(filters);
  args.push(limit);

  // HO 350, HO 833 — the index and the sort are chosen by the stage.
  //
  //  • No stage: the default past-committee group (floor, other_chamber,
  //    president). Its legislative-order CASE sort can't ride a date index, so
  //    it drives off the selective idx_bills_summary_stage (stage,
  //    is_ceremonial) WHERE summary IS NOT NULL. It seeks the group's rows
  //    (1,618 handed over, 802 matching, on prod at HO 832) and a temp b-tree
  //    sorts them, a few ms of the store's work. Forcing idx_bills_latest_action
  //    HERE was the HO 350-ship bug: it scanned the whole `latest_action_date <
  //    cutoff` range (~most of the corpus) into a temp b-tree — 73s, tripping
  //    the 10s abort → cold 500.
  //
  //  • A single stage (?stage=…, incl. STAGE → COMMITTEE): every row shares the
  //    stage, so the CASE is degenerate and it orders by latest_action_date
  //    ASC, id ASC. The stage picks the index:
  //    - A stage in STALE_DATE_WALK_STAGES (committee) walks
  //      idx_bills_latest_action from the oldest dated entry. The index gives
  //      the order, so the LIMIT stops the walk once it has its rows and only
  //      the last term is sorted (`USE TEMP B-TREE FOR LAST TERM OF ORDER BY`).
  //      The walk fetches a table row for every entry it passes, matched or
  //      not, to test the WHERE. Committee's matches are dense: 161 entries for
  //      50 rows.
  //    - Every other stage seeks idx_bills_summary_stage_stale (stage,
  //      is_ceremonial, latest_action_date, bill_type, summary) WHERE summary IS
  //      NOT NULL. It holds every column of the gate, so the plan fetches a
  //      table row only for a row that matches, then sorts them. A rare stage's
  //      matches are sparse in date order, so the walk would pass thousands of
  //      entries to find 50: 8,692 at introduced, 9,059 at floor and 3,209 at
  //      other_chamber, of the 18,978 dated entries below the cutoff, against
  //      94, 252 and 550 rows on this index.
  //    - A stage with no stalled bill returns no rows either way: the walk
  //      passes every entry below the cutoff (18,978 on prod) and fetches each
  //      one's row, and this index passes only that stage's own entries,
  //      rejects each inside the index, and fetches none.
  //
  //    The rule (HO 833's halt ruling): a stage takes
  //    idx_bills_summary_stage_stale when that plan fetches fewer than half the
  //    table rows the date walk passes and returns the same rows in the same
  //    order. On prod at 3eb0291 both held at introduced, floor and
  //    other_chamber; at committee this index would fetch 14,947 rows against
  //    the walk's 161. check:bills-plans (cases 1 and 2) holds each stage to its
  //    index and to 2,000 table rows. Price these by the rows they fetch, not a
  //    warm timing: warm, floor's 9,059 rows read in 64 to 97 ms against
  //    committee's 34 to 60, while Production's one store request for
  //    /stale?stage=floor read 4.4 to 4.6 s at HO 831's and HO 832's FFs, and
  //    the check's first run of introduced's walk read 4.9 s.
  //
  //    The precedent is getFeedBills' HO 382 note: forcing the date index on a
  //    selective stage "scans the whole 16k index for the few matches", so
  //    /bills gates its date walk on the matched count. This walk took the same
  //    hint without that gate from HO 350 to HO 833.
  //
  // HO 823: both orders end on `id ASC`, a unique key, so the last row on TOP
  // STALLS and on /stale is fixed when it sits in a tie.
  const singleStage = !!filters.stage;
  const fromHint = !singleStage
    ? "idx_bills_summary_stage"
    : STALE_DATE_WALK_STAGES_SET.has(filters.stage!)
      ? "idx_bills_latest_action"
      : "idx_bills_summary_stage_stale";
  const orderBy = singleStage
    ? "ORDER BY latest_action_date ASC, id ASC"
    : `ORDER BY
          CASE stage
            WHEN 'president' THEN 4
            WHEN 'other_chamber' THEN 3
            WHEN 'floor' THEN 2
            WHEN 'committee' THEN 1
            ELSE 0
          END DESC,
          latest_action_date ASC, id ASC`;

  const sql = `SELECT id, congress, bill_type, bill_number, title,
      sponsor_name, sponsor_party, sponsor_state, introduced_date,
      latest_action_date, latest_action_text, update_date,
      summary, topics, stage, stage_observed_at,
      EXISTS (SELECT 1 FROM meeting_bills mb JOIN committee_meetings cm ON cm.event_id = mb.event_id
              WHERE mb.bill_id = bills.id AND cm.absent_upstream_at IS NULL) AS heard,
      ${SPONSOR_ENRICH_SELECT},
      ${MENTION_SELECT}
      FROM bills INDEXED BY ${fromHint}
      ${MENTION_SUBQUERY}
      ${SPONSOR_ENRICH_JOIN}
      WHERE ${clauses.join(" AND ")}
      ${orderBy}
      LIMIT ?`;

  return { sql, args };
}

export const getStaleBills = unstable_cache(
  async (filters: FeedFilters, limit = 50): Promise<FeedBill[]> => {
    const db = getDb();
    const rs = await db.execute(staleBillsQuery(filters, limit));
    return rs.rows.map(rowToFeedBill);
  },
  ["getStaleBills"],
  { revalidate: 3600, tags: ["bills", "news-breaking", "members"] },
);

// HO 828 — /stale's footer count: the stalled committee bills its link opens,
// under the page's own filters. It counts buildStaleWhere at stage = 'committee'
// (a summary, the page's topics, search, chamber, and its ceremonial gate or
// cluster, no action in 60 days, and the four types that can become law), so
// the number moves with the page's controls. Until HO 828 it counted the whole
// committee backlog (stage = 'committee' alone, on idx_bills_dash_stage). It no
// longer reads that index.
//
// It sets stage itself, so a caller passes its filters minus `stage`: /stale
// does (ruled in HO 828's review round). unstable_cache keys on the argument,
// so a `stage` left in it would split one query across /stale and each ?stage=
// view that reads it, an entry and a first read apiece; dropping it in here
// can't merge them, since the key is made before this runs. Without it, one
// entry serves every view that reads the count.
//
// HO 831: it and getStaleBillsCount force idx_bills_summary_stage_stale
// (stage, is_ceremonial, latest_action_date, bill_type, summary) WHERE summary
// IS NOT NULL, through the builders above. Every column the unfiltered gate
// names is in it, so the plan is SEARCH bills USING COVERING INDEX
// idx_bills_summary_stage_stale (stage=?) and no table row is read.
//
// Until HO 831 both forced idx_bills_summary_stage (stage, is_ceremonial). For
// this count that index found the ~18k committee rows with a summary (for the
// badge, the ~1.6k past-committee rows), and each non-ceremonial one read
// latest_action_date and bill_type from its table row. HO 828's STEP 0
// read the unfiltered count's first run at 2,532 ms (prod at 5d9c184), and the
// ruling on HO 828's HALT took that as the cold cost and refused a covering
// index. It was low: at 2:05 PM MST Nov 23, 2026, Production's requests to the
// store ran at p95 10,001 ms (the 10 s abort), max 25,047 ms, on /stale alone
// (read by route; which statement wasn't read). On prod after the build (HO 831 § 2, a warm store) the unfiltered count read
// 14,947 on both indexes: 128 ms on its first run in a fresh process, then 34
// and 35 ms, against 186, 68 and 63 ms on the old one.
//
// `summary` is in the index because the query names the partial index's own
// predicate, and SQLite labels a plan COVERING only when every column the query
// names is in the index. Without it the plan reads USING INDEX, though the
// table seek is deferred and no table column is read (HO 831 § 1). Under a
// topic, a search term or a cluster the count still reads table rows, as the
// page's own row list does.
export const getStaleCommitteeCount = unstable_cache(
  async (filters: FeedFilters): Promise<number> => {
    const db = getDb();
    const rs = await db.execute(staleCommitteeCountQuery(filters));
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["getStaleCommitteeCount"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 335: buildSponsorWhere, getSponsors, getSponsorCount deleted as dead code
// (see the Sponsor-types note above) — orphaned by the HO 328 merge.

export const SPONSOR_SORTS = ["volume", "passrate", "missed"] as const;
export type SponsorSort = (typeof SPONSOR_SORTS)[number];
const SPONSOR_SORTS_SET = new Set<string>(SPONSOR_SORTS);

export function sanitizeSponsorSort(
  raw: string | null | undefined,
): SponsorSort {
  if (raw && SPONSOR_SORTS_SET.has(raw)) return raw as SponsorSort;
  return "volume";
}

// HO 124: page-shape replacement for the sponsor-only roster. Driven from
// members LEFT JOIN bills_agg, so all 536 current members surface — including
// the handful (Pelosi, Hoyer, special-election arrivals like Armstrong /
// Mejia) who haven't sponsored anything yet. `passrate` is intentionally
// NULL when total=0 so the UI can render an em-dash instead of "0%", which
// reads as a real 0-of-N pass rate.
export type MemberRanking = {
  bioguide_id: string;
  name: string;
  party: string | null;
  state: string | null;
  chamber: Chamber;
  district: number | null;
  total: number;
  enacted: number;
  passrate: number | null;
  // HO 535: 119th missed-vote rate (member_votes not_voting / total, floored at
  // PARTICIPATION_FLOOR) — the MISSED sort's key. NULL for the 6 non-voting House
  // delegates (carved from the ranking, not the list) and for floored/no-vote
  // members; NULL sorts last (SQLite DESC) and renders as "—".
  missedPct: number | null;
  // HO 142: USCPR Palestine scorecard grade + rank, LEFT JOIN'd in
  // getMembersRanked so the row list can render the same chip the hub
  // header carries. Both null for the ~489 members not on the sheet
  // (House, Republican senators, independents).
  palestineGrade: string | null;
  palestineRank: number | null;
  // HO 200: USCPR total score (e.g. "57%") for the expanded-card scorecard
  // detail. Same LEFT JOIN, one extra column — no new query. Null off-sheet.
  palestineScore: string | null;
  // HO 847: the stored members.depiction_url, the expanded panel's portrait.
  // Null where none is stored, and the portrait draws initials. getMembersRanked
  // always sets it. It's optional because CommitteeRosterMember extends this
  // type and getCommitteeRoster doesn't select it (HO 847 left that reader as it
  // was), so a committee-scoped /members row has none and its portrait draws
  // initials.
  depiction_url?: string | null;
};

export type MemberParty = "D" | "R" | "I";
const MEMBER_PARTY_SET = new Set<string>(["D", "R", "I"]);
export function sanitizeMemberParty(input: unknown): MemberParty | undefined {
  if (typeof input !== "string") return undefined;
  return MEMBER_PARTY_SET.has(input) ? (input as MemberParty) : undefined;
}

export function sanitizeMemberState(
  input: unknown,
  allowed: Set<string>,
): string | undefined {
  if (typeof input !== "string") return undefined;
  const up = input.toUpperCase();
  return allowed.has(up) ? up : undefined;
}

export type MemberFilters = {
  chamber?: Chamber;
  party?: MemberParty;
  state?: string;
  q?: string;
  includeCeremonial?: boolean;
};

// Builds the WHERE clauses + args for getMembersRanked. is_current=1 is
// always on — HO 124 covers the 119th
// Congress only; historical members (Frank, etc.) stay accessible via
// /members/[bioguideId] but don't pollute the roster page.
function buildMemberWhere(filters: MemberFilters): {
  clauses: string[];
  args: (string | number)[];
} {
  const clauses: string[] = ["m.is_current = 1"];
  const args: (string | number)[] = [];
  if (filters.chamber) {
    clauses.push("m.chamber = ?");
    args.push(filters.chamber);
  }
  if (filters.party) {
    clauses.push("m.party = ?");
    args.push(filters.party);
  }
  if (filters.state) {
    clauses.push("m.state = ?");
    args.push(filters.state);
  }
  if (filters.q) {
    clauses.push("LOWER(m.name) LIKE ?");
    args.push(`%${filters.q.toLowerCase()}%`);
  }
  return { clauses, args };
}

// Aggregation CTE used by both ranked + count queries — the count query
// doesn't strictly need it, but extracting keeps the ceremonial-filter
// semantics in one place.
function billsAggCte(includeCeremonial: boolean): string {
  const ceremonial = includeCeremonial
    ? ""
    : " AND (is_ceremonial = 0 OR is_ceremonial IS NULL)";
  return `bills_agg AS (
    SELECT
      sponsor_bioguide_id,
      COUNT(*) AS total,
      SUM(CASE WHEN stage = 'enacted' THEN 1 ELSE 0 END) AS enacted,
      CAST(SUM(CASE WHEN stage = 'enacted' THEN 1 ELSE 0 END) AS REAL)
        / COUNT(*) AS passrate
    -- HO 277: forced INDEXED BY idx_bills_sponsor_agg
    -- (sponsor_bioguide_id, is_ceremonial, stage, congress). The statless Turso
    -- planner otherwise drives off idx_bills_is_ceremonial (MULTI-INDEX OR over
    -- ~every row + TEMP-B-TREE GROUP BY) — ~3.85s warm, tipping the 10s DB abort
    -- cold (the /members 500, digest 4101894172). The hint makes the GROUP BY
    -- index-only + already-ordered (EXPLAIN: SEARCH USING COVERING INDEX, 96ms).
    -- Safe only because the query always constrains sponsor_bioguide_id (IS NOT
    -- NULL) — keep that clause if editing.
    FROM bills INDEXED BY idx_bills_sponsor_agg
    WHERE sponsor_bioguide_id IS NOT NULL${ceremonial}
    GROUP BY sponsor_bioguide_id
  )`;
}

// HO 535: 119th missed-vote-rate aggregate, shared by getMembersRanked +
// getCommitteeRoster for the MISSED sort. Same metric as the HO 527 dotplot /
// getChamberParticipationContext — not_voting / total per member, floored at
// PARTICIPATION_FLOOR (a mid-cycle entrant with a few dozen votes reads a noisy
// rate off almost no signal). PARTICIPATION_FLOOR is declared later in the
// module but only read at call time (request), so this forward reference is safe
// — getChamberParticipationContext's args do the same. The delegate carve-out is
// NOT here (it needs the members table's chamber/state); it's applied in the
// SELECT of each caller so delegates keep a row but a NULL rate.
// HO 595: now a plain read of the materialized table, which is the whole point —
// this CTE is spliced UNCONDITIONALLY into BOTH getMembersRanked and
// getCommitteeRoster, so it previously ran a full 365,996-row scan of member_votes
// on EVERY /members and /committee/[code] render at any sort (13.4s median / 15.2s
// worst cold against the 10s bound). It was the widest-exposure member of the
// family and 593 missed it entirely.
//
// The SHAPE is deliberate and is why a table beat a dashboard_state blob: part_agg
// stays a JOINable relation, so the LEFT JOIN below, MISSED_CARVE_EXPR, the
// ORDER BY and the LIMIT/OFFSET pagination are all byte-unchanged. A blob would
// have moved the ranking, the pagination and the HO 535 carve-out into JS at two
// call sites. Only this CTE's source changed.
//
// The 0-1 fraction is preserved exactly: CAST(not_voting AS REAL)/total is the same
// division the old CAST(SUM(...))/COUNT(*) performed, over the same integers.
function participationAggCte(): string {
  return `part_agg AS (
    SELECT
      bioguide_id AS bid,
      CAST(not_voting AS REAL) / total AS missed_pct
    FROM member_participation
    WHERE total >= ${PARTICIPATION_FLOOR}
  )`;
}

// HO 535: the delegate carve-out — NULL for the 6 non-voting House delegates so
// they keep a roster row but drop out of the MISSED ranking (NULL sorts last on
// DESC, the passrate precedent). Used in BOTH the SELECT (display) AND the
// ORDER BY, deliberately: an ORDER BY *expression* resolves a bare column name
// against the input tables (part_agg's RAW missed_pct), NOT the SELECT alias —
// so ordering by the alias alone would rank a delegate by its raw rate while
// showing "—" (Radewagen 82% at the top displaying a dash). Repeating the carve
// here makes the sort key match the display. Requires `m` (members) + `pa`
// (part_agg) in scope, which both callers have.
const MISSED_CARVE_EXPR = `CASE
          WHEN m.chamber = 'house'
           AND m.state IN ('DC','AS','GU','MP','PR','VI') THEN NULL
          ELSE pa.missed_pct
        END`;

export const getMembersRanked = unstable_cache(
  async (
    filters: MemberFilters,
    sort: SponsorSort = "volume",
    page = 1,
    pageSize = 50,
  ): Promise<MemberRanking[]> => {
    const db = getDb();
    const { clauses, args } = buildMemberWhere(filters);
    // SQLite ORDER BY DESC sorts NULL last by default, so a NULL-passrate
    // (zero-bills) member lands at the bottom of the passrate-sort without
    // a NULLS-LAST clause. For volume sort, total=0 rows sort last by
    // numeric DESC. Either way: name ASC is the final tiebreak so the
    // 4 zero-sponsorship rows order deterministically (Armstrong, Hoyer,
    // Mejia, Pelosi).
    const sql = `
      WITH ${billsAggCte(filters.includeCeremonial ?? false)},
      ${participationAggCte()}
      SELECT
        m.bioguide_id, m.name, m.party, m.state, m.chamber, m.district,
        m.depiction_url,
        COALESCE(b.total,   0) AS total,
        COALESCE(b.enacted, 0) AS enacted,
        b.passrate             AS passrate,
        ps.grade               AS palestine_grade,
        ps.rank                AS palestine_rank,
        ps.total_score         AS palestine_score,
        -- HO 535: delegates keep a row but a NULL rate, so they sink to the
        -- bottom of the MISSED sort (NULL sorts last) and render "—" instead of
        -- their structural not-voting ranking them the top vote-missers.
        ${MISSED_CARVE_EXPR}   AS missed_pct
      FROM members m
      LEFT JOIN bills_agg b ON b.sponsor_bioguide_id = m.bioguide_id
      LEFT JOIN palestine_scorecard ps ON ps.bioguide_id = m.bioguide_id
      LEFT JOIN part_agg pa ON pa.bid = m.bioguide_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY
        CASE WHEN ? = 'missed'   THEN ${MISSED_CARVE_EXPR} END DESC,
        CASE WHEN ? = 'passrate' THEN passrate END DESC,
        CASE WHEN ? = 'passrate' THEN total    END DESC,
        CASE WHEN ? = 'volume'   THEN total    END DESC,
        m.name ASC
      LIMIT ? OFFSET ?
    `;
    const offset = Math.max(0, (page - 1) * pageSize);
    const rs = await db.execute({
      sql,
      args: [...args, sort, sort, sort, sort, pageSize, offset],
    });
    return rs.rows.map((r) => ({
      bioguide_id: r.bioguide_id as string,
      name: r.name as string,
      party: (r.party as string | null) ?? null,
      state: (r.state as string | null) ?? null,
      chamber: r.chamber as Chamber,
      district: (r.district as number | null) ?? null,
      total: Number(r.total ?? 0),
      enacted: Number(r.enacted ?? 0),
      passrate: r.passrate === null || r.passrate === undefined
        ? null
        : Number(r.passrate),
      missedPct:
        r.missed_pct === null || r.missed_pct === undefined
          ? null
          : Number(r.missed_pct),
      palestineGrade: (r.palestine_grade as string | null) ?? null,
      palestineRank:
        r.palestine_rank === null || r.palestine_rank === undefined
          ? null
          : Number(r.palestine_rank),
      palestineScore: (r.palestine_score as string | null) ?? null,
      depiction_url: (r.depiction_url as string | null) ?? null,
    }));
  },
  ["getMembersRanked"],
  // HO 277: a daily revalidate rather than hourly, aligned to the sync of its
  // time, which was daily (every 6h since). The `bills` + `members` tags are the
  // real freshness trigger — the 6-hourly sync cron revalidateTag("bills")s,
  // flushing this — so the timer is just a backstop.
  // Lengthening it keeps the cache the default instead of letting a per-hour
  // expiry land a cold recompute inside a user request (the slow path that 500'd).
  // HO 535: +"votes" — the MISSED sort reads member_votes, so a votes sync must
  // flush this too (the getChamberParticipationContext precedent).
  { revalidate: 86400, tags: ["members", "bills", "votes", "palestine"] },
);

// Distinct state codes among currently-serving members, alphabetical, for
// the /members state dropdown. Cached separately from the ranked rows so
// the dropdown stays stable as the user filters/paginates without re-
// running the bigger query.
export const getMemberStates = unstable_cache(
  async (): Promise<string[]> => {
    const db = getDb();
    const rs = await db.execute(
      `SELECT DISTINCT state FROM members
       WHERE is_current = 1 AND state IS NOT NULL
       ORDER BY state ASC`,
    );
    return rs.rows.map((r) => r.state as string);
  },
  ["getMemberStates"],
  { revalidate: 86400, tags: ["members"] },
);

// HO 328: per-member topic counts for the merged /members two-pane browser's
// topic-mix bar. ONE json_each fanout grouped by (sponsor_bioguide_id, topic) —
// NOT an N+1 across ~536 members (the premise-1 gate). Returns a FLAT array
// (NOT a Map — unstable_cache JSON-serializes; a Map round-trips to {}). The
// page groups by bioguide and derives each member's top-3 + OTHR shares. Forces
// idx_bills_sponsor_topics (HO 277-279 pattern — statless Turso won't pick it);
// safe because the query always constrains sponsor_bioguide_id + topics.
export type MemberTopicCount = {
  bioguideId: string;
  topic: string;
  count: number;
};

export const getMembersTopicMix = unstable_cache(
  async (includeCeremonial = false): Promise<MemberTopicCount[]> => {
    const db = getDb();
    const ceremonial = includeCeremonial
      ? ""
      : " AND (is_ceremonial = 0 OR is_ceremonial IS NULL)";
    const rs = await db.execute(
      `SELECT sponsor_bioguide_id AS bid, je.value AS topic, COUNT(*) AS n
       FROM bills INDEXED BY idx_bills_sponsor_topics, json_each(bills.topics) je
       WHERE sponsor_bioguide_id IS NOT NULL
         AND topics IS NOT NULL${ceremonial}
       GROUP BY sponsor_bioguide_id, je.value`,
    );
    return rs.rows.map((r) => ({
      bioguideId: r.bid as string,
      topic: r.topic as string,
      count: Number(r.n ?? 0),
    }));
  },
  ["getMembersTopicMix"],
  // Daily revalidate, cron-tag-flush is the real refresh (mirrors getMembersRanked).
  { revalidate: 86400, tags: ["bills"] },
);

// HO 328: scoped committee roster for the merged browser's right pane. Joins
// committee_members → members → the same billsAggCte the /members ranked list
// uses, so a roster row carries volume/enacted/passrate AND the member's role
// (chair/ranking). Order: chair first, ranking second (role-detected), then the
// rest by the active metric (volume DESC default, passrate when sort=passrate).
// Cheap — ≤61 roster rows (premise-2 gate: 3,839 committee_members total).
export type CommitteeRosterMember = MemberRanking & {
  role: string | null;
  partySide: "majority" | "minority" | null;
};

export const getCommitteeRoster = unstable_cache(
  async (
    systemCode: string,
    sort: SponsorSort = "volume",
    includeCeremonial = false,
  ): Promise<CommitteeRosterMember[]> => {
    const db = getDb();
    // role_rank pins chair (0) then ranking (1) ahead of rank-and-file (2);
    // the metric ORDER BY only applies within the rank-and-file block because
    // role_rank is the primary sort key.
    const sql = `
      WITH ${billsAggCte(includeCeremonial)},
      ${participationAggCte()}
      SELECT
        m.bioguide_id, m.name, m.party, m.state, m.chamber, m.district,
        cm.role, cm.party_side,
        COALESCE(b.total,   0) AS total,
        COALESCE(b.enacted, 0) AS enacted,
        b.passrate             AS passrate,
        ps.grade               AS palestine_grade,
        ps.rank                AS palestine_rank,
        ps.total_score         AS palestine_score,
        -- HO 535: delegate carve-out — NULL rate keeps the row but unranks it.
        ${MISSED_CARVE_EXPR}   AS missed_pct,
        CASE
          WHEN LOWER(COALESCE(cm.role, '')) LIKE '%chair%' THEN 0
          WHEN LOWER(COALESCE(cm.role, '')) LIKE '%ranking%' THEN 1
          ELSE 2
        END AS role_rank
      FROM committee_members cm
      JOIN members m ON m.bioguide_id = cm.bioguide_id
      LEFT JOIN bills_agg b ON b.sponsor_bioguide_id = m.bioguide_id
      LEFT JOIN palestine_scorecard ps ON ps.bioguide_id = m.bioguide_id
      LEFT JOIN part_agg pa ON pa.bid = m.bioguide_id
      WHERE cm.committee_system_code = ?
      ORDER BY
        role_rank ASC,
        CASE WHEN ? = 'missed'   THEN ${MISSED_CARVE_EXPR} END DESC,
        CASE WHEN ? = 'passrate' THEN passrate END DESC,
        CASE WHEN ? = 'passrate' THEN total    END DESC,
        CASE WHEN ? = 'volume'   THEN total    END DESC,
        m.name ASC
    `;
    const rs = await db.execute({
      sql,
      args: [systemCode, sort, sort, sort, sort],
    });
    return rs.rows.map((r) => ({
      bioguide_id: r.bioguide_id as string,
      name: r.name as string,
      party: (r.party as string | null) ?? null,
      state: (r.state as string | null) ?? null,
      chamber: r.chamber as Chamber,
      district: (r.district as number | null) ?? null,
      total: Number(r.total ?? 0),
      enacted: Number(r.enacted ?? 0),
      passrate:
        r.passrate === null || r.passrate === undefined
          ? null
          : Number(r.passrate),
      missedPct:
        r.missed_pct === null || r.missed_pct === undefined
          ? null
          : Number(r.missed_pct),
      palestineGrade: (r.palestine_grade as string | null) ?? null,
      palestineRank:
        r.palestine_rank === null || r.palestine_rank === undefined
          ? null
          : Number(r.palestine_rank),
      palestineScore: (r.palestine_score as string | null) ?? null,
      role: (r.role as string | null) ?? null,
      partySide: (r.party_side as "majority" | "minority" | null) ?? null,
    }));
  },
  ["getCommitteeRoster"],
  // HO 535: +"votes" — the MISSED sort reads member_votes (see getMembersRanked).
  { revalidate: 86400, tags: ["committees", "bills", "votes", "palestine", "members"] },
);

// HO 335: type SponsorPassRate + getSponsorsRanked + getSponsorPassRates deleted
// as dead code (see the Sponsor-types note above) — orphaned by the HO 328 merge.

// HO 356: getSponsorStates deleted — HO 354 re-confirmed zero callers
// (/members uses getMemberStates). Printed before delete; the cold-start-audit
// standalone EXPLAIN of its SQL is harmless and left in place.

export const getSponsorRecentBills = unstable_cache(
  async (
    sponsorKey: string,
    includeCeremonial: boolean = false,
  ): Promise<FeedBill[]> => {
    const db = getDb();
    const ceremonialClause = includeCeremonial
      ? ""
      : " AND (is_ceremonial = 0 OR is_ceremonial IS NULL)";
    // HO 331: bioguide-only + forced index. The old `OR sponsor_name = ?` branch
    // was unindexed and dead (the sole caller passes a bioguide; a bioguide never
    // equals a sponsor_name), and it dropped the planner onto idx_bills_is_ceremonial
    // (MULTI-INDEX OR over ~every non-ceremonial row → cold-abort 500, HO 277/329
    // misplan class). INDEXED BY is mandatory — the statless planner won't pick it.
    // HO 836: a latest-action-date tie breaks on `is_ceremonial, stage, congress,
    // rowid`, the forced index's own columns (idx_bills_sponsor_agg,
    // scripts/migrate.ts:1509) and then rowid. That's the order ties came out in
    // before HO 836, when the order stopped at the date and SQL promised nothing.
    // Now it's defined. /members and the absence band's card read
    // (readAbsenceCards) order tied bills the same way. Measured at HO 836 against
    // this reader at 9b457fa, it moves no current member's bills, by default or
    // with ceremonial bills shown, where `rowid ASC` alone would have moved 25 and
    // 60 of 538 (HO 836's ruling, docs/handoffs/836-ff-go.md).
    const sql = `SELECT id, congress, bill_type, bill_number, title,
      sponsor_name, sponsor_party, sponsor_state, introduced_date,
      latest_action_date, latest_action_text, update_date,
      summary, topics, stage, stage_observed_at
      FROM bills INDEXED BY idx_bills_sponsor_agg
      WHERE sponsor_bioguide_id = ?
        AND summary IS NOT NULL${ceremonialClause}
      ORDER BY latest_action_date DESC NULLS LAST, is_ceremonial ASC, stage ASC, congress ASC, rowid ASC`;
    const rs = await db.execute({ sql, args: [sponsorKey] });
    return rs.rows.map(rowToFeedBill);
  },
  ["getSponsorRecentBills"],
  { revalidate: 3600, tags: ["bills"] },
);

export type SponsorStats = {
  total: number;
  enacted: number;
  introduced: number;
  committee: number;
  floor: number;
  other_chamber: number;
  president: number;
};

export const getSponsorStats = unstable_cache(
  async (
    sponsorKey: string,
    includeCeremonial: boolean = false,
  ): Promise<SponsorStats> => {
    const db = getDb();
    const ceremonialClause = includeCeremonial
      ? ""
      : " AND (is_ceremonial = 0 OR is_ceremonial IS NULL)";
    const rs = await db.execute({
      sql: `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN stage = 'enacted' THEN 1 ELSE 0 END) AS enacted,
          SUM(CASE WHEN stage = 'introduced' THEN 1 ELSE 0 END) AS introduced,
          SUM(CASE WHEN stage = 'committee' THEN 1 ELSE 0 END) AS committee,
          SUM(CASE WHEN stage = 'floor' THEN 1 ELSE 0 END) AS floor_count,
          SUM(CASE WHEN stage = 'other_chamber' THEN 1 ELSE 0 END) AS other_chamber,
          SUM(CASE WHEN stage = 'president' THEN 1 ELSE 0 END) AS president
        FROM bills INDEXED BY idx_bills_sponsor_agg
        WHERE sponsor_bioguide_id = ?${ceremonialClause}`,
      args: [sponsorKey],
    });
    const r = rs.rows[0];
    return {
      total: Number(r?.total ?? 0),
      enacted: Number(r?.enacted ?? 0),
      introduced: Number(r?.introduced ?? 0),
      committee: Number(r?.committee ?? 0),
      floor: Number(r?.floor_count ?? 0),
      other_chamber: Number(r?.other_chamber ?? 0),
      president: Number(r?.president ?? 0),
    };
  },
  ["getSponsorStats"],
  { revalidate: 3600, tags: ["bills"] },
);

export type SponsorTopic = { topic: string; count: number };

export const getSponsorTopTopics = unstable_cache(
  async (
    sponsorKey: string,
    limit = 3,
    includeCeremonial: boolean = false,
  ): Promise<SponsorTopic[]> => {
    const db = getDb();
    const ceremonialClause = includeCeremonial
      ? ""
      : " AND (is_ceremonial = 0 OR is_ceremonial IS NULL)";
    const rs = await db.execute({
      sql: `SELECT topics FROM bills INDEXED BY idx_bills_sponsor_topics
            WHERE sponsor_bioguide_id = ?
              AND topics IS NOT NULL${ceremonialClause}`,
      args: [sponsorKey],
    });
    const counts = new Map<string, number>();
    for (const row of rs.rows) {
      const raw = row.topics as string | null;
      if (!raw) continue;
      try {
        const arr = JSON.parse(raw) as unknown;
        if (!Array.isArray(arr)) continue;
        for (const t of arr) {
          if (typeof t !== "string") continue;
          counts.set(t, (counts.get(t) ?? 0) + 1);
        }
      } catch {
        continue;
      }
    }
    return [...counts.entries()]
      .map(([topic, count]) => ({ topic, count }))
      .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic))
      .slice(0, limit);
  },
  ["getSponsorTopTopics"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 630 — the member card's data bundle, extracted from an inlined IIFE in
// app/members/page.tsx because this HO makes it two-consumer (the /members
// browser and the dashboard's Absence Watch band), which is the promotion bar.
//
// It is a pure ASSEMBLY over five already-cached helpers and deliberately carries
// no cache of its own: each part keeps its own key/TTL/tag, so a `bills` flush
// still reaches stats/topics/recent-bills and a `committees` flush still reaches
// the roster, exactly as before. Wrapping the bundle would have invented a sixth
// cache entry whose invalidation is the intersection of five different tags.
//
// The shape is the SponsorExpandedPanel prop set, minus the identity scalars the
// caller already holds (name/party/state/chamber/palestine*) — those differ per
// consumer and neither one needs them re-fetched.
export type MemberCardExpansion = {
  key: string;
  stats: SponsorStats;
  topics: SponsorTopic[];
  recentBills: FeedBill[];
  committees: MemberCommitteeRow[];
  affiliations: MemberAffiliation[];
};

export async function getMemberCardExpansion(
  bioguideId: string,
  includeCeremonial: boolean,
): Promise<MemberCardExpansion> {
  const [stats, topics, recentBills, committees, affiliations] = await Promise.all([
    getSponsorStats(bioguideId, includeCeremonial),
    getSponsorTopTopics(bioguideId, 3, includeCeremonial),
    getSponsorRecentBills(bioguideId, includeCeremonial),
    getMemberCommittees(bioguideId),
    getMemberAffiliations(bioguideId),
  ]);
  return { key: bioguideId, stats, topics, recentBills, committees, affiliations };
}

function buildChangesWhere(
  filters: FeedFilters,
  days: number,
  dashboard?: DashboardFilters,
): {
  clauses: string[];
  args: (string | number)[];
} {
  const { stage: _ignored, ...rest } = filters;
  const { clauses, args } = buildFeedWhere(rest);
  clauses.push("stage_observed_at IS NOT NULL");
  clauses.push(`stage_observed_at > datetime('now', '-${days} days')`);
  // Dashboard click-to-filter (handoff 56). Stage matches transitions
  // involving that stage in either direction; topic uses the json_each
  // EXISTS pattern shared with the other dashboard helpers.
  if (dashboard?.stage) {
    clauses.push("(stage = ? OR previous_stage = ?)");
    args.push(dashboard.stage, dashboard.stage);
  }
  if (dashboard?.topic) {
    clauses.push(
      "EXISTS (SELECT 1 FROM json_each(bills.topics) WHERE value = ?)",
    );
    args.push(dashboard.topic);
  }
  return { clauses, args };
}

export const getStageChanges = unstable_cache(
  async (
    filters: FeedFilters,
    days = 7,
    limit = 200,
    dashboard?: DashboardFilters,
  ): Promise<FeedBill[]> => {
    const db = getDb();
    const { clauses, args } = buildChangesWhere(filters, days, dashboard);
    args.push(limit);

    const sql = `SELECT id, congress, bill_type, bill_number, title,
      sponsor_name, sponsor_party, sponsor_state, introduced_date,
      latest_action_date, latest_action_text, update_date,
      summary, topics, stage, previous_stage, stage_observed_at,
      ${SPONSOR_ENRICH_SELECT},
      ${MENTION_SELECT}
      FROM bills INDEXED BY idx_bills_stage_observed_at
      -- HO 241: forced — Turso blocks ANALYZE so the planner else picks idx_bills_is_ceremonial and scans ~all rows (~20s). buildChangesWhere always constrains stage_observed_at.
      ${MENTION_SUBQUERY}
      ${SPONSOR_ENRICH_JOIN}
      WHERE ${clauses.join(" AND ")}
      ORDER BY stage_observed_at DESC
      LIMIT ?`;

    const rs = await db.execute({ sql, args });
    return rs.rows.map((r) => ({
      ...rowToFeedBill(r),
      previous_stage: (r.previous_stage as string | null) ?? null,
      stage_observed_at: (r.stage_observed_at as string | null) ?? null,
    }));
  },
  ["getStageChanges"],
  { revalidate: 3600, tags: ["bills", "news-breaking", "members"] },
);

export const getStageChangesCount = unstable_cache(
  async (
    filters: FeedFilters,
    days = 7,
    dashboard?: DashboardFilters,
  ): Promise<FeedCount> => {
    const db = getDb();
    const { clauses: filteredClauses, args: filteredArgs } = buildChangesWhere(
      filters,
      days,
      dashboard,
    );
    // `total` here is "all changes inside the active filter context" — the
    // ACTIVITY tab badge consumes .total, so the dashboard-filter slice has
    // to ride into both the total and the filtered query for the badge to
    // rebase alongside the rows. /changes never passes `dashboard`, so its
    // behavior is unchanged.
    const { clauses: totalClauses, args: totalArgs } = buildChangesWhere(
      {},
      days,
      dashboard,
    );
    // HO 241: force idx_bills_stage_observed_at on both counts — Turso blocks
    // ANALYZE so the planner else scans via idx_bills_is_ceremonial (~20s).
    // buildChangesWhere always constrains stage_observed_at, so it always applies.
    const totalRs = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_stage_observed_at WHERE ${totalClauses.join(" AND ")}`,
      args: totalArgs,
    });
    const filteredRs = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_stage_observed_at WHERE ${filteredClauses.join(" AND ")}`,
      args: filteredArgs,
    });
    return {
      total: Number(totalRs.rows[0]?.n ?? 0),
      filtered: Number(filteredRs.rows[0]?.n ?? 0),
    };
  },
  ["getStageChangesCount"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 232: bills that reached `enacted` in the last 7 days, for the dashboard
// ENACTED THIS WEEK banner. Cached + tag "bills" (flushed by the sync cron's
// revalidateTag). RECORD (HO 667): this was one of TWO consumers of the shared
// queryEnactedThisWeek predicate — the other was the cron's raw read in
// lib/dashboard-lead.ts, which existed precisely because it ran before
// revalidateTag("bills") and a cached read would have been stale. That path was
// retired at HO 667, so this is now the predicate's only consumer.
export const getEnactedThisWeek = unstable_cache(
  async (): Promise<EnactedBill[]> => {
    const db = getDb();
    return queryEnactedThisWeek(db);
  },
  ["getEnactedThisWeek"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 283: prior-week (days 7–14 ago) counterparts to the weekly band's three
// this-week aggregates — ENACTED, NEW BILLS, TRANSITIONS — for the WoW deltas.
// Each mirrors its this-week predicate EXACTLY (so the delta is a true like-for-
// like change), shifted to the immediately preceding 7-day window:
//   - enacted: queryEnactedPriorWeekCount (shares the enacted-this-week predicate)
//   - new bills: same non-ceremonial introduced_date slice as getNewBillsThisWeekCount
//   - transitions: buildChangesWhere({}, 14) — the IDENTICAL predicate to
//     getStageChangesCount (summary + non-ceremonial + stage_observed_at) — capped
//     to (-14d, -7d] so it can't drift from the this-week count.
// One cached read (three COUNTs); tag "bills" so the sync cron flushes it.
export const getWeeklyBandPriorWeek = unstable_cache(
  async (): Promise<{
    enacted: number;
    newBills: number;
    transitions: number;
  }> => {
    const db = getDb();
    const { clauses: txClauses, args: txArgs } = buildChangesWhere({}, 14);
    txClauses.push("stage_observed_at <= datetime('now', '-7 days')");
    const [enacted, newBillsRs, txRs] = await Promise.all([
      queryEnactedPriorWeekCount(db),
      db.execute(
        `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_introduced_date
         WHERE (is_ceremonial = 0 OR is_ceremonial IS NULL)
           AND introduced_date IS NOT NULL
           AND introduced_date > date('now', '-14 days')
           AND introduced_date <= date('now', '-7 days')`,
      ),
      db.execute({
        sql: `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_stage_observed_at WHERE ${txClauses.join(" AND ")}`,
        args: txArgs,
      }),
    ]);
    return {
      enacted,
      newBills: Number(newBillsRs.rows[0]?.n ?? 0),
      // HO 654 — UNREAD as of this HO, and left in place deliberately. The
      // TRANSITIONS OBSERVED strip no longer renders a week-over-week delta
      // (neither clock yields a correct one), so nothing consumes this field.
      // It is NOT an oversight to wire back: the other two fields still serve
      // ENACTED and NEW BILLS, so the query stays, and a display commit does
      // not delete a query.
      transitions: Number(txRs.rows[0]?.n ?? 0),
    };
  },
  ["getWeeklyBandPriorWeek"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 286: this-week + prior-week committee-meeting counts for the weekly band's
// fourth metric (HEARINGS) and its WoW delta. Trailing-7-day windows matching
// the band's other metrics — this week is getRecentMeetings' [now-7d, now)
// bound (held meetings only, so upcoming calendar entries don't inflate it),
// prior is the immediately preceding [now-14d, now-7d). meeting_date is ISO-UTC,
// so bound with JS ISO strings exactly like getRecentMeetings — a like-for-like
// lexical compare (NOT datetime('now'), whose space-separated form mis-sorts
// against the stored 'T'/'Z' timestamps). Tag "meetings" (the committee-meetings
// cron flushes it, HO 754), NOT "bills". Prior-week data is retained back to
// 2025-01, so the delta is real, never a fabricated ±0. HO 754: a row Congress.gov
// no longer lists (absent_upstream_at) is not counted, here or in the breakdown and
// history below.
export const getWeeklyBandHearings = unstable_cache(
  async (): Promise<{ thisWeek: number; priorWeek: number }> => {
    const db = getDb();
    const now = new Date().toISOString();
    const d7 = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const d14 = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const countWindow = (lo: string, hi: string) =>
      db.execute({
        sql: `SELECT COUNT(*) AS n FROM committee_meetings
              WHERE meeting_date IS NOT NULL
                AND meeting_date < ? AND meeting_date >= ?
                AND absent_upstream_at IS NULL`,
        args: [hi, lo],
      });
    const [thisRs, priorRs] = await Promise.all([
      countWindow(d7, now),
      countWindow(d14, d7),
    ]);
    return {
      thisWeek: Number(thisRs.rows[0]?.n ?? 0),
      priorWeek: Number(priorRs.rows[0]?.n ?? 0),
    };
  },
  ["getWeeklyBandHearings"],
  { revalidate: 3600, tags: ["meetings"] },
);

// ── HO 365: weekly-band rich hover-card data ──────────────────────────────
// All running-week breakdowns use the SAME trailing-7d windows as the strip
// headline helpers (per the approved plan — NOT calendar week-to-date), so each
// breakdown SUMS to its headline metric. Two of these hit the fat `bills` table
// and MUST keep their INDEXED BY hint (the statless planner else mis-plans to a
// MULTI-INDEX OR and cold-500s through unstable_cache).

// STAGE TRANSITIONS "where they went": destination-stage split of the SAME
// predicate as getStageChangesCount({},7) — buildChangesWhere({},7) + GROUP BY
// stage, forced onto idx_bills_stage_observed_at — so the rows sum to the
// headline .total. Returns a sparse stage→count map; the card renders the fixed
// 5-row ladder (committee/floor/other_chamber/president/enacted) reading 0 for
// absent stages.
export const getWeeklyBandTransitionLadder = unstable_cache(
  async (): Promise<Record<string, number>> => {
    const db = getDb();
    const { clauses, args } = buildChangesWhere({}, 7);
    const rs = await db.execute({
      sql: `SELECT stage, COUNT(*) AS n FROM bills INDEXED BY idx_bills_stage_observed_at
            WHERE ${clauses.join(" AND ")} GROUP BY stage`,
      args,
    });
    const out: Record<string, number> = {};
    for (const r of rs.rows) {
      if (r.stage != null) out[r.stage as string] = Number(r.n);
    }
    return out;
  },
  ["getWeeklyBandTransitionLadder"],
  { revalidate: 3600, tags: ["bills"] },
);

// NEW BILLS "by chamber" + top-3 topics, over the SAME trailing-7d introductions
// window as getNewBillsThisWeekCount (non-ceremonial, INDEXED BY
// idx_bills_introduced_date). house+senate sum to that headline (all 8 bill_type
// values are house/senate, no orphan). topTopics returns RAW topic enum values +
// counts; the card formats them via topicLabel() (kept out of this server module).
export type WeeklyBandNewBills = {
  house: number;
  senate: number;
  topTopics: { topic: string; n: number }[];
};
export const getWeeklyBandNewBillsBreakdown = unstable_cache(
  async (): Promise<WeeklyBandNewBills> => {
    const db = getDb();
    const [chRs, topRs] = await Promise.all([
      db.execute(
        `SELECT
           SUM(CASE WHEN bill_type IN (${HOUSE_BILL_TYPES}) THEN 1 ELSE 0 END) AS house,
           SUM(CASE WHEN bill_type IN (${SENATE_BILL_TYPES}) THEN 1 ELSE 0 END) AS senate
         FROM bills INDEXED BY idx_bills_introduced_date
         WHERE (is_ceremonial = 0 OR is_ceremonial IS NULL)
           AND introduced_date IS NOT NULL
           AND introduced_date > date('now', '-7 days')`,
      ),
      db.execute(
        `SELECT je.value AS topic, COUNT(*) AS n
         FROM bills b INDEXED BY idx_bills_introduced_date, json_each(b.topics) je
         WHERE (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)
           AND b.introduced_date IS NOT NULL
           AND b.introduced_date > date('now', '-7 days')
           AND b.topics IS NOT NULL
         GROUP BY je.value ORDER BY n DESC LIMIT 3`,
      ),
    ]);
    return {
      house: Number(chRs.rows[0]?.house ?? 0),
      senate: Number(chRs.rows[0]?.senate ?? 0),
      topTopics: topRs.rows.map((r) => ({
        topic: r.topic as string,
        n: Number(r.n),
      })),
    };
  },
  ["getWeeklyBandNewBillsBreakdown"],
  { revalidate: 3600, tags: ["bills"] },
);

// The complete 9→3 meeting_type bucket map (HO 364 probe — the spec draft dropped
// Closed Hearing + Closed Markup Session; this covers all 9 distinct values, no
// orphan). Shared constant so the bucketing lives in one place.
const MEETING_TYPE_BUCKETS: Record<string, "HEARINGS" | "MARKUPS" | "BUSINESS"> =
  {
    Hearing: "HEARINGS",
    "Open Hearing": "HEARINGS",
    "Closed Hearing": "HEARINGS",
    Markup: "MARKUPS",
    "Open Markup Session": "MARKUPS",
    "Closed Markup Session": "MARKUPS",
    Meeting: "BUSINESS",
    "Open Business Meeting": "BUSINESS",
    "Closed Business Meeting": "BUSINESS",
  };

// HEARINGS "by type" + chamber, over the SAME [now-7d, now) ISO window as
// getWeeklyBandHearings (so byType sums to that headline; byChamber too — chamber
// is house|senate). committee_meetings is small + indexed on (meeting_date) — no
// fat-table hint needed.
export type WeeklyBandHearingBreakdown = {
  byType: { HEARINGS: number; MARKUPS: number; BUSINESS: number };
  byChamber: { house: number; senate: number };
};
export const getWeeklyBandHearingBreakdown = unstable_cache(
  async (): Promise<WeeklyBandHearingBreakdown> => {
    const db = getDb();
    const now = new Date().toISOString();
    const d7 = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const rs = await db.execute({
      sql: `SELECT meeting_type, chamber, COUNT(*) AS n FROM committee_meetings
            WHERE meeting_date IS NOT NULL AND meeting_date < ? AND meeting_date >= ?
              AND absent_upstream_at IS NULL
            GROUP BY meeting_type, chamber`,
      args: [now, d7],
    });
    const byType = { HEARINGS: 0, MARKUPS: 0, BUSINESS: 0 };
    const byChamber = { house: 0, senate: 0 };
    for (const r of rs.rows) {
      const n = Number(r.n);
      const bucket = MEETING_TYPE_BUCKETS[r.meeting_type as string];
      if (bucket) byType[bucket] += n;
      const ch = r.chamber as string;
      if (ch === "house") byChamber.house += n;
      else if (ch === "senate") byChamber.senate += n;
    }
    return { byType, byChamber };
  },
  ["getWeeklyBandHearingBreakdown"],
  { revalidate: 3600, tags: ["meetings"] },
);

// Sparkline history: the up-to-7 most-recent FINALIZED reports, oldest→newest.
// enacted/newBills/transitions read the FROZEN report columns; hearings is counted
// live per each report's [week_start, week_end] from committee_meetings (one
// grouped query over the span, bucketed in JS — small table, immutable past weeks
// so no drift). The card appends the running-week live headline as the 8th point.
export type WeeklyBandHistoryPoint = {
  weekStart: string;
  enacted: number;
  newBills: number;
  transitions: number;
  hearings: number;
};
export const getWeeklyBandHistory = unstable_cache(
  async (): Promise<WeeklyBandHistoryPoint[]> => {
    const db = getDb();
    const rep = await db.execute(
      `SELECT week_start, week_end, laws_count, intro_count, moves_count
       FROM reports ORDER BY week_start DESC LIMIT 7`,
    );
    const rows = rep.rows.slice().reverse(); // oldest → newest
    if (rows.length === 0) return [];
    const minStart = rows[0]!.week_start as string;
    const maxEnd = rows[rows.length - 1]!.week_end as string;
    const endExcl = new Date(`${maxEnd}T00:00:00Z`);
    endExcl.setUTCDate(endExcl.getUTCDate() + 1);
    const mtg = await db.execute({
      sql: `SELECT substr(meeting_date, 1, 10) AS d, COUNT(*) AS n
            FROM committee_meetings
            WHERE meeting_date >= ? AND meeting_date < ?
              AND absent_upstream_at IS NULL
            GROUP BY d`,
      args: [minStart, endExcl.toISOString().slice(0, 10)],
    });
    const perDay = new Map<string, number>();
    for (const r of mtg.rows) perDay.set(r.d as string, Number(r.n));
    return rows.map((r) => {
      const ws = r.week_start as string;
      const we = r.week_end as string;
      let hearings = 0;
      for (const [d, n] of perDay) if (d >= ws && d <= we) hearings += n;
      return {
        weekStart: ws,
        enacted: Number(r.laws_count ?? 0),
        newBills: Number(r.intro_count ?? 0),
        transitions: Number(r.moves_count ?? 0),
        hearings,
      };
    });
  },
  ["getWeeklyBandHistory"],
  { revalidate: 3600, tags: ["reports", "meetings"] },
);

// Most-recent enacted bill, for the ENACTED card's 0-week degrade
// (NONE REACHED THE PRESIDENT · LAST ENACTED …). latest_action_date is the
// enactment-date proxy (HO 364 probe). LIMIT 1, low cost.
export type MostRecentEnacted = {
  billType: string;
  billNumber: number;
  date: string;
} | null;
export const getMostRecentEnacted = unstable_cache(
  async (): Promise<MostRecentEnacted> => {
    const db = getDb();
    const rs = await db.execute(
      `SELECT bill_type, bill_number, latest_action_date FROM bills
       WHERE stage = 'enacted' AND latest_action_date IS NOT NULL
       ORDER BY latest_action_date DESC LIMIT 1`,
    );
    const r = rs.rows[0];
    if (!r) return null;
    return {
      billType: r.bill_type as string,
      billNumber: r.bill_number as number,
      date: r.latest_action_date as string,
    };
  },
  ["getMostRecentEnacted"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 335: getStaleCount deleted as dead code — grep-confirmed zero callers (its
// /stale count-badge consumer was removed in HO 323 and the call deleted in HO
// 326; the function was left orphaned). HO 335 first proposed forcing a new
// idx_bills_stale_count here, but the Group-D rule wins: a dead query gets
// deleted, not indexed (and the index isn't created — nothing maintains write
// cost for an uncalled COUNT). This closes the HO 241 banked /stale-count loop by
// removal. getStaleBills (the live /stale row list) is unaffected — it keeps its
// own idx_bills_latest_action hint and shares buildStaleWhere below.

function rowToFeedBill(r: Record<string, unknown>): FeedBill {
  return {
    id: r.id as string,
    congress: r.congress as number,
    bill_type: r.bill_type as string,
    bill_number: r.bill_number as number,
    title: r.title as string,
    sponsor_name: (r.sponsor_name as string | null) ?? null,
    sponsor_party: (r.sponsor_party as string | null) ?? null,
    sponsor_state: (r.sponsor_state as string | null) ?? null,
    introduced_date: (r.introduced_date as string | null) ?? null,
    latest_action_date: (r.latest_action_date as string | null) ?? null,
    latest_action_text: (r.latest_action_text as string | null) ?? null,
    update_date: r.update_date as string,
    summary: (r.summary as string | null) ?? null,
    topics: (r.topics as string | null) ?? null,
    stage: (r.stage as string | null) ?? null,
    // HO 125: pulled into every feed-shape query so the StagePillStrip can
    // render the current pill's time-since. Undefined-safe so callers that
    // don't yet SELECT the column degrade to no-time on the current pill.
    stage_observed_at:
      r.stage_observed_at === undefined
        ? null
        : ((r.stage_observed_at as string | null) ?? null),
    // HO 130: same undefined-safe pattern — defaults to 0 if the caller
    // didn't SELECT mention_count_7d (a getBillById caller, for example).
    mentionCount7d:
      r.mention_count_7d === undefined
        ? 0
        : Number(r.mention_count_7d ?? 0),
    // HO 188: undefined-safe — feed queries that don't SELECT these degrade
    // to null (link/count omitted) rather than breaking.
    sponsor_bioguide_id:
      r.sponsor_bioguide_id === undefined
        ? null
        : ((r.sponsor_bioguide_id as string | null) ?? null),
    cosponsor_count:
      r.cosponsor_count === undefined
        ? null
        : r.cosponsor_count === null
          ? null
          : Number(r.cosponsor_count),
    // HO 192: undefined-safe — only getFeedBills SELECTs it.
    sponsor_depiction_url:
      r.sponsor_depiction_url === undefined
        ? null
        : ((r.sponsor_depiction_url as string | null) ?? null),
    // HO 194: undefined-safe — only getFeedBills SELECTs these.
    sponsor_first_name:
      r.sponsor_first_name === undefined
        ? null
        : ((r.sponsor_first_name as string | null) ?? null),
    sponsor_last_name:
      r.sponsor_last_name === undefined
        ? null
        : ((r.sponsor_last_name as string | null) ?? null),
    sponsor_district:
      r.sponsor_district === undefined || r.sponsor_district === null
        ? null
        : Number(r.sponsor_district),
    // HO 371: undefined-safe — only getStaleBills SELECTs the EXISTS column
    // (returns 0/1). Other feed queries leave it undefined → no HEARD badge.
    heard: r.heard === undefined ? undefined : Boolean(r.heard),
  };
}

export async function getBillById(id: string): Promise<BillDetail | null> {
  const db = getDb();
  const rs = await db.execute({
    // HO 507: the redesigned /bill/[id] hero metabox renders the cosponsor
    // support bar + the sponsor member-link, and the shared stage bar wants the
    // true stage-change date — all three are plain bills columns (no JOIN), so
    // add them to the point lookup rather than firing a second read.
    sql: `SELECT id, congress, bill_type, bill_number, title,
      sponsor_name, sponsor_party, sponsor_state, sponsor_bioguide_id,
      cosponsor_count,
      introduced_date, latest_action_date, latest_action_text, update_date,
      summary, summary_model, summary_updated_at, topics, stage, stage_observed_at,
      raw_json
      FROM bills WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const r = rs.rows[0];
  if (!r) return null;
  return {
    id: r.id as string,
    congress: r.congress as number,
    bill_type: r.bill_type as string,
    bill_number: r.bill_number as number,
    title: r.title as string,
    sponsor_name: (r.sponsor_name as string | null) ?? null,
    sponsor_party: (r.sponsor_party as string | null) ?? null,
    sponsor_state: (r.sponsor_state as string | null) ?? null,
    sponsor_bioguide_id: (r.sponsor_bioguide_id as string | null) ?? null,
    cosponsor_count: (r.cosponsor_count as number | null) ?? null,
    introduced_date: (r.introduced_date as string | null) ?? null,
    latest_action_date: (r.latest_action_date as string | null) ?? null,
    latest_action_text: (r.latest_action_text as string | null) ?? null,
    update_date: r.update_date as string,
    summary: (r.summary as string | null) ?? null,
    summary_model: (r.summary_model as string | null) ?? null,
    summary_updated_at: (r.summary_updated_at as string | null) ?? null,
    topics: (r.topics as string | null) ?? null,
    stage: (r.stage as string | null) ?? null,
    stage_observed_at: (r.stage_observed_at as string | null) ?? null,
    raw_json: r.raw_json as string,
  };
}

// HO 356 (A2): per-user. Reads the session internally (call sites unchanged);
// anonymous → false. Composite-PK point lookup.
export async function isInWatchlist(billId: string): Promise<boolean> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return false;
  const db = getDb();
  const rs = await db.execute({
    sql: "SELECT 1 FROM watchlist WHERE user_id = ? AND bill_id = ? LIMIT 1",
    args: [userId, billId],
  });
  return rs.rows.length > 0;
}

// HO 127 — bulk read of every watched bill_id, so list pages render each row's
// ★/☆ glyph without an N-query fan-out. HO 356: scoped to the signed-in user,
// read from the session INTERNALLY so the 10 call sites stay unchanged;
// anonymous → [] (empty stars, no error). NOT unstable_cache anymore: that
// helper has no request-scoped cookie access, and a global cache would leak one
// user's stars to another. The query is tiny (`WHERE user_id = ?` on the PK), so
// uncached is cheap; the 10s boundedFetch abort (HO 238) still applies. Returns
// an array (callers Set-ify at the call site).
export async function getWatchedBillIds(): Promise<string[]> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return [];
  const db = getDb();
  const rs = await db.execute({
    sql: "SELECT bill_id FROM watchlist WHERE user_id = ?",
    args: [userId],
  });
  return rs.rows.map((r) => r.bill_id as string);
}

// HO 356: write helpers take an explicit userId (the /api/watchlist route reads
// the session and passes session.user.id). The read/write asymmetry is
// deliberate — reads self-resolve the session, writes are handed the id.
export async function addToWatchlist(
  userId: string,
  billId: string,
): Promise<void> {
  const db = getDb();
  await db.execute({
    sql: "INSERT OR IGNORE INTO watchlist (user_id, bill_id, added_at) VALUES (?, ?, ?)",
    args: [userId, billId, new Date().toISOString()],
  });
}

export async function removeFromWatchlist(
  userId: string,
  billId: string,
): Promise<void> {
  const db = getDb();
  await db.execute({
    sql: "DELETE FROM watchlist WHERE user_id = ? AND bill_id = ?",
    args: [userId, billId],
  });
}

export type ClusterStat = {
  id: string;
  name: string;
  description: string;
  count: number;
  exampleTitle: string | null;
  pastCommittee: number;
  enacted: number;
  ceremonial: number;
};

// Returns one row per pattern (zero-counts included), sorted by count DESC.
// Single GROUP BY scan aggregates count + stage-progression + ceremonial in
// one pass; per-id example title lookup runs only for non-empty clusters.
export const getClusterStats = unstable_cache(
  async (): Promise<ClusterStat[]> => {
    const db = getDb();
    // HO 340: force the covering idx_bills_cluster_agg (cluster_id, is_ceremonial,
    // stage). The SUMs read stage + is_ceremonial, both in the index, so the
    // GROUP BY over the clustered rows goes index-only + pre-ordered by cluster_id
    // (no row-fetch, no temp b-tree) — ~4.7s cold → tens of ms. Shares the index
    // with getUnmatchedClusterCount above; this agg is cached so it doesn't 500 on
    // its own, but it rides /patterns' Promise.all and the fix is free here.
    const aggRs = await db.execute(
      // HO 347: past_committee is the FILLER-WATCH definition — stage IN
      // (floor, other_chamber, president), enacted EXCLUDED (it became law, it
      // didn't merely advance). Matches the HO 344/345 diagnostics and the
      // /stale stage-led group (HO 350). The covering idx_bills_cluster_agg
      // carries stage, so the IN-list stays index-only.
      `SELECT cluster_id,
              COUNT(*) AS total,
              SUM(CASE WHEN stage IN ('floor','other_chamber','president') THEN 1 ELSE 0 END) AS past_committee,
              SUM(CASE WHEN stage = 'enacted' THEN 1 ELSE 0 END) AS enacted,
              SUM(CASE WHEN is_ceremonial = 1 THEN 1 ELSE 0 END) AS ceremonial
       FROM bills INDEXED BY idx_bills_cluster_agg WHERE cluster_id IS NOT NULL GROUP BY cluster_id`,
    );
    type Agg = { total: number; pastCommittee: number; enacted: number; ceremonial: number };
    const aggByPattern = new Map<string, Agg>();
    for (const r of aggRs.rows) {
      aggByPattern.set(r.cluster_id as string, {
        total: Number(r.total ?? 0),
        pastCommittee: Number(r.past_committee ?? 0),
        enacted: Number(r.enacted ?? 0),
        ceremonial: Number(r.ceremonial ?? 0),
      });
    }

    const result: ClusterStat[] = [];
    for (const p of CLUSTER_PATTERNS) {
      const agg = aggByPattern.get(p.id) ?? {
        total: 0,
        pastCommittee: 0,
        enacted: 0,
        ceremonial: 0,
      };
      let exampleTitle: string | null = null;
      if (agg.total > 0) {
        const ex = await db.execute({
          sql: `SELECT title FROM bills
                WHERE cluster_id = ?
                ORDER BY latest_action_date DESC NULLS LAST, id DESC
                LIMIT 1`,
          args: [p.id],
        });
        exampleTitle = (ex.rows[0]?.title as string | null) ?? null;
      }
      result.push({
        id: p.id,
        name: p.name,
        description: p.description,
        count: agg.total,
        exampleTitle,
        pastCommittee: agg.pastCommittee,
        enacted: agg.enacted,
        ceremonial: agg.ceremonial,
      });
    }
    return result.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  },
  ["getClusterStats"],
  { revalidate: 3600, tags: ["bills"] },
);

// HO 348 — Filler Watch strip on /patterns. The four CEREMONIAL / NON-BINDING
// patterns ONLY (cra-disapproval is a real tool, excluded). One selective scan
// over the ~1,225 clustered rows (cluster_id IN seek, then a small row-fetch for
// sponsor_party — fine at this volume). past_committee is the filler-watch
// definition (stage IN floor/other_chamber/president, enacted excluded); the
// caller derives died-in-committee = filed − past_committee − enacted, and the
// party split from d/r/i (NULL sponsor_party dropped, non-D/R folded to IND).
export const FILLER_WATCH_PATTERNS = [
  "awareness-designation",
  "honoring-resolution",
  "facility-naming",
  "sense-of-congress",
] as const;

export type FillerWatchData = {
  filed: number;
  pastCommittee: number;
  enacted: number;
  nonBinding: number; // non-facility of the four (can't become law by nature)
  d: number;
  r: number;
  i: number;
};

export const getFillerWatch = unstable_cache(
  async (): Promise<FillerWatchData> => {
    const db = getDb();
    const placeholders = FILLER_WATCH_PATTERNS.map(() => "?").join(",");
    const rs = await db.execute({
      sql: `SELECT
              COUNT(*) AS filed,
              SUM(CASE WHEN stage IN ('floor','other_chamber','president') THEN 1 ELSE 0 END) AS past_committee,
              SUM(CASE WHEN stage = 'enacted' THEN 1 ELSE 0 END) AS enacted,
              SUM(CASE WHEN cluster_id <> 'facility-naming' THEN 1 ELSE 0 END) AS non_binding,
              SUM(CASE WHEN UPPER(TRIM(sponsor_party)) = 'D' THEN 1 ELSE 0 END) AS d,
              SUM(CASE WHEN UPPER(TRIM(sponsor_party)) = 'R' THEN 1 ELSE 0 END) AS r,
              SUM(CASE WHEN sponsor_party IS NOT NULL AND UPPER(TRIM(sponsor_party)) NOT IN ('D','R') THEN 1 ELSE 0 END) AS i
            FROM bills
            WHERE cluster_id IN (${placeholders})`,
      args: [...FILLER_WATCH_PATTERNS],
    });
    const row = rs.rows[0];
    return {
      filed: Number(row?.filed ?? 0),
      pastCommittee: Number(row?.past_committee ?? 0),
      enacted: Number(row?.enacted ?? 0),
      nonBinding: Number(row?.non_binding ?? 0),
      d: Number(row?.d ?? 0),
      r: Number(row?.r ?? 0),
      i: Number(row?.i ?? 0),
    };
  },
  ["getFillerWatch"],
  { revalidate: 3600, tags: ["bills"] },
);

export const getUnmatchedClusterCount = unstable_cache(
  async (includeCeremonial: boolean = false): Promise<number> => {
    const db = getDb();
    // Honors the active ceremonial filter so the displayed unmatched figure
    // matches what's actually visible elsewhere in the app.
    const ceremonialClause = includeCeremonial
      ? ""
      : " AND (is_ceremonial = 0 OR is_ceremonial IS NULL)";
    // HO 340: force the covering idx_bills_cluster_agg (cluster_id, is_ceremonial,
    // stage). `cluster_id IS NULL` matches ~15.1k of 16.5k rows (most bills are
    // unclustered); the old plan seeked idx_bills_cluster_id then ROW-FETCHED
    // is_ceremonial for all 15k (it's not in that index) → ~20s, tripping the 10s
    // abort, and since the populate never finishes the unstable_cache never fills →
    // a permanent /patterns 500. With is_ceremonial in the index the COUNT is
    // index-only (EXPLAIN: SCAN USING COVERING INDEX). The plain-index plan read
    // GOOD to the HO 332 EXPLAIN audit — the row-fetch cost only shows in timing.
    const rs = await db.execute(
      `SELECT COUNT(*) AS n FROM bills INDEXED BY idx_bills_cluster_agg
       WHERE cluster_id IS NULL${ceremonialClause}`,
    );
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["getUnmatchedClusterCount"],
  { revalidate: 3600, tags: ["bills"] },
);

export type PatternTopSponsor = {
  name: string;
  party: string | null;
  count: number;
};

export type PatternDrilldown = {
  topSponsors: PatternTopSponsor[];
  recentBills: FeedBill[];
  headline: {
    total: number;
    pastCommittee: number;
    enacted: number;
    ceremonial: number;
  };
};

// Powers the /patterns drill-in panel. Caller is expected to pass a
// CLUSTER_IDS-validated slug (use sanitizeClusterId). Tag matches the rest
// of the bills graph so a sync invalidates this alongside everything else.
export const getClusterDrilldown = unstable_cache(
  async (clusterId: string): Promise<PatternDrilldown> => {
    const db = getDb();

    const [headlineRs, sponsorsRs, recentRs] = await Promise.all([
      db.execute({
        // HO 347: past_committee = stage IN (floor, other_chamber, president),
        // enacted EXCLUDED — same filler-watch definition as getClusterStats so
        // the drill-in strip's "% past committee" matches the bar above it.
        sql: `SELECT COUNT(*) AS total,
                     SUM(CASE WHEN stage IN ('floor','other_chamber','president') THEN 1 ELSE 0 END) AS past_committee,
                     SUM(CASE WHEN stage = 'enacted' THEN 1 ELSE 0 END) AS enacted,
                     SUM(CASE WHEN is_ceremonial = 1 THEN 1 ELSE 0 END) AS ceremonial
              FROM bills WHERE cluster_id = ?`,
        args: [clusterId],
      }),
      db.execute({
        // HO 199: dedupe by the stable bioguide (was GROUP BY sponsor_name,
        // sponsor_party — which split a member whose bills carry two name
        // spellings under one bioguide, same bug as the scatter). MAX(...)
        // keeps the "Last, First [bracket]" shape this panel's shortSponsor()
        // expects (members.name is directOrder and wouldn't shorten) while
        // collapsing to one row per bioguide. No null-bioguide bills exist, so
        // gating on bioguide drops nothing.
        sql: `SELECT MAX(sponsor_name) AS name, MAX(sponsor_party) AS party,
                     COUNT(*) AS n
              FROM bills
              WHERE cluster_id = ? AND sponsor_bioguide_id IS NOT NULL
              GROUP BY sponsor_bioguide_id
              ORDER BY n DESC
              LIMIT 5`,
        args: [clusterId],
      }),
      db.execute({
        sql: `SELECT id, congress, bill_type, bill_number, title,
                     sponsor_name, sponsor_party, sponsor_state, introduced_date,
                     latest_action_date, latest_action_text, update_date,
                     summary, topics, stage, stage_observed_at
              FROM bills
              WHERE cluster_id = ?
              ORDER BY latest_action_date DESC NULLS LAST, id DESC
              LIMIT 10`,
        args: [clusterId],
      }),
    ]);

    const headlineRow = headlineRs.rows[0];
    return {
      topSponsors: sponsorsRs.rows.map((r) => ({
        name: r.name as string,
        party: (r.party as string | null) ?? null,
        count: Number(r.n ?? 0),
      })),
      recentBills: recentRs.rows.map(rowToFeedBill),
      headline: {
        total: Number(headlineRow?.total ?? 0),
        pastCommittee: Number(headlineRow?.past_committee ?? 0),
        enacted: Number(headlineRow?.enacted ?? 0),
        ceremonial: Number(headlineRow?.ceremonial ?? 0),
      },
    };
  },
  ["getClusterDrilldown"],
  { revalidate: 3600, tags: ["bills"] },
);

// ---- /search global search (HO 129) -----------------------------------

// HO 774: both live in lib/search-tabs.ts, which imports nothing, so the client
// components/SearchTabs.tsx imports them without bundling this module's graph.
export { SEARCH_TABS };
export type { SearchTab };
const SEARCH_TABS_SET = new Set<string>(SEARCH_TABS);

const SEARCH_Q_MAX = 200;

export function sanitizeQ(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().slice(0, SEARCH_Q_MAX);
}

export function sanitizeSearchTab(
  raw: string | null | undefined,
): SearchTab {
  if (raw && SEARCH_TABS_SET.has(raw)) return raw as SearchTab;
  return "bills";
}

const SEARCH_LIMIT = 50;

// HO 336: bills search runs through the FTS5 index `bills_fts` (external content
// over title/summary/sponsor_name — see scripts/migrate.ts), NOT a LIKE. A
// leading-`%` LIKE over title/summary full-scanned the 16k corpus and cold-aborted
// past the 10s DB limit on common terms (the HO 335 /search 500); FTS turns the
// match into an index lookup. Global search ignores topic/stage/cluster/chamber
// filters; ceremonial + summary-null bills stay hidden (matches buildFeedWhere).
//
// NOTE: `id` is deliberately NOT in the FTS. Bill-id tokens (119, hr, the number)
// appear in ~every id, so prefix terms like `1*` / `119*` expand to ~the whole
// index and blow up (a "119-hr-1" search hit a 20s abort while id was indexed).
// id-substring search in global /search was already non-functional (it rode the
// same LIKE 500), so it's dropped here rather than special-cased.
//
// Build a safe FTS5 MATCH string from untrusted input: extract alphanumeric
// tokens (drops FTS operators / quotes / punctuation → injection-safe). Prefix-
// match tokens of length >= 3 (`tax*` matches taxation); 1-2 char tokens match
// exactly (a short prefix like `a*` / `1*` expands to a huge posting list).
// Implicit AND across terms, OR across the indexed columns; bm25 ranks. Returns
// null when the query has no usable tokens (caller returns empty).
export function buildBillsFtsMatch(q: string): string | null {
  const tokens = q.toLowerCase().match(/[a-z0-9]+/g);
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((t) => (t.length >= 3 ? `${t}*` : t)).join(" ");
}

// Shared FROM/WHERE: join the FTS match set back to bills by rowid, then apply
// the same visibility gate the LIKE path used (summary present, non-ceremonial).
const BILLS_FTS_FROM = `FROM bills_fts JOIN bills ON bills.rowid = bills_fts.rowid
      WHERE bills_fts MATCH ?
        AND bills.summary IS NOT NULL
        AND (bills.is_ceremonial = 0 OR bills.is_ceremonial IS NULL)`;

export const searchBillsCount = unstable_cache(
  async (q: string): Promise<number> => {
    if (!q) return 0;
    const match = buildBillsFtsMatch(q);
    if (!match) return 0;
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT COUNT(*) AS n ${BILLS_FTS_FROM}`,
      args: [match],
    });
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["searchBillsCount"],
  { revalidate: 600, tags: ["bills"] },
);

export const searchBills = unstable_cache(
  async (q: string): Promise<FeedBill[]> => {
    if (!q) return [];
    const match = buildBillsFtsMatch(q);
    if (!match) return [];
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT bills.id, bills.congress, bills.bill_type, bills.bill_number, bills.title,
                   bills.sponsor_name, bills.sponsor_party, bills.sponsor_state, bills.introduced_date,
                   bills.latest_action_date, bills.latest_action_text, bills.update_date,
                   bills.summary, bills.topics, bills.stage, bills.stage_observed_at
            ${BILLS_FTS_FROM}
            ORDER BY bm25(bills_fts)
            LIMIT ?`,
      args: [match, SEARCH_LIMIT],
    });
    return rs.rows.map(rowToFeedBill);
  },
  ["searchBills"],
  { revalidate: 600, tags: ["bills"] },
);

export type MemberSearchResult = {
  bioguide_id: string;
  name: string;
  party: string | null;
  state: string | null;
  chamber: Chamber | null;
  district: number | null;
  total: number;
};

// Matches against members.name OR state_name so "Texas" surfaces TX members.
// is_current=1 so historical members don't pollute the result list. Joined
// with the bills_agg CTE to surface the bill_count column.
export const searchMembersCount = unstable_cache(
  async (q: string): Promise<number> => {
    if (!q) return 0;
    const db = getDb();
    const like = `%${q.toLowerCase()}%`;
    const rs = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM members
            WHERE is_current = 1
              AND (LOWER(name) LIKE ? OR LOWER(state_name) LIKE ?)`,
      args: [like, like],
    });
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["searchMembersCount"],
  { revalidate: 600, tags: ["members"] },
);

export const searchMembers = unstable_cache(
  async (q: string): Promise<MemberSearchResult[]> => {
    if (!q) return [];
    const db = getDb();
    const like = `%${q.toLowerCase()}%`;
    const sql = `
      WITH bills_agg AS (
        SELECT sponsor_bioguide_id, COUNT(*) AS total
        -- HO 626: forced INDEXED BY idx_bills_sponsor_agg, mirroring billsAggCte
        -- (HO 277). This is a LEAN COPY of that CTE and it was the one the hint
        -- never reached: unhinted, the statless planner drove it off
        -- idx_bills_is_ceremonial as a NON-COVERING MULTI-INDEX OR (both the
        -- is_ceremonial=0 and IS NULL branches, then row-fetching each match).
        -- Measured by the HO 624 probe against 17,463 bills on 2026-08-07:
        -- 35,129 rows / 594.6ms unhinted vs the hinted CTE's 17,463 — 2.01x, the
        -- row-fetch doubling a non-covering OR predicts.
        -- Safe only because the query always constrains sponsor_bioguide_id
        -- (IS NOT NULL) — keep that clause if editing, or SQLite throws "no query
        -- solution". The index (sponsor_bioguide_id, is_ceremonial, stage,
        -- congress) also covers the is_ceremonial predicate, so the scan is
        -- index-only.
        FROM bills INDEXED BY idx_bills_sponsor_agg
        WHERE sponsor_bioguide_id IS NOT NULL
          AND (is_ceremonial = 0 OR is_ceremonial IS NULL)
        GROUP BY sponsor_bioguide_id
      )
      SELECT m.bioguide_id, m.name, m.party, m.state, m.chamber, m.district,
             COALESCE(b.total, 0) AS total
      FROM members m
      LEFT JOIN bills_agg b ON b.sponsor_bioguide_id = m.bioguide_id
      WHERE m.is_current = 1
        AND (LOWER(m.name) LIKE ? OR LOWER(m.state_name) LIKE ?)
      ORDER BY total DESC, m.name ASC
      LIMIT ?
    `;
    const rs = await db.execute({ sql, args: [like, like, SEARCH_LIMIT] });
    return rs.rows.map((r) => ({
      bioguide_id: r.bioguide_id as string,
      name: r.name as string,
      party: (r.party as string | null) ?? null,
      state: (r.state as string | null) ?? null,
      chamber: (r.chamber as Chamber | null) ?? null,
      district: (r.district as number | null) ?? null,
      total: Number(r.total ?? 0),
    }));
  },
  ["searchMembers"],
  { revalidate: 600, tags: ["members", "bills"] },
);

// News mentions reuse NewsMention so SearchResultsNews can render through
// the existing NewsRow component. INNER JOIN on bills (same shape as
// getBreakingNews) gives us bill_title + sponsor metadata for the row.
export const searchNewsCount = unstable_cache(
  async (q: string): Promise<number> => {
    if (!q) return 0;
    const db = getDb();
    const like = `%${q.toLowerCase()}%`;
    const rs = await db.execute({
      // HO 335: drive from the 726-row news side (HO 514; was 227). Without the
      // hint the stateless planner drives from bills via idx_bills_is_ceremonial
      // (MULTI-INDEX OR over ~16k rows). The LIKE has no usable index either way,
      // but forcing m as the driver collapses the fat-table OR to a 726-row scan
      // + bills PK join.
      sql: `SELECT COUNT(*) AS n FROM news_mentions m INDEXED BY idx_news_mentions_published
            INNER JOIN bills b ON b.id = m.bill_id
            WHERE (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)
              AND (LOWER(m.article_title) LIKE ?
                OR LOWER(m.article_summary) LIKE ?
                OR LOWER(m.source) LIKE ?)`,
      args: [like, like, like],
    });
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["searchNewsCount"],
  { revalidate: 600, tags: ["news-breaking", "bills"] },
);

export const searchNews = unstable_cache(
  async (q: string): Promise<NewsMention[]> => {
    if (!q) return [];
    const db = getDb();
    const like = `%${q.toLowerCase()}%`;
    const rs = await db.execute({
      sql: `SELECT m.id, m.bill_id, m.source, m.article_title, m.article_url,
                   m.published_at,
                   b.title AS bill_title,
                   b.sponsor_name AS bill_sponsor_name,
                   b.sponsor_party AS bill_sponsor_party
            FROM news_mentions m INDEXED BY idx_news_mentions_published
            INNER JOIN bills b ON b.id = m.bill_id
            WHERE (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)
              AND (LOWER(m.article_title) LIKE ?
                OR LOWER(m.article_summary) LIKE ?
                OR LOWER(m.source) LIKE ?)
            ORDER BY m.published_at DESC, m.id DESC
            LIMIT ?`,
      args: [like, like, like, SEARCH_LIMIT],
    });
    return rs.rows.map(rowToSearchNewsMention);
  },
  ["searchNews"],
  { revalidate: 600, tags: ["news-breaking", "bills"] },
);

// searchNews's row mapping, lifted so HO 821's point lookup below maps its row
// the same way (one mapper, not two).
function rowToSearchNewsMention(r: Record<string, unknown>): NewsMention {
  return {
    id: Number(r.id),
    billId: r.bill_id as string,
    billTitle: r.bill_title as string,
    billSponsorName: (r.bill_sponsor_name as string | null) ?? null,
    billSponsorParty: (r.bill_sponsor_party as string | null) ?? null,
    source: r.source as string,
    title: r.article_title as string,
    url: r.article_url as string,
    publishedAt: r.published_at as string,
    otherBills: [],
  };
}

// HO 821 — one news mention by its primary key, for the dashboard search's card
// (`app/api/search/card/route.ts`, `pick=news:<id>`). searchNews's columns, its
// INNER JOIN on bills (so the bill is always there: `news_mentions.bill_id` is
// NOT NULL) and its mapper. No index hint: `INDEXED BY idx_news_mentions_published`
// is searchNews's, for a LIKE scan, and would turn this primary-key read into
// one. Uncached, like getBillById: the route's response carries its own cache.
// The STEP 0 ruling's one new read (getNewsForBill reads a window of a bill's
// latest stories, so an older story /search lists would 404 through it).
export async function getNewsMentionById(id: number): Promise<NewsMention | null> {
  const db = getDb();
  const rs = await db.execute({
    sql: `SELECT m.id, m.bill_id, m.source, m.article_title, m.article_url,
                 m.published_at,
                 b.title AS bill_title,
                 b.sponsor_name AS bill_sponsor_name,
                 b.sponsor_party AS bill_sponsor_party
          FROM news_mentions m
          INNER JOIN bills b ON b.id = m.bill_id
          WHERE m.id = ?
          LIMIT 1`,
    args: [id],
  });
  const r = rs.rows[0];
  return r ? rowToSearchNewsMention(r) : null;
}

export type ReportSearchResult = {
  slug: string;
  title: string;
  week_start: string;
  snippet: string;
};

// Builds a ~140-char snippet centered on the first match of `q` in
// content_md, with surrounding markdown noise (#/*/_) collapsed to spaces.
// If the match is in title rather than body, returns the first 140 chars
// of the body anyway as fallback context.
function reportSnippet(contentMd: string, q: string): string {
  const lower = contentMd.toLowerCase();
  const needle = q.toLowerCase();
  const idx = lower.indexOf(needle);
  const start = idx >= 0 ? Math.max(0, idx - 60) : 0;
  const slice = contentMd.slice(start, start + 200);
  const cleaned = slice
    .replace(/[#*_`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 140 ? cleaned.slice(0, 140) + "…" : cleaned;
}

export const searchReportsCount = unstable_cache(
  async (q: string): Promise<number> => {
    if (!q) return 0;
    const db = getDb();
    const like = `%${q.toLowerCase()}%`;
    const rs = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM reports
            WHERE LOWER(title) LIKE ? OR LOWER(content_md) LIKE ?`,
      args: [like, like],
    });
    return Number(rs.rows[0]?.n ?? 0);
  },
  ["searchReportsCount"],
  { revalidate: 600, tags: ["reports"] },
);

export const searchReports = unstable_cache(
  async (q: string): Promise<ReportSearchResult[]> => {
    if (!q) return [];
    const db = getDb();
    const like = `%${q.toLowerCase()}%`;
    const rs = await db.execute({
      sql: `SELECT slug, title, week_start, content_md FROM reports
            WHERE LOWER(title) LIKE ? OR LOWER(content_md) LIKE ?
            ORDER BY week_start DESC
            LIMIT ?`,
      args: [like, like, SEARCH_LIMIT],
    });
    return rs.rows.map((r) => ({
      slug: r.slug as string,
      title: r.title as string,
      week_start: r.week_start as string,
      snippet: reportSnippet(r.content_md as string, q),
    }));
  },
  ["searchReports"],
  { revalidate: 600, tags: ["reports"] },
);

// HO 356 (A2): per-user watchlist, reading the session INTERNALLY (call sites
// unchanged); anonymous → []. NOT unstable_cache (no request-scoped cookies +
// no cross-user cache bleed). Folds the HO 342 drive-order fix that HO 354 found
// was never shipped: FORCE the drive from `watchlist w` (small, user-filtered)
// with INDEXED BY on the composite PK, then bills by PK — the statless Turso
// planner otherwise drives `FROM bills b` (a 16k-row scan), the ~27s cold-500
// risk on a populated watchlist. The composite PK leads on user_id, so the
// `WHERE w.user_id = ?` lookup is index-only. The 10s boundedFetch abort still
// applies. Was tagged watchlist/bills/news-breaking for the old cache — gone now.
export async function getWatchlistBills(
  sort: SortKey = "action",
  chamber?: Chamber,
): Promise<FeedBill[]> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return [];
  const db = getDb();
  const sortColumn =
    sort === "introduced" ? "b.introduced_date" : "b.latest_action_date";
  const chamberClause =
    chamber === "house"
      ? ` AND b.bill_type IN (${HOUSE_BILL_TYPES})`
      : chamber === "senate"
        ? ` AND b.bill_type IN (${SENATE_BILL_TYPES})`
        : "";
  const sql = `SELECT b.id, b.congress, b.bill_type, b.bill_number, b.title,
      b.sponsor_name, b.sponsor_party, b.sponsor_state, b.introduced_date,
      b.latest_action_date, b.latest_action_text, b.update_date,
      b.summary, b.topics, b.stage, b.stage_observed_at,
      COALESCE(nm.n, 0) AS mention_count_7d
      FROM watchlist w INDEXED BY sqlite_autoindex_watchlist_1
      INNER JOIN bills b ON b.id = w.bill_id
      LEFT JOIN (
        SELECT bill_id, COUNT(*) AS n
        FROM news_mentions
        WHERE published_at >= datetime('now', '-${MENTION_WINDOW_DAYS} days')
          AND match_confidence >= ${NEWS_CONFIDENCE_FLOOR}
        GROUP BY bill_id
      ) nm ON nm.bill_id = b.id
      WHERE w.user_id = ?${chamberClause}
      ORDER BY ${sortColumn} DESC NULLS LAST, b.id DESC`;
  const rs = await db.execute({ sql, args: [userId] });
  return rs.rows.map(rowToFeedBill);
}

// ---- Votes (handoff 77) -------------------------------------------------

export type VotePosition = "yea" | "nay" | "present" | "not_voting";

export type Vote = {
  id: string;
  chamber: "house" | "senate";
  congress: number;
  session: number;
  rollCall: number;
  voteDate: string;
  question: string | null;
  description: string | null;
  result: string | null;
  billId: string | null;
  billTitle: string | null;
  amendmentDesignation: string | null;
  yeaCount: number;
  nayCount: number;
  presentCount: number | null;
  notVotingCount: number | null;
};

export type MemberVoteRecord = {
  voteId: string;
  bioguideId: string;
  position: VotePosition;
};

export type VoteWithMemberPosition = Vote & { position: VotePosition };

export type MemberVoteStats = {
  total: number;
  yea: number;
  nay: number;
  present: number;
  notVoting: number;
  /** HO 712: the Congress these counts cover, so the hub's "Missed · {N}" label
   *  derives from the number rather than from the clock. NULL when total is 0. */
  congress: number | null;
};

// Selects vote row + bill_title via LEFT JOIN so amendment / procedural votes
// (bill_id NULL) still render. Bill title arrives null in those rows; UI
// falls back to question + amendment_designation for the label.
const VOTE_SELECT = `
  SELECT v.id, v.chamber, v.congress, v.session, v.roll_call,
         v.vote_date, v.question, v.description, v.result,
         v.bill_id, v.amendment_designation,
         v.yea_count, v.nay_count, v.present_count, v.not_voting_count,
         b.title AS bill_title
  FROM votes v
  LEFT JOIN bills b ON b.id = v.bill_id
`;

function rowToVote(r: Record<string, unknown>): Vote {
  const chamber = r.chamber as string;
  return {
    id: r.id as string,
    chamber: chamber === "senate" ? "senate" : "house",
    congress: Number(r.congress),
    session: Number(r.session),
    rollCall: Number(r.roll_call),
    voteDate: r.vote_date as string,
    question: (r.question as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    result: (r.result as string | null) ?? null,
    billId: (r.bill_id as string | null) ?? null,
    billTitle: (r.bill_title as string | null) ?? null,
    amendmentDesignation:
      (r.amendment_designation as string | null) ?? null,
    yeaCount: Number(r.yea_count ?? 0),
    nayCount: Number(r.nay_count ?? 0),
    presentCount:
      r.present_count === null || r.present_count === undefined
        ? null
        : Number(r.present_count),
    notVotingCount:
      r.not_voting_count === null || r.not_voting_count === undefined
        ? null
        : Number(r.not_voting_count),
  };
}

function asPosition(value: unknown): VotePosition | null {
  if (value === "yea" || value === "nay" || value === "present" || value === "not_voting") {
    return value;
  }
  return null;
}

export const getRecentVotes = unstable_cache(
  async (chamber: "house" | "senate", limit: number): Promise<Vote[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `${VOTE_SELECT}
            WHERE v.chamber = ?
            ORDER BY v.vote_date DESC, v.id DESC
            LIMIT ?`,
      args: [chamber, limit],
    });
    return rs.rows.map(rowToVote);
  },
  ["getRecentVotes"],
  { revalidate: 3600, tags: ["votes"] },
);

export const getVotesByBill = unstable_cache(
  async (billId: string): Promise<Vote[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `${VOTE_SELECT}
            WHERE v.bill_id = ?
            ORDER BY v.vote_date DESC, v.id DESC`,
      args: [billId],
    });
    return rs.rows.map(rowToVote);
  },
  ["getVotesByBill"],
  { revalidate: 3600, tags: ["votes"] },
);

export const getMemberVote = unstable_cache(
  async (
    voteId: string,
    bioguideId: string,
  ): Promise<MemberVoteRecord | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT vote_id, bioguide_id, position
            FROM member_votes
            WHERE vote_id = ? AND bioguide_id = ?
            LIMIT 1`,
      args: [voteId, bioguideId],
    });
    const r = rs.rows[0];
    if (!r) return null;
    const pos = asPosition(r.position);
    if (!pos) return null;
    return {
      voteId: r.vote_id as string,
      bioguideId: r.bioguide_id as string,
      position: pos,
    };
  },
  ["getMemberVote"],
  { revalidate: 3600, tags: ["votes"] },
);

export const getMemberVotes = unstable_cache(
  async (
    bioguideId: string,
    opts: { page: number; pageSize: number },
  ): Promise<{ votes: VoteWithMemberPosition[]; total: number }> => {
    const db = getDb();
    const offset = (opts.page - 1) * opts.pageSize;
    const [rows, total] = await Promise.all([
      db.execute({
        sql: `SELECT v.id, v.chamber, v.congress, v.session, v.roll_call,
                v.vote_date, v.question, v.description, v.result,
                v.bill_id, v.amendment_designation,
                v.yea_count, v.nay_count, v.present_count, v.not_voting_count,
                b.title AS bill_title,
                mv.position
              FROM votes v
              LEFT JOIN bills b ON b.id = v.bill_id
              INNER JOIN member_votes mv ON mv.vote_id = v.id
              WHERE mv.bioguide_id = ?
              ORDER BY v.vote_date DESC, v.id DESC
              LIMIT ? OFFSET ?`,
        args: [bioguideId, opts.pageSize, offset],
      }),
      db.execute({
        sql: "SELECT COUNT(*) AS n FROM member_votes WHERE bioguide_id = ?",
        args: [bioguideId],
      }),
    ]);
    const votes: VoteWithMemberPosition[] = [];
    for (const r of rows.rows) {
      const pos = asPosition(r.position);
      if (!pos) continue;
      votes.push({ ...rowToVote(r), position: pos });
    }
    return { votes, total: Number(total.rows[0]?.n ?? 0) };
  },
  ["getMemberVotes"],
  { revalidate: 3600, tags: ["votes"] },
);

// HO 712 — SCOPED, and the Congress comes back with the numbers. This is the
// member hub's own "Missed · {congress}" figure, and it was the ONE surface in
// that family reading `member_votes` DIRECTLY rather than the materialized
// aggregate, so C3's scoping missed it: the rate was cumulative across every
// Congress in the table while the label named one. A forced consequence of the
// label rule, not a widening — the hub prints a Congress over this number, so
// the number has to belong to that Congress. Cost is nil: a bioguide point
// lookup, not the 372k-row aggregate, and `votes` is 1,547 rows.
export const getMemberVoteStats = unstable_cache(
  async (bioguideId: string): Promise<MemberVoteStats> => {
    const db = getDb();
    const congress = getCurrentCongress();
    const rs = await db.execute({
      sql: `SELECT
              COUNT(*) AS total,
              SUM(CASE WHEN position = 'yea' THEN 1 ELSE 0 END) AS yea,
              SUM(CASE WHEN position = 'nay' THEN 1 ELSE 0 END) AS nay,
              SUM(CASE WHEN position = 'present' THEN 1 ELSE 0 END) AS present_,
              SUM(CASE WHEN position = 'not_voting' THEN 1 ELSE 0 END) AS not_voting
            FROM member_votes
            WHERE bioguide_id = ?
              AND vote_id IN (SELECT id FROM votes WHERE congress = ?)`,
      args: [bioguideId, congress],
    });
    const r = rs.rows[0];
    const total = Number(r?.total ?? 0);
    return {
      total,
      yea: Number(r?.yea ?? 0),
      nay: Number(r?.nay ?? 0),
      present: Number(r?.present_ ?? 0),
      notVoting: Number(r?.not_voting ?? 0),
      // The Congress these counts cover. NULL when there are none yet — the
      // first weeks of a new Congress, where labelling a 0-of-0 rate with any
      // Congress would be a claim the data does not make.
      congress: total > 0 ? congress : null,
    };
  },
  ["getMemberVoteStats"],
  { revalidate: 3600, tags: ["votes"] },
);

// HO 540 — the /vote/[id] roll-call detail page. Three NEW siblings (the HO
// 496/512/537 new-sibling discipline — never widen VOTE_SELECT, which
// getRecentVotes / getVotesByBill / getMemberVotes share). All three try/catch and
// return JSON-serializable values only (no Map/Set/Date/class — the HO 533 rule).
// Tags are derived PER QUERY from the tables each reads, not per page (the HO 537
// oddity).

// The vote's own record — a point lookup reusing VOTE_SELECT + rowToVote (they
// already carry the LEFT JOIN bills + null-bill fallback). null for an unknown id.
export const getVoteById = unstable_cache(
  async (voteId: string): Promise<Vote | null> => {
    try {
      const db = getDb();
      const rs = await db.execute({ sql: `${VOTE_SELECT} WHERE v.id = ? LIMIT 1`, args: [voteId] });
      const r = rs.rows[0];
      return r ? rowToVote(r) : null;
    } catch (e) {
      console.error(`[votes] getVoteById failed for ${voteId}: ${(e as Error).message}`);
      return null;
    }
  },
  ["getVoteById"],
  // VOTE_SELECT reads votes (+ bills only for the near-immutable bill_title); the
  // identical-SELECT siblings getVotesByBill / getRecentVotes tag ["votes"] — match.
  { revalidate: 3600, tags: ["votes"] },
);

// The per-member position drill — the reason the page exists. member_votes seek
// (PK leading-column, STEP-0 EXPLAIN clean) + members join for display. Flat array
// of plain objects; grouping + the party-then-surname sort live in the component.
export type VoteMemberPosition = {
  bioguideId: string;
  position: VotePosition;
  name: string | null;
  party: PartyKey | null; // normalized for the shared partyColor
  state: string | null;
};

export const getVoteMemberPositions = unstable_cache(
  async (voteId: string): Promise<VoteMemberPosition[]> => {
    try {
      const db = getDb();
      const rs = await db.execute({
        sql: `SELECT mv.bioguide_id, mv.position, m.name, m.party, m.state
                FROM member_votes mv
                LEFT JOIN members m ON m.bioguide_id = mv.bioguide_id
               WHERE mv.vote_id = ?`,
        args: [voteId],
      });
      const out: VoteMemberPosition[] = [];
      for (const r of rs.rows) {
        const pos = asPosition(r.position);
        if (!pos) continue; // a stray non-enum position is dropped, not coerced
        out.push({
          bioguideId: String(r.bioguide_id),
          position: pos,
          name: (r.name as string | null) ?? null,
          party: normalizePartyVariant(r.party as string | null),
          state: (r.state as string | null) ?? null,
        });
      }
      return out;
    } catch (e) {
      console.error(`[votes] getVoteMemberPositions failed for ${voteId}: ${(e as Error).message}`);
      return [];
    }
  },
  ["getVoteMemberPositions"],
  // Reads member_votes (positions — flushed by a votes sync) + members (name/party/
  // state; party drives color, a MUTABLE display field flushed by a members sync).
  // Strict per-query derive (HO 537): ["votes", "members"].
  { revalidate: 3600, tags: ["votes", "members"] },
);

// Amendment context for the head, called UNCONDITIONALLY (not gated on a null
// bill_id): the 90 House amendment votes carry bill_id while the 97 Senate ones
// don't, so a null-gated fallback would show context on Senate and hide it on House
// — the exact chamber asymmetry HO 537 removed. A separate sibling; never joined
// into VOTE_SELECT. Returns the linked amendment + its amended bill, or null.
export type VoteAmendmentContext = {
  amendmentId: string;
  amendmentLabel: string; // "SAMDT 2137"
  amendedBillId: string | null;
  amendedBillLabel: string | null; // formatBillId
};

export const getVoteAmendmentContext = unstable_cache(
  async (voteId: string): Promise<VoteAmendmentContext | null> => {
    try {
      const db = getDb();
      const rs = await db.execute({
        sql: `SELECT a.id AS amendment_id, a.amendment_type, a.amendment_number,
                     a.amended_bill_id,
                     b.bill_type AS amended_bill_type, b.bill_number AS amended_bill_number
                FROM amendment_votes av
                JOIN amendments a ON a.id = av.amendment_id
                LEFT JOIN bills b ON b.id = a.amended_bill_id
               WHERE av.vote_id = ?
               LIMIT 1`,
        args: [voteId],
      });
      const r = rs.rows[0];
      if (!r) return null;
      const billType = r.amended_bill_type as string | null;
      const billNumber = r.amended_bill_number as number | null;
      return {
        amendmentId: String(r.amendment_id),
        amendmentLabel: `${String(r.amendment_type)} ${r.amendment_number}`,
        amendedBillId: (r.amended_bill_id as string | null) ?? null,
        amendedBillLabel: billType && billNumber != null ? formatBillId(billType, billNumber) : null,
      };
    } catch (e) {
      console.error(`[votes] getVoteAmendmentContext failed for ${voteId}: ${(e as Error).message}`);
      return null;
    }
  },
  ["getVoteAmendmentContext"],
  // Reads amendment_votes + amendments (the link + label — flushed by the
  // amendments cron and by the Senate materialize / House walk that revalidate
  // votes). The bills read is label-only (formatBillId over bill_type/number,
  // immutable). Tags ["votes", "amendments"] — matches getBillAmendmentVotes.
  { revalidate: 3600, tags: ["votes", "amendments"] },
);

// HO 523 (participation cut 1 / B1): chamber context for the hero "Missed X%"
// stat. A bare missed-rate is a number; "Missed 9% · Sen median 2.1%" is a
// scorecard metric. Returns the 119th missed-vote distribution's MEDIAN per
// chamber — the all-member reference the HO 522 probe flagged. No new table /
// no cron: one grouped aggregate over member_votes (~537 groups), cached like
// getMemberVoteStats — cheaper than a per-page all-member scan and lighter than
// a rollup table (the rollup arrives at B2, the Voteview career cut).
//
// Metric is defined IDENTICALLY to getMemberVoteStats — notVoting / total per
// member — so the context matches the number it sits beside. Reference
// population = CURRENT members (is_current = 1) with >= PARTICIPATION_FLOOR
// eligible votes: the missed-% denominator scopes to tenure, so a mid-cycle
// entrant with a few dozen votes reads a noisy rate off almost no signal and
// would distort the median. The floor governs only who COUNTS TOWARD the median
// — a member's own hero rate is unaffected. F=50 was confirmed against the live
// per-member eligible-votes distribution: it floors out only 3 departed
// low-tenure members (Rubio/Vance/Waltz, all is_current=0) and clips zero
// current members; it's the safety guard for the next mid-cycle entrant once
// they start voting. App-side median() (the getPolarizationBand idiom), nullable
// for an empty chamber. No INDEXED BY / no new index (small grouped aggregate —
// the polarization-band regime, not the fat-bills one).
//
// MEDIAN ONLY, deliberately — no attendance rank. The ~6 non-voting House
// delegates carry structural not-voting (ineligible on final passage, NOT
// absenteeism); the median is robust to them but a per-member rank is not, so a
// rank surface must be built WITH a delegate-eligibility carve-out as its own
// cut (see the banked B1+B2 doc note). Returning a delegate-wrong rank here
// would be a footgun for any future renderer.
export const PARTICIPATION_FLOOR = 50;

export type ChamberParticipation = {
  medianMissedPct: number | null; // % over the floored population; null = empty chamber
};

// HO 595: reads the materialized table, same as getParticipationStrip. Previously
// the same full-scan defect (19.99s median / 29.01s worst cold vs the 10s bound).
// Drives /members/[bioguideId]. Returns one row per floored current member — the
// old GROUP BY produced exactly that, so the JS median below is unchanged.
export const getChamberParticipationContext = unstable_cache(
  async (): Promise<{ house: ChamberParticipation; senate: ChamberParticipation }> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT m.chamber AS chamber,
                   p.total AS total,
                   p.not_voting AS nv
              FROM member_participation p
              JOIN members m ON m.bioguide_id = p.bioguide_id
             WHERE m.is_current = 1
               AND p.total >= ?`,
      args: [PARTICIPATION_FLOOR],
    });

    const byChamber: Record<string, number[]> = { house: [], senate: [] };
    for (const r of rs.rows) {
      const chamber = String(r.chamber ?? "");
      const total = Number(r.total ?? 0);
      if (total <= 0 || !(chamber in byChamber)) continue;
      byChamber[chamber]!.push(Number(r.nv ?? 0) / total);
    }

    const build = (rates: number[]): ChamberParticipation => {
      const med = median(rates);
      return { medianMissedPct: med === null ? null : med * 100 };
    };

    return { house: build(byChamber.house!), senate: build(byChamber.senate!) };
  },
  ["getChamberParticipationContext"],
  { revalidate: 3600, tags: ["votes", "members"] },
);

// ---------------------------------------------------------------------------
// Cron runs (handoff 105)
//
// Durable record of every cron tick — see lib/cron-log.ts. Intentionally NOT
// unstable_cache-wrapped: the whole point is reading fresh run state, and a
// cached layer would defeat that. Reads are infrequent (manual inspection /
// a future admin surface), so the un-cached cost is irrelevant.
// ---------------------------------------------------------------------------

export interface CronRun {
  id: number;
  route: string;
  started_at: string;
  ended_at: string | null;
  elapsed_ms: number | null;
  status: CronRunStatus;
  payload: unknown;
  error_message: string | null;
}

// A row stuck at 'running' past this window is treated as a timeout — the
// Vercel runtime killed the function before finishCronRun could fire. HO 139
// added an inline reaper at the top of every wrapped route that writes
// 'orphaned' to the DB at the same 5-minute threshold; this display-only
// fallback remains as a backstop for the gap between a SIGKILL and the next
// tick's reaper sweep. Matches REAPER_THRESHOLD_MS in lib/cron-log.ts.
const CRON_TIMEOUT_MS = 5 * 60_000;

function rowToCronRun(row: Record<string, unknown>): CronRun {
  let payload: unknown = null;
  const rawPayload = row.payload;
  if (typeof rawPayload === "string") {
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      payload = rawPayload; // keep the raw string if it isn't valid JSON
    }
  }

  let status = row.status as CronRunStatus;
  if (status === "running") {
    const startedMs = Date.parse(row.started_at as string);
    if (Number.isFinite(startedMs) && Date.now() - startedMs > CRON_TIMEOUT_MS) {
      status = "orphaned";
    }
  }

  return {
    id: Number(row.id),
    route: row.route as string,
    started_at: row.started_at as string,
    ended_at: (row.ended_at as string | null) ?? null,
    elapsed_ms: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    status,
    payload,
    error_message: (row.error_message as string | null) ?? null,
  };
}

/** Most recent cron runs across all routes, newest first. */
export async function getRecentCronRuns(limit = 50): Promise<CronRun[]> {
  const db = getDb();
  const rs = await db.execute({
    sql: `SELECT id, route, started_at, ended_at, elapsed_ms, status,
            payload, error_message
          FROM cron_runs
          ORDER BY started_at DESC, id DESC
          LIMIT ?`,
    args: [limit],
  });
  return rs.rows.map((r) => rowToCronRun(r as Record<string, unknown>));
}

// HO 143: committee surface (data layer). Four helpers — full list,
// per-committee bills, per-committee members, and the "most active recently"
// activity cut. All cache under tag `committees` so the sync route's
// revalidateTag('committees') flushes them together. Cardinality is small
// (~237 committees, ~5K members, ~16K-50K committee_bills rows when fully
// backfilled), so no pagination on the helpers — UI handles slicing.
export type Committee = {
  systemCode: string;
  name: string;
  chamber: "house" | "senate" | "joint";
  committeeType: string | null;
  parentSystemCode: string | null;
  url: string | null;
  isCurrent: boolean;
};

export type CommitteeMember = {
  bioguideId: string;
  role: string | null;
  partySide: "majority" | "minority" | null;
  rank: number | null;
  // Joined from members at read time so consumers don't have to roundtrip.
  // Null when the member YAML carries a bioguide we don't have a row for yet.
  name: string | null;
  party: PartyKey | null;
  state: string | null;
};

export type CommitteeActivity = {
  systemCode: string;
  name: string;
  chamber: "house" | "senate" | "joint";
  recentBillCount: number;
};

export const getCommittees = unstable_cache(
  async (filters?: { chamber?: string }): Promise<Committee[]> => {
    const db = getDb();
    const chamber = filters?.chamber;
    const rs = chamber
      ? await db.execute({
          sql: `SELECT system_code, name, chamber, committee_type,
                  parent_system_code, url, is_current
                FROM committees
                WHERE chamber = ? AND is_current = 1
                ORDER BY parent_system_code IS NULL DESC, name`,
          args: [chamber],
        })
      : await db.execute(`
          SELECT system_code, name, chamber, committee_type,
            parent_system_code, url, is_current
          FROM committees
          WHERE is_current = 1
          ORDER BY chamber, parent_system_code IS NULL DESC, name`);
    return rs.rows.map((r) => ({
      systemCode: r.system_code as string,
      name: r.name as string,
      chamber: r.chamber as "house" | "senate" | "joint",
      committeeType: (r.committee_type as string | null) ?? null,
      parentSystemCode: (r.parent_system_code as string | null) ?? null,
      url: (r.url as string | null) ?? null,
      isCurrent: Number(r.is_current) === 1,
    }));
  },
  ["committees-list"],
  { tags: ["committees"], revalidate: 3600 },
);

// HO 144: each row carries the per-committee activity context (the latest
// `committee_bills` row for that pair) so the detail page can render
// "Referred to · 3d ago" alongside the BillRow, distinct from the global
// `latest_action_*` fields the row already shows for the bill as a whole.
export type CommitteeBillRow = {
  bill: FeedBill;
  activityType: string | null;
  activityDate: string | null;
};

export const getCommitteeBills = unstable_cache(
  async (
    systemCode: string,
    limit = 50,
    sinceDays?: number,
  ): Promise<CommitteeBillRow[]> => {
    const db = getDb();
    // Most recent activity per (bill, committee) — DISTINCT bill_id keyed by
    // MAX(activity_date) so a bill referred and later reported shows once.
    // The outer JOIN back to committee_bills picks the matching activity_type
    // for that latest row so the caller gets the verb alongside the date.
    const sinceClause = sinceDays
      ? `AND activity_date >= datetime('now', '-${sinceDays} days')`
      : "";
    const rs = await db.execute({
      sql: `WITH cb AS (
              SELECT bill_id, MAX(activity_date) AS latest_activity
              FROM committee_bills
              WHERE committee_system_code = ?
                ${sinceClause}
              GROUP BY bill_id
            )
            SELECT bills.id, bills.congress, bills.bill_type, bills.bill_number,
                   bills.title, bills.sponsor_name, bills.sponsor_party,
                   bills.sponsor_state, bills.introduced_date,
                   bills.latest_action_date, bills.latest_action_text,
                   bills.update_date, bills.summary, bills.topics, bills.stage,
                   bills.previous_stage, bills.stage_observed_at,
                   cb.latest_activity AS activity_date,
                   (SELECT activity_type FROM committee_bills cb2
                    WHERE cb2.committee_system_code = ?
                      AND cb2.bill_id = cb.bill_id
                      AND cb2.activity_date = cb.latest_activity
                    LIMIT 1) AS activity_type,
                   ${MENTION_SELECT}
            FROM cb
            JOIN bills ON bills.id = cb.bill_id
            ${MENTION_SUBQUERY}
            ORDER BY cb.latest_activity DESC NULLS LAST, bills.update_date DESC
            LIMIT ?`,
      args: [systemCode, systemCode, limit],
    });
    return rs.rows.map((r) => ({
      bill: {
        id: r.id as string,
        congress: r.congress as number,
        bill_type: r.bill_type as string,
        bill_number: r.bill_number as number,
        title: r.title as string,
        sponsor_name: (r.sponsor_name as string | null) ?? null,
        sponsor_party: (r.sponsor_party as string | null) ?? null,
        sponsor_state: (r.sponsor_state as string | null) ?? null,
        introduced_date: (r.introduced_date as string | null) ?? null,
        latest_action_date: (r.latest_action_date as string | null) ?? null,
        latest_action_text: (r.latest_action_text as string | null) ?? null,
        update_date: r.update_date as string,
        summary: (r.summary as string | null) ?? null,
        topics: (r.topics as string | null) ?? null,
        stage: (r.stage as string | null) ?? null,
        previous_stage: (r.previous_stage as string | null) ?? null,
        stage_observed_at: (r.stage_observed_at as string | null) ?? null,
        mentionCount7d: Number(r.mention_count_7d ?? 0),
      },
      activityType: (r.activity_type as string | null) ?? null,
      activityDate: (r.activity_date as string | null) ?? null,
    }));
  },
  ["committee-bills"],
  { tags: ["committees"], revalidate: 3600 },
);

// HO 263: committee meetings (hearings) read layer. Each meeting carries its
// associated bills (from meeting_bills → bills) for chips. Cached, tag `meetings`
// (the 12th tag; /api/cron/committee-meetings revalidates it every run, HO 754).
export type CommitteeMeeting = {
  eventId: string;
  chamber: "house" | "senate";
  meetingDate: string;
  meetingType: string;
  meetingStatus: string;
  title: string;
  building: string | null;
  room: string | null;
  videoUrl: string | null;
  committeeSystemCode: string | null;
  bills: FeedBill[]; // from meeting_bills join; may be empty (sparse by nature)
  // HO 717: committee_meeting_documents rows matching RECORDED_VOTE_DOC_SQL —
  // DOCUMENTS, not roll calls. 0 when none (or none stored). Every chamber is
  // counted; the rows render the affordance for House meetings only.
  recordedVoteDocs: number;
};

type MeetingBase = Omit<CommitteeMeeting, "bills" | "recordedVoteDocs">;

const MEETING_COL_LIST = [
  "event_id",
  "chamber",
  "meeting_date",
  "meeting_type",
  "meeting_status",
  "title",
  "location_building",
  "location_room",
  "video_url",
  "committee_system_code",
];
const MEETING_COLS = MEETING_COL_LIST.join(", ");
const MEETING_COLS_M = MEETING_COL_LIST.map((c) => `m.${c}`).join(", ");

function rowToMeetingBase(r: Record<string, unknown>): MeetingBase {
  return {
    eventId: r.event_id as string,
    chamber: (r.chamber as string) === "senate" ? "senate" : "house",
    meetingDate: (r.meeting_date as string | null) ?? "",
    meetingType: (r.meeting_type as string | null) ?? "",
    meetingStatus: (r.meeting_status as string | null) ?? "",
    title: (r.title as string | null) ?? "",
    building: (r.location_building as string | null) ?? null,
    room: (r.location_room as string | null) ?? null,
    videoUrl: (r.video_url as string | null) ?? null,
    committeeSystemCode: (r.committee_system_code as string | null) ?? null,
  };
}

// Attach each meeting's associated bills with ONE extra query (the join is in
// SQL; only the group-into-arrays step is JS — not an N+1 per meeting). A
// meeting_bills row pointing at a not-yet-synced bill drops out of the INNER
// JOIN (no chip), which is the honest degrade.
// HO 717: and its recorded-vote document count, with one more grouped query under
// the shared predicate. Every meeting reader goes through here, so this is the
// one place the count joins.
async function attachMeetingBills(bases: MeetingBase[]): Promise<CommitteeMeeting[]> {
  if (bases.length === 0) return [];
  const db = getDb();
  const ids = bases.map((b) => b.eventId);
  const placeholders = ids.map(() => "?").join(",");
  // Concurrent, not sequential: the two reads are independent and `/` renders this.
  const votesQ = db.execute({
    sql: `SELECT event_id, COUNT(*) AS n FROM committee_meeting_documents
          WHERE event_id IN (${placeholders}) AND ${RECORDED_VOTE_DOC_SQL}
          GROUP BY event_id`,
    args: ids,
  });
  const billsQ = db.execute({
    sql: `SELECT mb.event_id,
                 bills.id, bills.congress, bills.bill_type, bills.bill_number,
                 bills.title, bills.sponsor_name, bills.sponsor_party,
                 bills.sponsor_state, bills.introduced_date,
                 bills.latest_action_date, bills.latest_action_text,
                 bills.update_date, bills.summary, bills.topics, bills.stage,
                 bills.previous_stage, bills.stage_observed_at,
                 ${MENTION_SELECT}
          FROM meeting_bills mb
          JOIN bills ON bills.id = mb.bill_id
          ${MENTION_SUBQUERY}
          WHERE mb.event_id IN (${placeholders})
          ORDER BY bills.latest_action_date DESC`,
    args: ids,
  });
  const [votesRs, rs] = await Promise.all([votesQ, billsQ]);
  const votesByEvent = new Map<string, number>();
  for (const r of votesRs.rows) votesByEvent.set(r.event_id as string, Number(r.n));
  const byEvent = new Map<string, FeedBill[]>();
  for (const r of rs.rows) {
    const ev = r.event_id as string;
    const arr = byEvent.get(ev) ?? [];
    arr.push(rowToFeedBill(r as Record<string, unknown>));
    byEvent.set(ev, arr);
  }
  return bases.map((b) => ({
    ...b,
    bills: byEvent.get(b.eventId) ?? [],
    recordedVoteDocs: votesByEvent.get(b.eventId) ?? 0,
  }));
}

// Calendar spine: meetings dated from now forward (this/next week — the source
// only runs ~2 weeks ahead, HO 261), nearest first. HO 754: all four readers below
// skip a row Congress.gov no longer lists (absent_upstream_at, stamped by the
// committee-meetings walk); the row is kept, never deleted.
export const getUpcomingMeetings = unstable_cache(
  async (opts?: {
    days?: number;
    chamber?: string;
    type?: string;
  }): Promise<CommitteeMeeting[]> => {
    const db = getDb();
    const where = ["meeting_date IS NOT NULL", "meeting_date >= ?", "absent_upstream_at IS NULL"];
    const args: (string | number)[] = [new Date().toISOString()];
    if (opts?.days) {
      where.push("meeting_date <= ?");
      args.push(new Date(Date.now() + opts.days * 86_400_000).toISOString());
    }
    if (opts?.chamber) {
      where.push("chamber = ?");
      args.push(opts.chamber);
    }
    if (opts?.type) {
      where.push("meeting_type = ?");
      args.push(opts.type);
    }
    const rs = await db.execute({
      sql: `SELECT ${MEETING_COLS} FROM committee_meetings
            WHERE ${where.join(" AND ")}
            ORDER BY meeting_date ASC`,
      args,
    });
    return attachMeetingBills(rs.rows.map(rowToMeetingBase));
  },
  ["getUpcomingMeetings"],
  { tags: ["meetings"], revalidate: 3600 },
);

// Record of recently-held meetings: meeting_date in [now - days, now), newest first.
export const getRecentMeetings = unstable_cache(
  async (days = 7): Promise<CommitteeMeeting[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT ${MEETING_COLS} FROM committee_meetings
            WHERE meeting_date IS NOT NULL
              AND meeting_date < ?
              AND meeting_date >= ?
              AND absent_upstream_at IS NULL
            ORDER BY meeting_date DESC`,
      args: [
        new Date().toISOString(),
        new Date(Date.now() - days * 86_400_000).toISOString(),
      ],
    });
    return attachMeetingBills(rs.rows.map(rowToMeetingBase));
  },
  ["getRecentMeetings"],
  { tags: ["meetings"], revalidate: 3600 },
);

// Committee-detail "what's this committee doing" cut (HO 143 precedent). upcomingOnly
// → only future meetings, nearest first; otherwise all of the committee's
// meetings, newest first.
export const getMeetingsByCommittee = unstable_cache(
  async (
    systemCode: string,
    opts?: { upcomingOnly?: boolean },
  ): Promise<CommitteeMeeting[]> => {
    const db = getDb();
    const where = ["committee_system_code = ?", "meeting_date IS NOT NULL", "absent_upstream_at IS NULL"];
    const args: string[] = [systemCode];
    if (opts?.upcomingOnly) {
      where.push("meeting_date >= ?");
      args.push(new Date().toISOString());
    }
    const order = opts?.upcomingOnly ? "ASC" : "DESC";
    const rs = await db.execute({
      sql: `SELECT ${MEETING_COLS} FROM committee_meetings
            WHERE ${where.join(" AND ")}
            ORDER BY meeting_date ${order}`,
      args,
    });
    return attachMeetingBills(rs.rows.map(rowToMeetingBase));
  },
  ["getMeetingsByCommittee"],
  { tags: ["meetings"], revalidate: 3600 },
);

// Reverse lookup for the bill hub: which meetings cover this bill (newest first).
export const getMeetingsForBill = unstable_cache(
  async (billId: string): Promise<CommitteeMeeting[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT ${MEETING_COLS_M}
            FROM committee_meetings m
            JOIN meeting_bills mb ON mb.event_id = m.event_id
            WHERE mb.bill_id = ? AND m.absent_upstream_at IS NULL
            ORDER BY m.meeting_date DESC NULLS LAST`,
      args: [billId],
    });
    return attachMeetingBills(rs.rows.map(rowToMeetingBase));
  },
  ["getMeetingsForBill"],
  { tags: ["meetings"], revalidate: 3600 },
);

// HO 146: chart helpers for /committee/[systemCode]. Both aggregate in SQL
// against the same indices `getCommitteeBills` rides on; no per-row fan-out.
export type CommitteeActivityBucket =
  | "Referred"
  | "Markup"
  | "Reported"
  | "Other";

export type CommitteeActivityPeriodRow = {
  month: string; // 'YYYY-MM'
  bucket: CommitteeActivityBucket;
  count: number;
};

// Raw `committee_bills.activity_type` collapse for chart stacking. Phase 1
// (HO 146) found 10 distinct raw values, dominated by "Referred To" (~86%).
// Mapping (after LOWER() normalization to fix the "Discharged From" vs
// "Discharged from" case-dup found in Phase 1):
//   referred to                              → Referred
//   markup by                                → Markup
//   reported by, reported original measure   → Reported
//   discharged from, hearings by (full ...), → Other
//   unknown, bills of interest - …, null
const ACTIVITY_TYPE_BUCKET_SQL = `
  CASE LOWER(activity_type)
    WHEN 'referred to' THEN 'Referred'
    WHEN 'markup by' THEN 'Markup'
    WHEN 'reported by' THEN 'Reported'
    WHEN 'reported original measure' THEN 'Reported'
    ELSE 'Other'
  END`;

// Monthly-bucketed activity counts for the committee, stacked by collapsed
// activity_type. Scoped to the 119th Congress to match BillsTimeSeries'
// "current Congress" convention; rolls over with the corpus.
export const getCommitteeActivityByPeriod = unstable_cache(
  async (systemCode: string): Promise<CommitteeActivityPeriodRow[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT substr(cb.activity_date, 1, 7) AS month,
                   ${ACTIVITY_TYPE_BUCKET_SQL} AS bucket,
                   COUNT(*) AS n
            FROM committee_bills cb
            JOIN bills b ON b.id = cb.bill_id
            WHERE cb.committee_system_code = ?
              AND cb.activity_date IS NOT NULL
              AND b.congress = (SELECT MAX(congress) FROM bills)
            GROUP BY month, bucket
            ORDER BY month, bucket`,
      args: [systemCode],
    });
    return rs.rows.map((r) => ({
      month: r.month as string,
      bucket: r.bucket as CommitteeActivityBucket,
      count: Number(r.n ?? 0),
    }));
  },
  ["committee-activity-by-period"],
  { tags: ["committees"], revalidate: 3600 },
);

export type CommitteeTopicMixRow = { topic: Topic; count: number };

// Topic distribution for one committee. JOIN committee_bills → bills, exclude
// ceremonial, json_each fanout on bills.topics, COUNT(DISTINCT bill_id) so a
// referred-then-reported bill counts once. Corpus-wide (no congress filter),
// matching getTopicMixByChamber's convention — the committee's whole topic
// footprint, not just this session.
export const getCommitteeTopicMix = unstable_cache(
  async (systemCode: string): Promise<CommitteeTopicMixRow[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT je.value AS topic,
                   COUNT(DISTINCT cb.bill_id) AS n
            FROM committee_bills cb
            JOIN bills b ON b.id = cb.bill_id, json_each(b.topics) je
            WHERE cb.committee_system_code = ?
              AND b.topics IS NOT NULL
              AND (b.is_ceremonial = 0 OR b.is_ceremonial IS NULL)
            GROUP BY je.value
            ORDER BY n DESC`,
      args: [systemCode],
    });
    const result: CommitteeTopicMixRow[] = [];
    for (const r of rs.rows) {
      const topic = r.topic as string;
      if (!ALLOWED_TOPICS_SET.has(topic)) {
        console.warn(
          `[getCommitteeTopicMix] skipping unknown topic: ${topic}`,
        );
        continue;
      }
      result.push({ topic: topic as Topic, count: Number(r.n ?? 0) });
    }
    return result;
  },
  ["committee-topic-mix"],
  { tags: ["committees"], revalidate: 3600 },
);

export const getCommitteeMembers = unstable_cache(
  async (systemCode: string): Promise<CommitteeMember[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT cm.bioguide_id, cm.role, cm.party_side, cm.rank,
                   m.name, m.party, m.state
            FROM committee_members cm
            LEFT JOIN members m ON m.bioguide_id = cm.bioguide_id
            WHERE cm.committee_system_code = ?
            ORDER BY cm.party_side, cm.rank ASC NULLS LAST`,
      args: [systemCode],
    });
    return rs.rows.map((r) => ({
      bioguideId: r.bioguide_id as string,
      role: (r.role as string | null) ?? null,
      partySide: (r.party_side as "majority" | "minority" | null) ?? null,
      rank: (r.rank as number | null) ?? null,
      name: (r.name as string | null) ?? null,
      party: (r.party as PartyKey | null) ?? null,
      state: (r.state as string | null) ?? null,
    }));
  },
  ["committee-members"],
  { tags: ["committees", "members"], revalidate: 3600 },
);

// "Most active recently" — committees ranked by distinct bills with at least
// one committee_bills.activity_date in the last N days. Subcommittees roll
// up to their parent; the dashboard's framing question is committee-level.
export const getCommitteeActivity = unstable_cache(
  async (days = 30): Promise<CommitteeActivity[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT
              COALESCE(c.parent_system_code, c.system_code) AS roll_up_code,
              MAX(parent.name) AS roll_up_name,
              MAX(parent.chamber) AS roll_up_chamber,
              COUNT(DISTINCT cb.bill_id) AS n
            FROM committee_bills cb
            JOIN committees c ON c.system_code = cb.committee_system_code
            LEFT JOIN committees parent
              ON parent.system_code = COALESCE(c.parent_system_code, c.system_code)
            WHERE cb.activity_date >= datetime('now', ?)
            GROUP BY roll_up_code
            HAVING n > 0
            ORDER BY n DESC, roll_up_name`,
      args: [`-${days} days`],
    });
    return rs.rows.map((r) => ({
      systemCode: r.roll_up_code as string,
      name: r.roll_up_name as string,
      chamber: r.roll_up_chamber as "house" | "senate" | "joint",
      recentBillCount: Number(r.n),
    }));
  },
  ["committee-activity"],
  { tags: ["committees"], revalidate: 3600 },
);

// HO 144: committee index helpers. The index page wants per-committee
// aggregates (member count + recent-30d bill count) so it can sort by
// activity/name/members without N+1 queries. Subcommittees show as their
// own rows alongside top-level committees — the index is intentionally a
// flat list (see HO 144 "Subcommittees in the index" note).
export type CommitteeIndexRow = {
  systemCode: string;
  name: string;
  chamber: "house" | "senate" | "joint";
  committeeType: string | null;
  parentSystemCode: string | null;
  url: string | null;
  memberCount: number;
  recentBillCount: number; // distinct bills with activity in the last 30 days
};

export const COMMITTEE_INDEX_SORTS = ["activity", "name", "members"] as const;
export type CommitteeIndexSort = (typeof COMMITTEE_INDEX_SORTS)[number];
const COMMITTEE_INDEX_SORTS_SET = new Set<string>(COMMITTEE_INDEX_SORTS);

export const COMMITTEE_CHAMBERS = ["house", "senate", "joint"] as const;
export type CommitteeChamber = (typeof COMMITTEE_CHAMBERS)[number];
const COMMITTEE_CHAMBERS_SET = new Set<string>(COMMITTEE_CHAMBERS);

export function sanitizeCommitteeSort(
  raw: string | null | undefined,
): CommitteeIndexSort {
  if (raw && COMMITTEE_INDEX_SORTS_SET.has(raw))
    return raw as CommitteeIndexSort;
  return "activity";
}

export function sanitizeCommitteeChamber(
  raw: string | null | undefined,
): CommitteeChamber | undefined {
  if (raw && COMMITTEE_CHAMBERS_SET.has(raw)) return raw as CommitteeChamber;
  return undefined;
}

export const getCommitteesIndex = unstable_cache(
  async (filters?: {
    chamber?: CommitteeChamber;
    sort?: CommitteeIndexSort;
  }): Promise<CommitteeIndexRow[]> => {
    const db = getDb();
    const sort = filters?.sort ?? "activity";
    const orderBy =
      sort === "name"
        ? "c.name ASC"
        : sort === "members"
          ? "member_count DESC, c.name ASC"
          : "recent_count DESC, c.name ASC";
    const chamberClause = filters?.chamber ? "AND c.chamber = ?" : "";
    const args: (string | number)[] = filters?.chamber
      ? [filters.chamber]
      : [];
    const rs = await db.execute({
      sql: `SELECT
              c.system_code, c.name, c.chamber, c.committee_type,
              c.parent_system_code, c.url,
              COALESCE(cm.member_count, 0) AS member_count,
              COALESCE(cb.recent_count, 0) AS recent_count
            FROM committees c
            LEFT JOIN (
              SELECT committee_system_code, COUNT(*) AS member_count
              FROM committee_members
              GROUP BY committee_system_code
            ) cm ON cm.committee_system_code = c.system_code
            LEFT JOIN (
              SELECT committee_system_code,
                     COUNT(DISTINCT bill_id) AS recent_count
              FROM committee_bills
              WHERE activity_date >= datetime('now', '-30 days')
              GROUP BY committee_system_code
            ) cb ON cb.committee_system_code = c.system_code
            WHERE c.is_current = 1 ${chamberClause}
            ORDER BY ${orderBy}`,
      args,
    });
    return rs.rows.map((r) => ({
      systemCode: r.system_code as string,
      name: r.name as string,
      chamber: r.chamber as "house" | "senate" | "joint",
      committeeType: (r.committee_type as string | null) ?? null,
      parentSystemCode: (r.parent_system_code as string | null) ?? null,
      url: (r.url as string | null) ?? null,
      memberCount: Number(r.member_count ?? 0),
      recentBillCount: Number(r.recent_count ?? 0),
    }));
  },
  ["committees-index"],
  { tags: ["committees"], revalidate: 3600 },
);

export const getCommitteeBySystemCode = unstable_cache(
  async (systemCode: string): Promise<Committee | null> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT system_code, name, chamber, committee_type,
              parent_system_code, url, is_current
            FROM committees WHERE system_code = ? LIMIT 1`,
      args: [systemCode],
    });
    const r = rs.rows[0];
    if (!r) return null;
    return {
      systemCode: r.system_code as string,
      name: r.name as string,
      chamber: r.chamber as "house" | "senate" | "joint",
      committeeType: (r.committee_type as string | null) ?? null,
      parentSystemCode: (r.parent_system_code as string | null) ?? null,
      url: (r.url as string | null) ?? null,
      isCurrent: Number(r.is_current) === 1,
    };
  },
  ["committee-by-system-code"],
  { tags: ["committees"], revalidate: 3600 },
);

// HO 145: cross-link helpers. Both feed detail-page surfaces (member hub
// and bill detail). Cardinality is small — a member sits on at most a
// dozen committees, a bill ends up with a handful of referrals — so these
// are direct joins without aggregation.
export type MemberCommitteeRow = {
  systemCode: string;
  name: string;
  chamber: "house" | "senate" | "joint";
  committeeType: string | null;
  parentSystemCode: string | null;
  parentName: string | null;
  role: string | null;
  partySide: "majority" | "minority" | null;
  rank: number | null;
};

export const getMemberCommittees = unstable_cache(
  async (bioguideId: string): Promise<MemberCommitteeRow[]> => {
    const db = getDb();
    // Parents first (Standing → Select → Joint → Task Force → Other by name),
    // then subcommittees grouped by parent name then their own name. The
    // "↳ parent" caption on each subcommittee row carries the hierarchy at
    // render time, so a single sub block under a single sub-header reads
    // unambiguously.
    const rs = await db.execute({
      sql: `SELECT cm.role, cm.party_side, cm.rank,
                   c.system_code, c.name, c.chamber, c.committee_type,
                   c.parent_system_code,
                   p.name AS parent_name
            FROM committee_members cm
            JOIN committees c ON c.system_code = cm.committee_system_code
            LEFT JOIN committees p ON p.system_code = c.parent_system_code
            WHERE cm.bioguide_id = ? AND c.is_current = 1
            ORDER BY
              c.parent_system_code IS NOT NULL ASC,
              CASE c.committee_type
                WHEN 'Standing' THEN 1
                WHEN 'Select' THEN 2
                WHEN 'Joint' THEN 3
                WHEN 'Task Force' THEN 4
                ELSE 5
              END,
              COALESCE(p.name, '') ASC,
              c.name ASC`,
      args: [bioguideId],
    });
    return rs.rows.map((r) => ({
      systemCode: r.system_code as string,
      name: r.name as string,
      chamber: r.chamber as "house" | "senate" | "joint",
      committeeType: (r.committee_type as string | null) ?? null,
      parentSystemCode: (r.parent_system_code as string | null) ?? null,
      parentName: (r.parent_name as string | null) ?? null,
      role: (r.role as string | null) ?? null,
      partySide: (r.party_side as "majority" | "minority" | null) ?? null,
      rank: (r.rank as number | null) ?? null,
    }));
  },
  ["member-committees"],
  { tags: ["committees"], revalidate: 3600 },
);

export type BillCommitteeRow = {
  systemCode: string;
  name: string;
  chamber: "house" | "senate" | "joint";
  parentSystemCode: string | null;
  parentName: string | null;
  activityType: string;
  activityDate: string;
};

export const getBillCommittees = unstable_cache(
  async (billId: string): Promise<BillCommitteeRow[]> => {
    const db = getDb();
    // Don't dedupe — a "Referred to → Reported by" sequence on the same
    // committee carries two distinct informational rows; the activity verb
    // is what makes each one worth showing. NULL activity_date sorted last
    // so dateless rows don't masquerade as freshest.
    const rs = await db.execute({
      sql: `SELECT cb.activity_type, cb.activity_date,
                   c.system_code, c.name, c.chamber,
                   c.parent_system_code,
                   p.name AS parent_name
            FROM committee_bills cb
            JOIN committees c ON c.system_code = cb.committee_system_code
            LEFT JOIN committees p ON p.system_code = c.parent_system_code
            WHERE cb.bill_id = ?
            ORDER BY cb.activity_date DESC NULLS LAST, c.name ASC`,
      args: [billId],
    });
    return rs.rows
      .map((r) => {
        const activityDate = r.activity_date as string | null;
        const activityType = r.activity_type as string | null;
        if (!activityDate || !activityType) return null;
        return {
          systemCode: r.system_code as string,
          name: r.name as string,
          chamber: r.chamber as "house" | "senate" | "joint",
          parentSystemCode: (r.parent_system_code as string | null) ?? null,
          parentName: (r.parent_name as string | null) ?? null,
          activityType,
          activityDate,
        };
      })
      .filter((x): x is BillCommitteeRow => x !== null);
  },
  ["bill-committees"],
  { tags: ["committees"], revalidate: 3600 },
);

export const getCommitteeSubcommittees = unstable_cache(
  async (parentSystemCode: string): Promise<Committee[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT system_code, name, chamber, committee_type,
              parent_system_code, url, is_current
            FROM committees
            WHERE parent_system_code = ? AND is_current = 1
            ORDER BY name`,
      args: [parentSystemCode],
    });
    return rs.rows.map((r) => ({
      systemCode: r.system_code as string,
      name: r.name as string,
      chamber: r.chamber as "house" | "senate" | "joint",
      committeeType: (r.committee_type as string | null) ?? null,
      parentSystemCode: (r.parent_system_code as string | null) ?? null,
      url: (r.url as string | null) ?? null,
      isCurrent: Number(r.is_current) === 1,
    }));
  },
  ["committee-subcommittees"],
  { tags: ["committees"], revalidate: 3600 },
);

// HO 142: markets ticker. One MarketTick per internal symbol — most recent
// row, joined with the in-code label/format. Decoupling label/format from
// the DB keeps the upstream-source rewiring (Stooq → FRED for TNX etc.) a
// pure code change with no schema implication.
export type MarketTick = {
  symbol: string;
  label: string;
  fullName: string;
  price: number;
  changePct: number | null;
  tickedAt: string;
  marketDate: string;
  format: MarketFormat;
  group: MarketGroup;
  // HO 251: release cadence — drives the tape's per-symbol freshness model and
  // the hover wording (daily="as of", monthly="as of {Mon}", kalshi="resolves").
  cadence: MarketCadence;
  // HO 227: true for FRED-sourced EOD symbols (10Y/WTI). The tape labels these so
  // a stale close is never shown as a fresh intraday print.
  // HO 251: monthly FRED (CPI/UNEMP) and kalshi are NOT "EOD" — cadence carries
  // their framing instead, so eod is daily-FRED only.
  eod: boolean;
  // HO 374: 7d hover enrichment, folded into this cached object (no separate
  // per-hover fetch). `spark` is the symbol's own 7d series, oldest→newest, for the
  // hover sparkline (the consumer gates on ≥2 points; monthly CPI/UNEMP fall out
  // with ~0–1 points). `delta1w` is the 1-week change — PERCENT for markets/FRED-
  // daily, percentage-POINTS for kalshi odds (the price is already a probability) —
  // or null when no 7d anchor within +2d tolerance exists (the <7d cohort). POLY-*
  // never carry a spark: the odds sparkline draws from the deeper Kalshi series
  // (HO 251), so an empty Poly key was a non-issue (POLY-SHUTDOWN had zero rows
  // until HO 808 dropped the symbol).
  spark: { t: number; p: number }[];
  delta1w: number | null;
};

export const getLatestMarketTicks = unstable_cache(
  async (): Promise<MarketTick[]> => {
    // HO 582 C1: the fix's own instrument. Post-fix, this should appear in runtime
    // logs at the markets-cron cadence (~24/weekday), NOT once per minute per open
    // tab — the tell that the TTL/poll decoupling landed. (Was ~1,440/day/tab: TTL
    // 60 == POLL_MS, so every open tab drove ~1 SWR regen/min; STEP 0 measured that
    // at ~17.6M rows/day/tab, ~20% of the read-budget plateau.)
    console.log("[markets] regenerating market-ticks-latest");
    const db = getDb();
    // HO 582 C3: latest-tick-per-symbol as N per-symbol index seeks UNION ALL'd, NOT a
    // MAX(ticked_at) GROUP BY join. The old join's subquery was a COVERING-INDEX SCAN
    // of the whole index (STEP 0: ~6,604 rows read per regeneration, and GROWING with
    // table history — at ~100 new rows/day it trends toward ~43k/regen within a year).
    // Each arm here is `WHERE symbol = ? ORDER BY ticked_at DESC LIMIT 1`, which plans
    // as a SEARCH on idx_market_ticks_symbol_time (symbol=?) with a LIMIT short-circuit
    // — STEP 0 verified all N arms SEARCH, NO temp b-tree, ~1,638 rows read total
    // (bounded by symbol count, not history), and equal cold latency (~31ms) to the
    // join. The rows are re-sorted into MARKET_SYMBOLS order below via the `order` map,
    // so no SQL ORDER BY is needed here — which is exactly what keeps EXPLAIN
    // temp-b-tree-free (an outer ORDER BY would add one).
    //
    // Two intentional behavior changes, both strict improvements (STEP 0 M3):
    //  · the 13 retired legacy symbols (DOW/GOLD/… no longer in MARKET_SYMBOLS) are
    //    never read — the old join returned them and the loop discarded them via
    //    `if (!meta) continue`;
    //  · a symbol whose newest ticked_at is tied across two identical rows (a same-run
    //    double-write — STEP 0 found CPI+WTI, which the join rendered TWICE on the tape)
    //    is deduped to its single correct latest tick by LIMIT 1.
    const latestKeys = MARKET_SYMBOLS.map((s) => s.internal);
    const rs = await db.execute({
      sql: latestKeys
        .map(
          () =>
            `SELECT symbol, price, change_pct, ticked_at, market_date FROM (SELECT symbol, price, change_pct, ticked_at, market_date FROM market_ticks WHERE symbol = ? ORDER BY ticked_at DESC LIMIT 1)`,
        )
        .join("\n      UNION ALL\n      "),
      args: latestKeys,
    });

    // HO 374: the 7d sparkline series + the 1W delta anchor, in ONE batched query
    // folded into this cached object (HO 374: no separate per-hover fetch — a
    // route-level `revalidate` is inert in Next 15, so the cache lives at the query
    // layer). Pull a 9-DAY window (2d past the 7d mark) so the delta anchor — the
    // nearest row at-or-before now−7d, accepted within the +2d tolerance — is
    // captured in the same scan; the sparkline itself uses only the ≤7d slice. POLY-*
    // are excluded: the odds sparkline draws from the deeper Kalshi series (HO 251),
    // never the Polymarket half (POLY-SHUTDOWN had zero rows anyway, until HO 808
    // dropped it).
    const sparkKeys = MARKET_SYMBOLS.filter((s) => s.source !== "polymarket").map(
      (s) => s.internal,
    );
    // HO 582 C2: the predicate is a SARGABLE `ticked_at >= ?` range, NOT
    // `julianday(ticked_at) >= julianday('now','-9 day')`. The julianday() wrap on the
    // column was non-sargable — it defeated idx_market_ticks_symbol_time, so within
    // each spark symbol SQLite read EVERY row that symbol owns (STEP 0: 5,636 rows
    // read to return ~1,619). The JS-ISO bound compares directly against the stored
    // representation (ticked_at is `new Date().toISOString()`, YYYY-MM-DDTHH:MM:SS.sssZ
    // — STEP 0 M1 confirmed), so EXPLAIN is a per-symbol range SEARCH and STEP 0 M3a
    // proved the result is row-for-row identical to the julianday form. Do NOT switch
    // to SQLite datetime('now','-9 day') — it emits `YYYY-MM-DD HH:MM:SS` (space, no
    // T/Z) and lexicographic comparison against ISO-T text is wrong at the day
    // boundary. One app-clock `now` drives BOTH the SQL bound and the JS window math
    // below, so the sargable bound and the anchor/spark slices agree on one instant.
    const nowMs = Date.now();
    const sparkBound = new Date(nowMs - 9 * 86_400_000).toISOString(); // now − 9d
    const seriesRs = await db.execute({
      sql: `SELECT symbol, price, ticked_at
            FROM market_ticks
            WHERE symbol IN (${sparkKeys.map(() => "?").join(",")})
              AND ticked_at >= ?
            ORDER BY symbol, ticked_at`,
      args: [...sparkKeys, sparkBound],
    });
    const windowStartMs = nowMs - 7 * 86_400_000;
    const anchorFloorMs = windowStartMs - 2 * 86_400_000; // now − 9d (the +2d tolerance)
    const seriesBySymbol = new Map<string, { t: number; p: number }[]>();
    for (const r of seriesRs.rows) {
      const sym = r.symbol as string;
      const t = Date.parse(r.ticked_at as string);
      const p = r.price as number;
      if (!Number.isFinite(t) || typeof p !== "number" || !Number.isFinite(p)) {
        continue;
      }
      let arr = seriesBySymbol.get(sym);
      if (!arr) seriesBySymbol.set(sym, (arr = []));
      arr.push({ t, p });
    }

    const symbolMap = new Map(MARKET_SYMBOLS.map((s) => [s.internal, s]));
    const out: MarketTick[] = [];
    for (const row of rs.rows) {
      const internal = row.symbol as string;
      const meta = symbolMap.get(internal);
      if (!meta) continue; // unknown internal symbol — skip rather than crash

      // HO 374: spark = the ≤7d slice; 1W anchor = the nearest row in the tolerance
      // window [now−9d, now−7d]. The series is time-ascending, so the LAST qualifying
      // point is the one nearest the 7d mark. No anchor → the <7d cohort → delta null.
      //
      // HO 373 premise correction: the monthly cohort (CPI/UNEMP) is NOT ~0–1 points
      // in 7d as that handoff assumed — the markets cron re-inserts the same monthly
      // value every run with a fresh ticked_at (HO 251 washing), so the table holds
      // ~11 SAME-PRICE rows in 7d. Drawn literally that's a meaningless flat
      // sparkline + a "1W +0.0%" delta. A monthly print is one real observation, so
      // suppress BOTH for monthly → it renders figure + freshness only (HO 374's
      // intended monthly behavior, just not the auto-gate the handoff expected).
      const monthly = meta.cadence === "monthly";
      const series = monthly ? [] : seriesBySymbol.get(internal) ?? [];
      const spark = series.filter((pt) => pt.t >= windowStartMs);
      let anchorPrice: number | null = null;
      for (const pt of series) {
        if (pt.t <= windowStartMs && pt.t >= anchorFloorMs) anchorPrice = pt.p;
      }
      const nowPrice = row.price as number;
      let delta1w: number | null = null;
      if (anchorPrice !== null) {
        // kalshi → percentage points (the price is already a probability); else
        // percent (guard the divide-by-zero, though a 0 market price is implausible).
        delta1w =
          meta.cadence === "kalshi"
            ? nowPrice - anchorPrice
            : anchorPrice !== 0
              ? ((nowPrice - anchorPrice) / anchorPrice) * 100
              : null;
      }

      out.push({
        symbol: internal,
        label: meta.label,
        fullName: meta.fullName,
        price: row.price as number,
        changePct: (row.change_pct as number | null) ?? null,
        tickedAt: row.ticked_at as string,
        marketDate: row.market_date as string,
        format: meta.format,
        group: meta.group,
        cadence: meta.cadence,
        eod: meta.source === "fred" && meta.cadence === "daily",
        spark,
        delta1w,
      });
    }
    // Preserve the in-code MARKET_SYMBOLS order so the tape renders in tape
    // order regardless of DB row order. The sort itself has never been in
    // question; the sentence explaining who consumes it was wrong twice over,
    // and both are corrected here (HO 737, backlog line opened HO 669).
    //
    // ONE TAPE, NOT TWO. This used to say MarketsTape partitions the list by
    // `group` into two tapes. That went false at HO 234, when the dual
    // counter-scrolling pair collapsed to a single tape: the `group` prop had
    // zero callers from that day on, and HO 669 merely deleted a prop the
    // sentence had already been lying about for months. `group` survives on the
    // row (it is set a few lines up) as metadata, not as a layout axis.
    //
    // THE ROSTER IS NOT THE HO 178 ONE. It named 17 symbols — equities SPX,
    // NDQ, DOW, ITA, XLK, XLV, XLF, XLE, XLI then commodities WTI, GOLD,
    // SILVER, NATGAS, DXY, TNX, VIX, BTC — and 13 of those were retired at
    // HO 251, which the sibling comment a few lines above already records.
    // MARKET_SYMBOLS carries 14 today (measured 2026-09-19): SPX, NDQ, NVDA,
    // AAPL, MSFT, GOOGL, LMT, TNX, CPI, UNEMP, SHUTDOWN, FEDCUT, RECESSION,
    // WTI. Read the constant, not this list — it is dated for the same reason
    // every number in a comment is.
    const order = new Map(MARKET_SYMBOLS.map((s, i) => [s.internal, i]));
    out.sort((a, b) => (order.get(a.symbol) ?? 0) - (order.get(b.symbol) ?? 0));
    return out;
  },
  ["market-ticks-latest"],
  // HO 582 C1: revalidate is a bounded-staleness BACKSTOP, not a refresh path. The
  // freshness mechanism is the markets cron's revalidateTag("markets") after each
  // write (single writer, app/api/cron/markets/route.ts) — that flush is what
  // surfaces a fresh tick, at cron cadence. This 24h TTL only bounds how stale the
  // tape can get if a flush is ever missed; it is deliberately NOT the poll interval.
  // DO NOT tighten it back toward POLL_MS (60s) — that re-couples regeneration to the
  // poll and re-opens the ~17.6M-rows/day/open-tab burn STEP 0 measured (HO 582).
  { tags: ["markets"], revalidate: 86400 },
);

/** The latest run for a single route, or null if that route has never run. */
export async function getLatestCronRun(route: string): Promise<CronRun | null> {
  const db = getDb();
  const rs = await db.execute({
    sql: `SELECT id, route, started_at, ended_at, elapsed_ms, status,
            payload, error_message
          FROM cron_runs
          WHERE route = ?
          ORDER BY started_at DESC, id DESC
          LIMIT 1`,
    args: [route],
  });
  const r = rs.rows[0];
  return r ? rowToCronRun(r as Record<string, unknown>) : null;
}

// ── HO 675: the expand panel's roster half ───────────────────────────────────
//
// The two reads behind the cosponsor faces and the related-bills block. Both
// hang off `/api/bill/[id]/panel` — the LAZY fetch, paid once per bill actually
// opened — and NOT off the feed's row payload. That was the HO's single biggest
// cost decision and it was measured, not argued: carrying the rosters on the
// row payload costs +504 rows PER 50-row page render, on a `bills`-tagged entry
// that is re-read after every flush; on the lazy route the same data costs ~63
// rows and only for bills someone expands.
//
// TAG: "bill-rosters", NOT "bills". Nothing writes these tables on a schedule —
// `scripts/backfill-bill-rosters.ts` is the only writer and no cron calls it —
// so joining the `bills` tag would throw the entries away ~7.3 times a day
// (89,090 rows per flush, HO 671/672) for data that had not changed. The tag
// exists now so the roster cron, when one is wired, has something to flush.
//
// The sibling panel reads are tagged `committees` / `meetings` /
// `news-breaking`; none of them is `bills` either, so this follows the route's
// existing convention rather than establishing one.

export type BillCosponsorQueryRow = {
  bioguideId: string;
  firstName: string | null;
  lastName: string | null;
  name: string | null;
  party: string | null;
  state: string | null;
  district: number | null;
  chamber: string | null;
  depictionUrl: string | null;
};

// ONE full join, every ACTIVE cosponsor, ordered earliest-first.
//
// The shape was priced rather than reasoned, and the intuitive optimisation
// lost badly. On `119-hr-842` (338 cosponsors) this reads 1,015 rows; fetching
// the party counts and then a `LIMIT 6` per party reads 3,384 — 3.3x WORSE —
// because the ORDER BY scans the whole party group whether or not six rows come
// back, and doing it per party pays that scan twice. There is no cheaper shape
// that can produce the split: the split needs a party per cosponsor, and party
// lives in `members`, so the join is not optional.
//
// WITHDRAWN COSPONSORS ARE EXCLUDED HERE, in SQL, which is the load-bearing
// half. HO 674 stored them (`sponsorship_withdrawn_date`, 77 rows corpus-wide)
// precisely so this could be a decision rather than an inheritance: a withdrawn
// cosponsor is not a cosponsor, so it is absent from the faces AND from the
// counts the party split is computed on. Filtering downstream instead would
// leave the count and the faces disagreeing on exactly the bills that have one.
export const getBillCosponsors = unstable_cache(
  async (billId: string): Promise<BillCosponsorQueryRow[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT bc.bioguide_id,
                   m.first_name, m.last_name, m.name, m.party,
                   m.state, m.district, m.chamber, m.depiction_url
            FROM bill_cosponsors bc
            JOIN members m ON m.bioguide_id = bc.bioguide_id
            WHERE bc.bill_id = ?
              AND bc.sponsorship_withdrawn_date IS NULL
            ORDER BY bc.sponsorship_date ASC NULLS LAST, bc.bioguide_id ASC`,
      args: [billId],
    });
    return rs.rows.map((r) => ({
      bioguideId: r.bioguide_id as string,
      firstName: (r.first_name as string | null) ?? null,
      lastName: (r.last_name as string | null) ?? null,
      name: (r.name as string | null) ?? null,
      party: (r.party as string | null) ?? null,
      state: (r.state as string | null) ?? null,
      district: r.district == null ? null : Number(r.district),
      chamber: (r.chamber as string | null) ?? null,
      depictionUrl: (r.depiction_url as string | null) ?? null,
    }));
  },
  ["bill-cosponsors"],
  { tags: ["bill-rosters", "members"], revalidate: 3600 },
);

export type BillRelatedQueryRow = {
  relatedBillId: string;
  relationshipType: string;
  title: string | null;
  introducedDate: string | null;
  stage: string | null;
  resolved: boolean;
};

// Every relationship row for the bill, LEFT JOINed to its target.
//
// LEFT, not INNER, and that is the whole point: 82 of 10,254 rows corpus-wide
// point at a bill the sync has not reached (74 of them 119th-Congress, filed at
// HO 674), and 16 of those sit on rows this panel PROMOTES. An INNER JOIN would
// silently drop a bill's Senate twin from the block whose entire job is to
// report that the twin exists. `resolved` is carried explicitly so the renderer
// can show the id without a link — `/bill/[id]` calls notFound().
//
// Rows are NOT deduped here. One target can arrive under several relationship
// types (484 of 9,736 pairs do), and `relationship_type` sits inside the
// primary key for exactly that reason (HO 674). The fold to one entry per
// target is `shapeRelatedBills` in lib/bill-rosters-view.ts, where it can also
// decide which type wins.
export const getBillRelatedBills = unstable_cache(
  async (billId: string): Promise<BillRelatedQueryRow[]> => {
    const db = getDb();
    const rs = await db.execute({
      sql: `SELECT r.related_bill_id, r.relationship_type,
                   b.id AS resolved_id, b.title, b.introduced_date, b.stage
            FROM bill_related_bills r
            LEFT JOIN bills b ON b.id = r.related_bill_id
            WHERE r.bill_id = ?
            ORDER BY r.related_bill_id ASC, r.relationship_type ASC`,
      args: [billId],
    });
    return rs.rows.map((r) => ({
      relatedBillId: r.related_bill_id as string,
      relationshipType: r.relationship_type as string,
      title: (r.title as string | null) ?? null,
      introducedDate: (r.introduced_date as string | null) ?? null,
      stage: (r.stage as string | null) ?? null,
      resolved: r.resolved_id != null,
    }));
  },
  ["bill-related-bills"],
  { tags: ["bill-rosters"], revalidate: 3600 },
);
