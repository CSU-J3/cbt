// HO 843 — the tags `/api/revalidate` accepts, moved out of the route
// (app/api/revalidate/route.ts) with every comment as it stood there. The
// module imports nothing from `next`, so a check script can read the set
// without importing a route file, which pulls in `next/server` and
// `next/cache` (scripts/check-rollover.ts, case 13).
export const REVALIDATE_TAGS: ReadonlySet<string> = new Set([
  "bills",
  "reports",
  "races",
  "race-ratings",
  "news-breaking",
  // HO 398: race-detail news section (getRaceNews), flushed by the news cron.
  "race-news",
  // HO 414: member-hub news section (getMemberNews), same news-cron flush.
  "member-news",
  "member-trades",
  // HO 390: sync:fec flushes the member-hub fundraising line (totals + the
  // small/large-dollar split) after a backfill.
  "member-fundraising",
  // HO 437: the /lobbying surface (getLobbyingRollup + getRecentFilings). Flushed
  // by the LDA cron after it recomputes the rollup blob, and by a manual backfill.
  "lda",
  // HO 713 → 726: the vote surfaces (getAbsenceWatch, the member vote stats, the
  // participation strip, getRecentVotes; 17 readers). Flushed by /api/sync-votes when
  // a chamber inserted and by the amendments cron on changed Senate materialisation or
  // inserted House links; this entry is the manual path after `npm run sync:votes` or
  // `npm run sync:career-votes`.
  "votes",
  // HO 717 → 726: the committee-meetings readers (getUpcomingMeetings, getRecentMeetings,
  // getMeetingsByCommittee, getMeetingsForBill, the weekly band's hearings; 7 readers).
  // Flushed by /api/cron/committee-meetings every 12 h (HO 754; /api/cron/committees
  // until then); this entry is the manual path after a reader change or
  // `npm run sync:meetings`.
  "meetings",
  // HO 750: the race page's stub lookup (getIncumbentOnBallot), flushed by
  // /api/cron/general-ballot on a tick that wrote a READ; this entry is the
  // manual path after `npm run sync:general-ballot -- --write`.
  "general-ballot",
  // HO 768: every reader of palestine_scorecard (getPalestineScorecard,
  // getBallotMemberFacts, getPalestinePools, getAbsenceWatch, getMembersRanked,
  // getCommitteeRoster; 6 readers). The tracker syncs by hand, so this entry is
  // the one flush, the manual path after `npm run sync:palestine -- --write`.
  "palestine",
  // HO 843: the member readers (getMember, getMemberWithStatus and the rest; 15
  // carry the tag, six of them alone). `sync:members` flushes it after its
  // writes (lib/cache/flush-remote.ts), and this entry is that flush's way in.
  "members",
]);
