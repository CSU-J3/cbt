# HO 841: why ten lobbying combos are 307 filings short. 265 of the 307 missing filings arrived late: lda.gov lists them only after a tick has walked past their `dt_posted`, and no forward sync, the old one or HO 840's, goes back for them. The other 42 share a second with a stored filing. 40 of those were lost at page boundaries in one continuous backfill walk, because lda.gov's order among filings sharing a second shifts between offset pages. None of the 307 is a reclassified filing, and none is a proven deadline split.

> **Diagnostic-only probe, not wired.** Base `main` at `6e18190`, on `841-review`. Run on Sunday 2026-11-29, in Mountain Standard Time (a fixed UTC−7), with UTC beside it.
> - **STEP 0:** 12:23 to 12:33 PM (19:23 to 19:33Z).
> - **§ 1:** 2026 Q2 first, 12:48:52 to 12:50:58 PM. The first L's detail GET followed at 12:51:56. The other nine ran 12:52:10 to 1:02:30 PM: 2026 Q3 before Oct 19, then by shortfall.
> - **§ 2:** 1:03:47 to 1:03:55 PM. One more detail GET, for the store-only filing, ran at 1:04:06 PM.
> - **The script:** `scripts/diagnostic/lda-gaps-841.ts` runs under HO 834's preload (`home-requests-834-preload.cjs`), which carries HO 824's read rules. It refuses to start without the preload. Every store request was a `SELECT`: 196 passed, 0 refused.
> - **lda.gov:** 683 GETs of the probe's cap of 1,000.
>   - The split: 17 in STEP 0, 656 in § 1, 8 in § 2, 2 detail.
>   - All returned 200 except the store-only filing's detail, which returned 404. There were no 429s.
>   - The tightest gap between GETs was 1.099 s, and none ran between 12:50 and 1:15 AM.
>   - Each GET is in a ledger (`gets-841.jsonl`), logged before it's sent and again after it answers. The key is read by name and never printed.
> - **Before any `s1` GET,** the script went through a review: 3 lenses, each finding followed by a refuter, 25 claimed and 20 confirmed. The fixes are below, under § A.
> - **No sync ran, nothing was written to the store, and nothing was built.**
>
> Raw output is in `docs/handoffs/841-artifacts/` (repo-ignored): `step0-841.md`, `s1-<combo>.json` and `.log` for each of the ten, `s2-841.json`, `detail-*.json`, `gets-841.jsonl`, `guard-841.jsonl`, `review-841.json`, `skeptics-841.json`, and the two placement checks `tie-841.ts`/`.log` and `lpos-841.ts`/`.log` (store reads only). Every count read, every window and every missing or store-only row is in **`docs/probes/841-lda-gaps.json`**, committed.

## The verdict: leaks

**The classes, over the 307 missing filings found:**

| Class | Count | What it means |
|---|---|---|
| S | 0 | a split proven at a deadline cut |
| S? | 42 | a stored filing shares the second, but the record doesn't show the cut |
| L | 265 | no stored filing at its second, and walked past |
| R | 0 | stored under another combo |

Every combo reconciles: its shortfall equals what was found, less store-only, so the residual is 0. Every listed window's listing matched its count difference. Each combo's total and its count after the span, re-read when its run ended, hadn't moved.

- **The L are filings lda.gov listed only after a walk had passed them.**
  - Each uuid is in hand, and no stored filing sits at its second.
  - The store's next later filing in the combo was ingested by a walk after the filing's `dt_posted`. That walk listed everything visible from before that point, and this filing wasn't among it.
  - **198 of the 265 were passed by runs that finished without hitting their deadline**, so no cut explains them. Of the rest, 33 were passed by runs that hit it, 32 by runs whose row carries no sync payload, and 2 by the backfill.
- **The lag** is the walked-past ingest minus `dt_posted`. It's a floor on how late each filing became visible, since each was still invisible when the walk passed.
  - Spread: 20 minutes minimum, 13.3 h median, 18.0 h at the 90th percentile.
  - 247 are under one day, 255 under 48 h, and 256 under 72 h.
  - **9 are at 72 h or more.** Seven are 2026 Q3 filings posted Sep 18 to 19 and passed Sep 22 by a run that finished, at 75 to 84 h. The other two were passed by the July backfill: a 2025 Q2 filing posted Jul 18, 2025, at 353 days, and a 2026 Q1 filing posted Apr 20, 2026, at 78 days.
