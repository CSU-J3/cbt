// HO 857 legs: the bill sync cron with six bills in flight, timeouts that charge nothing and
// the drain's four warnings, run end to end against a `file:` copy through the REAL route
// wrapper. HO 856's committees-cron-legs-856.ts, its route, shim and legs replaced. The
// route runs on a LOCAL PRODUCTION BUILD (`next build`, then `next start`) whose database is
// a file copy and whose api.congress.gov answers come from sync-cron-shim-857.cjs
// (synthetic bill details, delayed, held, or failed on command; the list empty; the trades
// feed refused, so its step fails at once and names it).
//
//   npm run build && npx tsx scripts/diagnostic/sync-cron-legs-857.ts --template --label tip
//   set -a; . ./.env; set +a
//   HOME_PROBE_LOG=<log> node --require "$PWD/scripts/diagnostic/home-requests-834-preload.cjs" --import tsx \
//     scripts/diagnostic/sync-cron-legs-857.ts --legs c1,c2,c3,c4,c5 --label tip
//
//   c1 capacity    a queue of 700, every detail answering in 2s: one tick ends inside the 290s
//                  soft timeout as success and stores at least 500 (one at a time, about 120)
//   c2 hanging     three bills of 30 hang: they stay queued at 0 attempts, the other 27 are
//                  stored, the payload reads timedOut 3, and the row warns
//                  `bill detail timeouts: 3`
//   c3 a drop      a bill at 2 attempts answers 500: it's dropped on its third, and the row
//                  warns `bills dropped from the sync queue after 3 failed fetches: 1 (<id>)`
//   c4 an outage   every detail 503: nothing charged or dropped, the row warns
//                  `bill sync outage, nothing charged: 12 fetches failed and none landed`
//   c5 a 429       one bill answers 429 past fetchJson's three waits: it stays queued at 0
//                  attempts, and the row warns `bill sync stopped on a 429`
// c1 to c3 are the handoff's Leg C; c4 and c5 read the other two warnings end to end.
//
// SAFETY. Prod is only READ, through lib/db under HO 834's guard (the script refuses to run
// without the guard's preload line for its own process), for a fingerprint before and after.
// Every write goes to a file built as `file:${abs}` from a path that must end in
// -857-legs.db; migrate and the server are spawned with that URL and TURSO_AUTH_TOKEN=""
// (a deleted key would be refilled from .env). Before any tick, /api/health on the spawned
// server must return the copy's own sentinel row. Every printed line passes redactSecrets.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createClient, type Client, type InValue } from "@libsql/client";
import { redactSecrets } from "@/lib/redact";

const ROUTE = "/api/sync";
const PORT = 3857;
const DIR = path.resolve("scripts/diagnostic/scratch"); // gitignored
const ART = path.resolve("docs/handoffs/857-artifacts");
const SHIM = path.resolve("scripts/diagnostic/sync-cron-shim-857.cjs").replace(/\\/g, "/");
const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");
const DROP_WARN = "bills dropped from the sync queue after 3 failed fetches";

const argAt = (flag: string) => { const i = process.argv.indexOf(flag); return i === -1 ? undefined : process.argv[i + 1]; };
const LABEL = argAt("--label") ?? "run";
const say = (s: string) => console.log(redactSecrets(s));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0, passes = 0;
const check = (leg: string, label: string, ok: boolean, detail: string) => {
  say(`  ${ok ? "PASS" : "FAIL"}  [leg ${leg}] ${label}: ${detail}`);
  if (ok) passes++; else fails++;
};

