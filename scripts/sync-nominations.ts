// Local CLI for the nominations sync (handoff 455). Same code path the cron route
// invokes in production — both share `syncNominations` from lib/nominations-sync.ts.
//
//   npm run sync:nominations -- --backfill   # full current-Congress backfill (manual)
//   npm run sync:nominations -- --repair     # close offset-skip holes → stored == live count
//   npm run sync:nominations -- --hydrate    # per-part committee referral hydration (HO 459)
//   npm run sync:nominations -- --recompute  # list the rows the map reads differently (HO 852)
//   npm run sync:nominations -- --recompute --write  # and update those rows' disposition
//   npm run sync:nominations                 # incremental off the DB frontier
//
// LIST-ONLY (HO 454): no per-PN detail fetch, so the backfill is ~1,884 rows over
// ~8 list pages — minutes, not the amendments ~1.7h. Run --repair once after a
// backfill to close any offset-skip holes the unstable updateDate-order pagination
// opens (enumerate → diff → upsert missing directly from the list item). Needs
// CONGRESS_API_KEY in .env.
//
// HO 852: --recompute reads every stored row's text against the map and lists the
// rows whose stored disposition differs, grouped, with the corpus's residual; it
// makes no Congress.gov call, so it runs ahead of the key check. --write updates
// those rows' disposition alone (lib/nominations-sync.ts recomputeNominationDispositions),
// in place of the DELETE + --backfill a map change took before. --write without
// --recompute exits 1.
import "dotenv/config";
import { hydrateNominations, recomputeNominationDispositions, repairNominations, syncNominations } from "../lib/nominations-sync";

async function main() {
  const backfill = process.argv.includes("--backfill");
  const repair = process.argv.includes("--repair");
  const hydrate = process.argv.includes("--hydrate");
  const recompute = process.argv.includes("--recompute");
  const write = process.argv.includes("--write");
  if (write && !recompute) {
    console.error("--write takes --recompute: npm run sync:nominations -- --recompute --write");
    process.exit(1);
  }
  if (recompute) {
    const t0 = Date.now();
    const r = await recomputeNominationDispositions({ write });
    console.log(
      `[nominations] recompute rows=${r.rows} changed=${r.changed} written=${r.written} skipped=${r.skipped} ` +
        `residual=${r.residual} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
    for (const g of r.groups) {
      console.log(`[nominations]   ${g.stored} → ${g.computed} ${g.count} (civilian ${g.civilian}) e.g. ${g.example} ${JSON.stringify(g.phrasing)}`);
    }
    // A return, so the process ends once the store client's handles close: process.exit here tripped libuv's
    // `!(handle->flags & UV_HANDLE_CLOSING)` assertion on Windows and exited 127 (Dec 21).
    return;
  }
  if (!process.env.CONGRESS_API_KEY) {
    console.error("CONGRESS_API_KEY not set — required for the Congress.gov /nomination endpoint.");
    process.exit(1);
  }
  const t0 = Date.now();
  if (hydrate) {
    const r = await hydrateNominations({ backfill: true });
    console.log(
      `[nominations] hydrate processed=${r.processed} withCommittee=${r.withCommittee} noCommittee=${r.noCommittee} ` +
        `resolved=${r.resolvedAgainstTracked} unresolved=${r.unresolved} dualDropped=${r.dualReferralDropped} ` +
        `fetches=${r.fetches} throttled429=${r.throttled429} deadlineHit=${r.deadlineHit} remaining=${r.remaining} ` +
        `(${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
    process.exit(r.remaining === 0 ? 0 : 1);
  }
  if (repair) {
    const r = await repairNominations();
    console.log(
      `[nominations] repair liveCount=${r.liveCount} distinctLive=${r.distinctLive} duplicates=${r.duplicates} ` +
        `storedBefore=${r.storedBefore} storedAfter=${r.storedAfter} repaired=${r.repaired} passes=${r.passes} ` +
        `complete=${r.complete} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
    process.exit(r.complete ? 0 : 1);
  }
  const r = await syncNominations({ backfill });
  console.log(
    `[nominations] mode=${r.mode} upserted=${r.upserted} listPages=${r.listPages} ` +
      `throttled429=${r.throttled429} deadlineHit=${r.deadlineHit} dispositionResidual=${r.dispositionResidual} ` +
      `frontier=${r.frontier} apiTotal=${r.apiTotal} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