- **Both versions of the sync lose them.**
  - The old code (`4a5c283`, `lib/lda-sync.ts:500`, `:546`) skipped every listed filing with `dtMs <= skipMs`, against the combo's `MAX(dt_posted)`. Its day-early request re-listed the day before the frontier, and the dedup dropped all of it.
  - HO 840's `ldaAlreadyStored` skips `dtMs < skipMs`. It reads the uuid only at the frontier's own second.
  - So the handoff's premise, that the old code caught filings up to a day late, doesn't hold. HO 840's one-minute overlap doesn't cover the lag, and neither did the day-early request.
- **The S? are 42.**
  - 40 are in the 2025 quarterly combos. Each sibling was stored on Jul 7, 2026, by the backfill. `cron_runs` starts Jul 9, so no record shows a cut.
  - The other two are 2026 Q2 (`5ee6d703…`, Jul 13) and 2026 Q3 (`e6c0c64c…`, Oct 15). In each, the sibling isn't the last filing its run stored in the combo, so it isn't a deadline split at the run's cut.
  - In the Q2 case the run also finished the combo without hitting its deadline. The Q3 run hit its deadline, but later in the combo.
  - Each is either a late arrival at a second that already held a filing, or a same-second reorder at a page boundary. The record can't separate the two.
- **Where the 40 backfill S? sat** (`tie-841.log`, store reads only):
  - The backfill walked each 2025 quarterly combo from its start, in one run: 19,905 of 2025 Q1's 19,908 rows carry its single `ingested_at`, and the other three combos read the same.
  - So each S?'s place in that walk is its rank: the filings before its second, stored or dropped.
  - **All 40 groups straddle a 25-row page boundary,** with the dropped filing's group starting on a page's last row (rank mod 25 = 24, or 23 for a group of three). Chance alone gives about 1.8 of 40.
  - **What that shows:** lda.gov orders filings that share a second differently from one page request to the next. So a pair split across two pages can come back as one filing twice and the other never. HO 840's STEP 0 read the same page twice and saw it unchanged, which doesn't test this. The order between pages is what moves.
  - This is a second leak, separate from late arrival. HO 840's walk still pages by offset with `ordering=dt_posted` and no tiebreak, so any multi-page walk across a shared second can drop one.
- **There's one store-only filing,** in 2026 Q3: `673779cc-9ea9-4b70-be72-5b40dd0b68f1`, posted Oct 16, 2026, 13:32:50 ET, stored Oct 20. Its detail GET returns **404**: lda.gov no longer has it. So Q3 before Oct 19 is 103 missing against a shortfall of 102, and the store holds one filing lda.gov has removed.
- **The checks on the verdict:**
  - **Three skeptics** each tried to refute it from the data and code (`skeptics-841.json`): one on mechanism, one on the evidence, one on the rules. None did.
  - **Their strongest alternative** for the L was offset-pagination skips: a filing removed behind the cursor shifts the next page by one.
  - **The data rules that out for nearly all of them.** 116 L sit in runs of 2 to 11 consecutive filings, and a removal skips one. L pairs land minutes apart in combos the sync walks separately. L occur where walks ran within hours of posting, and almost nowhere else: 0 in 2026 Q2's Jul 15 to 30 burst, walked later, and 1 in the backfilled 2025 combos' roughly 83,000. Only one store-only filing exists.
  - **The direct test** (`lpos-841.log`) places each L in the request of the run that walked past it, for the 202 whose run recorded its `from=`. An offset skip sits at a page edge, position 0 or 24 mod 25. **5 of 202 do**, where an even spread gives about 16.
  - **A variant they couldn't exclude:** a filing first sat under a filing type or year the sync doesn't list, and was re-typed into the combo later. The R check reads stored combos only. It's the same loss, below the frontier after the walk, with the same fix.
- **The live edge, § 2:** four 72-hour windows, each already walked, all match at 1:03 PM. No filing arrived late into them between their walk and the read. 2026 3A wasn't read, because the latest tick didn't finish it.

## A. The method (§ 1)

