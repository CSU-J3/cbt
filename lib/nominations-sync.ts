// Nominations data-layer sync (handoff 455). Ingests 119th-Congress PNs from
// Congress.gov /nomination into the additive `nominations` table. LIST-ONLY —
// the HO 454 probe found every core field (nominationType civ/mil, organization,
// description, latestAction) on the list item, so v1 needs no per-PN detail
// fetch (far cheaper than the amendments sync). Persists a computed `disposition`
// (100% latestAction coverage + clean vocab — the differentiator vs the
// amendments status-model NO-GO).
//
// Source facts locked by the HO 454 probe:
//  - Base https://api.congress.gov/v3, api_key param, format=json, limit 250.
//  - 1,884 PNs in the 119th; ~833 civilian / ~1,051 military (nominationType bool).
//  - COMPOSITE KEY: citation is PN{number}-{partNumber}; the base-part detail
//    endpoint returns a DIFFERENT record, so the logical key is (pn_number,
//    part_number). The list is part-specific and carries the core fields.
//  - `/nomination/{congress}` honors fromDateTime + sort=updateDate asc (probed).
//  - LIST updateDate is a bulk-refresh timestamp (clusters many rows at one time);
//    detail updateDate is the real per-record date. Resume on the LIST updateDate
//    (stored == sort key), inclusive boundary — the amendments HO 447 frontier
//    lesson. On a bulk-refresh day the inclusive re-fetch re-returns the corpus;
//    every write is an idempotent upsert on `id`, so it self-heals cheaply.
//
// DEFERRED (columns exist, NULL in v1): committee_system_code + nominee_count are
// detail-only and land with a later detail-hydration HO (which also resolves the
// part-specific-detail fetch + the civilian committee-referral re-measure).
import { congressTermDates, getCurrentCongress, previousCongressTail } from "./congress";
import { congressAttempts, fetchCongressJson } from "./congress-fetch";
import { getDb } from "./db";
import { fetchError, redactSecrets } from "./redact";

const API_BASE = "https://api.congress.gov/v3";
const PAGE_SIZE = 250;
const PER_REQUEST_TIMEOUT_MS = 15_000;
const FLUSH_AT = 100;

