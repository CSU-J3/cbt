// HO 857 legs: a preload for the LOCAL `next start` server only, loaded through
// NODE_OPTIONS=--require by scripts/diagnostic/sync-cron-legs-857.ts. It is never loaded by
// the app, the build, or anything deployed. HO 856's committees-cron-shim-856.cjs, its
// answers changed to the bill sync's: the bill list and the bill detail.
//
// It answers every api.congress.gov request and the trades feed, so a leg makes no live
// request:
//   /bill/{c}                     the list (the frontier, the wide listing and any tail):
//                                 200 with no bills, so a tick's listings end at once
//   /bill/{c}/{t}/{n}             a synthetic bill's detail (number >= 90000) after
//                                 `delayMs`, its update 2026-12-20T00:00:00Z; a bill in
//                                 `hangIds` is held a minute, one in `status500Ids`
//                                 answers 500, and one in `status429Ids` answers 429.
//                                 Every delay honours the caller's abort signal, the way
//                                 the real fetch does
//   detailStatus                  answer every detail with that HTTP status (an outage)
//   www.capitolstockwatch.com     503, so the trades step fails at once and names it
//   anything else                 404
// Every other host passes through. The control file is re-read on every request. Every
// answer is logged, one line each, to SHIM_857_LOG, with the bill id and never the key.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CONTROL = process.env.SHIM_857_CONTROL;
const LOG = process.env.SHIM_857_LOG;

if (CONTROL && LOG) {
  const realFetch = globalThis.fetch;
  const control = () => {
    try {
      return JSON.parse(fs.readFileSync(CONTROL, "utf8"));
    } catch {
      return {};
    }
  };
  const log = (line) => fs.appendFileSync(LOG, `${new Date().toISOString()} pid ${process.pid} ${line}\n`);
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const wait = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (!ms) return resolve();
      if (signal && signal.aborted) return reject(signal.reason);
      const t = setTimeout(resolve, ms);
      if (signal)
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(signal.reason);
        }, { once: true });
    });

  globalThis.fetch = async function shim857Fetch(input, init) {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    let u;
    try {
      u = new URL(href);
    } catch {
      return realFetch(input, init);
    }
    if (u.hostname === "www.capitolstockwatch.com") {
      log("trades feed -> 503 (the shim makes no live request)");
      return new Response("shim 857: no trades feed", { status: 503 });
    }
    if (u.hostname !== "api.congress.gov") return realFetch(input, init);
    const c = control();
    const p = u.pathname.replace(/^\/v3/, "");
    const signal = init && init.signal;
    if ((u.searchParams.get("api_key") || "").trim() === "") {
      log(`${p} -> 403 API_KEY_MISSING (key absent)`);
      return json(403, { error: { code: "API_KEY_MISSING" } });
    }
    let m;
    if ((m = p.match(/^\/bill\/(\d+)$/))) {
      log(`bill list ${m[1]} from ${u.searchParams.get("fromDateTime")} @${u.searchParams.get("offset") || 0} -> 200 empty`);
      return json(200, { bills: [], pagination: { count: 0 } });
    }
    if ((m = p.match(/^\/bill\/(\d+)\/([a-z]+)\/(\d+)$/))) {
      const id = `${m[1]}-${m[2]}-${m[3]}`;
      if (c.detailStatus) {
        log(`detail ${id} -> ${c.detailStatus} (detailStatus)`);
        return json(c.detailStatus, { error: { code: "SHIM_857" } });
      }
      if ((c.status429Ids || []).includes(id)) {
        log(`detail ${id} -> 429 (status429Ids)`);
        return json(429, { error: { code: "OVER_RATE_LIMIT" } });
      }
      if ((c.status500Ids || []).includes(id)) {
        log(`detail ${id} -> 500 (status500Ids)`);
        return json(500, { error: { code: "SHIM_857" } });
      }
      const start = Date.now();
      const hold = (c.hangIds || []).includes(id) ? 60_000 : 0;
      try {
        await wait((c.delayMs || 0) + hold, signal);
      } catch (e) {
        log(`detail ${id} -> aborted after ${Date.now() - start} ms${hold ? ` (held ${hold} ms)` : ""}`);
        throw e;
      }
      if (Number(m[3]) >= 90000) {
        log(`detail ${id} -> 200 synthetic after ${Date.now() - start} ms`);
        return json(200, {
          bill: {
            congress: Number(m[1]),
            type: m[2].toUpperCase(),
            number: m[3],
            title: `HO 857 synthetic ${id}`,
            introducedDate: "2026-12-01",
            updateDate: "2026-12-20",
            updateDateIncludingText: "2026-12-20T00:00:00Z",
            latestAction: { actionDate: "2026-12-20", text: "Referred to the Committee on the Judiciary." },
          },
        });
      }
      log(`detail ${id} -> 404 (not synthetic)`);
      return json(404, { error: "shim 857: not synthetic" });
    }
    log(`unmatched api.congress.gov ${p} -> 404`);
    return json(404, { error: "shim 857: unmatched" });
  };
  log(`armed (control ${path.basename(CONTROL)})`);
}