// ── prod, read-only, through lib/db under HO 834's guard ───────────────────
function guardLoaded(): boolean {
  const log = process.env.HOME_PROBE_LOG ?? "";
  if (!log || !existsSync(log)) return false;
  const startedAt = Date.now() - process.uptime() * 1000 - 1000;
  return readFileSync(log, "utf8").split("\n").filter(Boolean).some((l) => {
    const j = JSON.parse(l) as { kind?: string; pid?: number; t?: string };
    return j.kind === "preload" && j.pid === process.pid && Date.parse(j.t ?? "") >= startedAt;
  });
}
async function prodFingerprint(): Promise<string> {
  const url = process.env.TURSO_DATABASE_URL ?? "";
  if (!url.startsWith("libsql://")) throw new Error("reading prod needs the prod libsql:// URL from .env");
  const { getDb } = await import("@/lib/db");
  const db = getDb();
  const a = (await db.execute({ sql: "SELECT MAX(id) AS id FROM cron_runs WHERE route = ?", args: [ROUTE] })).rows[0]?.id;
  const b = (await db.execute("SELECT COUNT(*) AS n, MAX(enqueued_at) AS mx, SUM(attempts) AS att FROM sync_queue")).rows[0]!;
  const c = (await db.execute("SELECT value FROM sync_state WHERE key = 'bills_frontier'")).rows[0]?.value;
  return JSON.stringify({ cronRun: a, queue: [b.n, b.mx, b.att], frontier: c });
}

function treeState(): string {
  const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const files = ["app/api/sync/route.ts", "lib/sync.ts"];
  const head = (f: string) => { try { return execFileSync("git", ["rev-parse", `HEAD:${f}`], { encoding: "utf8" }).trim(); } catch { return ""; } };
  const blob = (f: string) => execFileSync("git", ["hash-object", f], { encoding: "utf8" }).trim();
  const differ = files.filter((f) => blob(f) !== head(f));
  const build = existsSync(".next/BUILD_ID") ? readFileSync(".next/BUILD_ID", "utf8").trim() : "none";
  return `tree ${sha} · ${differ.length ? `${differ.length} of ${files.length} differ from HEAD (${differ.map((f) => path.basename(f)).join(", ")})` : `all ${files.length} at HEAD`} · build ${build} · driver ${blob("scripts/diagnostic/sync-cron-legs-857.ts").slice(0, 10)} shim ${blob("scripts/diagnostic/sync-cron-shim-857.cjs").slice(0, 10)}`;
}