type Db = ReturnType<typeof getDb>;
type Stmt = { sql: string; args: (string | number | null)[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface NominationListItem {
  congress: number;
  number: number;
  partNumber?: string;
  citation?: string;
  description?: string;
  organization?: string;
  nominationType?: { isCivilian?: boolean; isMilitary?: boolean };
  latestAction?: { actionDate?: string; text?: string };
  receivedDate?: string;
  updateDate?: string;
}
interface ListResponse {
  nominations?: NominationListItem[];
  pagination?: { count?: number };
}

// ---------------------------------------------------------------------------
// Disposition model (the differentiator). Deterministic, persisted at sync. The
// probe's clean 100%-coverage vocabulary maps to the confirmation pipeline
// (Received → Referred → Hearings → Reported → Calendar → Confirmed / Returned /
// Withdrawn / Rejected). Terminal outcomes first, then latest-stage-wins for the
// pipeline.
// HO 852 (HO 851's census, docs/probes/851-congress-slowdown.md § D): 191 of the
// 119th's 2,485 read `received` on a later stage on Dec 20. "Received message of
// withdrawal of nomination from the President." (77) now reads `withdrawn`; the
// Senate's floor ("Considered by Senate.", 103; any text naming cloture, 9; a
// unanimous-consent agreement, 2) reads `calendar`, the stage a nomination on the
// floor sits in; and a sequential referral's "when reported by" clause (2) no
// longer reads `reported`.
// HO 853: the Senate's disapproval ("Nomination disapproved by the Senate…", 2 on
// Dec 20) reads `rejected`, a terminal outcome; the confirmed test passes by a text
// saying a nomination was "not confirmed", which with no other reading falls to the
// residual; and "Referred sequentially to the Committee on …" reads `referred`.
// HO 854: a tabled motion to reconsider the vote by which a nomination was "not
// confirmed" falls to the residual; "Nomination referred jointly to the Committees
// on …" reads `referred`; and the residual counts a `received` on any text that
// doesn't open on "Received in the Senate".
// HO 855: a tabled motion to reconsider a cloture vote reads `calendar`, and one
// of a discharge vote falls to the residual; and the residual counts a `received`
// on any text that isn't "Received in the Senate" alone, with or without its
// period.
export type NominationDisposition =
  | "confirmed"
  | "returned"
  | "withdrawn"
  | "rejected" // terminal
  | "calendar"
  | "reported"
  | "hearings"
  | "referred"
  | "received"; // in-pipeline

export function computeNominationDisposition(text: string | null): NominationDisposition {
  if (!text) return "received";
  const t = text.toLowerCase();
  // terminal first
  // HO 853: a failed vote's "…the nomination was not confirmed…" falls through.
  if (/(?<!not )\bconfirmed\b/.test(t)) return "confirmed";
  // HO 853: the Senate's disapproval reads `rejected`, ahead of the reconsider test,
  // so a tabled motion to reconsider the vote that disapproved one reads it too.
  if (/\bdisapproved\b|\bnomination (was )?rejected\b/.test(t)) return "rejected";
  // A motion to reconsider is only entered on a COMPLETED vote, and for a
  // nomination that vote is a confirmation ~always, so tabling the reconsider =
  // confirmation finalized. The Senate does vote one down: on Dec 20 it disapproved
  // 119-pn1022-24 and 119-pn1425-00 (HO 853). So a tabled reconsider whose text
  // doesn't say how the vote went still reads `confirmed` (119-pn11-22's "Motion by
  // Senator Thune to reconsider tabled in Senate…"), and one naming a disapproval
  // reads `rejected` above first. HO 854: one naming the vote by which a nomination
  // was "not confirmed" passes this test by and, with no other reading, lands at
  // `received`, where the residual counts it. HO 855: so do one naming cloture and
  // one naming a discharge, two votes on a nomination that confirm no one. Cloture
  // leaves the nomination on the floor, so a cloture vote's tabled reconsider reads
  // `calendar` at the floor test below. A discharge moves it out of committee, and
  // with no other reading its tabled reconsider lands at `received`, in the
  // residual beside a discharge by unanimous consent. Require `reconsider` so a
  // bare "motion to table [the nomination]" (a different, negative outcome) can't
  // match (HO 456).
  if (/reconsider/.test(t) && /(tabled|laid on the table)/.test(t) && !/\b(not confirmed|cloture|discharged?)\b/.test(t)) return "confirmed";
  if (/returned to the president/.test(t)) return "returned";
  // HO 852: "withdrawal" too. A text naming a motion stays out: a cloture motion
  // can be withdrawn, and that leaves the nomination on the floor.
  if (/\bwithdraw(n|al)\b/.test(t) && !/\bmotion\b/.test(t)) return "withdrawn";
  // in-pipeline, latest-stage-wins order
  // HO 852: the Senate's floor joins the calendar.
  if (/executive calendar|\bconsidered by senate\b|\bcloture\b|unanimous consent agreement/.test(t)) return "calendar";
  // HO 852: a sequential referral's "…; when reported by the Committee on X, … to
  // be sequentially referred to …" reads `referred` below.
  if (/ordered.*reported|(?<!when )reported by/.test(t)) return "reported";
  if (/hearings held/.test(t)) return "hearings";
  // HO 853: "Referred sequentially to the Committee on …" too. HO 854: and a joint
  // referral, "Nomination referred jointly to the Committees on …".
  if (/referred (jointly |sequentially )?to the committee/.test(t)) return "referred";
  return "received"; // the lead, "Received in the Senate" alone (HO 855), or anything unmatched, a residual
}

// A `received` result on NON-null text that ISN'T a received lead is a
// residual — a terminal/pipeline phrasing the map missed. Persisted column, so it
// matters; the sync counts + samples these (the coverage diagnostic is §4).
// HO 852: the lead is a text opening on "Received in the Senate", or one naming a
// referral. The old test passed any text naming "received", so the 77 withdrawals
// ("Received message of withdrawal…") never counted (HO 851's census, § D).
// HO 854: the referral clause went. It passed by every referral the map misses
// (HO 852's HALT paste found "Referred sequentially to the Committee on Finance."
// at `received` and out of the count), and a referral the map reads is `referred`.
// So a `received` counts on any text that isn't the lead, and the nightly warning
// names the next referral phrasing the map doesn't know.
// HO 855: the lead is the whole text, "Received in the Senate" with or without its
// period, after the trim. A text that opens on it and goes on ("Received in the
// Senate and referred to the Senate Committee on Finance.", "…and held at the
// desk.") says something the map didn't read, so it counts. Opening on the lead was
// enough before, which kept those texts out (HO 854's review).
const RECEIVED_LEAD_RE = /^received in the senate\.?$/;
export function isDispositionResidual(disp: NominationDisposition, text: string | null): boolean {
  if (disp !== "received" || !text) return false;
  const t = text.trim().toLowerCase();
  return !RECEIVED_LEAD_RE.test(t);
}

// ---------------------------------------------------------------------------
async function dbRetry<T>(label: string, fn: () => Promise<T>, maxAttempts = 8): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= maxAttempts) throw e;
      console.warn(`[nominations] ${label} attempt ${attempt} failed (${(e as Error).name}), retrying`);
      await sleep(1000 * attempt);
    }
  }
}

