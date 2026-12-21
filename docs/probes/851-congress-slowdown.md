# HO 851: why the Congress.gov crons slowed from Dec 17, and what the 106 nominations say. Every one of the six crons spends longer on each unit of work since Dec 18 MT, 2.8 to 10.7 times its Dec 1 to 16 median over the last 24 hours, while the two store controls held flat, so the store isn't the cause. Four of the six also carry more demand, and the sync's queue hasn't cleared since 5 PM Dec 18. From the box, 94 of 100 GETs to api.congress.gov had their headers back in under 0.2 s, and pass 2's cache headers read its 47 as Cloudflare cache hits. The six slow ones, each the first GET of a new list query, were five at 4.5 to 15.2 s and one with no answer inside the 30 s abort, whose answer Cloudflare cached about 34 s after it was sent. The 106 residual nominations are the Senate's floor actions the map has no phrase for: 103 read "Considered by Senate.", and 77 withdrawals sit as `received` behind a lead.

> Diagnostic-only probe, not wired. Base `main` at `69c40f6`, on `851-review`. It ran on Sunday 2026-12-20 in Mountain Standard Time (a fixed UTC−7), with UTC beside it where it matters.
> - STEP 0 ran from 4:02 to 4:11 PM and held on all 13 claims. Four readers re-read claims 4 to 11's 63 anchors at HEAD, and all 63 held at their cited lines.
> - § 1 read 13,047 `cron_runs` rows on 21 routes at 4:11:27 PM (23:11:27Z), every row started from 2026-10-31T00:00Z on, with the payload on the six routes.
> - § 2, § 4 and § 5 ran from 4:11 PM to 4:29 PM, and the readings below are their last runs, the profile and census at 4:27 PM and the replay at 4:29 PM. § 2 and § 5 read the rows file alone, and each census run made one store read.
> - § 3 ran two passes of 50 GETs to api.congress.gov, at 4:15:01 PM and 5:15:05 PM, 100 GETs of the cap of 120, at least 1.1 s apart start to start.
> - The script, `scripts/diagnostic/congress-slowdown-851.ts`, runs under HO 834's preload (`home-requests-834-preload.cjs`), which carries HO 824's read rules, and it refuses to start without the preload's line for its own pid. Every store request was a `SELECT`: 36 passed and 0 were refused.
> - Before the write-up, a review read the profile, census and replay against §§ 2, 4 and 5, one reviewer for each section and a refuter on each finding. It confirmed four defects, all fixed and re-run, and none moved a § 2 verdict: the sync's queue depth was missing from its side lines; a flagged group's ids stopped at 60; § 5 (a) compared a share rounded to three places, which moved the 0.9 row from 4 items to 3; and § 5 (b) read the congress in `119-hres-94` as a count.
> - No sync or cron ran, nothing was written to the store, and no prod route was called.
>
> Raw output is in `docs/handoffs/851-artifacts/` (repo-ignored): `step0-851.md`, `step0-anchors-851.json`, `cron-rows-851.json`, the phases' logs and JSON (`profile`, `census`, `digest`, `congress`), `gets-851.jsonl`, `guard-851.jsonl`, `per-upserted-851.log`, `leg-c-850-rerun.log` and `leg-c-nov16-851.log`. `tables-851.mjs` renders the tables from the phases' outputs (`profile-851.json`, `congress-851.json`, `gets-851.jsonl`, `census-851.json`, `digest-851.json`), and `docs/probes/851-congress-slowdown.json` carries the same readings. The per-upserted figures come from `per-upserted-851.log`.

## The verdicts

| Route | Verdict | Time per unit, before → after (the last 24 hours) | Demand, before → after | Recovered |
|---|---|---|---|---|
| `/api/sync` | C+V | 289 → 986 ms a drained bill, ×3.41 (2,149, ×7.43) | enqueued 132.5 → 214, ×1.62; the queue at the run's start 0 → 535 | no |
| `/api/cron/committees` | C+V | 275 → 1,059 ms a bill processed, ×3.85 (2,320, ×8.43); the list step 114 → 124 ms | processed plus remaining 52 → 96.5, ×1.86 | no |
| `/api/cron/committee-meetings` | C | 1,503 → 3,349 ms a list page, ×2.23 (5,169, ×3.44) | both lists' counts 2,861 → 2,870, ×1.00 | no |
| `/api/cron/bill-rosters` | C | 731 → 2,392 ms a request, ×3.27 (5,026, ×6.88) | selected 120 → 120 | no |
| `/api/cron/amendments` | C+V | 8,234 → 48,887 ms a list page, ×5.94 (88,147, ×10.71) | upserted 3.5 → 15.5, ×4.43 | no |
| `/api/cron/nominations` | C+V | 6,319 → 10,149 ms a list page, ×1.61 (17,419, ×2.76) | upserted 6 → 74.5, ×12.42 | no |