// ── templates, copies, seeding ──────────────────────────────────────────────
const templatePath = (label: string) => path.join(DIR, `template-${label}-857-legs.db`);
function copyUrl(abs: string) {
  if (!abs.endsWith("-857-legs.db")) throw new Error(`refused: a copy must be a *-857-legs.db file (got ${abs})`);
  return `file:${abs}`;
}
function childEnv(url: string): NodeJS.ProcessEnv {
  if (!url.startsWith("file:")) throw new Error("refused: children get file: only");
  const env: NodeJS.ProcessEnv = { ...process.env, TURSO_DATABASE_URL: url };
  env.TURSO_AUTH_TOKEN = ""; // not deleted: dotenv and Next's env loader would refill a missing key from .env
  delete env.NODE_OPTIONS; // the guard's preload stays in this process; the server gets the shim alone
  delete env.HOME_PROBE_LOG;
  return env;
}
function template(label: string) {
  mkdirSync(DIR, { recursive: true });
  const abs = templatePath(label);
  const url = copyUrl(abs);
  if (existsSync(abs)) rmSync(abs);
  const out = spawnSync(process.execPath, [TSX, "scripts/migrate.ts"], { env: childEnv(url), encoding: "utf8" });
  // On Windows the libsql client can crash as migrate's process exits (exit 139) after the last
  // statement ran, so the template asks for migrate's own last line, `migration complete`.
  const complete = /migration complete/.test(out.stdout ?? "");
  if (!complete) throw new Error(`migrate against the template failed (exit ${out.status}): ${redactSecrets((out.stderr || out.stdout).slice(-600))}`);
  say(`template ${label}: ${abs} (the real scripts/migrate.ts against file:, exit ${out.status}, "migration complete" printed) · ${treeState()}`);
}
async function withDb<T>(url: string, fn: (db: Client) => Promise<T>): Promise<T> {
  if (!url.startsWith("file:")) throw new Error("refused: writes go to file: only");
  const db = createClient({ url });
  try { return await fn(db); } finally { db.close(); await sleep(300); }
}
// n synthetic queued bills (119-hr-90001..), none stored, enqueued a second apart in id
// order (the drain's order), each at `attempts[i]` (default 0); every week's report row, so
// the route's catch-up finds none missing and generates nothing; and this copy's own
// sentinel row for /api/health (HO 757's trap 2).
async function newCopy(leg: string, n: number, attempts: Record<number, number> = {}): Promise<{ abs: string; url: string; ids: string[]; sentinel: string }> {
  const abs = path.join(DIR, `leg${leg}-${LABEL}-${Date.now()}-857-legs.db`);
  copyFileSync(templatePath(LABEL), abs);
  const url = copyUrl(abs);
  const sentinel = `2026-12-24T19:00:00.${String(Date.now() % 1000).padStart(3, "0")}Z`;
  const ids = Array.from({ length: n }, (_, i) => `119-hr-${90001 + i}`);
  await withDb(url, async (db) => {
    const stmts: { sql: string; args: InValue[] }[] = ids.map((id, i) => ({
      sql: `INSERT INTO sync_queue (bill_id, list_update_day, source, enqueued_at, attempts) VALUES (?, '2026-12-20', 'live', ?, ?)`,
      args: [id, new Date(Date.UTC(2026, 11, 20) + i * 1000).toISOString(), attempts[i] ?? 0],
    }));
    for (let d = Date.UTC(2026, 5, 1); d <= Date.UTC(2027, 5, 30); d += 86_400_000) {
      const day = new Date(d).toISOString().slice(0, 10);
      stmts.push({ sql: `INSERT INTO reports (slug, week_start, week_end, title, content_md, created_at) VALUES (?, ?, ?, 'HO 857 legs', 'HO 857 legs, file copy only', ?)`, args: [day, day, day, sentinel] });
    }
    stmts.push({ sql: `INSERT INTO cron_runs (route, started_at, ended_at, elapsed_ms, status, payload) VALUES (?, ?, ?, 857, 'success', '{"sentinel":"HO 857 legs, file copy only"}')`, args: [ROUTE, sentinel, sentinel] });
    for (let i = 0; i < stmts.length; i += 400) await db.batch(stmts.slice(i, i + 400), "write");
  });
  say(`  copy ${path.basename(abs)} · file: · ${n} synthetic queued bills${Object.keys(attempts).length ? ` (${Object.entries(attempts).map(([i, a]) => `${ids[Number(i)]} at ${a} attempts`).join(", ")})` : ""} · every report week stored · sentinel ${sentinel}`);
  return { abs, url, ids, sentinel };
}