- **Windows.** A window is half-open, `[a, b)`, on whole UTC seconds.
  - The API's count is `count(after a) − count(after b)`, from first-page GETs with `ordering=dt_posted`, each instant sent with its `Z`.
  - The store's count is the same window over `julianday(dt_posted)`, turned into epoch seconds in SQL.
- **Month windows, then halving.**
  - Each combo starts with month windows (UTC) from its first posting month to its frontier. For 2026 Q3, the span is cut at Oct 19, 00:00 ET (04:00Z).
  - A window whose two counts differ is halved at the store's median instant inside it, or at the time midpoint when that doesn't split it. **Halving at the median is a departure:** the handoff says to halve time windows. A deadline month holds about 20,000 filings, mostly on two days, so time halves would leave nearly all of them in one half.
  - **Halving stops at 25 filings or fewer by the API's count, not the handoff's 100.** A window that small fits whole in its counted first page, which the count GET keeps. So listing it cost no further GET in 168 of the 170 listed windows.
- **Both directions.** Each listed window's uuids are diffed against the combo's whole stored set:
  - **missing:** listed, not stored anywhere in the combo;
  - **store-only:** stored in the window, not listed anywhere;
  - **dt mismatch:** stored in the combo at another second. There were 0.
  - A missing uuid stored under another combo would be R. There were none.
- **The close of each run.** The span's total and its count after the end are re-read, which shows the counts didn't move during the run. Then the shortfall is reconciled against what was found.
- **The review's fixes,** made before any `s1` GET:
  - counts read with `page_size=25` and their page kept;
  - the end-of-run re-check and the reconcile;
  - a cap hit marks the combo unread;
  - a failed run still saves what's classified;
  - rows that aren't `success`, or have no `elapsed_ms`, show "cut not shown" instead of reading as evidence;
  - a fixed ledger path, logged before each send;
  - the quiet-window check after the spacing sleep;
  - listings deduped by uuid;
  - store-only netted against dt mismatches;
  - the L-lag summary.
- **The run per combo:**

| Combo | Month bounds | Windows | Equal | Split | Listed | Deepest | GETs |
|---|---|---|---|---|---|---|---|
| 2026 Q2 | 9 | 206 | 52 | 99 | 55 | 11 | 111 |
| 2026 Q3 (before Oct 19) | 5 | 306 | 96 | 151 | 59 | 10 | 158 |
| 2025 Q4 | 14 | 171 | 77 | 79 | 15 | 10 | 95 |
| 2025 Q2 | 20 | 161 | 77 | 71 | 13 | 10 | 93 |
| 2025 Q3 | 16 | 129 | 62 | 57 | 10 | 10 | 75 |
| 2026 Q1 | 12 | 39 | 19 | 14 | 6 | 10 | 29 |
| 2026 2A | 7 | 28 | 12 | 11 | 5 | 4 | 20 |
| 2026 1A | 11 | 12 | 9 | 1 | 2 | 1 | 14 |
| 2025 Q1 | 23 | 56 | 36 | 17 | 3 | 10 | 42 |
| 2025 4A | 15 | 18 | 14 | 2 | 2 | 2 | 19 |

All 1,126 windows are in the JSON's `windows` rows, each with its two counts, depth and outcome. Every count read is in the `bounds` rows, which give the time each was read.

## B. The missing filings, classified