async function fetchJson<T>(url: string, attempt = 0): Promise<T> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS),
  });
  if (res.status === 429 && attempt < 3) {
    const wait = 2000 * (attempt + 1);
    console.warn(`[nominations] 429 throttled — sleeping ${wait}ms`);
    await sleep(wait);
    return fetchJson<T>(url, attempt + 1);
  }
  if (!res.ok) {
    const body = await res.text();
    throw fetchError(url, res.status, body);
  }
  return (await res.json()) as T;
}

function partOf(it: NominationListItem): string {
  return it.partNumber != null && String(it.partNumber).length > 0 ? String(it.partNumber) : "00";
}
function nominationId(congress: number, number: number, part: string): string {
  return `${congress}-pn${number}-${part}`;
}
function listUrl(congress: number, frontier: string, offset: number, apiKey: string): string {
  const params = new URLSearchParams({
    fromDateTime: frontier,
    sort: "updateDate asc",
    limit: String(PAGE_SIZE),
    offset: String(offset),
    format: "json",
    api_key: apiKey,
  });
  return `${API_BASE}/nomination/${congress}?${params.toString()}`;
}

// Pure: the single idempotent upsert for one list item. update_date is the LIST
// updateDate (the sweep's sort/filter key — stored == sort key keeps MAX a true
// contiguous-prefix frontier, per HO 447). committee_system_code + nominee_count
// are NULL (deferred, detail-only). disposition is computed here and persisted.
function buildNominationStatement(it: NominationListItem, congress: number, ingestedAt: string): Stmt {
  const part = partOf(it);
  const id = nominationId(it.congress ?? congress, it.number, part);
  const isMilitary = it.nominationType?.isMilitary === true ? 1 : 0;
  const actionText = it.latestAction?.text ?? null;
  const disposition = computeNominationDisposition(actionText);
  return {
    sql: `INSERT INTO nominations
      (id, congress, pn_number, part_number, citation, is_military, organization, description,
       disposition, latest_action_text, latest_action_date, received_date,
       committee_system_code, nominee_count, update_date, raw_json, ingested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        congress = excluded.congress, pn_number = excluded.pn_number, part_number = excluded.part_number,
        citation = excluded.citation, is_military = excluded.is_military, organization = excluded.organization,
        description = excluded.description, disposition = excluded.disposition,
        latest_action_text = excluded.latest_action_text, latest_action_date = excluded.latest_action_date,
        received_date = excluded.received_date, update_date = excluded.update_date,
        raw_json = excluded.raw_json, ingested_at = excluded.ingested_at`,
    args: [
      id,
      it.congress ?? congress,
      Number(it.number ?? 0),
      part,
      it.citation ?? `PN${it.number}-${part}`,
      isMilitary,
      it.organization ?? null,
      it.description ?? null,
      disposition,
      actionText,
      it.latestAction?.actionDate ?? null,
      it.receivedDate ?? null,
      null, // committee_system_code — deferred
      null, // nominee_count — deferred
      it.updateDate ?? ingestedAt,
      JSON.stringify(it),
      ingestedAt,
    ],
  };
}

export interface NominationsSyncResult {
  mode: "backfill" | "incremental";
  upserted: number;
  listPages: number;
  throttled429: number;
  deadlineHit: boolean;
  dispositionResidual: number;
  frontier: string;
  apiTotal: number;
  // HO 845: Congress.gov attempts past the first across the run, the tail's included.
  retries: number;
  // HO 839: the previous Congress's tail, present only in its 7-day window.
  tail?: NominationsTailResult;
}

// HO 839: one run's tail of the previous Congress.
export interface NominationsTailResult {
  congress: number;
  frontier: string;
  upserted: number;
  listPages: number;
  deadlineHit: boolean;
  apiTotal: number;
  // A list page that threw, redacted. The tail's failure doesn't fail the run.
  error: string | null;
}

