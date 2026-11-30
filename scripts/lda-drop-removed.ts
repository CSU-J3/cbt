// HO 842 — drop a lobbying filing lda.gov has removed, by hand. The gap lister
// never deletes (841-ff-go.md ruling 4): a stored filing the API doesn't list is
// only reported as store-only. Ruling 6 sends the one HO 841 found
// (673779cc-9ea9-4b70-be72-5b40dd0b68f1, 2026 Q3) out of the store after a fresh
// detail GET still reads 404, so the store mirrors lda.gov.
//
// For each --uuid, one detail GET (/filings/{uuid}/, the key by name in the
// Authorization header). Only a 404 leads anywhere: without --write the script
// prints what it would delete, with row counts; with --write it deletes the
// filing's rows from lda_activity_bills, lda_activities and lda_filings in one
// batch, children first, then reads the counts back. Any other status leaves the
// filing in place and says so. lda_names is left alone: HO 598's lookup rows are
// never deleted (a stale name only widens the candidate set).
//
//   npx tsx scripts/lda-drop-removed.ts --uuid <uuid> [--uuid <uuid> …] [--write]
import "dotenv/config";
import { getDb } from "../lib/db";

const argv = process.argv.slice(2);
const write = argv.includes("--write");
const uuids = argv.flatMap((a, i) => (a === "--uuid" && argv[i + 1] ? [argv[i + 1]!] : []));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TABLES = ["lda_activity_bills", "lda_activities", "lda_filings"] as const;

async function main() {
  if (!uuids.length || uuids.some((u) => !UUID.test(u))) {
    console.error("usage: lda-drop-removed.ts --uuid <filing uuid> [--uuid …] [--write]");
    process.exit(2);
  }
  const key = process.env.LDA_API_KEY;
  if (!key) {
    console.error("LDA_API_KEY not set");
    process.exit(1);
  }
  const db = getDb();
  const counts = async (u: string) => {
    const out: Record<string, number> = {};
    for (const t of TABLES) {
      const rs = await db.execute({ sql: `SELECT COUNT(*) AS n FROM ${t} WHERE filing_uuid = ?`, args: [u] });
      out[t] = Number(rs.rows[0]?.n ?? 0);
    }
    return out;
  };
  for (const u of uuids) {
    const before = await counts(u);
    const where = await db.execute({ sql: "SELECT filing_year, filing_type, dt_posted FROM lda_filings WHERE filing_uuid = ?", args: [u] });
    const row = where.rows[0];
    const stored = row ? `${row.filing_year} ${row.filing_type} ${row.dt_posted}` : "not stored";
    const r = await fetch(`https://lda.gov/api/v1/filings/${u}/`, { headers: { Accept: "application/json", Authorization: `Token ${key}` } });
    await r.text();
    console.log(`${u}: lda.gov ${r.status}; stored: ${stored}; rows ${JSON.stringify(before)}`);
    if (r.status !== 404) {
      console.log(`${u}: left in place (lda.gov answers ${r.status}, not 404)`);
      continue;
    }
    if (!row && Object.values(before).every((n) => n === 0)) {
      console.log(`${u}: nothing stored, nothing to delete`);
      continue;
    }
    if (!write) {
      console.log(`${u}: would delete ${TABLES.map((t) => `${before[t]} from ${t}`).join(", ")} (dry: no --write)`);
      continue;
    }
    const rs = await db.batch(
      TABLES.map((t) => ({ sql: `DELETE FROM ${t} WHERE filing_uuid = ?`, args: [u] })),
      "write",
    );
    const after = await counts(u);
    console.log(
      `${u}: deleted ${TABLES.map((t, i) => `${rs[i]?.rowsAffected ?? "?"} from ${t}`).join(", ")}; read back ${JSON.stringify(after)}` +
        `${Object.values(after).every((n) => n === 0) ? "" : " — NOT all gone"}`,
    );
    if (!Object.values(after).every((n) => n === 0)) process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
  process.exit(1);
});