| Combo | Span | API / store in span | Shortfall | Missing found | Store-only | S | S? | L | R | L lag min / median / max | GETs |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026 Q2 | whole | 22,009 / 21,871 | 138 | 138 | 0 | 0 | 1 | 137 | 0 | 5.0 h / 11.6 h / 37.1 h | 111 |
| 2026 Q3 | before Oct 19 | 7,399 / 7,297 | 102 | 103 | 1 | 0 | 1 | 102 | 0 | 0.3 h / 14.2 h / 3.5 d | 158 |
| 2025 Q4 | whole | 20,950 / 20,935 | 15 | 15 | 0 | 0 | 15 | 0 | 0 | – | 95 |
| 2025 Q2 | whole | 20,928 / 20,915 | 13 | 13 | 0 | 0 | 12 | 1 | 0 | 353.4 d / 353.4 d / 353.4 d | 93 |
| 2025 Q3 | whole | 21,120 / 21,110 | 10 | 10 | 0 | 0 | 10 | 0 | 0 | – | 75 |
| 2026 Q1 | whole | 21,860 / 21,851 | 9 | 9 | 0 | 0 | 0 | 9 | 0 | 2.0 h / 11.6 h / 78.1 d | 29 |
| 2026 2A | whole | 479 / 472 | 7 | 7 | 0 | 0 | 0 | 7 | 0 | 12.3 h / 16.3 h / 2.7 d | 20 |
| 2026 1A | whole | 561 / 555 | 6 | 6 | 0 | 0 | 0 | 6 | 0 | 15.8 h / 16.9 h / 34.2 h | 14 |
| 2025 Q1 | whole | 19,911 / 19,908 | 3 | 3 | 0 | 0 | 3 | 0 | 0 | – | 42 |
| 2025 4A | whole | 624 / 621 | 3 | 3 | 0 | 0 | 0 | 3 | 0 | 10.1 h / 15.8 h / 17.3 h | 19 |
| **All ten** | | | **306** | **307** | **1** | **0** | **42** | **265** | **0** | 0.3 h / 13.3 h / 353.4 d | 656 |

Across all ten combos: **265 L, 42 S?, 0 S, 0 R.**
- **Where the L are:** they fill 2026 Q2, Q3 before Oct 19, Q1, 1A and 2A, and 2025 4A. 2025 Q2 has one.
- **Where the S? are:** they fill the 2025 quarterly combos, all from the backfill. 2026 Q2 and Q3 have one each.
- **When the L were posted:** in every month from Jul to Nov 2026, 87 in Jul, 55 in Aug, 26 in Sep, 93 in Oct and 2 in Nov. One was in Apr 2026 and one in Jul 2025. Most were posted during the ET working day.

**The table's first 50 rows,** in read order. All 307 are in the JSON's `missing` rows. Each carries its R check, its siblings with their `ingested_at`, the walked-past filing, the run with its deadline and finish, and the reason for its class.

