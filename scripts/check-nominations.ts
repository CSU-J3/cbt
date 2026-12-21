// HO 852 — the nominations map (lib/nominations-sync.ts computeNominationDisposition)
// and its residual test (isDispositionResidual), on the latest action texts HO 852's
// STEP 0 read from the store and on texts built for it. No network, no store and no
// secret, so it rides CI's secretless path with the other static checks.
//
// The cases:
//   - the 23 texts STEP 0 read by id (claim 8), each with its disposition on the new
//     map and its residual under the new test, read 2026-12-21T18:34:48.695Z to
//     18:34:50.602Z (Dec 21, 11:34 AM MST). Five of the handoff's example ids read
//     other texts by then, the four floor groups' and the `Calendar No. #` group's:
//     the Senate voted on those rows on Dec 19 and 20, and the Dec 21 run stored
//     the votes;
//   - so HO 851's own phrasings of the four floor groups, read 2026-12-20T23:11:59Z
//     (its census, digits written `#`, which the map doesn't read);
//   - two more read by id as claim 8 read the others (the chat's ruling of Dec 21,
//     4): 119-pn1367-09's withdrawn cloture motion, which takes the built cloture
//     withdrawal's place, and 119-pn1425-00's disapproval, a residual on both maps
//     and the case a `rejected` disposition turns (119-pn1022-24's text above is
//     the other disapproval), read 2026-12-21T19:52:17.414Z (Dec 21, 12:52 PM MST);
//   - four texts built for it: a bare "Received in the Senate.", a discharge by
//     unanimous consent (a residual on both maps), a cloture vote, and a null text;
//     and the review's fifth, a referral the map leaves `received`, which the
//     residual test's referral clause passes by;
//   - HO 851's 23 groups with their counts (Dec 20): the new test on the old map
//     counts 191 residual and on the new map none, and the new map moves 193 rows.
//
// THE CONTROL: each case also runs against the map and test they replace, 6b0e440's,
// copied below verbatim. A moved case passes only if it holds here AND fails there;
// every other case must hold on both.
//
//   npm run check:nominations
import { computeNominationDisposition, isDispositionResidual, type NominationDisposition } from "../lib/nominations-sync";

// ── 6b0e440's map and test (lib/nominations-sync.ts:72-91 and :96-99) ─────────
function baseDisposition(text: string | null): NominationDisposition {
  if (!text) return "received";
  const t = text.toLowerCase();
  if (/\bconfirmed\b/.test(t)) return "confirmed";
  if (/reconsider/.test(t) && /(tabled|laid on the table)/.test(t)) return "confirmed";
  if (/returned to the president/.test(t)) return "returned";
  if (/\bwithdrawn\b/.test(t)) return "withdrawn";
  if (/executive calendar/.test(t)) return "calendar";
  if (/ordered.*reported|reported by/.test(t)) return "reported";
  if (/hearings held/.test(t)) return "hearings";
  if (/referred to the committee/.test(t)) return "referred";
  return "received";
}
const BASE_LEAD_RE = /received|referred/;
function baseResidual(disp: NominationDisposition, text: string | null): boolean {
  return disp === "received" && !!text && !BASE_LEAD_RE.test(text.toLowerCase());
}

