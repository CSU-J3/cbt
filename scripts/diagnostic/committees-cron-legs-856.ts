// HO 856 legs: the committees cron with six bills in flight and timeouts that charge
// nothing, and the committee-meetings route's two-runs-short warning, run end to end
// against a `file:` copy through the REAL route wrappers. HO 756's
// committees-cron-legs-756.ts, its legs replaced and its prod read moved onto HO 834's
// guard. The routes run on a LOCAL PRODUCTION BUILD (`next build`, then `next start`) whose
// database is a file copy and whose api.congress.gov answers come from
// committees-cron-shim-856.cjs (synthetic bills, delayed or hung on command, and synthetic
// meetings lists, every delay honouring the abort).
//
//   npm run build && npx tsx scripts/diagnostic/committees-cron-legs-856.ts --template --label tip
//   set -a; . ./.env; set +a
//   HOME_PROBE_LOG=<log> node --require "$PWD/scripts/diagnostic/home-requests-834-preload.cjs" --import tsx \
//     scripts/diagnostic/committees-cron-legs-856.ts --legs b1,b2,b3,c --label tip
//
//   b1 capacity    every bill answers in 5s: one tick ends inside the 290s soft timeout as
//                  success and walks at least 200 bills (one at a time, about 48)
//   b2 hanging     three bills of 30 hang: they stay owed at 0 failures, the payload reads
//                  timedOut 3, and the warning reads `bill committee fetch errors: 3 (3 timed out)`
//   b3 outage      HO 756's leg 5: every Congress.gov request 403, or every bill 503. No owed
//                  bill is charged, and the tick records error
//   c  short list  the committee-meetings route, the House list one event short of its
//                  count: no warning on the first run, `meetings list short on two runs
//                  running: house (30 of 31)` on the second, and none on a whole third
//
// SAFETY. Prod is only READ, through lib/db under HO 834's guard (the script refuses to run
// without the guard's preload line for its own process), for a fingerprint before and after.
// Every write goes to a file built as `file:${abs}` from a path that must end in
// -856-legs.db; migrate and the server are spawned with that URL and TURSO_AUTH_TOKEN=""
// (a deleted key would be refilled from .env). Before any tick, /api/health on the spawned
// server must return the copy's own sentinel row. Every printed line passes redactSecrets.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createClient, type Client, type InValue } from "@libsql/client";
import { redactSecrets } from "@/lib/redact";

const ROUTE = "/api/cron/committees";
const MEETINGS = "/api/cron/committee-meetings";
const PORT = 3856;
const DIR = path.resolve("scripts/diagnostic/scratch"); // gitignored
const ART = path.resolve("docs/handoffs/856-artifacts");
const SHIM = path.resolve("scripts/diagnostic/committees-cron-shim-856.cjs").replace(/\\/g, "/");
const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");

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
  const a = (await db.execute({ sql: "SELECT MAX(id) AS id FROM cron_runs WHERE route IN (?, ?)", args: [ROUTE, MEETINGS] })).rows[0]?.id;
  const b = (await db.execute("SELECT COUNT(*) AS n, MAX(updated_at) AS mx FROM committee_bills")).rows[0]!;
  const c = (await db.execute("SELECT MAX(committees_walked_at) AS w, SUM(committee_walk_failures) AS f FROM bills")).rows[0]!;
  return JSON.stringify({ cronRun: a, committeeBills: [b.n, b.mx], lastWalk: c.w, failures: c.f });
}

function treeState(): string {
  const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const files = ["app/api/cron/committees/route.ts", "app/api/cron/committee-meetings/route.ts", "lib/committees-sync.ts", "lib/meetings-sync.ts"];
  const head = (f: string) => { try { return execFileSync("git", ["rev-parse", `HEAD:${f}`], { encoding: "utf8" }).trim(); } catch { return ""; } };
  const blob = (f: string) => execFileSync("git", ["hash-object", f], { encoding: "utf8" }).trim();
  const differ = files.filter((f) => blob(f) !== head(f));
  const build = existsSync(".next/BUILD_ID") ? readFileSync(".next/BUILD_ID", "utf8").trim() : "none";
  return `tree ${sha} · ${differ.length ? `${differ.length} of ${files.length} differ from HEAD (${differ.map((f) => path.basename(f)).join(", ")})` : `all ${files.length} at HEAD`} · build ${build} · driver ${blob("scripts/diagnostic/committees-cron-legs-856.ts").slice(0, 10)} shim ${blob("scripts/diagnostic/committees-cron-shim-856.cjs").slice(0, 10)}`;
}

