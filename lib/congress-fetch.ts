// HO 845: a Congress.gov read that rides out a slow or failing answer.
//
// WHY. The amendments and nominations syncs each read Congress.gov under a 15 s
// abort, and a list page that threw failed the run. Amendments failed 4 of 32
// nights Nov 6 to Dec 7 and nominations 3 of 32, each `The operation was
// aborted due to timeout` 15.0 to 15.2 s in, on the first list page
// (docs/backlog.md, the Dec 7 OPEN LOOPS line). A failed night leaves the data a
// day stale and /api/health at 503, and after a switch the tail's last night is
// a listing no later night repeats.
//
// WHAT. One request per attempt, as each sync's fetchJson made it: `Accept:
// application/json` under `AbortSignal.timeout(cap)`, a 429 re-requested up to
// three times inside the attempt after 2, 4 and 6 s, then fetchError. A timeout
// (TimeoutError or AbortError), a network failure (TypeError) or a 5xx earns the
// next attempt; any other non-2xx throws fetchError at once, its URL redacted.
// The first attempt keeps today's 15 s. Under a deadline a retry starts only
// with CONGRESS_MIN_ATTEMPT_MS left after its backoff, capped at the time left,
// so nominations' 45 s budget fits two attempts (15 s, then about 28 s) and
// amendments' 240 s all three. No deadline (the CLI's backfill) gives every
// attempt its planned cap.
//
// NO URL IN A LINE OR A MESSAGE. The URL carries `api_key`. The retry and answer
// lines and the final error name the caller's label and each attempt's outcome
// (the error's name and its cause's code, or the HTTP status), never the URL or
// an error's message: a TypeError from fetch can quote the URL it was given.
import { fetchError } from "./redact";

// Each attempt's cap: the first keeps the syncs' 15 s.
export const CONGRESS_CAPS_MS: readonly number[] = [15_000, 30_000, 30_000];
// The waits before attempts 2 and 3.
export const CONGRESS_BACKOFF_MS: readonly number[] = [2_000, 5_000];
// The least time a retry needs, after its backoff, before the deadline.
export const CONGRESS_MIN_ATTEMPT_MS = 5_000;
// The 429 waits inside one attempt, each sync's fetchJson's `2000 * (attempt + 1)`.
const THROTTLE_MS: readonly number[] = [2_000, 4_000, 6_000];

export interface CongressFetchOptions {
  // Names the sync, the congress and the offset or the item; never the URL.
  label: string;
  // The sync's deadline (epoch ms). Without one every attempt gets its planned cap.
  deadlineMs?: number;
  // For the check and Leg C; the defaults are the constants above and the global fetch.
  capsMs?: readonly number[];
  backoffMs?: readonly number[];
  minAttemptMs?: number;
  throttleMs?: readonly number[];
  fetchImpl?: typeof fetch;
}

type Plan = Pick<CongressFetchOptions, "deadlineMs" | "capsMs" | "backoffMs" | "minAttemptMs">;

// The cap for attempt `index` (0 the first) when the attempt before it ended at `nowMs`, or null when it doesn't
// start: past the last planned cap, or with less than the minimum left before the deadline once its backoff is
// spent. The first attempt keeps its cap either way.
export function congressAttemptCap(index: number, nowMs: number, plan: Plan = {}): number | null {
  const planned = (plan.capsMs ?? CONGRESS_CAPS_MS)[index];
  if (planned === undefined) return null;
  if (index === 0 || plan.deadlineMs === undefined) return planned;
  const backoff = (plan.backoffMs ?? CONGRESS_BACKOFF_MS)[index - 1] ?? 0;
  const left = plan.deadlineMs - (nowMs + backoff);
  if (left < (plan.minAttemptMs ?? CONGRESS_MIN_ATTEMPT_MS)) return null;
  return Math.min(planned, left);
}

