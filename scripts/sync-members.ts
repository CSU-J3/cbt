// Refreshes the `members` table from the Congress.gov roster for the CURRENT
// Congress.
//
// HO 94: this used to seed from `SELECT DISTINCT sponsor_bioguide_id FROM
// bills`, which structurally missed any current member who hadn't sponsored a
// bill yet (notably special-election winners). It now enumerates the roster
// endpoint directly, so the table reflects the actual membership, and
// carries an `is_current` flag so members who served part of the Congress but
// no longer do (deaths, resignations) are kept as rows rather than deleted.
//
// HO 712: the Congress is DERIVED (`getCurrentCongress()`), not hardcoded.
// `--congress N` pins it — for a re-run against a Congress that is not the
// current one, and for the no-op proof run. On 2027-01-03 the derived value
// flips to 120 and one run of this script IS the rollover: new members added,
// defeated and retired members marked non-current, and every House
// `next_election_year` rolling to 2028, which is what mints the 2028 House
// race rows through `backfill:races`. Run it AFTER the noon-ET swearing-in,
// never in the twelve hours between UTC midnight and it — `getCurrentCongress`
// returns 120 from 00:00Z and the roster is not populated until the members
// are seated. The floor below refuses the empty answer either way.
//
// Endpoints (verified HO 94 — do NOT use `/member?congress={N}`, which does
// not filter by Congress and returns ~2,700 historical members):
//   GET /member/congress/{N}                    — full roster (555 at the 119th)
//   GET /member/congress/{N}?currentMember=true  — currently serving (539)
//   GET /member/{bioguideId}                     — per-member detail
//
// The full-vs-current gap is the inactivity signal. Detail is fetched per member
// so every existing column (birth year, depiction, derived term years) stays
// populated — the roster list endpoint is too sparse for that on its own.
//
// Manual: `npm run sync:members`. ~90s. Re-run after any special election or
// redraw; quarterly at minimum otherwise.
// HO 843: a run that writes flushes the `members` cache tag (flushTagRemote, lib/cache/flush-remote.ts) from a `finally`.
import "dotenv/config";
import yaml from "js-yaml";
import specialElectionsData from "../data/senate-special-elections.json";
import { getCurrentCongress, ordinal } from "../lib/congress";
import { getDb } from "../lib/db";
import {
  houseNextElection,
  houseTermEndForState,
  isPastElectionDay,
  senateNextElection,
  senateTermEnd,
  senateTermStart,
  senateYearsFromClass,
} from "../lib/derive-term";
import { flushTagRemote } from "../lib/cache/flush-remote";
import { assertRosterFloors } from "../lib/roster-floor";
import { stateAbbr } from "../lib/states";

// HO 712: derived, with `--congress N` to pin. A bad value is rejected here
// rather than becoming a 404 four hundred calls in.
function resolveCongress(argv: string[]): number {
  const i = argv.indexOf("--congress");
  if (i === -1) return getCurrentCongress();
  const raw = argv[i + 1];
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1 || n > 200) {
    throw new Error(`--congress expects an integer 1-200, got "${raw ?? ""}"`);
  }
  return n;
}

const CONGRESS = resolveCongress(process.argv);
const CONGRESS_PINNED = process.argv.includes("--congress");
const PAGE_LIMIT = 250;
const DELAY_MS = 150;

const LEGISLATORS_YAML =
  "https://raw.githubusercontent.com/unitedstates/congress-legislators/main/legislators-current.yaml";

// The legislators-current.yaml term block (last entry is the sitting term).
// Only `type`/`class` are consumed here — Congress.gov omits Senate class, so
// this YAML is the sole source for it (same file sync:crosswalk reads).
type YamlTerm = { type?: string; class?: number };
type YamlLegislator = { id?: { bioguide?: string }; terms?: YamlTerm[] };

// data/senate-special-elections.json — cycle-scoped exceptions checked (by
// bioguide) before the class default. See that file's _comment for the rules.
type SpecialElection = {
  state?: string;
  bioguide?: string;
  cycle?: number;
  next_election_year?: number;
  current_term_end_year?: number;
};