export interface SyncNominationsOptions {
  backfill?: boolean;
  deadlineMs?: number;
  pageDelayMs?: number;
  progressEveryPages?: number;
}

// HO 839: the frontier is per congress. One MAX(update_date) over the whole table would move with every
// row the previous Congress's tail writes and skip the current Congress's updates behind it (838-ff-go.md
// ruling 5). Today every row is the 119th's, so it reads the value the whole-table form read.
async function currentFrontier(db: Db, floor: string, congress: number): Promise<string> {
  const rs = await dbRetry("frontier", () =>
    db.execute({ sql: "SELECT MAX(update_date) AS mx FROM nominations WHERE congress = ?", args: [congress] }),
  );
  return (rs.rows[0]?.mx as string | null) ?? floor;
}

export async function syncNominations(opts: SyncNominationsOptions = {}): Promise<NominationsSyncResult> {
  const { backfill = false, deadlineMs, pageDelayMs = 150, progressEveryPages = 5 } = opts;
  const db = getDb();
  const apiKey = process.env.CONGRESS_API_KEY;
  if (!apiKey) throw new Error("CONGRESS_API_KEY is not set");
  const now = new Date();
  const congress = getCurrentCongress(now);
  const floor = `${2025 + (congress - 119) * 2}-01-03T00:00:00Z`;
  const frontier = await currentFrontier(db, floor, congress);
  const ingestedAt = new Date().toISOString();

  let throttled429 = 0;
  // HO 845: Congress.gov attempts past the first (fetchCongressJson), the tail's included.
  let retries = 0;
  let dispositionResidual = 0;
  const residualSamples: string[] = [];

  const pending: Stmt[] = [];
  const flush = async () => {
    if (!pending.length) return;
    const chunk = pending.splice(0);
    await dbRetry("flush", () => db.batch(chunk, "write"));
  };

  // One listing of /nomination/{listCongress} from its frontier to the end of the list or the deadline, counting
  // into `acc`, which its caller holds, so the counts survive a throw. A list page that throws flushes what it
  // has and rethrows.
  type WalkCounts = { upserted: number; listPages: number; deadlineHit: boolean; apiTotal: number };
  const walk = async (listCongress: number, from: string, acc: WalkCounts): Promise<void> => {
    let offset = 0;
    for (;;) {
      if (deadlineMs && Date.now() >= deadlineMs) {
        acc.deadlineHit = true;
        break;
      }
      let page: ListResponse;
      try {
        // HO 845: a slow or failing page gets two more attempts inside the deadline (lib/congress-fetch.ts).
        const got = await fetchCongressJson<ListResponse>(listUrl(listCongress, from, offset, apiKey), {
          label: `nominations ${listCongress} list offset ${offset}`,
          deadlineMs,
        });
        retries += got.attempts - 1;
        page = got.data;
      } catch (e) {
        retries += congressAttempts(e) - 1;
        if ((e as Error).message.includes("429")) throttled429++;
        await flush();
        throw e;
      }
      acc.listPages++;
      if (acc.apiTotal < 0) acc.apiTotal = page.pagination?.count ?? 0;
      const items = page.nominations ?? [];
      if (!items.length) break;

      for (const it of items) {
        const actionText = it.latestAction?.text ?? null;
        const disp = computeNominationDisposition(actionText);
        if (isDispositionResidual(disp, actionText)) {
          dispositionResidual++;
          if (residualSamples.length < 5 && actionText) residualSamples.push(actionText.slice(0, 120));
        }
        pending.push(buildNominationStatement(it, listCongress, ingestedAt));
        acc.upserted++;
        if (pending.length >= FLUSH_AT) await flush();
      }
      await flush(); // durable at page boundary

      if (acc.listPages % progressEveryPages === 0) {
        console.log(`[nominations]   page ${acc.listPages} (offset ${offset}): +${acc.upserted} upserted (api total=${acc.apiTotal})`);
      }
      offset += items.length;
      if (items.length < PAGE_SIZE) break; // last page
      await sleep(pageDelayMs);
    }
    await flush();
  };

  console.log(`[nominations] mode=${backfill ? "backfill" : "incremental"} frontier=${frontier}`);

  // HO 839 (838-ff-go.md ruling 5): for 7 days after a switch, the previous Congress too, inside the same
  // deadline, from its own frontier. A nomination returned at sine die, or confirmed on the last day, lands in
  // the API after Jan 3. HO 845: the tail lists FIRST, reversing ruling 5's order. Its last night is the one
  // listing no later night repeats, and the current Congress lists again from its own frontier the next night,
  // as HO 838 reasoned for the vote tails (app/api/sync-votes/route.ts).
  let tail: NominationsTailResult | undefined;
  const t = previousCongressTail(now, 7);
  if (t) {
    // The frontier read is inside the try too, so nothing the tail does can fail the run.
    const acc: WalkCounts = { upserted: 0, listPages: 0, deadlineHit: false, apiTotal: -1 };
    let tailFrontier = "";
    try {
      const tailFloor = congressTermDates(t.congress).start.toISOString().replace(/\.\d+Z$/, "Z");
      tailFrontier = await currentFrontier(db, tailFloor, t.congress);
      console.log(`[nominations] tail congress=${t.congress} frontier=${tailFrontier}`);
      await walk(t.congress, tailFrontier, acc);
      tail = { congress: t.congress, frontier: tailFrontier, ...acc, error: null };
    } catch (e) {
      tail = { congress: t.congress, frontier: tailFrontier, ...acc, error: redactSecrets((e as Error).message) };
    }
  }

  const cur: WalkCounts = { upserted: 0, listPages: 0, deadlineHit: false, apiTotal: -1 };
  await walk(congress, frontier, cur);

  if (dispositionResidual > 0) {
    console.warn(`[nominations] disposition residual: ${dispositionResidual} rows fell to "received" on non-lead text — sample:`);
    for (const r of residualSamples) console.warn(`    ${r}`);
  }

  return {
    mode: backfill ? "backfill" : "incremental",
    upserted: cur.upserted,
    listPages: cur.listPages,
    throttled429,
    deadlineHit: cur.deadlineHit,
    dispositionResidual,
    frontier,
    apiTotal: cur.apiTotal,
    retries,
    ...(tail ? { tail } : {}),
  };
}