type Case = { source: string; text: string | null; want: NominationDisposition; residual: boolean; moved: boolean };
const READ = "STEP 0, 2026-12-21T18:34:48.695Z";
const CASES: Case[] = [
  // The 23 texts STEP 0 read (claim 8), verbatim.
  { source: `119-pn1098-04 (${READ})`, text: "Received message of withdrawal of nomination from the President.", want: "withdrawn", residual: false, moved: true },
  { source: `119-pn1022-24 (${READ})`, text: "Nomination disapproved by the Senate by Yea-Nay Vote. 44 - 54. Record Vote Number: 337.", want: "received", residual: true, moved: false },
  { source: `119-pn1505-03 (${READ})`, text: "Confirmed by the Senate by Yea-Nay Vote. 51 - 45. Record Vote Number: 329.", want: "confirmed", residual: false, moved: false },
  { source: `119-pn1429-08 (${READ})`, text: "Confirmed by the Senate by Yea-Nay Vote. 51 - 47. Record Vote Number: 330.", want: "confirmed", residual: false, moved: false },
  { source: `119-pn1-00 (${READ})`, text: "Confirmed by the Senate by Voice Vote.", want: "confirmed", residual: false, moved: false },
  { source: `119-pn1011-00 (${READ})`, text: "Confirmed by the Senate by Yea-Nay Vote. 51 - 47. Record Vote Number: 225.", want: "confirmed", residual: false, moved: false },
  { source: `119-pn1015-00 (${READ})`, text: "Placed on Senate Executive Calendar. Calendar No. DESK.", want: "calendar", residual: false, moved: false },
  { source: `119-pn115-00 (${READ})`, text: "Returned to the President under the provisions of Senate Rule XXXI, paragraph 6 of the Standing Rules of the Senate.", want: "returned", residual: false, moved: false },
  { source: `119-pn1003-00 (${READ})`, text: "Received in the Senate and referred to the Committee on Armed Services.", want: "referred", residual: false, moved: false },
  { source: `119-pn1022-01 (${READ})`, text: "Confirmed by the Senate by Yea-Nay Vote. 50 - 47. Record Vote Number: 331.", want: "confirmed", residual: false, moved: false },
  { source: `119-pn1003-03 (${READ})`, text: "Confirmed by the Senate by Voice Vote.", want: "confirmed", residual: false, moved: false },
  { source: `119-pn1098-02 (${READ})`, text: "Placed on Senate Executive Calendar. Calendar No. 1110. Subject to nominee's commitment to respond to requests to appear and testify before any duly constituted committee of the Senate.", want: "calendar", residual: false, moved: false },
  { source: `119-pn1022-18 (${READ})`, text: "Committee on Foreign Relations. Hearings held.", want: "hearings", residual: false, moved: false },
  { source: `119-pn127-02 (${READ})`, text: "Received in the Senate and referred to the Committee on Commerce, Science, and Transportation.", want: "referred", residual: false, moved: false },
  { source: `119-pn730-34 (${READ})`, text: "Referred to the Committee on Foreign Relations as requested by Senator Murphy.", want: "referred", residual: false, moved: false },
  { source: `119-pn769-02 (${READ})`, text: "Placed on Senate Executive Calendar. Calendar No. DESK. Subject to nominee's commitment to respond to requests to appear and testify before any duly constituted committee of the Senate.", want: "calendar", residual: false, moved: false },
  { source: `119-pn1273-17 (${READ})`, text: "Committee on Health, Education, Labor, and Pensions. Hearings held.", want: "hearings", residual: false, moved: false },
  { source: `119-pn1022-29 (${READ})`, text: "Committee on Finance. Ordered to be reported favorably.", want: "reported", residual: false, moved: false },
  { source: `119-pn11-22 (${READ})`, text: "Motion by Senator Thune to reconsider tabled in Senate by Yea-Nay Vote. 52 - 47. Record Vote Number: 38.", want: "confirmed", residual: false, moved: false },
  { source: `119-pn1479-03 (${READ})`, text: "Placed on Senate Executive Calendar pursuant to S.Res. 116, 112th Congress. Calendar No. 1109.", want: "calendar", residual: false, moved: false },
  {
    source: `119-pn1516-03 (${READ})`,
    text: "Received in the Senate and referred sequentially to the Committee on Banking, Housing, and Urban Affairs; when reported by the Committee on Banking, Housing, and Urban Affairs, pursuant to an order of January 7, 2009, to be sequentially referred to the Committee on Homeland Security and Governmental Affairs for 20 calendar days.",
    want: "referred",
    residual: false,
    moved: true,
  },
  {
    source: `119-pn1516-04 (${READ})`,
    text: "Received in the Senate and referred sequentially to the Committee on Finance; when reported by the Committee on Finance, pursuant to an order of January 7, 2009, to be sequentially referred to the Committee on Homeland Security and Governmental Affairs for 20 calendar days.",
    want: "referred",
    residual: false,
    moved: true,
  },
  { source: `119-pn852-08 (${READ})`, text: "Received in the Senate and referred to the Committee on Health, Education, Labor, and Pensions.", want: "referred", residual: false, moved: false },
  // HO 851's phrasings of the four floor groups (census, 2026-12-20T23:11:59Z).
  { source: "HO 851's census, 103 rows (e.g. 119-pn1022-01)", text: "Considered by Senate.", want: "calendar", residual: false, moved: true },
  { source: "HO 851's census, 9 rows (e.g. 119-pn1022-24)", text: "Cloture motion presented in Senate.", want: "calendar", residual: false, moved: true },
  { source: "HO 851's census, 1 row (119-pn1505-03), its digits #", text: "By unanimous consent agreement, vote #/#/#.", want: "calendar", residual: false, moved: true },
  { source: "HO 851's census, 1 row (119-pn1429-08)", text: "By unanimous consent agreement, vote to be determined.", want: "calendar", residual: false, moved: true },
  // The ruling's two, read by id (ids-852.json): the withdrawn cloture motion, one of three rows the old map stored
  // `withdrawn`, and the second disapproval.
  { source: "119-pn1367-09 (by id, 2026-12-21T19:52:17.414Z)", text: "Cloture motion withdrawn by unanimous consent in Senate.", want: "calendar", residual: false, moved: true },
  { source: "119-pn1425-00 (by id, 2026-12-21T19:52:17.414Z)", text: "Nomination disapproved by the Senate by Yea-Nay Vote. 47 - 51. Record Vote Number: 334.", want: "received", residual: true, moved: false },
  // Built for the check.
  { source: "built", text: "Received in the Senate.", want: "received", residual: false, moved: false },
  { source: "built", text: "Committee on Foreign Relations discharged by Unanimous Consent.", want: "received", residual: true, moved: false },
  // The review's: a referral the map's `referred to the committee` doesn't read, which the new test's referral
  // clause passes by (and the old test's `referred`). A test without the clause counts it.
  { source: "built", text: "Referred sequentially to the Committee on Finance.", want: "received", residual: false, moved: false },
  { source: "built", text: "Cloture on the nomination invoked in Senate by Yea-Nay Vote. 61 - 36. Record Vote Number: 300.", want: "calendar", residual: false, moved: true },
  { source: "built", text: null, want: "received", residual: false, moved: false },
];