// ── templates, copies, seeding ──────────────────────────────────────────────
const templatePath = (label: string) => path.join(DIR, `template-${label}-856-legs.db`);
function copyUrl(abs: string) {
  if (!abs.endsWith("-856-legs.db")) throw new Error(`refused: a copy must be a *-856-legs.db file (got ${abs})`);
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
  if (out.status !== 0) throw new Error(`migrate against the template failed: ${redactSecrets((out.stderr || out.stdout).slice(-600))}`);
  say(`template ${label}: ${abs} (the real scripts/migrate.ts against file:) · ${treeState()}`);
}
async function withDb<T>(url: string, fn: (db: Client) => Promise<T>): Promise<T> {
  if (!url.startsWith("file:")) throw new Error("refused: writes go to file: only");
  const db = createClient({ url });
  try { return await fn(db); } finally { db.close(); await sleep(300); }
}
// n synthetic owed bills (number 90001..), each committees.count 1 and changed_at set, and
// this copy's own sentinel row for /api/health (HO 757's trap 2).
async function newCopy(leg: string, n: number, meetings: { house: number; senate: number } | null = null): Promise<{ abs: string; url: string; ids: string[]; sentinel: string }> {
  const abs = path.join(DIR, `leg${leg}-${LABEL}-${Date.now()}-856-legs.db`);
  copyFileSync(templatePath(LABEL), abs);
  const url = copyUrl(abs);
  const sentinel = `2026-12-23T19:00:00.${String(Date.now() % 1000).padStart(3, "0")}Z`;
  const ids = Array.from({ length: n }, (_, i) => `119-hr-${90001 + i}`);
  await withDb(url, async (db) => {
    const stmts: { sql: string; args: InValue[] }[] = ids.map((id, i) => ({
      sql: `INSERT INTO bills (id, congress, bill_type, bill_number, title, update_date, raw_json, changed_at) VALUES (?, 119, 'hr', ?, ?, ?, ?, ?)`,
      args: [id, 90001 + i, `HO 856 synthetic ${id}`, "2026-12-01T00:00:00Z", JSON.stringify({ committees: { count: 1 }, title: `HO 856 synthetic ${id}` }), `2026-12-01T00:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`],
    }));
    stmts.push({ sql: `INSERT INTO cron_runs (route, started_at, ended_at, elapsed_ms, status, payload) VALUES (?, ?, ?, 856, 'success', '{"sentinel":"HO 856 legs, file copy only"}')`, args: [ROUTE, sentinel, sentinel] });
    // The meetings events the shim lists, stored current, so a run fetches no detail.
    if (meetings) {
      for (const [chamber, count, base] of [["house", meetings.house, 9100000], ["senate", meetings.senate, 9200000]] as const) {
        for (let i = 1; i <= count; i++) {
          stmts.push({ sql: `INSERT INTO committee_meetings (event_id, congress, chamber, title, update_date) VALUES (?, 119, ?, ?, '2026-12-01T00:00:00Z')`, args: [String(base + i), chamber, `HO 856 synthetic ${base + i}`] });
        }
      }
    }
    for (let i = 0; i < stmts.length; i += 400) await db.batch(stmts.slice(i, i + 400), "write");
  });
  say(`  copy ${path.basename(abs)} · file: · ${n} synthetic owed bills${meetings ? ` · ${meetings.house} House and ${meetings.senate} Senate meetings stored` : ""} · sentinel ${sentinel}`);
  return { abs, url, ids, sentinel };
}