// ── the shim's control and log, the server ──────────────────────────────────
type Shim = { control: string; log: string; set: (c: Record<string, unknown>) => void; mark: () => number; since: (m: number) => string[] };
function shimFor(leg: string): Shim {
  const control = path.join(DIR, `shim857-${leg}-${LABEL}-${Date.now()}.json`);
  const log = path.join(DIR, `shim857-${leg}-${LABEL}-${Date.now()}.log`);
  writeFileSync(control, "{}");
  writeFileSync(log, "");
  return { control, log, set: (c) => writeFileSync(control, JSON.stringify(c)), mark: () => readFileSync(log, "utf8").length, since: (m) => readFileSync(log, "utf8").slice(m).split(/\r?\n/).filter(Boolean) };
}
function listeningPids(): number[] {
  const out = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue).OwningProcess`], { encoding: "utf8" });
  return [...new Set(out.split(/\s+/).filter(Boolean).map(Number))];
}
type Tick = { http: number; ms: number; lines: string[] };
type Server = { tick: (label: string) => Promise<Tick>; kill: () => Promise<void> };
async function startServer(cp: { url: string; sentinel: string }, shim: Shim, leg: string): Promise<Server> {
  if (listeningPids().length) throw new Error(`port ${PORT} is already bound; refusing to share it`);
  rmSync(".next/cache/fetch-cache", { recursive: true, force: true }); // HO 757's trap 1
  const secret = randomBytes(24).toString("hex"); // local only, never printed
  const env = { ...childEnv(cp.url), NODE_OPTIONS: `--require ${SHIM}`, SHIM_857_CONTROL: shim.control, SHIM_857_LOG: shim.log, CRON_SECRET: secret, CONGRESS_API_KEY: "legs-857-not-a-key" };
  const logFile = path.join(DIR, `server857-${leg}-${LABEL}-${Date.now()}.log`);
  const out = createWriteStream(logFile);
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(PORT)], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (b: Buffer) => out.write(b));
  server.stderr.on("data", (b: Buffer) => out.write(b));
  const kill = async () => {
    try { execFileSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ }
    out.end();
    await sleep(900);
  };
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    await sleep(500);
    try { up = (await fetch(`http://127.0.0.1:${PORT}/api/health`)).status > 0; } catch { /* not yet */ }
  }
  if (!up) { await kill(); throw new Error("the server never answered /api/health"); }
  const pids = listeningPids();
  const h = (await (await fetch(`http://127.0.0.1:${PORT}/api/health`)).json()) as { routes?: { path?: string; lastRunAt?: string }[] };
  const mine = h.routes?.find((r) => r.path === ROUTE);
  if (mine?.lastRunAt !== cp.sentinel) { await kill(); throw new Error(`transport check failed: lastRunAt ${String(mine?.lastRunAt)} is not this copy's sentinel`); }
  say(`  server :${PORT} (spawned pid ${server.pid}, listening pid ${pids.join(",")}) reads this copy: /api/health's ${ROUTE} lastRunAt is its sentinel`);
  return {
    kill,
    tick: async (label) => {
      const m = shim.mark();
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${PORT}${ROUTE}`, { method: "POST", headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(400_000) });
      await res.text();
      const ms = Date.now() - t0;
      const lines = shim.since(m);
      say(`    ${label}: HTTP ${res.status} in ${ms} ms · shim ${lines.filter((l) => l.includes(" detail ")).length} detail answer(s), ${lines.filter((l) => l.includes("bill list")).length} list page(s), ${lines.filter((l) => l.includes("trades feed")).length} trades request(s)`);
      return { http: res.status, ms, lines };
    },
  };
}
type Run = { id: number; status: string; elapsed: number; error: string | null; p: Record<string, any> | null };
async function lastRun(url: string): Promise<Run> {
  return withDb(url, async (db) => {
    const r = (await db.execute({ sql: `SELECT id, status, elapsed_ms, payload, error_message FROM cron_runs WHERE route = ? ORDER BY id DESC LIMIT 1`, args: [ROUTE] })).rows[0]!;
    let p: Run["p"] = null;
    try { p = (JSON.parse(String(r.payload)) as { payload?: Run["p"] }).payload ?? null; } catch { /* none */ }
    return { id: Number(r.id), status: String(r.status), elapsed: Number(r.elapsed_ms), error: r.error_message == null ? null : String(r.error_message), p };
  });
}
async function queueState(url: string, ids: string[]) {
  return withDb(url, async (db) => {
    const q = await db.execute({ sql: `SELECT bill_id, attempts, last_error FROM sync_queue WHERE bill_id IN (${ids.map(() => "?").join(",")})`, args: ids });
    const b = await db.execute({ sql: `SELECT id FROM bills WHERE id IN (${ids.map(() => "?").join(",")})`, args: ids });
    return { queued: new Map(q.rows.map((r) => [String(r.bill_id), { attempts: Number(r.attempts), error: r.last_error == null ? null : String(r.last_error) }])), stored: new Set(b.rows.map((r) => String(r.id))) };
  });
}
const warnings = (e: string | null) => (e ?? "").split("; ").filter(Boolean);
const statsLine = (s: Record<string, any> | undefined) => s ? `upserted ${s.upserted} · failed ${s.failed} · timedOut ${s.timedOut} · droppedCount ${s.droppedCount} · dropped ${JSON.stringify(s.dropped)} · queue ${s.queueBefore}→${s.queueAfter} · budgetStopped ${s.budgetStopped} · rateLimited ${s.rateLimited} · outage ${s.outage}` : "no sync stats";

// ── the legs ────────────────────────────────────────────────────────────────
async function legC1() {
  const cp = await newCopy("c1", 700);
  const shim = shimFor("c1");
  const srv = await startServer(cp, shim, "c1");
  try {
    shim.set({ delayMs: 2_000 });
    const t = await srv.tick("one tick, every detail 2s");
    const run = await lastRun(cp.url);
    const s = run.p?.sync;
    const st = await queueState(cp.url, cp.ids);
    check("c1", "the tick ends inside the 290s soft timeout as success", run.status === "success" && run.elapsed < 290_000, `status ${run.status} · elapsed ${run.elapsed} ms · HTTP ${t.http} in ${t.ms} ms · sync step ${run.p?.timings?.sync} ms · trades step ${run.p?.timings?.trades} ms`);
    check("c1", "it stores at least 500", (s?.upserted ?? 0) >= 500 && st.stored.size === s?.upserted && st.queued.size === 700 - st.stored.size, `${statsLine(s)} · stored ${st.stored.size} · queued ${st.queued.size}`);
    check("c1", "no warning but the refused trades feed's", warnings(run.error).every((w) => w.startsWith("trades-failed:")), `error_message ${run.error ?? "none"}`);
  } finally { await srv.kill(); }
}
async function legC2() {
  const cp = await newCopy("c2", 30);
  const hung = [cp.ids[2]!, cp.ids[11]!, cp.ids[20]!];
  const shim = shimFor("c2");
  const srv = await startServer(cp, shim, "c2");
  try {
    shim.set({ delayMs: 200, hangIds: hung });
    const t = await srv.tick(`one tick, three bills hanging (${hung.join(", ")})`);
    const run = await lastRun(cp.url);
    const s = run.p?.sync;
    const st = await queueState(cp.url, cp.ids);
    const aborted = t.lines.filter((l) => / -> aborted after /.test(l)).map((l) => l.split("detail ")[1]);
    check("c2", "the three hung fetches are cut on their own 20s clock", aborted.length === 3 && aborted.every((l) => { const ms = Number((l?.match(/aborted after (\d+) ms/) ?? [])[1]); return ms >= 19_500 && ms < 21_500; }), aborted.join(" | ") || "none");
    check("c2", "they stay queued at 0 attempts, and the other 27 are stored", hung.every((id) => st.queued.get(id)?.attempts === 0 && !st.stored.has(id)) && cp.ids.filter((id) => !hung.includes(id)).every((id) => st.stored.has(id) && !st.queued.has(id)), hung.map((id) => `${id} queued at ${st.queued.get(id)?.attempts ?? "gone"} attempts, stored ${st.stored.has(id)}`).join(" · "));
    check("c2", "the row reads success with timedOut 3 and warns `bill detail timeouts: 3`", run.status === "success" && s?.timedOut === 3 && s?.failed === 3 && s?.droppedCount === 0 && warnings(run.error).includes("bill detail timeouts: 3"), `status ${run.status} · elapsed ${run.elapsed} ms · ${statsLine(s)} · error_message ${run.error ?? "none"}`);
  } finally { await srv.kill(); }
}
async function legC3() {
  const cp = await newCopy("c3", 10, { 1: 2 });
  const bad = cp.ids[1]!;
  const shim = shimFor("c3");
  const srv = await startServer(cp, shim, "c3");
  try {
    shim.set({ delayMs: 200, status500Ids: [bad] });
    await srv.tick(`one tick, ${bad} at 2 attempts answering 500`);
    const run = await lastRun(cp.url);
    const s = run.p?.sync;
    const st = await queueState(cp.url, cp.ids);
    const want = `${DROP_WARN}: 1 (${bad})`;
    check("c3", `${bad} is dropped on its third`, !st.queued.has(bad) && !st.stored.has(bad) && s?.droppedCount === 1 && JSON.stringify(s?.dropped) === JSON.stringify([bad]), `${statsLine(s)} · ${bad} queued ${st.queued.has(bad)} stored ${st.stored.has(bad)}`);
    check("c3", "the other 9 are stored", cp.ids.filter((id) => id !== bad).every((id) => st.stored.has(id)), `stored ${st.stored.size}`);
    check("c3", `the row reads success and warns \`${want}\``, run.status === "success" && warnings(run.error).includes(want), `status ${run.status} · error_message ${run.error ?? "none"}`);
  } finally { await srv.kill(); }
}
async function legC4() {
  const cp = await newCopy("c4", 12, { 0: 2 });
  const shim = shimFor("c4");
  const srv = await startServer(cp, shim, "c4");
  try {
    shim.set({ detailStatus: 503 });
    await srv.tick("one tick, every detail 503");
    const run = await lastRun(cp.url);
    const s = run.p?.sync;
    const st = await queueState(cp.url, cp.ids);
    const want = "bill sync outage, nothing charged: 12 fetches failed and none landed";
    check("c4", "nothing is charged or dropped, the bill at 2 attempts included", st.queued.size === 12 && cp.ids.every((id, i) => st.queued.get(id)?.attempts === (i === 0 ? 2 : 0)) && s?.droppedCount === 0 && s?.outage === true, `${statsLine(s)} · queued ${st.queued.size} · ${cp.ids[0]} at ${st.queued.get(cp.ids[0]!)?.attempts}`);
    check("c4", `the row reads success and warns \`${want}\``, run.status === "success" && warnings(run.error).includes(want), `status ${run.status} · error_message ${run.error ?? "none"}`);
  } finally { await srv.kill(); }
}
async function legC5() {
  const cp = await newCopy("c5", 60);
  const limited = cp.ids[2]!;
  const shim = shimFor("c5");
  const srv = await startServer(cp, shim, "c5");
  try {
    shim.set({ delayMs: 3_000, status429Ids: [limited] });
    const t = await srv.tick(`one tick, ${limited} answering 429 past the waits, every other detail 3s`);
    const run = await lastRun(cp.url);
    const s = run.p?.sync;
    const st = await queueState(cp.url, cp.ids);
    const r429 = t.lines.filter((l) => l.includes(`detail ${limited} -> 429`)).length;
    check("c5", `${limited} stays queued at 0 attempts, and the drain stops starting bills`, r429 === 4 && st.queued.get(limited)?.attempts === 0 && s?.rateLimited === true && s?.failed === 0 && st.queued.size > 1, `429 answers ${r429} · ${statsLine(s)} · queued ${st.queued.size}`);
    check("c5", "the row reads success and warns `bill sync stopped on a 429`", run.status === "success" && warnings(run.error).includes("bill sync stopped on a 429"), `status ${run.status} · error_message ${run.error ?? "none"}`);
  } finally { await srv.kill(); }
}