// HO 851's 23 groups of the 119th, as its census phrased and counted them on Dec 20 (2,485 rows), with the
// disposition each was stored under.
const HO851_GROUPS: [string, number, NominationDisposition][] = [
  ["Received message of withdrawal of nomination from the President.", 77, "received"],
  ["Cloture motion presented in Senate.", 9, "received"],
  ["By unanimous consent agreement, vote #/#/#.", 1, "received"],
  ["By unanimous consent agreement, vote to be determined.", 1, "received"],
  ["Confirmed by the Senate by Voice Vote.", 1236, "confirmed"],
  ["Confirmed by the Senate by Yea-Nay Vote. # - #. Record Vote Number: #.", 610, "confirmed"],
  ["Placed on Senate Executive Calendar. Calendar No. DESK.", 128, "calendar"],
  ["Returned to the President under the provisions of Senate Rule XXXI, paragraph # of the Standing Rules of the Senate.", 113, "returned"],
  ["Received in the Senate and referred to the Committee on ….", 104, "referred"],
  ["Considered by Senate.", 103, "received"],
  ["Placed on Senate Executive Calendar. Calendar No. #.", 47, "calendar"],
  ["Placed on Senate Executive Calendar. Calendar No. #. Subject to nominee's commitment to respond to requests to appear and testify before any duly constituted committee of the Senate.", 28, "calendar"],
  ["Committee on …. Hearings held.", 7, "hearings"],
  ["Received in the Senate and referred to the Committee on …, Science, and Transportation.", 7, "referred"],
  ["Referred to the Committee on ….", 4, "referred"],
  ["Placed on Senate Executive Calendar. Calendar No. DESK. Subject to nominee's commitment to respond to requests to appear and testify before any duly constituted committee of the Senate.", 3, "calendar"],
  ["Committee on …, Education, Labor, and Pensions. Hearings held.", 1, "hearings"],
  ["Committee on …. Ordered to be reported favorably.", 1, "reported"],
  ["Motion by Senator Thune to reconsider tabled in Senate by Yea-Nay Vote. # - #. Record Vote Number: #.", 1, "confirmed"],
  ["Placed on Senate Executive Calendar pursuant to S.Res. #, #th Congress. Calendar No. #.", 1, "calendar"],
  ["Received in the Senate and referred sequentially to the Committee on …, Housing, and Urban Affairs; when reported by the Committee on …, Housing, and Urban Affairs, pursuant to an order of January #, #, to be sequentially referred to the Committee on ….", 1, "reported"],
  ["Received in the Senate and referred sequentially to the Committee on …, pursuant to an order of January #, #, to be sequentially referred to the Committee on ….", 1, "reported"],
  ["Received in the Senate and referred to the Committee on …, Education, Labor, and Pensions.", 1, "referred"],
];