// ── the shim's control and log, the server ──────────────────────────────────
type Shim = { control: string; log: string; set: (c: Record<string, unknown>) => void; mark: () => number; since: (m: number) => string[] };
function shimFor(leg: string): Shim {
  const control = path.join(DIR, `shim856-${leg}-${LABEL}-${Date.now()}.json`);
  const log = path.join(DIR, `shim856-${leg}-${LABEL}-${Date.now()}.log`);
  writeFileSync(control, "{}");
  writeFileSync(log, "");
  return { control, log, set: (c) => writeFileSync(control, JSON.stringify(c)), mark: () => readFileSync(log, "utf8").length, since: (m) => readFileSync(log, "utf8").slice(m).split(/\r?\n/).filter(Boolean) };
}
function listeningPids(): number[] {
  const out = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue).OwningProcess`], { encoding: "utf8" });
  return [...new Set(out.split(/\s+/).filter(Boolean).map(Number))];
}
type Tick = { http: number; ms: number; lines: string[] };
type Server = { tick: (route: string, label: string) => Promise<Tick>; kill: () => Promise<void> };
async function startServer(cp: { url: string; sentinel: string }, shim: Shim, leg: string): Promise<Server> {
  if (listeningPids().length) throw new Error(`port ${PORT} is already bound; refusing to share it`);
  rmSync(".next/cache/fetch-cache", { recursive: true, force: true }); // HO 757's trap 1
  const secret = randomBytes(24).toString("hex"); // local only, never printed
  const env = { ...childEnv(cp.url), NODE_OPTIONS: `--require ${SHIM}`, SHIM_856_CONTROL: shim.control, SHIM_856_LOG: shim.log, CRON_SECRET: secret };
  const logFile = path.join(DIR, `server856-${leg}-${LABEL}-${Date.now()}.log`);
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
    tick: async (route, label) => {
      const m = shim.mark();
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${PORT}${route}`, { method: "POST", headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(400_000) });
      await res.text();
      const ms = Date.now() - t0;
      const lines = shim.since(m);
      say(`    ${label}: HTTP ${res.status} in ${ms} ms · shim ${lines.filter((l) => l.includes(" committees ")).length} bill answer(s), ${lines.filter((l) => l.includes("meetings list")).length} meetings list page(s)`);
      return { http: res.status, ms, lines };
    },
  };
}
type Run = { id: number; status: string; elapsed: number; error: string | null; p: Record<string, any> | null };
async function lastRun(url: string, route: string): Promise<Run> {
  return withDb(url, async (db) => {
    const r = (await db.execute({ sql: `SELECT id, status, elapsed_ms, payload, error_message FROM cron_runs WHERE route = ? ORDER BY id DESC LIMIT 1`, args: [route] })).rows[0]!;
    let p: Run["p"] = null;
    try { p = (JSON.parse(String(r.payload)) as { payload?: Run["p"] }).payload ?? null; } catch { /* none */ }
    return { id: Number(r.id), status: String(r.status), elapsed: Number(r.elapsed_ms), error: r.error_message == null ? null : String(r.error_message), p };
  });
}
async function billState(url: string, ids: string[]) {
  return withDb(url, async (db) => {
    const rs = await db.execute({ sql: `SELECT id, committees_walked_at, committee_walk_failures FROM bills WHERE id IN (${ids.map(() => "?").join(",")})`, args: ids });
    return new Map(rs.rows.map((r) => [String(r.id), { walked: r.committees_walked_at == null ? null : String(r.committees_walked_at), failures: Number(r.committee_walk_failures ?? 0) }]));
  });
}