// bioguide → Senate class (1|2|3) from the last terms[] entry of each current
// senator. One GET + local parse; House members / non-senators are absent.
async function fetchSenateClasses(): Promise<Map<string, number>> {
  const res = await fetch(LEGISLATORS_YAML);
  if (!res.ok) throw new Error(`legislators-current.yaml HTTP ${res.status}`);
  const records = yaml.load(await res.text()) as YamlLegislator[];
  if (!Array.isArray(records) || records.length === 0)
    throw new Error("parsed legislators-current.yaml is empty — aborting");
  const classes = new Map<string, number>();
  for (const rec of records) {
    const bio = rec.id?.bioguide;
    const last = rec.terms?.[rec.terms.length - 1];
    if (!bio || !last || last.type !== "sen") continue;
    if (typeof last.class === "number") classes.set(bio, last.class);
  }
  return classes;
}

// Load the special-election exceptions, keyed by bioguide, dropping any that
// have already voted (their cycle is at or below the effective floor — after
// election day the current year no longer counts as "upcoming"). Expired
// entries fall through to the class default (OH/FL revert to Class-3 → 2028).
function loadSpecialElections(now: Date): Map<string, SpecialElection> {
  const raw = specialElectionsData as SpecialElection[];
  const floor = now.getUTCFullYear() + (isPastElectionDay(now) ? 1 : 0);
  const map = new Map<string, SpecialElection>();
  for (const e of raw) {
    if (!e.bioguide || e.next_election_year == null) continue; // skip _comment-only rows
    if (e.next_election_year < floor) continue; // already voted → expired
    map.set(e.bioguide, e);
  }
  return map;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Accepts both partyAbbreviation ("R", "D", "I", "ID") and partyName
// ("Republican", "Democratic", "Independent"). The Congress.gov member
// endpoint stores partyHistory[].partyAbbreviation as the short form, but
// fall back to substring matching for robustness.
function normalizeParty(
  party: string | null | undefined,
): "R" | "D" | "I" | null {
  if (!party) return null;
  const upper = party.trim().toUpperCase();
  if (upper === "R") return "R";
  if (upper === "D") return "D";
  const lower = party.toLowerCase();
  if (lower.includes("republican")) return "R";
  if (lower.includes("democrat")) return "D";
  return "I";
}

type Term = {
  startYear?: number;
  endYear?: number;
  chamber?: string;
  district?: number;
  stateName?: string;
  stateCode?: string;
  memberType?: string;
  congress?: number;
};

type PartyHistoryEntry = {
  partyAbbreviation?: string;
  partyName?: string;
  startYear?: number;
};

type Member = {
  bioguideId?: string;
  directOrderName?: string;
  firstName?: string;
  lastName?: string;
  partyHistory?: PartyHistoryEntry[];
  state?: string;
  birthYear?: string | number;
  depiction?: { imageUrl?: string };
  // The /member/{bioguideId} response returns terms as a direct array, NOT
  // wrapped in { item: [] } despite some doc samples suggesting otherwise.
  terms?: Term[];
};

type MemberResponse = { member?: Member };

// The /member/congress/{congress} list endpoint returns sparse member stubs;
// only the bioguideId is consumed here (detail is fetched separately).
type RosterStub = { bioguideId?: string };
type RosterResponse = {
  members?: RosterStub[];
  pagination?: { count?: number; next?: string | null };
};

function deriveChamber(term: Term | null): "house" | "senate" | null {
  const c = (term?.chamber ?? "").toLowerCase();
  if (c.includes("senate")) return "senate";
  if (c.includes("house")) return "house";
  return null;
}

function pickCurrentTerm(terms: Term[]): Term | null {
  if (terms.length === 0) return null;
  return [...terms].sort(
    (a, b) => (b.startYear ?? 0) - (a.startYear ?? 0),
  )[0]!;
}

function pickCurrentParty(history: PartyHistoryEntry[] | undefined): string | null {
  if (!history || history.length === 0) return null;
  const sorted = [...history].sort(
    (a, b) => (b.startYear ?? 0) - (a.startYear ?? 0),
  );
  return sorted[0]?.partyAbbreviation ?? sorted[0]?.partyName ?? null;
}

// Term math is delegated to lib/derive-term.ts. HO 411 replaced the Senate
// derivation: the year-pair now comes deterministically from the senator's
// class (the old startYear+6 / 3-Congress modular walkback drifted on 18 of 100
// senators — HO 410), consulting the special-election list first. House is
// one Congress = one term, except Puerto Rico's resident commissioner, whose
// four-year term follows the calendar (HO 838; houseTermEndForState).
function deriveTermYears(
  chamber: "house" | "senate" | null,
  terms: Term[],
  latestTermStartYear: number | undefined,
  ctx: {
    senateClass: number | null;
    special: SpecialElection | undefined;
    now: Date;
    state: string | null;
  },
): { endYear: number | null; nextElection: number | null } {
  if (chamber === "senate") {
    // 1. Special election (OH/FL 2026) — explicit pair; legitimately breaks the
    //    ney = ctey-1 invariant, so it must win over the class default.
    if (ctx.special) {
      return {
        endYear: ctx.special.current_term_end_year ?? null,
        nextElection: ctx.special.next_election_year ?? null,
      };
    }
    // 2. Class default — deterministic from Senate class (the durable fix).
    if (ctx.senateClass !== null) {
      const y = senateYearsFromClass(ctx.senateClass, ctx.now);
      return {
        endYear: y?.termEnd ?? null,
        nextElection: y?.nextElection ?? null,
      };
    }
    // 3. No class in the yaml (departed senator absent from
    //    legislators-current) — keep the legacy modular derivation so
    //    is_current=0 rows keep a sensible year-pair instead of nulling.
    const ts = senateTermStart(terms);
    if (ts === null) return { endYear: null, nextElection: null };
    return { endYear: senateTermEnd(ts), nextElection: senateNextElection(ts) };
  }
  if (chamber === "house" && latestTermStartYear !== undefined) {
    const endYear = houseTermEndForState(ctx.state, latestTermStartYear);
    return { endYear, nextElection: houseNextElection(endYear) };
  }
  return { endYear: null, nextElection: null };
}

async function fetchMember(
  bioguideId: string,
  apiKey: string,
): Promise<Member> {
  const url = `https://api.congress.gov/v3/member/${bioguideId}?api_key=${encodeURIComponent(apiKey)}&format=json`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as MemberResponse;
  if (!data.member) throw new Error("response missing `member`");
  return data.member;
}

// Pages a `/member/congress/{congress}` list endpoint, offset-based, and
// returns the set of bioguide ids it contains. `extraQuery` carries an
// optional filter such as `currentMember=true`.
async function fetchRosterIds(
  apiKey: string,
  extraQuery: string,
): Promise<Set<string>> {
  const ids = new Set<string>();
  let offset = 0;
  for (;;) {
    const url =
      `https://api.congress.gov/v3/member/congress/${CONGRESS}` +
      `?offset=${offset}&limit=${PAGE_LIMIT}&format=json` +
      (extraQuery ? `&${extraQuery}` : "") +
      `&api_key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`roster HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as RosterResponse;
    const page = data.members ?? [];
    for (const m of page) {
      if (m.bioguideId) ids.add(m.bioguideId);
    }
    if (page.length < PAGE_LIMIT) break;
    offset += PAGE_LIMIT;
    await sleep(DELAY_MS);
  }
  return ids;
}

async function main() {
  const apiKey = process.env.CONGRESS_API_KEY;
  if (!apiKey) throw new Error("CONGRESS_API_KEY is not set");

  const db = getDb();
  const now = new Date();

  // HO 411: Senate class + special-election list drive the year-pair. Fetch the
  // class map once (Congress.gov has no class) and load the cycle-scoped
  // exceptions before iterating the roster.
  const senateClasses = await fetchSenateClasses();
  const specials = loadSpecialElections(now);
  console.log(
    `Senate class map: ${senateClasses.size} senators; ` +
      `active special elections: ${specials.size} (${[...specials.keys()].join(", ") || "none"})`,
  );

  // Snapshot the table before touching it so the report can distinguish
  // newly-added members from updates.
  const beforeRes = await db.execute("SELECT bioguide_id FROM members");
  const beforeIds = new Set(
    beforeRes.rows.map((r) => r.bioguide_id as string),
  );
  console.log(`Members table before: ${beforeIds.size} rows`);
  console.log(
    `Congress: ${CONGRESS} (${ordinal(CONGRESS)}) — ` +
      (CONGRESS_PINNED ? "pinned with --congress" : "derived from today's date"),
  );

  const rosterIds = await fetchRosterIds(apiKey, "");
  await sleep(DELAY_MS);
  const currentIds = await fetchRosterIds(apiKey, "currentMember=true");
  console.log(
    `Roster: ${rosterIds.size} in the ${ordinal(CONGRESS)} Congress, ` +
      `${currentIds.size} currently serving`,
  );

  // HO 712: the floor, BOTH rosters, before any write. The old check was
  // `rosterIds.size === 0` alone, which left the two shapes that actually
  // corrupt the table: an empty or partial `currentMember=true` answer marks
  // every member departed through the per-member upsert below, and a partial
  // full roster inactivates everyone outside it in the NOT IN update further
  // down. Both rosters are floored against the number the table believes are
  // SERVING — see lib/roster-floor.ts for why that baseline and not COUNT(*).
  const servingRes = await db.execute(
    "SELECT COUNT(*) AS n FROM members WHERE is_current = 1",
  );
  const serving = Number(servingRes.rows[0]?.n ?? 0);
  console.log(`Floor baseline: ${serving} serving in the table`);
  assertRosterFloors([
    { label: "full roster", size: rosterIds.size, baseline: serving },
    {
      label: "currently-serving roster",
      size: currentIds.size,
      baseline: serving,
    },
  ]);

  let fetched = 0;
  let failed = 0;
  const newlyAdded: string[] = [];
  const markedInactive: string[] = [];
  const failures: string[] = [];

  // HO 843: the write phase, from the first upsert through the leftover
  // UPDATE, counts its writes (each upsert that ran, plus the UPDATE's
  // rowsAffected), and its `finally` flushes `members` for any run that wrote,
  // a run cut by a thrown error included. A run the floors stop never gets
  // here, so it writes and flushes nothing, and the exit code is the run's own.
  // A finished write phase's flush line waits for the summary (item 5), or
  // prints before the error when the count after it throws; a cut write
  // phase's prints at once, since its summary never does.
  let writes = 0;
  let leftoverInactivated = 0;
  let writePhaseDone = false;
  const flushLines: string[] = [];
  try {
    for (const bioguideId of rosterIds) {
      const isCurrent = currentIds.has(bioguideId) ? 1 : 0;
      try {
        const member = await fetchMember(bioguideId, apiKey);
        const terms = member.terms ?? [];
        const currentTerm = pickCurrentTerm(terms);
        const chamber = deriveChamber(currentTerm);
        const senateClass =
          chamber === "senate"
            ? (senateClasses.get(bioguideId) ?? null)
            : null;
        const stateName = currentTerm?.stateName ?? member.state ?? null;
        const state = stateAbbr(stateName) ?? currentTerm?.stateCode ?? null;
        const { endYear: currentTermEndYear, nextElection: nextElectionYear } =
          deriveTermYears(chamber, terms, currentTerm?.startYear, {
            senateClass,
            special: specials.get(bioguideId),
            now,
            state,
          });
        const fallbackName =
          [member.firstName, member.lastName].filter(Boolean).join(" ") ||
          bioguideId;
        const name = member.directOrderName ?? fallbackName;
        const birthYear =
          typeof member.birthYear === "number"
            ? member.birthYear
            : member.birthYear
              ? parseInt(member.birthYear, 10) || null
              : null;
        const partyRaw = pickCurrentParty(member.partyHistory);

        await db.execute({
          sql: `INSERT INTO members (
                  bioguide_id, name, first_name, last_name, party, state, state_name,
                  district, chamber, birth_year, depiction_url,
                  current_term_end_year, next_election_year, senate_class, terms_json,
                  raw_json, is_current, fetched_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(bioguide_id) DO UPDATE SET
                  name = excluded.name,
                  first_name = excluded.first_name,
                  last_name = excluded.last_name,
                  party = excluded.party,
                  state = excluded.state,
                  state_name = excluded.state_name,
                  district = excluded.district,
                  chamber = excluded.chamber,
                  birth_year = excluded.birth_year,
                  depiction_url = excluded.depiction_url,
                  current_term_end_year = excluded.current_term_end_year,
                  next_election_year = excluded.next_election_year,
                  senate_class = excluded.senate_class,
                  terms_json = excluded.terms_json,
                  raw_json = excluded.raw_json,
                  is_current = excluded.is_current,
                  fetched_at = excluded.fetched_at`,
          args: [
            bioguideId,
            name,
            member.firstName ?? null,
            member.lastName ?? null,
            normalizeParty(partyRaw),
            state,
            stateName,
            currentTerm?.district ?? null,
            chamber,
            birthYear,
            member.depiction?.imageUrl ?? null,
            currentTermEndYear,
            nextElectionYear,
            senateClass,
            JSON.stringify(terms),
            JSON.stringify(member),
            isCurrent,
            new Date().toISOString(),
          ],
        });
        writes++;
        fetched++;
        if (!beforeIds.has(bioguideId)) newlyAdded.push(`${bioguideId} ${name}`);
        if (isCurrent === 0) markedInactive.push(`${bioguideId} ${name}`);
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`${bioguideId}: ${msg.slice(0, 120)}`);
        console.warn(`${bioguideId}: failed — ${msg.slice(0, 120)}`);
      }

      await sleep(DELAY_MS);
    }

    // Any pre-existing row whose bioguide is not in the fetched roster at all
    // (stale carryover from the old bill-sponsor seeding) is also non-current.
    const rosterList = [...rosterIds];
    const placeholders = rosterList.map(() => "?").join(", ");
    const leftover = await db.execute({
      sql: `UPDATE members SET is_current = 0
              WHERE bioguide_id NOT IN (${placeholders})`,
      args: rosterList,
    });
    leftoverInactivated = Number(leftover.rowsAffected ?? 0);
    writes += leftoverInactivated;
    writePhaseDone = true;
  } finally {
    if (writes > 0) {
      await flushTagRemote("members", {
        log: writePhaseDone ? (line) => flushLines.push(line) : console.log,
      });
    }
  }

  let afterCount: number;
  try {
    const afterRes = await db.execute("SELECT COUNT(*) AS n FROM members");
    afterCount = Number(afterRes.rows[0]!.n);
  } catch (err) {
    // The summary won't print, so the flush's line goes out here (HO 843).
    for (const line of flushLines) console.log(line);
    throw err;
  }

  console.log("\n=== Members refresh — HO 94 ===");
  console.log(`1. Row count: ${beforeIds.size} before → ${afterCount} after`);
  console.log(`2. Newly added (${newlyAdded.length}):`);
  for (const m of newlyAdded) console.log(`     ${m}`);
  if (newlyAdded.length === 0) console.log("     none");
  console.log(
    `3. ${ordinal(CONGRESS)} members marked is_current = false ` +
      `(${markedInactive.length}) ` +
      "— deaths / resignations / expulsions:",
  );
  for (const m of markedInactive) console.log(`     ${m}`);
  if (markedInactive.length === 0) console.log("     none");
  if (leftoverInactivated > 0) {
    console.log(
      `   (plus ${leftoverInactivated} pre-existing non-${ordinal(CONGRESS)} rows ` +
        "set is_current = 0)",
    );
  }
  console.log(`4. Detail fetched: ${fetched}, failed: ${failed}`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`     ${f}`);
  }
  console.log(
    writes > 0
      ? `5. ${flushLines.join("; ")}`
      : "5. No write, so no flush of `members`",
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