type Result = { name: string; pass: boolean; line: string };
const results: Result[] = [];
const show = (t: string | null) => (t == null ? "null" : JSON.stringify(t.length > 72 ? `${t.slice(0, 72)}…` : t));

for (const c of CASES) {
  const got = computeNominationDisposition(c.text);
  const res = isDispositionResidual(got, c.text);
  const bGot = baseDisposition(c.text);
  const bRes = baseResidual(bGot, c.text);
  const here = got === c.want && res === c.residual;
  const base = bGot === c.want && bRes === c.residual;
  const pass = here && (c.moved ? !base : base);
  results.push({
    name: `${c.source}: ${show(c.text)}`,
    pass,
    line: `here ${got}${res ? " residual" : ""} (want ${c.want}${c.residual ? " residual" : ""}); the base ${bGot}${bRes ? " residual" : ""}, ${c.moved ? "must fail there" : "must hold there"}`,
  });
}

// The withdrawal on the old map: the old test passes it by, the new one counts it.
{
  const t = "Received message of withdrawal of nomination from the President.";
  const old = baseDisposition(t);
  const pass = old === "received" && !baseResidual(old, t) && isDispositionResidual(old, t);
  results.push({ name: "the withdrawal read on the old map: the old test passes it by and the new one counts it", pass, line: `old map ${old}; old test ${baseResidual(old, t)}; new test ${isDispositionResidual(old, t)}` });
}

// HO 851's 23 groups: the new test counts 191 on the old map and none on the new; the new map moves 193 rows.
{
  const rows = HO851_GROUPS.reduce((a, [, n]) => a + n, 0);
  const oldResidual = HO851_GROUPS.filter(([p]) => isDispositionResidual(baseDisposition(p), p)).reduce((a, [, n]) => a + n, 0);
  const oldTestResidual = HO851_GROUPS.filter(([p]) => baseResidual(baseDisposition(p), p)).reduce((a, [, n]) => a + n, 0);
  const newResidual = HO851_GROUPS.filter(([p]) => isDispositionResidual(computeNominationDisposition(p), p)).reduce((a, [, n]) => a + n, 0);
  const toReceived = HO851_GROUPS.filter(([p]) => computeNominationDisposition(p) === "received").length;
  const moved = HO851_GROUPS.filter(([p, , stored]) => computeNominationDisposition(p) !== stored).reduce((a, [, n]) => a + n, 0);
  results.push({
    name: `HO 851's 23 groups (${rows} rows): the new test counts 191 on the old map and 0 on the new, and the new map moves 193`,
    pass: HO851_GROUPS.length === 23 && rows === 2485 && oldResidual === 191 && oldTestResidual === 114 && newResidual === 0 && toReceived === 0 && moved === 193,
    line: `${HO851_GROUPS.length} groups, ${rows} rows; the new test on the old map ${oldResidual}, the old test ${oldTestResidual}; the new map's residual ${newResidual}, groups reading received ${toReceived}, rows moved ${moved}`,
  });
}

let red = 0;
for (const r of results) {
  if (!r.pass) red++;
  console.log(`${r.pass ? "ok " : "RED"} ${r.name}`);
  console.log(`      ${r.line}`);
}
const moved = CASES.filter((c) => c.moved).length;
console.log(`check:nominations: ${results.length - red} of ${results.length} cases hold here, the ${moved} moved ones failing on the base and the other ${CASES.length - moved} holding there${red ? ` — ${red} RED` : ""}`);
if (red) process.exitCode = 1;