// How many attempts a throw from fetchCongressJson made, 1 for any other error.
export function congressAttempts(e: unknown): number {
  const n = (e as { congressAttempts?: unknown } | null)?.congressAttempts;
  return typeof n === "number" ? n : 1;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const whole = (ms: number) => (ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1));
const RETRY_NAMES = new Set(["TimeoutError", "AbortError", "TypeError"]);

// A thrown error's outcome: its name and its cause's code (undici's `fetch failed` carries ECONNRESET and the like),
// never its message.
function thrownOutcome(e: unknown, ms: number): string {
  const name = (e as Error).name;
  const code = (e as { cause?: { code?: unknown } }).cause?.code;
  const tag = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
  return `${name}${tag} after ${secs(ms)}`;
}

type Attempt<T> = { ok: true; data: T } | { ok: false; outcome: string };

async function attemptOnce<T>(
  url: string,
  label: string,
  capMs: number,
  throttleMs: readonly number[],
  fetchImpl: typeof fetch,
): Promise<Attempt<T>> {
  const started = Date.now();
  for (let throttled = 0; ; throttled++) {
    try {
      const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(capMs) });
      const wait = throttleMs[throttled];
      if (res.status === 429 && wait !== undefined) {
        await res.body?.cancel().catch(() => {});
        console.warn(`[${label}] 429 throttled — sleeping ${wait}ms`);
        await sleep(wait);
        continue;
      }
      if (res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, outcome: `HTTP ${res.status} after ${secs(Date.now() - started)}` };
      }
      if (!res.ok) {
        const body = await res.text();
        throw fetchError(url, res.status, body);
      }
      return { ok: true, data: (await res.json()) as T };
    } catch (e) {
      if (RETRY_NAMES.has((e as Error)?.name)) return { ok: false, outcome: thrownOutcome(e, Date.now() - started) };
      throw e;
    }
  }
}

export async function fetchCongressJson<T>(url: string, opts: CongressFetchOptions): Promise<{ data: T; attempts: number }> {
  const { label, deadlineMs } = opts;
  const capsMs = opts.capsMs ?? CONGRESS_CAPS_MS;
  const backoffMs = opts.backoffMs ?? CONGRESS_BACKOFF_MS;
  const plan: Plan = { deadlineMs, capsMs, backoffMs, minAttemptMs: opts.minAttemptMs };
  const throttleMs = opts.throttleMs ?? THROTTLE_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const outcomes: string[] = [];
  let capMs = congressAttemptCap(0, Date.now(), plan) ?? 0;
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    let r: Attempt<T>;
    try {
      r = await attemptOnce<T>(url, label, capMs, throttleMs, fetchImpl);
    } catch (e) {
      // A 4xx, a 429 past its waits or a body that isn't JSON: thrown as it was, carrying the attempt count.
      if (e && typeof e === "object") Object.assign(e, { congressAttempts: attempt });
      throw e;
    }
    if (r.ok) {
      if (attempt > 1) console.log(`[${label}] answered on attempt ${attempt} (${secs(Date.now() - started)})`);
      return { data: r.data, attempts: attempt };
    }
    outcomes.push(r.outcome);
    const next = congressAttemptCap(attempt, Date.now(), plan);
    if (next === null) {
      const n = `${attempt} attempt${attempt === 1 ? "" : "s"}`;
      throw Object.assign(new Error(`${label}: failed after ${n} (${outcomes.join("; ")})`), { congressAttempts: attempt });
    }
    const wait = backoffMs[attempt - 1] ?? 0;
    console.warn(
      `[${label}] attempt ${attempt} of ${capsMs.length} failed (${r.outcome}); ` +
        `attempt ${attempt + 1} in ${whole(wait)} s with a ${whole(next)} s cap`,
    );
    await sleep(wait);
    // The backoff's own drift comes off the cap too, so the attempt ends by the deadline.
    capMs = deadlineMs === undefined ? next : Math.max(1, Math.min(next, deadlineMs - Date.now()));
  }
}