| # | uuid | Combo | `dt_posted` | Class | Siblings | Walked past (ingest) | Lag | Run (MST), deadline |
|---|---|---|---|---|---|---|---|---|
| 1 | `c06df2d7-c8bb-469c-b59e-95433e8e8826` | 2026 Q2 | 2026-07-09T15:03:06-04:00 | L | 0 | 2026-07-10T08:02:01Z | 13.0 h | 07-10 01:01, not hit |
| 2 | `ce8d9b13-e8f5-4ad3-b644-b648f860f456` | 2026 Q2 | 2026-07-09T15:04:10-04:00 | L | 0 | 2026-07-10T08:02:01Z | 13.0 h | 07-10 01:01, not hit |
| 3 | `8a261b13-4118-4c18-b175-7c8be9b73ed9` | 2026 Q2 | 2026-07-09T15:55:04-04:00 | L | 0 | 2026-07-10T08:02:01Z | 12.1 h | 07-10 01:01, not hit |
| 4 | `797d6b7d-fd68-4d77-82e8-b40b63ec3f47` | 2026 Q2 | 2026-07-09T16:39:17-04:00 | L | 0 | 2026-07-10T08:02:01Z | 11.4 h | 07-10 01:01, not hit |
| 5 | `f859023e-0c55-45b0-8116-ce1ad40ee81e` | 2026 Q2 | 2026-07-09T18:04:06-04:00 | L | 0 | 2026-07-10T08:02:01Z | 10.0 h | 07-10 01:01, not hit |
| 6 | `a7af1081-d5ad-4ac4-b8bc-7062d265a843` | 2026 Q2 | 2026-07-09T21:28:07-04:00 | L | 0 | 2026-07-10T08:02:01Z | 6.6 h | 07-10 01:01, not hit |
| 7 | `95cfada6-0c11-4d8b-af26-24822098e4d8` | 2026 Q2 | 2026-07-09T21:28:38-04:00 | L | 0 | 2026-07-10T08:02:01Z | 6.6 h | 07-10 01:01, not hit |
| 8 | `3ef5a278-2fb5-4399-8394-7197fd7b4a3a` | 2026 Q2 | 2026-07-09T21:29:18-04:00 | L | 0 | 2026-07-10T08:02:01Z | 6.5 h | 07-10 01:01, not hit |
| 9 | `d71d02ed-fa47-46b0-ba96-6bbacf650c24` | 2026 Q2 | 2026-07-09T21:29:48-04:00 | L | 0 | 2026-07-10T08:02:01Z | 6.5 h | 07-10 01:01, not hit |
| 10 | `e5194079-431b-44fb-bd9e-a19b76d1a059` | 2026 Q2 | 2026-07-09T21:38:43-04:00 | L | 0 | 2026-07-10T08:02:01Z | 6.4 h | 07-10 01:01, not hit |
| 11 | `7576bfff-6b6e-4b85-90e4-e5a825004b15` | 2026 Q2 | 2026-07-10T07:17:13-04:00 | L | 0 | 2026-07-10T22:03:37Z | 10.8 h | 07-10 15:00, hit |
| 12 | `ede1417a-bebd-46a2-b608-663d56314a65` | 2026 Q2 | 2026-07-10T07:20:23-04:00 | L | 0 | 2026-07-10T22:03:37Z | 10.7 h | 07-10 15:00, hit |
| 13 | `c6de5dd5-991f-4c9c-b060-17e5955f4cc0` | 2026 Q2 | 2026-07-10T07:22:06-04:00 | L | 0 | 2026-07-10T22:03:37Z | 10.7 h | 07-10 15:00, hit |
| 14 | `a2953d66-203a-416f-91fe-6700658f87eb` | 2026 Q2 | 2026-07-10T07:24:30-04:00 | L | 0 | 2026-07-10T22:03:37Z | 10.7 h | 07-10 15:00, hit |
| 15 | `dad41e31-5b34-4571-a677-5e8f39fbf415` | 2026 Q2 | 2026-07-10T07:26:35-04:00 | L | 0 | 2026-07-10T22:03:37Z | 10.6 h | 07-10 15:00, hit |
| 16 | `01e3e67e-fe39-44f3-a64a-45543040ff01` | 2026 Q2 | 2026-07-10T07:27:49-04:00 | L | 0 | 2026-07-10T22:03:37Z | 10.6 h | 07-10 15:00, hit |
| 17 | `47bce429-55c5-4f82-9d9c-eca69d3a1533` | 2026 Q2 | 2026-07-10T08:41:38-04:00 | L | 0 | 2026-07-10T22:03:37Z | 9.4 h | 07-10 15:00, hit |
| 18 | `780b2a8d-b247-4fdb-ba0e-d50ddd92bfd4` | 2026 Q2 | 2026-07-10T08:44:13-04:00 | L | 0 | 2026-07-10T22:03:37Z | 9.3 h | 07-10 15:00, hit |
| 19 | `ff9b96ce-bb03-4289-987b-04b58503b755` | 2026 Q2 | 2026-07-10T09:13:30-04:00 | L | 0 | 2026-07-10T22:07:47Z | 8.9 h | 07-10 15:05, hit |
| 20 | `4800f521-b51e-4ffe-a021-b8896e52fb0b` | 2026 Q2 | 2026-07-10T10:28:53-04:00 | L | 0 | 2026-07-10T22:07:47Z | 7.6 h | 07-10 15:05, hit |
| 21 | `2112f6e2-a067-44d6-b8f6-2b3c56849669` | 2026 Q2 | 2026-07-10T10:33:50-04:00 | L | 0 | 2026-07-10T22:07:47Z | 7.6 h | 07-10 15:05, hit |
| 22 | `57c50fbf-ec35-4b4a-9b3f-ce2c087208f1` | 2026 Q2 | 2026-07-10T10:50:29-04:00 | L | 0 | 2026-07-10T22:07:47Z | 7.3 h | 07-10 15:05, hit |
| 23 | `e102ea0c-77f8-4343-a78e-d2f6ec0c39bf` | 2026 Q2 | 2026-07-10T11:00:52-04:00 | L | 0 | 2026-07-11T08:00:32Z | 17.0 h | 07-11 01:00, not hit |
| 24 | `b3c023ad-3e47-4df3-9fbe-7c1b65c81724` | 2026 Q2 | 2026-07-10T11:06:51-04:00 | L | 0 | 2026-07-11T08:00:32Z | 16.9 h | 07-11 01:00, not hit |
| 25 | `3a8b66cd-96de-40a7-bbcf-84104a7d78ac` | 2026 Q2 | 2026-07-10T11:40:29-04:00 | L | 0 | 2026-07-11T08:00:32Z | 16.3 h | 07-11 01:00, not hit |
| 26 | `7da9314e-12d0-4e06-b1fb-2247d0bcbcb7` | 2026 Q2 | 2026-07-10T12:41:39-04:00 | L | 0 | 2026-07-11T08:00:32Z | 15.3 h | 07-11 01:00, not hit |
| 27 | `ac5fe116-0dc6-4ac4-8fc2-4631e4521059` | 2026 Q2 | 2026-07-10T12:46:45-04:00 | L | 0 | 2026-07-11T08:00:32Z | 15.2 h | 07-11 01:00, not hit |
| 28 | `0f4befe8-a028-4651-a004-beaf889c8c8a` | 2026 Q2 | 2026-07-10T12:58:10-04:00 | L | 0 | 2026-07-11T08:00:32Z | 15.0 h | 07-11 01:00, not hit |
| 29 | `f5e97676-7f13-4a92-a0f0-de0f63fe3a1b` | 2026 Q2 | 2026-07-10T13:36:55-04:00 | L | 0 | 2026-07-11T08:00:32Z | 14.4 h | 07-11 01:00, not hit |
| 30 | `870fc53e-c21d-4175-bf80-dcd0b9459742` | 2026 Q2 | 2026-07-10T14:03:08-04:00 | L | 0 | 2026-07-11T08:00:32Z | 14.0 h | 07-11 01:00, not hit |
| 31 | `7cd60060-8ced-4ba1-9d0e-a3752e9610cb` | 2026 Q2 | 2026-07-10T14:20:15-04:00 | L | 0 | 2026-07-11T08:00:32Z | 13.7 h | 07-11 01:00, not hit |
| 32 | `52cc7e31-b297-49e0-b620-c76032432c61` | 2026 Q2 | 2026-07-10T14:45:08-04:00 | L | 0 | 2026-07-11T08:00:32Z | 13.3 h | 07-11 01:00, not hit |
| 33 | `b0358f33-29d1-496a-a39a-66de31703d2e` | 2026 Q2 | 2026-07-10T21:57:22-04:00 | L | 0 | 2026-07-11T08:00:32Z | 6.1 h | 07-11 01:00, not hit |
| 34 | `08b91b5f-a5e8-45e8-b947-0e19560adcc7` | 2026 Q2 | 2026-07-10T22:10:17-04:00 | L | 0 | 2026-07-11T08:00:32Z | 5.8 h | 07-11 01:00, not hit |
| 35 | `e623c736-3020-4393-9b36-141b7f133d8d` | 2026 Q2 | 2026-07-11T11:20:05-04:00 | L | 0 | 2026-07-12T08:01:25Z | 16.7 h | 07-12 01:00, not hit |
| 36 | `f4219123-2ce3-4d58-a2b6-e22fbbebc825` | 2026 Q2 | 2026-07-11T12:08:35-04:00 | L | 0 | 2026-07-12T08:01:25Z | 15.9 h | 07-12 01:00, not hit |
| 37 | `9f5859a4-1873-4ead-9457-f63b1dbd4bf1` | 2026 Q2 | 2026-07-12T06:14:49-04:00 | L | 0 | 2026-07-13T08:01:20Z | 21.8 h | 07-13 01:00, not hit |
| 38 | `75a0a197-faf1-474a-8eae-30bccccb9bf5` | 2026 Q2 | 2026-07-12T09:17:58-04:00 | L | 0 | 2026-07-13T08:01:20Z | 18.7 h | 07-13 01:00, not hit |
| 39 | `3f565489-8737-4c8f-af2b-b3a1a8b91523` | 2026 Q2 | 2026-07-12T21:00:05-04:00 | L | 0 | 2026-07-13T08:01:20Z | 7.0 h | 07-13 01:00, not hit |
| 40 | `4b65795b-74d3-48e1-91dd-13929fd5b311` | 2026 Q2 | 2026-07-13T12:18:54-04:00 | L | 0 | 2026-07-14T08:01:22Z | 15.7 h | 07-14 01:01, not hit |
| 41 | `0b8756d9-2840-43fa-ba85-fbae1e8470f4` | 2026 Q2 | 2026-07-13T12:22:30-04:00 | L | 0 | 2026-07-14T08:01:22Z | 15.6 h | 07-14 01:01, not hit |
| 42 | `40e4d004-18c1-4674-a2f6-32249202828c` | 2026 Q2 | 2026-07-13T12:38:01-04:00 | L | 0 | 2026-07-14T08:01:22Z | 15.4 h | 07-14 01:01, not hit |
| 43 | `f09b7358-98e5-4aa8-987c-b4a5df9d6b6d` | 2026 Q2 | 2026-07-13T12:39:50-04:00 | L | 0 | 2026-07-14T08:01:22Z | 15.4 h | 07-14 01:01, not hit |
| 44 | `5ee6d703-d524-4ade-8f2f-53d5b1b3d95e` | 2026 Q2 | 2026-07-13T12:43:36-04:00 | S? | 1 | 2026-07-14T08:01:22Z | 15.3 h | 07-14 01:01, not hit |
| 45 | `069ffab5-3f22-4d8c-945d-7c017eadd389` | 2026 Q2 | 2026-07-13T15:18:25-04:00 | L | 0 | 2026-07-14T08:01:22Z | 12.7 h | 07-14 01:01, not hit |
| 46 | `b025978d-2d3e-4051-8323-b544a188a89d` | 2026 Q2 | 2026-07-13T15:39:47-04:00 | L | 0 | 2026-07-14T08:01:22Z | 12.4 h | 07-14 01:01, not hit |
| 47 | `e6b93bb1-384f-41ba-9648-df05bc044205` | 2026 Q2 | 2026-07-13T16:13:55-04:00 | L | 0 | 2026-07-14T08:01:22Z | 11.8 h | 07-14 01:01, not hit |
| 48 | `78cf7616-ffcc-4364-a02c-21ffb6eb4f48` | 2026 Q2 | 2026-07-13T19:43:22-04:00 | L | 0 | 2026-07-14T08:01:22Z | 8.3 h | 07-14 01:01, not hit |
| 49 | `3c93204f-3bf2-4790-a0b1-bf6688bce4da` | 2026 Q2 | 2026-07-13T19:50:35-04:00 | L | 0 | 2026-07-14T08:01:22Z | 8.2 h | 07-14 01:01, not hit |
| 50 | `54d7b3fb-511f-463a-8ba9-62e0365eb252` | 2026 Q2 | 2026-07-13T22:08:27-04:00 | L | 0 | 2026-07-14T08:01:22Z | 5.9 h | 07-14 01:01, not hit |