// ── the legs ────────────────────────────────────────────────────────────────
async function legB1() {
  const cp = await newCopy("b1", 400);
  const shim = shimFor("b1");
  const srv = await startServer(cp, shim, "b1");
  try {
    shim.set({ delayMs: 5_000 });
    const t = await srv.tick(ROUTE, "one tick, every bill 5s");
    const run = await lastRun(cp.url, ROUTE);
    const b = run.p?.bills ?? {};
    check("b1", "the tick ends inside the 290s soft timeout as success", run.status === "success" && run.elapsed < 290_000, `status ${run.status} · elapsed ${run.elapsed} ms · HTTP ${t.http} in ${t.ms} ms`);
    check("b1", "it walks at least 200 bills", (b.billsWalked ?? 0) >= 200, `walked ${b.billsWalked} · processed ${b.billsProcessed} · remaining ${b.remaining} · deadlineHit ${b.deadlineHit} · timedOut ${b.timedOut} · bills step ${run.p?.timings?.bills} ms`);
  } finally { await srv.kill(); }
}
async function legB2() {
  const cp = await newCopy("b2", 30);
  const hung = [cp.ids[2]!, cp.ids[11]!, cp.ids[20]!];
  const shim = shimFor("b2");
  const srv = await startServer(cp, shim, "b2");
  try {
    shim.set({ delayMs: 200, hangIds: hung });
    const t = await srv.tick(ROUTE, `one tick, three bills hanging (${hung.join(", ")})`);
    const run = await lastRun(cp.url, ROUTE);
    const st = await billState(cp.url, cp.ids);
    const b = run.p?.bills ?? {};
    const aborted = t.lines.filter((l) => / -> aborted after /.test(l)).map((l) => l.split("committees ")[1]);
    check("b2", "the three hung fetches are cut on their own clock", aborted.length === 3, aborted.join(" | ") || "none");
    check("b2", "they stay owed at 0 failures, and the other 27 are walked", hung.every((id) => st.get(id)?.walked == null && st.get(id)?.failures === 0) && cp.ids.filter((id) => !hung.includes(id)).every((id) => st.get(id)?.walked != null), hung.map((id) => `${id} walked ${st.get(id)?.walked ?? "no"} failures ${st.get(id)?.failures}`).join(" · "));
    check("b2", "the row reads success with timedOut 3 and the warning names the timeouts", run.status === "success" && b.timedOut === 3 && b.fetchErrors === 3 && /bill committee fetch errors: 3 \(3 timed out\)/.test(run.error ?? ""), `status ${run.status} · elapsed ${run.elapsed} ms · fetchErrors ${b.fetchErrors} · timedOut ${b.timedOut} · error_message ${run.error ?? "none"}`);
  } finally { await srv.kill(); }
}
// HO 756's leg 5: an outage must not charge the owed bills, and the tick records `error`.
async function legB3() {
  for (const [sub, ctl, label] of [
    ["a", { listStatus: 403, billStatus: 403 }, "every request 403"],
    ["b", { billStatus: 503 }, "the list answers, every bill 503"],
  ] as const) {
    const cp = await newCopy(`b3${sub}`, 12);
    const shim = shimFor(`b3${sub}`);
    const srv = await startServer(cp, shim, `b3${sub}`);
    try {
      shim.set(ctl);
      const t = await srv.tick(ROUTE, `one tick, ${label}`);
      const run = await lastRun(cp.url, ROUTE);
      const st = await billState(cp.url, cp.ids);
      const charged = [...st.values()].filter((b) => b.failures > 0).length;
      const asked = t.lines.filter((l) => l.includes(" committees ")).length;
      check("b3", `(${sub}) ${label}: no owed bill is charged`, charged === 0, `charged ${charged} of 12 · bill requests ${asked}`);
      check("b3", `(${sub}) ${label}: the tick records error`, run.status === "error", `status ${run.status} · elapsed ${run.elapsed} ms · error_message ${(run.error ?? "none").slice(0, 160)}`);
    } finally { await srv.kill(); }
  }
}
async function legC() {
  const cp = await newCopy("c", 0, { house: 30, senate: 10 });
  const shim = shimFor("c");
  const srv = await startServer(cp, shim, "c");
  const WARN = "meetings list short on two runs running";
  try {
    const runs: { label: string; short: number; want: string | null }[] = [
      { label: "the House list one event short, the first run", short: 1, want: null },
      { label: "the House list one event short again", short: 1, want: `${WARN}: house (30 of 31)` },
      { label: "the House list whole", short: 0, want: null },
    ];
    for (const r of runs) {
      shim.set({ meetings: { house: { n: 30, short: r.short }, senate: { n: 10, short: 0 } } });
      await srv.tick(MEETINGS, r.label);
      const run = await lastRun(cp.url, MEETINGS);
      const warned = (run.error ?? "").split("; ").find((w) => w.startsWith(WARN)) ?? null;
      check("c", `${r.label}: ${r.want ? `the warning \`${r.want}\`` : "no short-list warning"}`, run.status === "success" && warned === r.want, `#${run.id} status ${run.status} · listComplete ${JSON.stringify(run.p?.listComplete)} · listSize ${JSON.stringify(run.p?.listSize)} · listCount ${JSON.stringify(run.p?.listCount)} · listErrors ${JSON.stringify(run.p?.listErrors)} · error_message ${run.error ?? "none"}`);
    }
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
  say(`=== HO 856 legs · ${LABEL} · ${new Date().toISOString()} · ${treeState()} ===`);
  for (const leg of legs) {
    say(`\n── leg ${leg}`);
    const t = Date.now();
    try {
      if (leg === "b1") await legB1();
      else if (leg === "b2") await legB2();
      else if (leg === "b3") await legB3();
      else if (leg === "c") await legC();
      else throw new Error(`no leg ${leg}`);
    } catch (e) {
      check(leg, "the leg ran to its checks", false, redactSecrets(e instanceof Error ? e.message : String(e)));
    }
    say(`  (${Math.round((Date.now() - t) / 1000)}s)`);
  }
  const after = await prodFingerprint();
  check("*", "prod untouched", after === before, after);
  say(`\n${LABEL}: ${passes} PASS · ${fails} FAIL`);
  appendFileSync(path.join(ART, `legs-${LABEL}-856.summary.txt`), `${new Date().toISOString()} legs ${legs.join(",")} · ${passes} PASS · ${fails} FAIL\n`);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.error(redactSecrets(e instanceof Error ? e.stack ?? e.message : String(e))); process.exit(2); });