The before side is Dec 1 to 16 MT and the after side Dec 17 MT to the read, medians over success rows. The store controls held: sync's `timings.reportCatchup`, on the runs that wrote no report, read 8.5 ms before and 8 ms after (×0.94), and the watchdog's `elapsed_ms` read 591.5 and 596.5 ms (×1.01). So no verdict carries S. No route has recovered, since § 2's test wants every measure over the last 24 hours within 1.25 times the before side, and each route's time per unit there reads ×2.76 to ×10.71 (committees' list step ×35.56).

Amendments and nominations list one page a run (`listPages` reads 1 on every success row since Dec 1), so their time per list page is the run's whole `elapsed_ms`, detail and hydrate steps included, and it grows with `upserted`. Per upserted row, amendments reads 1,709.5 ms before and 2,625.4 after (×1.54), and nominations 715.8 and 163.9 (×0.23), which would read V alone (`per-upserted-851.log`). The verdicts above follow § 2's definitions, and the chat rules which measure stands for these two.

## A. The method

§ 1 read every `cron_runs` row started from 2026-10-31T00:00Z on, one SELECT per route as `readDigestRows` makes them, and `payload` on the six routes: 13,047 rows on 21 routes, written to `cron-rows-851.json` with the read's time. Every success row on the six carries the counts claim 12 tested. Six committee-meetings rows (31942, 36689, 38433, 38559, 38682 and 42255) carry no Senate list count, so their list-count demand is blank, three of them on the before side and one on the after side.

§ 2 takes, for each route and MT day from Nov 20, the runs by status, the success rows' `elapsed_ms` median and largest, and the demand and time per unit from each payload:

| Route | Demand per run | Time per unit |
|---|---|---|
| `/api/sync` | `sync.enqueued`, with `sync.queueBefore` and `sync.queueAfter` beside it | `timings.sync` per drained bill (`upserted` plus `failed`) |
| `/api/cron/committees` | `bills.billsProcessed` plus `bills.remaining` | `timings.bills` per bill processed, and `timings.list` itself |
| `/api/cron/committee-meetings` | `listCount.house` plus `listCount.senate`, and `refreshed` plus `remaining` | `elapsed_ms` per list page (`pages.house` plus `pages.senate`) |
| `/api/cron/bill-rosters` | `selected` | `elapsed_ms` per request (`requests`) |
| `/api/cron/amendments` | `upserted` | `elapsed_ms` per list page (`listPages`) |
| `/api/cron/nominations` | `upserted` | `elapsed_ms` per list page (`listPages`) |

A verdict reads C at a time per unit at least 1.5 times the before side's, V at a demand at least 1.5 times with the unit under, C+V at both, and S beside them at a store control risen by half. Where a route has two measures of one kind, either one risen by half counts, and each ratio is in the paragraph under its route's table. A queue median of 0 on the before side gives no ratio, so the sync's queue is context and moves no verdict. Recovery asks the last 24 hours for every measure within 1.25 times the before side.

§ 3 timed GETs from the box, each built as its cron builds it (below). § 4 read every nominations row of the 119th once a run. It ran twice, and the 4:27 PM run is the reading. § 5 replayed HO 850's digest from the rows file as `leg-c-850.ts` replays it: `watchdogTick` at :25 of every hour against an in-memory issue store, and at each 15:25 UTC tick from Nov 15 to Dec 20 the digest over the 24 hours to 15:20 UTC.

## B. The slowdown, route by route (§ 2)

The rise that holds starts on Dec 18 MT on every route, after one-day highs on Dec 11 and 12 (bill-rosters at 1,180 and 1,038 ms a request, committees at 1,374 ms a bill) and Dec 16 (committees at 892). Bill-rosters' time per request read 694 ms on Dec 17, 1,487 on Dec 18, 4,191 on Dec 19 and 5,036 on Dec 20. The sync's time per drained bill read 396, 598, 2,363 and 1,589 ms. Committee-meetings' time per list page read 1,439, 3,375, 3,620 and 6,448 ms. From the 5 PM run on Dec 18 every sync run stopped on its budget, and the queue it drains sat between 610 and 1,049 bills through the read.

### `/api/sync` reads C+V and hasn't recovered

| Day (MT) | Runs | Status | Success elapsed, median / largest (s) | Demand (median) | Time per unit (median, ms) |
|---|---|---|---|---|---|
| 12-10 | 4 | success 4 | 58.1 / 196.6 | sync.enqueued 256.5, sync.queueBefore 0, sync.queueAfter 0 | timings.sync per drained bill 256.2 |
| 12-11 | 4 | success 4 | 70.6 / 247.8 | sync.enqueued 229.5, sync.queueBefore 0, sync.queueAfter 0 | timings.sync per drained bill 273.7 |
| 12-12 | 4 | success 4 | 31.6 / 208.9 | sync.enqueued 108, sync.queueBefore 0, sync.queueAfter 0 | timings.sync per drained bill 307.3 |
| 12-13 | 4 | success 4 | 8.1 / 86.8 | sync.enqueued 7, sync.queueBefore 0, sync.queueAfter 0 | timings.sync per drained bill 391.5 |
| 12-14 | 4 | success 4 | 23.5 / 55.4 | sync.enqueued 56, sync.queueBefore 0, sync.queueAfter 0 | timings.sync per drained bill 325.1 |
| 12-15 | 4 | success 4 | 36.4 / 218.4 | sync.enqueued 184, sync.queueBefore 0, sync.queueAfter 0 | timings.sync per drained bill 286.2 |
| 12-16 | 4 | success 4 | 85.2 / 241.8 | sync.enqueued 195, sync.queueBefore 0, sync.queueAfter 2 | timings.sync per drained bill 333.1 |
| 12-17 | 4 | success 4 | 195.6 / 253.4 | sync.enqueued 266, sync.queueBefore 3, sync.queueAfter 163.5 | timings.sync per drained bill 395.9 |
| 12-18 | 4 | success 4 | 185.4 / 256.0 | sync.enqueued 258, sync.queueBefore 163, sync.queueAfter 340 | timings.sync per drained bill 597.5 |
| 12-19 | 4 | success 4 | 252.4 / 257.0 | sync.enqueued 108, sync.queueBefore 946, sync.queueAfter 999 | timings.sync per drained bill 2,362.6 |
| 12-20 | 2 | success 2 | 248.7 / 255.6 | sync.enqueued 181.5, sync.queueBefore 799, sync.queueAfter 737 | timings.sync per drained bill 1,589.3 |

Over Dec 1 to 16 (64 success rows) the demand read sync.enqueued 132.5, sync.queueBefore 0, sync.queueAfter 0 and the time per unit timings.sync per drained bill 289.1. From Dec 17 to the read (14) they read sync.enqueued 214, sync.queueBefore 535, sync.queueAfter 644.5 and timings.sync per drained bill 985.7, so the demand moved sync.enqueued ×1.62, sync.queueBefore ×–, sync.queueAfter ×– and the time per unit timings.sync per drained bill ×3.41. The last 24 hours (4) read sync.enqueued 181.5, sync.queueBefore 885, sync.queueAfter 926 and timings.sync per drained bill 2,148.9, against the before side sync.enqueued ×1.37, sync.queueBefore ×–, sync.queueAfter ×– and timings.sync per drained bill ×7.43.

### `/api/cron/committees` reads C+V and hasn't recovered

| Day (MT) | Runs | Status | Success elapsed, median / largest (s) | Demand (median) | Time per unit (median, ms) |
|---|---|---|---|---|---|
| 12-10 | 4 | success 4 | 36.1 / 75.2 | bills.billsProcessed+remaining 163.5 | timings.bills per bill processed 249.6, timings.list 121.5 |
| 12-11 | 4 | success 4 | 41.9 / 91.5 | bills.billsProcessed+remaining 120 | timings.bills per bill processed 283.7, timings.list 108 |
| 12-12 | 4 | success 4 | 13.0 / 27.7 | bills.billsProcessed+remaining 8 | timings.bills per bill processed 1,373.5, timings.list 2,925 |
| 12-13 | 4 | success 4 | 10.5 / 13.5 | bills.billsProcessed+remaining 0 | timings.bills per bill processed 331, timings.list 7,033 |
| 12-14 | 4 | success 4 | 14.5 / 23.1 | bills.billsProcessed+remaining 52 | timings.bills per bill processed 275.3, timings.list 1,506 |
| 12-15 | 4 | success 4 | 70.0 / 101.9 | bills.billsProcessed+remaining 166.5 | timings.bills per bill processed 462.3, timings.list 99 |
| 12-16 | 4 | success 4 | 61.1 / 202.0 | bills.billsProcessed+remaining 83 | timings.bills per bill processed 891.9, timings.list 94.5 |
| 12-17 | 4 | success 4 | 24.0 / 74.1 | bills.billsProcessed+remaining 150 | timings.bills per bill processed 184.4, timings.list 135.5 |
| 12-18 | 4 | success 4 | 143.8 / 242.3 | bills.billsProcessed+remaining 171 | timings.bills per bill processed 803.7, timings.list 118 |
| 12-19 | 4 | success 4 | 15.0 / 33.2 | bills.billsProcessed+remaining 9 | timings.bills per bill processed 1,183.5, timings.list 4,054 |
| 12-20 | 2 | success 2 | 243.8 / 243.9 | bills.billsProcessed+remaining 394.5 | timings.bills per bill processed 2,319.9, timings.list 4,045 |

Over Dec 1 to 16 (63 success rows) the demand read bills.billsProcessed+remaining 52 and the time per unit timings.bills per bill processed 275.3, timings.list 114. From Dec 17 to the read (14) they read bills.billsProcessed+remaining 96.5 and timings.bills per bill processed 1,059, timings.list 124, so the demand moved bills.billsProcessed+remaining ×1.86 and the time per unit timings.bills per bill processed ×3.85, timings.list ×1.09. The last 24 hours (4) read bills.billsProcessed+remaining 204 and timings.bills per bill processed 2,319.9, timings.list 4,054, against the before side bills.billsProcessed+remaining ×3.92 and timings.bills per bill processed ×8.43, timings.list ×35.56.

### `/api/cron/committee-meetings` reads C and hasn't recovered

| Day (MT) | Runs | Status | Success elapsed, median / largest (s) | Demand (median) | Time per unit (median, ms) |
|---|---|---|---|---|---|
| 12-10 | 2 | success 2 | 19.8 / 23.3 | listCount.house+senate 2,863, refreshed+remaining 8 | elapsed_ms per list page 1,414.7 |
| 12-11 | 2 | success 2 | 18.9 / 23.5 | listCount.house+senate 2,866.5, refreshed+remaining 4.5 | elapsed_ms per list page 1,352.6 |
| 12-12 | 2 | success 2 | 17.4 / 19.5 | listCount.house+senate 2,869, refreshed+remaining 0 | elapsed_ms per list page 1,243.5 |
| 12-13 | 2 | success 2 | 21.4 / 28.8 | listCount.house+senate 2,869, refreshed+remaining 0 | elapsed_ms per list page 1,531.5 |
| 12-14 | 2 | success 2 | 17.1 / 17.6 | listCount.house+senate 2,869, refreshed+remaining 5.5 | elapsed_ms per list page 1,218.8 |
| 12-15 | 2 | success 2 | 24.4 / 34.5 | listCount.house+senate 2,869.5, refreshed+remaining 4.5 | elapsed_ms per list page 1,744.6 |
| 12-16 | 2 | success 2 | 31.7 / 38.5 | listCount.house+senate 2,870, refreshed+remaining 3.5 | elapsed_ms per list page 2,265 |
| 12-17 | 2 | success 2 | 20.2 / 22.4 | listCount.house+senate 2,870, refreshed+remaining 6.5 | elapsed_ms per list page 1,439.3 |
| 12-18 | 2 | success 2 | 45.2 / 53.0 | listCount.house+senate 2,870, refreshed+remaining 0 | elapsed_ms per list page 3,375.1 |
| 12-19 | 2 | success 2 | 48.7 / 50.6 | listCount.house+senate 2,870, refreshed+remaining 0 | elapsed_ms per list page 3,619.5 |
| 12-20 | 1 | success 1 | 51.6 / 51.6 | listCount.house+senate –, refreshed+remaining 0 | elapsed_ms per list page 6,448.3 |

Over Dec 1 to 16 (32 success rows) the demand read listCount.house+senate 2,861, refreshed+remaining 3 and the time per unit elapsed_ms per list page 1,502.5. From Dec 17 to the read (7) they read listCount.house+senate 2,870, refreshed+remaining 0 and elapsed_ms per list page 3,348.8, so the demand moved listCount.house+senate ×1, refreshed+remaining ×0 and the time per unit elapsed_ms per list page ×2.23. The last 24 hours (2) read listCount.house+senate 2,870, refreshed+remaining 0 and elapsed_ms per list page 5,169.2, against the before side listCount.house+senate ×1, refreshed+remaining ×0 and elapsed_ms per list page ×3.44.

### `/api/cron/bill-rosters` reads C and hasn't recovered

| Day (MT) | Runs | Status | Success elapsed, median / largest (s) | Demand (median) | Time per unit (median, ms) |
|---|---|---|---|---|---|
| 12-10 | 8 | success 8 | 146.3 / 242.0 | selected 120 | elapsed_ms per request 609.8 |
| 12-11 | 8 | success 8 | 235.7 / 247.9 | selected 120 | elapsed_ms per request 1,179.8 |
| 12-12 | 8 | success 8 | 223.9 / 242.9 | selected 120 | elapsed_ms per request 1,037.5 |
| 12-13 | 8 | success 8 | 172.6 / 251.6 | selected 120 | elapsed_ms per request 719 |
| 12-14 | 8 | success 8 | 142.0 / 240.3 | selected 120 | elapsed_ms per request 591.6 |
| 12-15 | 8 | success 8 | 204.1 / 273.2 | selected 120 | elapsed_ms per request 876.9 |
| 12-16 | 8 | success 8 | 178.6 / 243.8 | selected 120 | elapsed_ms per request 741.2 |
| 12-17 | 8 | success 8 | 166.5 / 241.4 | selected 120 | elapsed_ms per request 693.9 |
| 12-18 | 8 | success 7, timeout 1 | 241.6 / 247.9 | selected 120 | elapsed_ms per request 1,486.7 |
| 12-19 | 8 | success 8 | 241.7 / 250.1 | selected 120 | elapsed_ms per request 4,191.2 |
| 12-20 | 5 | success 5 | 242.8 / 246.6 | selected 120 | elapsed_ms per request 5,035.6 |

Over Dec 1 to 16 (123 success rows) the demand read selected 120 and the time per unit elapsed_ms per request 731. From Dec 17 to the read (28) they read selected 120 and elapsed_ms per request 2,392.1, so the demand moved selected ×1 and the time per unit elapsed_ms per request ×3.27. The last 24 hours (8) read selected 120 and elapsed_ms per request 5,026, against the before side selected ×1 and elapsed_ms per request ×6.88.

### `/api/cron/amendments` reads C+V and hasn't recovered

| Day (MT) | Runs | Status | Success elapsed, median / largest (s) | Demand (median) | Time per unit (median, ms) |
|---|---|---|---|---|---|
| 12-10 | 1 | success 1 | 7.2 / 7.2 | upserted 3 | elapsed_ms per list page 7,154 |
| 12-11 | 1 | success 1 | 7.0 / 7.0 | upserted 8 | elapsed_ms per list page 6,957 |
| 12-12 | 1 | success 1 | 30.0 / 30.0 | upserted 20 | elapsed_ms per list page 30,033 |
| 12-13 | 1 | success 1 | 12.1 / 12.1 | upserted 14 | elapsed_ms per list page 12,140 |
| 12-14 | 1 | success 1 | 7.7 / 7.7 | upserted 0 | elapsed_ms per list page 7,679 |
| 12-15 | 1 | success 1 | 8.8 / 8.8 | upserted 10 | elapsed_ms per list page 8,788 |
| 12-16 | 1 | success 1 | 19.3 / 19.3 | upserted 2 | elapsed_ms per list page 19,311 |
| 12-17 | 1 | success 1 | 10.6 / 10.6 | upserted 19 | elapsed_ms per list page 10,552 |
| 12-18 | 1 | success 1 | 57.9 / 57.9 | upserted 30 | elapsed_ms per list page 57,940 |
| 12-19 | 1 | success 1 | 39.8 / 39.8 | upserted 12 | elapsed_ms per list page 39,834 |
| 12-20 | 1 | success 1 | 88.1 / 88.1 | upserted 11 | elapsed_ms per list page 88,147 |

Over Dec 1 to 16 (14 success rows) the demand read upserted 3.5 and the time per unit elapsed_ms per list page 8,233.5. From Dec 17 to the read (4) they read upserted 15.5 and elapsed_ms per list page 48,887, so the demand moved upserted ×4.43 and the time per unit elapsed_ms per list page ×5.94. The last 24 hours (1) read upserted 11 and elapsed_ms per list page 88,147, against the before side upserted ×3.14 and elapsed_ms per list page ×10.71.

### `/api/cron/nominations` reads C+V and hasn't recovered

| Day (MT) | Runs | Status | Success elapsed, median / largest (s) | Demand (median) | Time per unit (median, ms) |
|---|---|---|---|---|---|
| 12-10 | 1 | success 1 | 5.1 / 5.1 | upserted 22 | elapsed_ms per list page 5,117 |
| 12-11 | 1 | success 1 | 7.9 / 7.9 | upserted 5 | elapsed_ms per list page 7,882 |
| 12-12 | 1 | success 1 | 10.8 / 10.8 | upserted 9 | elapsed_ms per list page 10,798 |
| 12-13 | 1 | error 1 | – / – | – | – |
| 12-14 | 1 | success 1 | 5.5 / 5.5 | upserted 9 | elapsed_ms per list page 5,502 |
| 12-15 | 1 | success 1 | 9.6 / 9.6 | upserted 2 | elapsed_ms per list page 9,558 |
| 12-16 | 1 | success 1 | 3.3 / 3.3 | upserted 6 | elapsed_ms per list page 3,310 |
| 12-17 | 1 | success 1 | 6.3 / 6.3 | upserted 36 | elapsed_ms per list page 6,250 |
| 12-18 | 1 | success 1 | 11.1 / 11.1 | upserted 121 | elapsed_ms per list page 11,125 |
| 12-19 | 1 | success 1 | 9.2 / 9.2 | upserted 13 | elapsed_ms per list page 9,172 |
| 12-20 | 1 | success 1 | 17.4 / 17.4 | upserted 113 | elapsed_ms per list page 17,419 |

Over Dec 1 to 16 (14 success rows) the demand read upserted 6 and the time per unit elapsed_ms per list page 6,319. From Dec 17 to the read (4) they read upserted 74.5 and elapsed_ms per list page 10,148.5, so the demand moved upserted ×12.42 and the time per unit elapsed_ms per list page ×1.61. The last 24 hours (1) read upserted 113 and elapsed_ms per list page 17,419, against the before side upserted ×18.83 and elapsed_ms per list page ×2.76.

Sync's `timings.reportCatchup`, the first store control, on runs with no report generated read 8.5 ms over 62 runs before and 8 ms over 14 after (×0.94). The watchdog's `elapsed_ms`, the second, read 591.5 ms over 130 and 596.5 ms over 88 (×1.01). Over the last 24 hours they read 10 and 581.5 ms, so S hasn't risen.

### The sync's queue, every run from Dec 15 MT

| Row | Start (MT) | Status | Elapsed (s) | Queue before → after | Enqueued | Drained | Wide | Budget-stopped |
|---|---|---|---|---|---|---|---|---|
| 40875 | Dec 15 5:00:10 AM | success | 33.8 | 0 → 0 | 200 | 200 | false | false |
| 40944 | Dec 15 11:00:11 AM | success | 38.9 | 0 → 0 | 168 | 168 | false | false |
| 41011 | Dec 15 5:00:11 PM | success | 218.4 | 0 → 1 | 611 | 611 | true | false |
| 41078 | Dec 15 11:00:10 PM | success | 22.9 | 1 → 0 | 41 | 42 | false | false |
| 41148 | Dec 16 5:00:11 AM | success | 68.8 | 0 → 0 | 236 | 236 | false | false |
| 41217 | Dec 16 11:00:11 AM | success | 43.9 | 0 → 0 | 154 | 154 | false | false |
| 41284 | Dec 16 5:00:10 PM | success | 241.8 | 0 → 213 | 840 | 628 | true | true |
| 41351 | Dec 16 11:00:10 PM | success | 101.5 | 213 → 4 | 2 | 215 | false | false |
| 41421 | Dec 17 5:00:10 AM | success | 24.8 | 4 → 0 | 141 | 145 | false | false |
| 41490 | Dec 17 11:00:10 AM | success | 142.6 | 0 → 2 | 391 | 391 | false | false |
| 41557 | Dec 17 5:00:10 PM | success | 248.5 | 2 → 460 | 1,027 | 569 | true | true |
| 41624 | Dec 17 11:00:10 PM | success | 253.4 | 460 → 325 | 35 | 176 | false | true |
| 41694 | Dec 18 5:00:10 AM | success | 127.5 | 325 → 1 | 103 | 428 | false | false |
| 41763 | Dec 18 11:00:11 AM | success | 71.0 | 1 → 0 | 217 | 218 | false | false |
| 41830 | Dec 18 5:00:10 PM | success | 243.4 | 0 → 679 | 952 | 273 | true | true |
| 41897 | Dec 18 11:00:10 PM | success | 256.0 | 679 → 882 | 299 | 104 | false | true |
| 41967 | Dec 19 5:00:10 AM | success | 253.1 | 882 → 1,010 | 211 | 84 | false | true |
| 42036 | Dec 19 11:00:10 AM | success | 251.7 | 1,010 → 782 | 0 | 229 | false | true |
| 42103 | Dec 19 5:00:10 PM | success | 257.0 | 782 → 1,049 | 413 | 147 | true | true |
| 42170 | Dec 19 11:00:10 PM | success | 250.3 | 1,049 → 988 | 5 | 68 | false | true |
| 42240 | Dec 20 5:00:10 AM | success | 241.7 | 988 → 610 | 13 | 391 | false | true |
| 42309 | Dec 20 11:00:10 AM | success | 255.6 | 610 → 864 | 350 | 99 | false | true |

## C. Congress.gov's answer times from the box (§ 3)

Each GET was built as its cron builds it, with the 10 bills of the 119th with the newest `update_date` in the store, split as `drainOne` splits an id (`lib/sync.ts:625`): the bill list page as `listUrl` builds it (`lib/sync.ts:230`, `fromDateTime` 6 hours before the pass, offset 0), the detail as `detailUrl` (`:242`), committees as the walk's (`lib/committees-sync.ts:279`), cosponsors as `fetchCosponsors` (`lib/bill-rosters-sync.ts:117`, `:129`), the committee list (`lib/committees-sync.ts:102`), both meetings lists (`lib/meetings-sync.ts:176`), and the nominations and amendments lists as their `listUrl`s (`lib/nominations-sync.ts:138-147`, `lib/amendments-sync.ts:194-203`, each frontier 24 hours before the pass). Each GET ran once under a 30 s abort with no retry, at least 1.1 s after the one before it.

Pass 2 also recorded each answer's cache headers (flag 1). Every answer carried `cache-control: public, max-age=1800` and came through api.data.gov's proxy (`via: https/1.1 api-umbrella`), whose own cache read `x-cache: MISS` on all 49 answers, and Cloudflare's `cf-cache-status` split them. The 47 HITs took 45 to 176 ms to headers, with `age` from 8 to 3,332 s. The two MISSes were the first GETs of the pass's new bill list query and new amendments query, at 11,037 and 15,162 ms. The nominations query's first GET got no answer inside the 30 s abort. Its repeat, sent 53 s after it, found an answer Cloudflare had cached 19 s before, about 34 s after the first was sent.

Pass 1 carried no cache headers. Its three slow GETs, 4,496 to 8,118 ms, are again the first GET of each new list query, the positions where pass 2 read its two misses and its abort, and every repeat of them took under 70 ms. On both passes, then, the first GET of a new list query took 4.5 to 15.2 s or ran past 30 s, where pass 2's headers place it at Congress.gov's origin, and every other GET answered in under 0.2 s to headers. The box timed no bill detail, committees or cosponsors GET that pass 2 read as a miss. All 40 answered in 45 to 69 ms, and pass 2 read its 20 as HITs, each `age` under an hour although pass 1 had sent the same GET an hour before.

The passes used the 10 bills `119-hjres-223`, `119-hr-1526`, `119-hr-1764`, `119-s-300`, `119-hr-884`, `119-s-1093`, `119-s-298`, `119-hr-3351`, `119-hr-2965`, `119-hr-1949`, and sent 100 GETs of the cap of 120.

| Kind | Pass 1: GETs, status | headers median / largest (ms) | first GET's headers (ms) | Pass 2: GETs, status | headers median / largest (ms) | first GET's headers (ms) |
|---|---|---|---|---|---|---|
| bill list page | 5, 200×5 | 54 / 7,196 | 7,196 | 5, 200×5 | 53 / 11,037 | 11,037 |
| bill detail | 10, 200×10 | 50.5 / 61 | 61 | 10, 200×10 | 48 / 56 | 48 |
| bill committees | 5, 200×5 | 48 / 69 | 69 | 5, 200×5 | 48 / 57 | 50 |
| bill cosponsors | 5, 200×5 | 50 / 60 | 60 | 5, 200×5 | 49 / 60 | 60 |
| committee list | 5, 200×5 | 58 / 64 | 58 | 5, 200×5 | 49 / 53 | 49 |
| meetings list, House | 5, 200×5 | 49 / 57 | 57 | 5, 200×5 | 48 / 49 | 48 |
| meetings list, Senate | 5, 200×5 | 50 / 57 | 57 | 5, 200×5 | 49 / 52 | 49 |
| nominations list | 5, 200×5 | 51 / 8,118 | 8,118 | 5, 200×4 AbortError×1 | 53 / 59 | – |
| amendments list | 5, 200×5 | 49 / 4,496 | 4,496 | 5, 200×5 | 48 / 15,162 | 15,162 |

Pass 1 (Dec 20 4:15:01 PM MST): 50 GETs, 50 answered 200; 3 took a second or more to headers or got none (#1 bill list page 7,196 ms, #8 nominations list 8,118 ms, #9 amendments list 4,496 ms); the other 47 took 45 to 69 ms to headers, a median of 50. X-RateLimit-Remaining 19999 to 19950 of 20000.

Pass 2 (Dec 20 5:15:05 PM MST): 50 GETs, 49 answered 200; 3 took a second or more to headers or got none (#51 bill list page 11,037 ms, #58 nominations list AbortError at 30,018 ms, #59 amendments list 15,162 ms); the other 47 took 45 to 176 ms to headers, a median of 49. X-RateLimit-Remaining 19510 to 19463 of 20000.
Every answer in it carried `cache-control` `public, max-age=1800`, `via` `https/1.1 api-umbrella (ApacheTrafficServer [cMsSf ])`, `x-cache` MISS. `cf-cache-status` read MISS on 2 (#51 bill list page 11,037 ms, #59 amendments list 15,162 ms) and HIT on 47, 45 to 176 ms to headers with `age` 8 to 3,332 s; a GET with no answer carries none.

The only earlier box readings on record are a bill detail's p95 of 127 ms (`lib/sync.ts:75-77`, HO 116, measured locally) and bill-rosters' 1,437 ms a bill for its two fetches with pacing (`app/api/cron/bill-rosters/route.ts:26-30`, HO 676).

## D. The nominations census (§ 4)

Every row's stored `disposition` equals `computeNominationDisposition` of its text today, so no row carries an older map's value. The residual is the Senate's floor work in the session's last days. "Considered by Senate." (103 rows, the newest Dec 18), "Cloture motion presented in Senate." (9) and two unanimous-consent agreements on a vote hold no phrase the map knows and no received-or-referred lead. The 77 withdrawals are the case the handoff named: "Received message of withdrawal of nomination from the President." holds the lead's "received", so the residual test passes it by, and `\bwithdrawn\b` (`lib/nominations-sync.ts:84`) doesn't match "withdrawal", so each reads `received` (the newest Nov 30). Two sequential referrals (`119-pn1516-03` and `-04`) read `reported` because the `reported by` branch of `/ordered.*reported|reported by/` (`:87`) matches "when reported by the Committee on", which § 4 classes as mapped.

The 119th holds 2,485 rows, 2,294 mapped, 114 residual, 77 lead and 0 none. Stored and computed dispositions differ on 0 rows.

| Class | Rows | Phrasing | Stored | Newest action | Example |
|---|---|---|---|---|---|
| **flagged** lead | 77 | Received message of withdrawal of nomination from the President. | received 77 | 2026-11-30 | `119-pn1098-04` |
| **flagged** residual | 9 | Cloture motion presented in Senate. | received 9 | 2026-12-17 | `119-pn1022-24` |
| **flagged** residual | 1 | By unanimous consent agreement, vote #/#/#. | received 1 | 2026-12-18 | `119-pn1505-03` |
| **flagged** residual | 1 | By unanimous consent agreement, vote to be determined. | received 1 | 2026-12-18 | `119-pn1429-08` |
| residual | 103 | Considered by Senate. | received 103 | 2026-12-18 | `119-pn1022-01` |

The Dec 20 run, row 42207: upserted 113, `dispositionResidual` 106; 113 rows carry its stamp `2026-12-20T09:00:19.856Z`, 106 of them residual now, and 0 rows carry a later stamp.

| Class | Rows | Phrasing |
|---|---|---|
| **flagged** residual | 1 | By unanimous consent agreement, vote #/#/#. |
| **flagged** residual | 1 | By unanimous consent agreement, vote to be determined. |
| **flagged** residual | 1 | Cloture motion presented in Senate. |
| residual | 103 | Considered by Senate. |
| mapped | 4 | Confirmed by the Senate by Yea-Nay Vote. # - #. Record Vote Number: #. |
| mapped | 3 | Received in the Senate and referred to the Committee on …. |

The Dec 20 run's 106 are its own rows still: every row it listed carries its stamp, and no later run has listed one again. The Dec 18 run (row 41661) read `disposition residual: 114` over 121 upserted, a step the handoff's history (5 on Dec 17, 6 on Dec 19) leaves out. The 103 "Considered by Senate." rows now carry Dec 20's stamp, so the census can't say which of them Dec 18's run also listed.

## E. The digest's two rules, replayed (§ 5)

The replay's item counts match prod's three morning digests (1 on Dec 18, 3 on Dec 19, 1 on Dec 20), and the open's digest at 5:25 PM MST Dec 17 falls outside its 15:25 UTC mornings. They match HO 850's Leg C table on every morning they share but Nov 16, which reads 2 here against Leg C's 3. HO 846's rows file starts Nov 10, so Nov 15's day-before test held 4 `lda-rollup` rows, under `slowTest`'s 5, and Leg C counted Nov 16's `lda-rollup` as its first slow day. This file reaches Oct 31 and holds 14, so Nov 16 is its second day and goes under the fold (`leg-c-nov16-851.log`). Nov 15's own day-before window reaches back to Oct 30 15:20Z, before this file starts. Nov 15's count matches Leg C's, though its items don't: with the longer baseline the replay drops Leg C's slow `/api/cron/primaries` (52 s against a two-week median of 25 s there) and counts `/api/cron/lda-rollup` at 174 s against 60 s.

Shipped items per morning (36 mornings, 15 quiet): 11-15 2, 11-16 2, 11-17 3, 11-18 4, 11-19 4, 11-20 1, 11-21 3, 11-22 0, 11-23 0, 11-24 1, 11-25 1, 11-26 0, 11-27 0, 11-28 0, 11-29 2, 11-30 0, 12-01 2, 12-02 2, 12-03 0, 12-04 0, 12-05 0, 12-06 6, 12-07 4, 12-08 1, 12-09 0, 12-10 0, 12-11 0, 12-12 0, 12-13 2, 12-14 0, 12-15 0, 12-16 1, 12-17 2, 12-18 1, 12-19 3, 12-20 1.

(a) A slow route's second day, counted at or above a share of its limit

| Share | Items gained | Mornings gaining | Quiet mornings turned into pings |
|---|---|---|---|
| 0.75 | 9 | 7 | 0 |
| 0.8 | 8 | 7 | 0 |
| 0.9 | 3 | 3 | 0 |

- On Nov 16 (shipped 2), `/api/cron/lda-rollup` at 170.9 s of 290 s, share 0.5894
- On Nov 19 (shipped 4), `/api/sync` at 261.0 s of 290 s, share 0.8999
- On Nov 20 (shipped 1), `/api/sync` at 276.0 s of 290 s, share 0.9516
- On Nov 21 (shipped 3), `/api/sync` at 277.8 s of 290 s, share 0.9579
- On Dec 7 (shipped 4), `/api/cron/bill-rosters` at 250.6 s of 290 s, share 0.8643; `/api/cron/committee-meetings` at 42.0 s of 55 s, share 0.7645
- On Dec 8 (shipped 1), `/api/cron/bill-rosters` at 240.4 s of 290 s, share 0.8291
- On Dec 19 (shipped 3), `/api/sync` at 248.2 s of 290 s, share 0.8560
- On Dec 20 (shipped 1), `/api/sync` at 251.0 s of 290 s, share 0.8655; `/api/cron/committee-meetings` at 51.1 s of 55 s, share 0.9287

(b) A known warning's count, counted at or above a factor of the 14 days' largest and at least 10

| Factor | Items gained | Mornings gaining | Quiet mornings turned into pings |
|---|---|---|---|
| 3 | 2 | 2 | 0 |
| 5 | 1 | 1 | 0 |
| 10 | 1 | 1 | 0 |

- At a factor of 3, Dec 8's morning (shipped 1) gains `/api/cron/committees` "bill committee fetch errors" 21 against 7
- At a factor of 3, Dec 18's morning (shipped 1) gains `/api/cron/nominations` "disposition residual" 114 against 5
- At a factor of 5, Dec 18's morning (shipped 1) gains `/api/cron/nominations` "disposition residual" 114 against 5
- At a factor of 10, Dec 18's morning (shipped 1) gains `/api/cron/nominations` "disposition residual" 114 against 5

Rule (b) reads the number after a warning's first colon, so it can't see bill-rosters' `empty-payload skips`, whose count sits before the colon and goes into the name as `#`. Dec 20's `disposition residual: 106` gains at no factor, because Dec 18's 114 sits inside its 14 days.

## What it doesn't show

- The box isn't Vercel's egress. The crons run on Vercel, and a laptop's reading of an upstream can differ from a function's (the note on egress probes from a preview branch). § 3 times Congress.gov from the box at two moments on one evening.
- § 2's time per unit is a whole step's time (the sync, committees) or a whole run's (the other four) over its count, so a slower store write inside it would raise it too. Sync's `reportCatchup` control is a single read, and the watchdog's `elapsed_ms` also holds its own row's insert, so neither control isolates the store's writes.
- The replay's windows run 24 hours, as § 5 sets them. Prod's Dec 18 digest covered 15 hours from the open's `through` and read `/api/sync` at 190 s over 2 runs, where the replay reads 196 s over 4. Both count 1 item.
- The census reads the nominations as they stand at 4:27 PM. It can't recover what an earlier run listed once a later one overwrote the row.

## What the readings support

- S doesn't fit. Both store controls held flat across the two sides (×0.94 and ×1.01) while every route's time per unit rose.
- C fits all six routes. Each one's time per unit rose from Dec 18 MT, ×1.61 to ×5.94 on the after side and ×2.76 to ×10.71 over the last 24 hours, two of them with flat demand. Committees' list step is the exception, ×1.09 on the after side and ×35.56 over the last 24 hours, the midpoint of a fast read and an 8 s abort. On Dec 20 the box timed the first GET of a new list query at 4.5 to 15.2 s, and one past the 30 s abort (about 34 s, going by Cloudflare's `age` on its repeat), where pass 2's headers place them at Congress.gov's origin, against under 0.2 s to headers on every other GET. HO 116's only earlier box reading of a detail is a p95 of 127 ms, taken locally.
- V rides beside C on four routes. The sync enqueues more (×1.62), committees owes more bills (×1.86), and amendments and nominations upsert more (×4.43 and ×12.42). The sync's queue is where it costs: every run since 5 PM Dec 18 stopped on its 240 s budget, draining 68 to 391 bills, and the queue sat between 610 and 1,049 through the read.
- Nominations' and amendments' C rests on § 2's time per list page, which is the whole run, since each lists one page. Per upserted row, nominations fell (×0.23), which reads V alone, and amendments rose ×1.54. The chat rules which measure stands.
- No route has recovered. Over the last 24 hours each route's time per unit sits further above its before side than its after side's median does, and from Jan 3 the sync, amendments and nominations also list the 119th's tails.
- The 106 are floor actions the map has no phrase for: 103 "Considered by Senate.", 1 cloture motion and 2 unanimous-consent agreements, all from the Dec 20 run, with 114 residual across the 119th. A further 77 withdrawals read `received` behind the lead's "received", which neither the residual test nor `\bwithdrawn\b` can see. Every stored disposition equals today's map, so no row carries an older one.
- On the digest's rules, counting a second-day route at a share of 0.75, 0.8 or 0.9 of its limit gains 9, 8 or 3 items over 36 mornings, and counting a known warning at 3, 5 or 10 times its 14 days' largest gains 2, 1 or 1. None turns a quiet morning into a ping.