## C. The detail GET (the first L)

`/filings/c06df2d7-c8bb-469c-b59e-95433e8e8826/` (2026 Q2, posted Jul 9, 2026, 15:03:06 ET; passed by the Jul 10 run, which finished, 13.0 h later).

**Its fields:** `url`, `filing_uuid`, `filing_type`, `filing_type_display`, `filing_year`, `filing_period`, `filing_period_display`, `filing_document_url`, `filing_document_content_type`, `income`, `expenses`, `expenses_method`, `expenses_method_display`, `posted_by_name`, `dt_posted`, `termination_date`, `registrant_country`, `registrant_ppb_country`, `registrant_address_1`, `registrant_address_2`, `registrant_different_address`, `registrant_city`, `registrant_state`, `registrant_zip`, `registrant`, `client`, `lobbying_activities`, `conviction_disclosures`, `foreign_entities`, `affiliated_organizations`.

**Every date or time in it:**
- `dt_posted` = `2026-07-09T15:03:06-04:00`
- `registrant.dt_updated` = `2026-10-20T18:07:44.328682-04:00`
- `client.effective_date` = `2023-09-01`

**No field says when the filing became visible.** `dt_posted` is the only time on the filing. `registrant.dt_updated` belongs to the registrant's record, and it's three months later.

