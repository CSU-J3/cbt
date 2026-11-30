// Local CLI for the LDA lobbying sync (handoff 435). Same code path the cron
// route invokes in production — both share `syncLda` from lib/lda-sync.ts.
//
//   npm run sync:lda -- --backfill   # full current-Congress backfill (manual)
//   npm run sync:lda                 # incremental off the dt_posted cursor
//
// HO 842, the gap lister alone (runLdaGaps): no forward walk, uncapped, one GET a
// second, nothing sent between 12:50 and 1:15 AM MST (the daily tick's slot);
// every combo's daily window and whole pass, the weekly keys ignored and each
// written as its pass finishes. The one-off fill is this, run by hand.
//   npm run sync:lda -- --gaps                     # list, fill and stamp
//   npm run sync:lda -- --gaps --dry               # list and classify; write nothing, the keys included
//   npm run sync:lda -- --gaps --combo 2026:Q2     # only the named combos (repeatable)
//
// The backfill is thousands of paced requests (won't fit a 60s function),
// which is why it's a manual/local run, not a cron. Needs LDA_API_KEY in .env.
import "dotenv/config";
import { runLdaGaps, syncLda } from "../lib/lda-sync";

async function main() {
  const argv = process.argv.slice(2);
  const backfill = argv.includes("--backfill");
  const gaps = argv.includes("--gaps");
  const dry = argv.includes("--dry");
  const combos = argv.flatMap((a, i) => (a === "--combo" && argv[i + 1] ? [argv[i + 1]!] : []));
  const unknown = argv.filter((a, i) => !(["--backfill", "--gaps", "--dry", "--combo"].includes(a) || argv[i - 1] === "--combo"));
  // a --combo with no value would otherwise read as no --combo at all: every combo, uncapped
  if (argv.some((x, i) => x === "--combo" && (argv[i + 1] === undefined || argv[i + 1]!.startsWith("--")))) unknown.push("--combo (no value)");
  if (unknown.length) {
    console.error(`unknown argument(s): ${unknown.join(" ")} (sync-lda takes --backfill, or --gaps [--dry] [--combo YYYY:TYPE …])`);
    process.exit(1);
  }
  if (!process.env.LDA_API_KEY) {
    console.error(
      "LDA_API_KEY not set — anonymous is throttled too hard to backfill. Register at https://lda.gov/api/register/",
    );
    process.exit(1);
  }
  if ((dry || combos.length) && !gaps) {
    console.error("--dry and --combo go with --gaps only");
    process.exit(1);
  }
  if (gaps && backfill) {
    console.error("--gaps runs the lister alone; it doesn't take --backfill");
    process.exit(1);
  }
  const t0 = Date.now();
  if (gaps) {
    const r = await runLdaGaps({
      dry,
      combos,
      onRead: (kind, x) =>
        console.log(
          `[lda] gaps ${kind} ${x.combo}: ${x.skipped ?? `[${x.a}, ${x.b}) api ${x.api} store ${x.store}`}; ${x.gets} GETs, ` +
            `${dry ? "would insert" : "inserted"} ${x.inserted.length}, store-only ${x.storeOnly.length}, moved ${x.moved.length}, ` +
            `held ${x.held.length}, unresolved ${x.unresolved.length}${x.cut ? `, cut: ${x.cut}` : ""}` +
            `${x.keyWritten === undefined ? "" : `, key ${x.keyWritten ? "written" : "not written"}`}`,
        ),
    });
    // the uuids, per combo, deduped across the daily window and the whole pass; a dry run gives each its dt_posted
    const per = new Map<string, Map<string, string>>();
    for (const x of [...r.daily, ...r.whole]) for (const u of x.inserted) per.set(x.combo, (per.get(x.combo) ?? new Map()).set(u, ""));
    for (const w of r.wouldInsert ?? []) per.get(w.combo)?.set(w.uuid, w.dt);
    for (const [combo, m] of per) {
      const list = [...m].map(([u, dt]) => (dt ? `${u}@${dt}` : u)).join(" ");
      console.log(`[lda] gaps ${dry ? "would insert" : "inserted"} ${combo} (${m.size}): ${list}`);
    }
    for (const x of [...r.daily, ...r.whole]) {
      for (const u of x.unresolved) console.log(`[lda] gaps unresolved ${x.combo} [${u.a}, ${u.b}) api ${u.api} store ${u.store}: ${u.why}`);
      for (const m of x.moved) console.log(`[lda] gaps moved ${x.combo} ${m.uuid}: api ${m.apiDt}, stored as ${m.storedAs}`);
      if (x.held.length) console.log(`[lda] gaps held ${x.combo} (past the frontier): ${x.held.join(" ")}`);
    }
    if (r.storeOnly.length) console.log(`[lda] gaps store-only: ${r.storeOnly.join(" ")}`);
    console.log(
      `[lda] gaps dry=${r.dry} GETs=${r.gets} inserted=${r.inserted} activities=${r.activities} billLinks=${r.billLinks} ` +
        `unresolved=${r.unresolved} storeOnly=${r.storeOnly.length} fetchErrors=${r.fetchErrors} throttled429=${r.throttled429} ` +
        `namesUnreachable=${r.namesUnreachable}${r.error ? ` error=${r.error}` : ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
    if (r.error) process.exitCode = 1;
    return;
  }
  const r = await syncLda({ backfill });
  console.log(
    `[lda] mode=${r.mode} filings=${r.filingsUpserted} activities=${r.activitiesUpserted} ` +
      `billLinks=${r.billLinksUpserted} pages=${r.pagesFetched} errors=${r.fetchErrors} ` +
      `throttled429=${r.throttled429} deadlineHit=${r.deadlineHit} namesUnreachable=${r.namesUnreachable} ` +
      `(${((Date.now() - t0) / 1000).toFixed(1)}s)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