export interface RepairResult {
  liveCount: number; // pagination.count — can OVERCOUNT (API lists exact-duplicate entries)
  distinctLive: number; // distinct (congress, pn_number, part_number) ids the list enumerates
  duplicates: number; // liveCount - distinctLive — API duplicate list entries (a drift, not a gap)
  storedBefore: number;
  storedAfter: number;
  repaired: number;
  passes: number;
  complete: boolean;
}

// Close the holes the frontier-sweep backfill can't. Like amendments, the list
// paginates by `sort=updateDate asc` with no stable tiebreaker, and the bulk-
// refresh clustering (many rows share one updateDate) means offset windows can
// skip across tie-group boundaries. UNLIKE amendments, the list carries every
// column, so repair upserts the missing ids DIRECTLY from the enumerated item —
// no detail fetch. Enumeration can be lossy (tie-order drift), so it loops.
//
// COMPLETION GATES ON THE DISTINCT-ENUMERABLE SET, not pagination.count. The
// /nomination list carries EXACT-DUPLICATE entries (HO 455: 5 in the 119th, e.g.
// PN1022-12 listed twice byte-identically), so pagination.count > distinct ids and
// a deduped store (PK on id) can NEVER reach it — the amendments gate (stored >=
// pagination.count) would loop forever false. The corpus is complete when a full
// enumeration surfaces 0 missing (every distinct live id is stored); the duplicate
// drift (liveCount - distinctLive) is reported, not chased (the LDA-40 pattern).
export async function repairNominations(opts: { maxPasses?: number } = {}): Promise<RepairResult> {
  const { maxPasses = 8 } = opts;
  const db = getDb();
  const apiKey = process.env.CONGRESS_API_KEY;
  if (!apiKey) throw new Error("CONGRESS_API_KEY is not set");
  const congress = getCurrentCongress();
  const ingestedAt = new Date().toISOString();

  const countUrl = `${API_BASE}/nomination/${congress}?${new URLSearchParams({ limit: "1", format: "json", api_key: apiKey })}`;
  const liveCount = (await fetchJson<ListResponse>(countUrl)).pagination?.count ?? -1;
  const countStored = async () =>
    Number((await dbRetry("repair-count", () => db.execute("SELECT COUNT(*) AS n FROM nominations"))).rows[0]?.n ?? 0);
  const storedBefore = await countStored();

  let repaired = 0;
  let passes = 0;
  let distinctLive = 0;
  let complete = false;
  for (let pass = 1; pass <= maxPasses; pass++) {
    passes = pass;

    // Enumerate the full list (offset walk, no fromDateTime) -> id -> item.
    const byId = new Map<string, NominationListItem>();
    let offset = 0;
    for (;;) {
      const url = `${API_BASE}/nomination/${congress}?${new URLSearchParams({
        sort: "updateDate asc",
        limit: String(PAGE_SIZE),
        offset: String(offset),
        format: "json",
        api_key: apiKey,
      })}`;
      const page = await fetchJson<ListResponse>(url);
      const items = page.nominations ?? [];
      if (!items.length) break;
      for (const it of items) byId.set(nominationId(it.congress ?? congress, it.number, partOf(it)), it);
      offset += items.length;
      if (items.length < PAGE_SIZE) break;
      await sleep(120);
    }
    distinctLive = byId.size;

    const rs = await dbRetry("repair-stored", () => db.execute("SELECT id FROM nominations"));
    const stored = new Set(rs.rows.map((r) => r.id as string));
    const missing = [...byId.keys()].filter((id) => !stored.has(id));
    console.log(
      `[nominations] repair pass ${pass}: enumerated ${byId.size} distinct (pagination.count=${liveCount}), ${missing.length} missing`,
    );
    if (!missing.length) {
      // Every distinct enumerable id is stored — complete. pagination.count may
      // still exceed byId.size (API duplicate list entries); that's the drift,
      // not a gap.
      complete = true;
      break;
    }

    const pending: Stmt[] = [];
    let repairedThisPass = 0;
    for (const id of missing) {
      const it = byId.get(id)!;
      pending.push(buildNominationStatement(it, congress, ingestedAt));
      repaired++;
      repairedThisPass++;
      if (pending.length >= FLUSH_AT) {
        const chunk = pending.splice(0);
        await dbRetry("repair-flush", () => db.batch(chunk, "write"));
      }
    }
    if (pending.length) {
      const chunk = pending.splice(0);
      await dbRetry("repair-flush", () => db.batch(chunk, "write"));
    }
    if (repairedThisPass === 0) break;
  }

  const storedAfter = await countStored();
  const duplicates = liveCount >= 0 && distinctLive > 0 ? liveCount - distinctLive : 0;
  return { liveCount, distinctLive, duplicates, storedBefore, storedAfter, repaired, passes, complete };
}