## D. The live edge (§ 2)

For each combo walked to its newest filing: the store's frontier `F`, and the window `[F − 72 h, F + 1 s)`. Each was counted with two back-to-back GETs, then listed and diffed.

| Combo | `a` | `b` | API (`after a`, `after b`) | Store | Listed | Missing | Store-only | Read (MST) |
|---|---|---|---|---|---|---|---|---|
| 2026 Q3 | 2026-11-25T19:04:19Z | 2026-11-28T19:04:20Z | 8 (8, 0) | 8 | 8 | 0 | 0 | 1:03:47 to 1:03:48 PM |
| 2026 Q4 | 2026-11-18T19:57:23Z | 2026-11-21T19:57:24Z | 1 (1, 0) | 1 | 1 | 0 | 0 | 1:03:48 to 1:03:50 PM |
| 2026 1A | 2026-11-20T21:29:23Z | 2026-11-23T21:29:24Z | 1 (1, 0) | 1 | 1 | 0 | 0 | 1:03:51 to 1:03:52 PM |
| 2026 2A | 2026-11-22T14:23:56Z | 2026-11-25T14:23:57Z | 1 (1, 0) | 1 | 1 | 0 | 0 | 1:03:53 to 1:03:54 PM |
| 2026 3A | not read | | | | | | | the Nov 29 tick (1:00:44 AM) didn't finish it |

