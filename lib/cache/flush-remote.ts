// HO 843 — a CLI script's flush of one cache tag on the deployed app. A script
// runs outside the Next runtime, so it can't call expireTag; it POSTs the
// deployed /api/revalidate route instead, as sync-race-ratings.ts' flushTag
// and sync-fec.ts' member-fundraising flush did by hand until HO 844.
//
//   - REVALIDATE_URL and CRON_SECRET both set: one `POST ${REVALIDATE_URL}?tag=<tag>`
//     (the tag URL-encoded) with `Authorization: Bearer <secret>`, logged as
//     "Flush of `<tag>`: <status>", with " (not flushed)" after a non-2xx.
//   - the POST throws: a warning line naming the error's name and its cause's
//     code, and the call returns, so a flush never fails the run.
//   - either value unset: no request, and a line naming the flush to make by
//     hand.
//
// It never prints the secret, and it imports nothing from `next`, so
// scripts/check-rollover.ts (case 13) runs it on a stub env and a stub fetch.
// `sent` says whether the POST was made (one that threw counts as made);
// `status` is its HTTP status, null when none was made or it threw.
//
// Its callers are every script that flushes: `sync:members` after its writes
// (HO 843), and since HO 844 the seven that posted the route by hand.
// scripts/check-rollover.ts case 15 holds every script to it.
export type FlushRemoteOptions = {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
};

export type FlushRemoteResult = { sent: boolean; status: number | null };

export async function flushTagRemote(
  tag: string,
  { env = process.env, fetchImpl = fetch, log = console.log }: FlushRemoteOptions = {},
): Promise<FlushRemoteResult> {
  const url = env.REVALIDATE_URL;
  const secret = env.CRON_SECRET;
  if (!url || !secret) {
    log(
      `REVALIDATE_URL / CRON_SECRET not set; flush \`${tag}\` by hand: ` +
        `POST /api/revalidate?tag=${encodeURIComponent(tag)}`,
    );
    return { sent: false, status: null };
  }
  try {
    const res = await fetchImpl(`${url}?tag=${encodeURIComponent(tag)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
    });
    log(`Flush of \`${tag}\`: ${res.status}${res.ok ? "" : " (not flushed)"}`);
    return { sent: true, status: res.status };
  } catch (e) {
    // The error's name and its cause's code (ECONNREFUSED, ENOTFOUND, …), never
    // its message: a secret holding a CR, LF or NUL makes fetch reject with the
    // whole header value, "Bearer <secret>", in the message.
    const name = e instanceof Error ? e.name : typeof e;
    const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
    const why = typeof code === "string" ? `${name} (${code})` : name;
    log(`Warning: the flush of \`${tag}\` failed (non-fatal, not flushed): ${why}`);
    return { sent: true, status: null };
  }
}