// ---------------------------------------------------------------------------
// HO 459: committee cross-link hydration. The HO 458 GO — 98% civilian referral
// presence, 100% resolution to tracked committees, per-part `raw_json.url` IS the
// record (the base /nomination/{c}/{n} is a stub for multi-part PNs), ~1.98
// fetches/row. Keys per (pn_number, part_number): follow each stored row's own
// `url` (do NOT key on base), read `committees` {count,url} (a 2nd fetch when
// count>0), store committees[0].systemCode (primary referral — the 6/150 dual tail
// drops its secondary, disclosed via dualReferralDropped, not a link table). Every
// processed row gets a `committee_hydrated_at` stamp — INCLUDING the ~2% with no
// committee — so no-committee rows exit the partial-index queue and never re-fetch.
// A fetch failure (429/network) leaves the stamp NULL → retried next run.
const HYDRATE_PACE_MS = 120; // the 454/458 probe pace — well under the 429 threshold

interface CommitteeRef { systemCode?: string; name?: string; [k: string]: unknown }
interface NominationDetail {
  committees?: CommitteeRef[] | { count?: number; url?: string };
  [k: string]: unknown;
}

// Append api_key (+ format=json if absent) — the 454 sub-resource pattern. The
// stored row url and the committees sub-resource url both already carry
// ?format=json, so this only adds the key in practice.
function withKey(url: string, apiKey: string): string {
  const sep = url.includes("?") ? "&" : "?";
  const fmt = url.includes("format=") ? "" : "format=json&";
  return `${url}${sep}${fmt}api_key=${apiKey}`;
}

export interface HydrateOptions { backfill?: boolean; deadlineMs?: number; cap?: number }
export interface HydrateResult {
  mode: "backfill" | "delta";
  processed: number;
  withCommittee: number;
  noCommittee: number;
  resolvedAgainstTracked: number;
  unresolved: number;
  dualReferralDropped: number;
  fetches: number;
  throttled429: number;
  deadlineHit: boolean;
  remaining: number;
}