(async () => {
  if (process.argv.includes("--template")) { template(LABEL); return; }
  const legs = (argAt("--legs") ?? "").split(",").filter(Boolean);
  if (!legs.length) throw new Error("one of --template, --legs");
  if (!guardLoaded()) throw new Error("refused: the guard's log has no preload line for this process, so prod's read isn't guarded");
  if (!existsSync(templatePath(LABEL))) throw new Error(`no template for ${LABEL}; run --template --label ${LABEL} after the build`);
  mkdirSync(DIR, { recursive: true });
  const before = await prodFingerprint();
  say(`=== HO 857 legs · ${LABEL} · ${new Date().toISOString()} · ${treeState()} ===`);
  for (const leg of legs) {
    say(`\n── leg ${leg}`);
    const t = Date.now();
    try {
      if (leg === "c1") await legC1();
      else if (leg === "c2") await legC2();
      else if (leg === "c3") await legC3();
      else if (leg === "c4") await legC4();
      else if (leg === "c5") await legC5();
      else throw new Error(`no leg ${leg}`);
    } catch (e) {
      check(leg, "the leg ran to its checks", false, redactSecrets(e instanceof Error ? e.message : String(e)));
    }
    say(`  (${Math.round((Date.now() - t) / 1000)}s)`);
  }
  const after = await prodFingerprint();
  check("*", "prod untouched", after === before, after);
  say(`\n${LABEL}: ${passes} PASS · ${fails} FAIL`);
  appendFileSync(path.join(ART, `legs-${LABEL}-857.summary.txt`), `${new Date().toISOString()} legs ${legs.join(",")} · ${passes} PASS · ${fails} FAIL\n`);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.error(redactSecrets(e instanceof Error ? e.stack ?? e.message : String(e))); process.exit(2); });