**The owed re-read:** after the Dec 1, 1:00 AM tick, read these four windows exactly as recorded. Any filing new to one of them arrived after its walk: an L seen in the open, with its `dt_posted` and when it was first seen. That's how lag gets measured going forward. 2026 3A's whole count against the API's carries to the same reads.

## What it doesn't show

- **How late any filing actually was.** The lag is a floor: the filing was still invisible when the walk passed it. When it became visible, between that walk and this probe, isn't recorded anywhere this probe can read, and the detail GET carries no such field.
- **Which mechanism the two 2026 S? are.** The 40 from the backfill place at page boundaries. The two from 2026 sit away from their runs' cuts and weren't placed. Each is either a late arrival at an occupied second or a same-second reorder.
- **The same-second reorder, directly.** It's read from where its losses sit, not from watching lda.gov reorder a page. That reading needs two requests whose pages split one shared second.
- **Hidden pairs.** A window whose two counts matched wasn't listed. One there holding a missing filing and a store-only filing would read as equal, and the reconcile wouldn't see the pair.
- **2026 3A,** which wasn't read in either section.
- **2026 Q3's Oct 20 filing,** the one accepted at HO 840's FF go. It sits outside this probe's Q3 span, which ends at Oct 19.

## What the readings support

**The verdict is leaks, by two mechanisms.** 265 of the 307 missing filings are L, each uuid in hand. lda.gov lists filings after the forward sync has walked past their `dt_posted`, and both the old code and HO 840's lose every one of them. Both dedup against the frontier, and HO 840's one-minute overlap doesn't change that. The leak is ongoing: L filings were posted in every month from Jul to Nov 2026.

**The second mechanism** is the same-second reorder between offset pages, which accounts for 40 of the 42 S? in one backfill walk. HO 840's walk pages the same way, so it can still drop a filing that shares its second at a page boundary. Any request whose pages don't split a shared second would avoid it. A count check over a window walked recently would catch what it drops. Neither is a reading here, and the chat rules the fix.

**The look-back the lags imply.**
- **Its length.** The lags are floors, so a look-back has to reach past the longest one the forward sync produced: 84 h, from 2026 Q3's Sep 18 to 19 group. So it must be **4 days or more**. How far past that depends on when each filing became visible, which § 2's owed re-read starts to measure.
- **The tail no daily look-back reaches.** The two backfill-era lags, 78 and 353 days, are beyond any daily look-back. Only a periodic count check per combo sees those, like the 16 GETs HO 840's close made.
- **Its dedup.** It has to dedup by uuid, not against the frontier. Otherwise it re-lists the window and drops everything in it, as the old day-early request did.
- **Its cost in a deadline week.** A plain 4-day re-list then means about 20,000 filings, against one tick's roughly 200 pages. The shape the probe points to is count-gated: two count GETs over the trailing window per live combo each tick, and a listing only of the parts that come up short, halved as here.

**The fill, after it:** the 307 missing uuids are in the JSON, so a one-off fill can fetch exactly those, without re-listing any month. **The store-only filing is the chat's call:** lda.gov answers 404 for it. Once Q3 is filled, its count can equal the API's with the accepted Oct 20 filing still missing, because this one fills its place.

Nothing is built here. Every class is a reading, and the chat rules the fix.