export async function hydrateNominations(opts: HydrateOptions = {}): Promise<HydrateResult> {
  const { backfill = false, deadlineMs } = opts;
  const cap = opts.cap ?? (backfill ? 100_000 : 40);
  const db = getDb();
  const apiKey = process.env.CONGRESS_API_KEY;
  if (!apiKey) throw new Error("CONGRESS_API_KEY is not set");

  // Tracked set for the `unresolved` tally ONLY — storage is loose-link (store
  // whatever the API returns). The 458 probe saw 0 unresolved, so a nonzero here
  // is a `sync:committees` drift signal worth surfacing (chronicErr).
  const cteRows = await dbRetry("hydrate-committees", () => db.execute("SELECT system_code FROM committees"));
  const tracked = new Set(cteRows.rows.map((r) => String(r.system_code)));

  // Deterministic ascending order over exactly the un-hydrated civilian rows, via
  // the partial index (forced — Turso mis-plans the IS NULL scan unhinted). Rows
  // drain out as they hydrate, so the queue scan stays tiny; resumable across runs.
  const queue = await dbRetry("hydrate-queue", () =>
    db.execute({
      sql: `SELECT id, pn_number, part_number, raw_json
            FROM nominations INDEXED BY idx_nominations_hydrate
            WHERE is_military = 0 AND committee_hydrated_at IS NULL
            ORDER BY pn_number ASC LIMIT ?`,
      args: [cap],
    }),
  );

  let processed = 0;
  let withCommittee = 0;
  let noCommittee = 0;
  let resolvedAgainstTracked = 0;
  let unresolved = 0;
  let dualReferralDropped = 0;
  let fetches = 0;
  let throttled429 = 0;
  let deadlineHit = false;

  const nowStamp = () => new Date().toISOString();
  const pending: Stmt[] = [];
  const flush = async () => {
    if (!pending.length) return;
    const chunk = pending.splice(0);
    await dbRetry("hydrate-flush", () => db.batch(chunk, "write"));
  };
  const patch = (code: string | null, id: string): Stmt => ({
    sql: `UPDATE nominations SET committee_system_code = ?, committee_hydrated_at = ? WHERE id = ?`,
    args: [code, nowStamp(), id],
  });

  console.log(`[nominations] hydrate mode=${backfill ? "backfill" : "delta"} queued=${queue.rows.length} (cap ${cap})`);

  for (const row of queue.rows) {
    if (deadlineMs && Date.now() >= deadlineMs) {
      deadlineHit = true;
      break;
    }
    const id = String(row.id);
    let url = "";
    try {
      url = String(JSON.parse(String(row.raw_json ?? "{}")).url ?? "");
    } catch {
      /* malformed raw_json — treated as no-url below */
    }
    if (!url) {
      // No fetchable url (shouldn't happen — 458 saw 100% coverage). Stamp so it
      // exits the queue; code stays NULL. Counts as no-committee.
      noCommittee++;
      pending.push(patch(null, id));
      processed++;
      if (pending.length >= FLUSH_AT) await flush();
      continue;
    }

    let code: string | null = null;
    try {
      await sleep(HYDRATE_PACE_MS);
      const detail = (await fetchJson<{ nomination?: NominationDetail }>(withKey(url, apiKey))).nomination ?? {};
      fetches++;
      let committees: CommitteeRef[] = [];
      const c = detail.committees;
      if (Array.isArray(c)) {
        committees = c;
      } else if (c && typeof c === "object" && (c as { count?: number }).count && (c as { url?: string }).url) {
        await sleep(HYDRATE_PACE_MS);
        const sub = await fetchJson<{ committees?: CommitteeRef[] }>(withKey((c as { url: string }).url, apiKey));
        fetches++;
        committees = sub.committees ?? [];
      }
      if (committees.length > 0) {
        withCommittee++;
        if (committees.length > 1) dualReferralDropped++;
        code = (committees[0]?.systemCode ?? "").toLowerCase() || null;
        if (code) (tracked.has(code) ? resolvedAgainstTracked++ : unresolved++);
      } else {
        noCommittee++;
      }
    } catch (e) {
      // Leave committee_hydrated_at NULL so this row is retried next run (do NOT
      // stamp a failed fetch — that would silently drop it to no-committee).
      if ((e as Error).message.includes("429")) throttled429++;
      else console.warn(`[nominations] hydrate fetch fail ${id}: ${(e as Error).message}`);
      continue;
    }

    pending.push(patch(code, id));
    processed++;
    if (pending.length >= FLUSH_AT) await flush();
  }
  await flush();

  const remaining = Number(
    (
      await dbRetry("hydrate-remaining", () =>
        db.execute(
          "SELECT COUNT(*) AS n FROM nominations INDEXED BY idx_nominations_hydrate WHERE is_military = 0 AND committee_hydrated_at IS NULL",
        ),
      )
    ).rows[0]?.n ?? 0,
  );

  return {
    mode: backfill ? "backfill" : "delta",
    processed,
    withCommittee,
    noCommittee,
    resolvedAgainstTracked,
    unresolved,
    dualReferralDropped,
    fetches,
    throttled429,
    deadlineHit,
    remaining,
  };
}

// ---------------------------------------------------------------------------
// HO 852: recompute the stored dispositions from the stored text. A re-run of the
// sync reads only the delta above the frontier (HO 456, docs/oddities-archive.md:151),
// and a DELETE + --backfill would drop every row's committee hydration too. This
// reads id, disposition, is_military and latest_action_text of every row, any
// congress, and lists each row whose stored disposition differs from the map's
// reading of its stored text, grouped by stored and computed disposition and by
// phrasing (HO 851's census phrasing, scripts/diagnostic/congress-slowdown-851.ts:549),
// with the corpus's residual under the test above. It makes no Congress.gov call.
// With `write`, each listed row's disposition alone is updated, in batches of 100,
// on its stored value: update_date (the frontier), raw_json, ingested_at and the
// hydration stay as they are. A row a nightly run moved to another disposition since
// the read matches nothing and counts as skipped. The WHERE reads the disposition alone,
// so a row moved to new text under the same disposition still matches, and a batch
// that committed but lost its answer reads its rows as skipped on the retry: the list
// run again after the write is the read-back.
export interface RecomputeGroup {
  stored: string;
  computed: NominationDisposition;
  phrasing: string;
  count: number;
  civilian: number;
  example: string;
  ids: string[];
}
export interface RecomputeResult {
  rows: number;
  changed: number;
  written: number;
  skipped: number;
  residual: number;
  groups: RecomputeGroup[];
}
const RECOMPUTE_BATCH = 100;

export function nominationPhrasing(text: string | null): string {
  return text == null ? "(no text)" : text.replace(/(Committee on )([^.,]*)/g, "$1…").replace(/\d+/g, "#");
}

export async function recomputeNominationDispositions(opts: { write?: boolean } = {}): Promise<RecomputeResult> {
  const db = getDb();
  const rs = await dbRetry("recompute-read", () =>
    db.execute("SELECT id, disposition, is_military, latest_action_text FROM nominations ORDER BY id"),
  );
  let residual = 0;
  const changed: { id: string; stored: string; computed: NominationDisposition }[] = [];
  const byKey = new Map<string, RecomputeGroup>();
  for (const r of rs.rows) {
    const id = String(r.id);
    const stored = String(r.disposition);
    const text = r.latest_action_text == null ? null : String(r.latest_action_text);
    const computed = computeNominationDisposition(text);
    if (isDispositionResidual(computed, text)) residual++;
    if (computed === stored) continue;
    changed.push({ id, stored, computed });
    const phrasing = nominationPhrasing(text);
    const key = `${stored}\u0000${computed}\u0000${phrasing}`;
    const g = byKey.get(key) ?? { stored, computed, phrasing, count: 0, civilian: 0, example: id, ids: [] };
    g.count++;
    if (Number(r.is_military) === 0) g.civilian++;
    g.ids.push(id);
    byKey.set(key, g);
  }
  const groups = [...byKey.values()].sort(
    (a, b) => b.count - a.count || a.stored.localeCompare(b.stored) || a.computed.localeCompare(b.computed) || a.phrasing.localeCompare(b.phrasing),
  );
  let written = 0;
  let skipped = 0;
  if (opts.write) {
    for (let i = 0; i < changed.length; i += RECOMPUTE_BATCH) {
      const chunk = changed.slice(i, i + RECOMPUTE_BATCH).map((c) => ({
        sql: "UPDATE nominations SET disposition = ? WHERE id = ? AND disposition = ?",
        args: [c.computed, c.id, c.stored],
      }));
      const done = await dbRetry("recompute-write", () => db.batch(chunk, "write"));
      for (const d of done) {
        if (d.rowsAffected > 0) written += d.rowsAffected;
        else skipped++;
      }
    }
  }
  return { rows: rs.rows.length, changed: changed.length, written, skipped, residual, groups };
}
