/**
 * Validator math claims vs the exact equilibrium set (BLUE-LOOP-MATH-22 sweep 15, S15a-d).
 *
 * The truth here is an oracle that shares no code with equilibriumSet / computeAllNE: equilibrium components have
 * endpoints in {0, 1, interior roots}, so zero-regret tests at breakpoints and midpoints find every component.
 *   npx tsx src/mathvalidator.test.ts
 */
import { readFileSync } from 'node:fs';
import { validateReport, validateProseClaims, validateProseDirections, validateProseDirectionsDetailed } from './utils/nashValidator';
import { computeAllNE, commitPayoffs, continuumComponents, pointInRect, hasEquilibriumContinuum } from './utils/gameEngine';
import { tieProseFull } from './utils/tieProse';
import { seededRandom } from './testing/prng';
import type { GamePayoffs } from './types';

let checks = 0;
const fails: Record<string, number> = {};
const firstFail: Record<string, string> = {};
const check = (name: string, ok: boolean, detail = ''): void => {
  checks++;
  if (ok) return;
  fails[name] = (fails[name] ?? 0) + 1;
  firstFail[name] ??= detail.slice(0, 400);
};
const L = { name: 'X', row1: 'Cooperate', row2: 'Defect', col1: 'Advance', col2: 'Retreat', description: '' };
const NM: Record<string, string> = { A1: 'Cooperate', A2: 'Defect', B1: 'Advance', B2: 'Retreat' };
const SC: Record<string, number[]> = {
  int9: Array.from({ length: 19 }, (_, i) => i - 9),
  near: [0, 0.001, -0.001, 0.002, 0.1, 1, 3, 99, 100, -100, 99.999, 50, -0.1],
  thou: [0, 0.001, -0.001, 0.002, -0.003, 0.005],
  wide: [100, -100, 50, 0, -37.5, 99.999, 0.001, 1],
};
type Oracle = { ne: [number, number][]; bx: number[]; by: number[] };
function oracle(g: GamePayoffs): Oracle {
  const root = (d1: number, d2: number) => (d1 === d2 ? NaN : -d2 / (d1 - d2));
  const brk = (r: number) => [0, 1, ...(r > 0 && r < 1 ? [r] : [])].sort((p, q) => p - q);
  const bx = brk(root(g.b11 - g.b12, g.b21 - g.b22)), by = brk(root(g.a11 - g.a21, g.a12 - g.a22));
  const pts = (b: number[]) => [...b, ...b.slice(1).map((v, i) => (v + b[i]) / 2)];
  const tol = 1e-12 * Math.max(1, ...Object.values(g).map(Math.abs));
  const ne: [number, number][] = [];
  for (const x of pts(bx)) for (const y of pts(by)) {
    const r1 = y * g.a11 + (1 - y) * g.a12, r2 = y * g.a21 + (1 - y) * g.a22, c1 = x * g.b11 + (1 - x) * g.b21, c2 = x * g.b12 + (1 - x) * g.b22;
    if (Math.max(r1, r2) - (x * r1 + (1 - x) * r2) <= tol && Math.max(c1, c2) - (y * c1 + (1 - y) * c2) <= tol) ne.push([x, y]);
  }
  return { ne, bx, by };
}
/** Probabilities option o of player P takes at the oracle's points, and whether v lies on one of its segments. */
function optionView(o: Oracle, P: 'A' | 'B', opt: 1 | 2) {
  const own = o.ne.map(([x, y]) => (P === 'A' ? x : y)), b = P === 'A' ? o.bx : o.by;
  const ps = own.map((v) => (opt === 1 ? v : 1 - v));
  const onSeg = (v: number) => { const u = opt === 1 ? v : 1 - v; return b.slice(1).some((hi, i) => b[i] < u && u < hi && own.some((q) => Math.abs(q - (b[i] + hi) / 2) < 1e-12)); };
  return { ps, within: (v: number, tol: number) => ps.some((q) => Math.abs(q - v) < tol) || onSeg(v) };
}

// ── S15a verbatim: a mixed NE within COORD_TOL of a pure corner ─────────────────────────────────────────
// Payload says "mixed at x=more than 0.999"; first-match bound the mixed claim to the (1,1) corner → wrong type +
// omitted. The fixture cannot pass by coincidence: the mixed NE is 3.3e-4 from (1,1), inside COORD_TOL = 0.0015.
const S15A = commitPayoffs({ a11: 0.001, a12: 0, a21: 0, a22: 3, b11: 0.001, b12: 0, b21: 0, b22: 3 });
{
  const all = computeAllNE(S15A), mixed = all.find((n) => n.type === 'mixed')!;
  check('S15a fixture shape: a mixed NE sits within 0.0015 of the pure corner (1,1)', !!mixed && 1 - mixed.x < 0.0015 && all.some((n) => n.type === 'pure' && n.x === 1 && n.y === 1), JSON.stringify(all));
  for (const m of [[mixed.x, mixed.y], [0.999, 0.999], [1, 1]]) {
    const claims = [...all.filter((n) => n.type === 'pure').map((n) => ({ type: 'pure' as const, x: n.x, y: n.y })), { type: 'mixed' as const, x: m[0], y: m[1] }];
    for (const order of [claims, [...claims].reverse()]) {
      const r = validateReport({ claimedEquilibria: order, prose: '' } as never, S15A);
      check('S15a a correct report (pure corners + the near-corner mixed NE, either order) validates', r.ok, `${JSON.stringify(order)} :: ${r.checks.filter((c) => /FAIL/.test(c)).join(' | ')}`);
    }
  }
  // Negative controls: the same-type preference must not launder a wrong type or an omission.
  const pures = all.filter((n) => n.type === 'pure').map((n) => ({ type: 'pure' as const, x: n.x, y: n.y }));
  check('S15a control: omitting the near-corner mixed NE still fails', !validateReport({ claimedEquilibria: pures, prose: '' } as never, S15A).ok);
  const dup = [...pures.filter((p) => !(p.x === 1 && p.y === 1)), { type: 'mixed' as const, x: 1, y: 1 }, { type: 'mixed' as const, x: 0.999, y: 0.999 }];
  check('S15a control: two mixed claims at the cluster cannot cover the pure corner', !validateReport({ claimedEquilibria: dup, prose: '' } as never, S15A).ok);
  const PD = commitPayoffs({ a11: 3, a12: 0, a21: 5, a22: 1, b11: 3, b12: 5, b21: 0, b22: 1 });
  check('S15a control: a mixed claim at a lone pure corner is still a wrong type', !validateReport({ claimedEquilibria: [{ type: 'mixed', x: 0, y: 0 }], prose: '' } as never, PD).ok);
}

// ── S15b verbatim: equilibriumActions on a partial tie and at a sub-resolution mix ───────────────────────
{
  // B never plays option 1 here (NE x in [0.5,1], y = 0); the degenerate-only "best reply at an end" rule admitted it.
  const B1 = commitPayoffs({ a11: 3, a12: -7, a21: -3, a22: -7, b11: -7, b12: -5, b21: -4, b22: -6 });
  const act = (g: GamePayoffs, player: 'A' | 'B', option: 1 | 2) => validateProseClaims({ equilibriumActions: [{ player, option }], bestReplies: [] }, '', g, computeAllNE(g), hasEquilibriumContinuum(g)).ok;
  check('S15b fixture shape: B1 is a continuum game', hasEquilibriumContinuum(B1));
  check('S15b a partial-tie continuum refuses an option no equilibrium plays', !act(B1, 'B', 1));
  check('S15b control: and still admits the option it plays', act(B1, 'B', 2) && act(B1, 'A', 1) && act(B1, 'A', 2));
  // x* = 2.0e-5: A plays Cooperate with positive probability; `> 1e-3` refused the true claim.
  const A1 = commitPayoffs({ a11: 50, a12: 0, a21: 0, a22: 99, b11: -0.1, b12: 100, b21: 0.001, b22: -0.001 });
  check('S15b fixture shape: A1 mixes at x* in (0, 1e-3)', (() => { const m = computeAllNE(A1).find((n) => n.type === 'mixed'); return !!m && m.x > 0 && m.x < 1e-3; })());
  check('S15b a sub-resolution mix still counts as played', act(A1, 'A', 1) && act(A1, 'A', 2));
}

// ── S15c/d verbatim: extreme probabilities and percents in the label-aware direction check ───────────────
{
  const dir = (s: string, g: GamePayoffs) => validateProseDirections(s, L, g).length > 0;
  const PURE = commitPayoffs({ a11: 4, a12: -7, a21: 7, a22: -1, b11: 3, b12: -8, b21: -5, b22: -4 });   // NE (Defect, Retreat)
  const A1 = commitPayoffs({ a11: 50, a12: 0, a21: 0, a22: 99, b11: -0.1, b12: 100, b21: 0.001, b22: -0.001 });
  check('S15c "with probability 0" is refused at x* = 2e-5', dir('A plays Cooperate with probability 0.', A1));
  check('S15c control: and stands where it is exact', !dir('A plays Cooperate with probability 0.', PURE));
  for (const s of ['A plays Cooperate 100% of the time.', 'A plays Defect 0% of the time.', 'A plays Defect 0%.', 'A puts 60% on Cooperate.', 'A plays Cooperate 37% of its turns.'])
    check('S15d a false percent claim is refused', dir(s, PURE), s);
  for (const s of ['A plays Defect 100% of the time.', 'A plays Cooperate 0% of the time.', 'A can buy Cooperate at 20% off.', 'A can buy Cooperate at half price.', 'Choosing Cooperate gives a 20% discount on fuel.', 'A plays Defect almost 100% of the time.'])
    check('S15d control: a true or non-mix percent sentence stands', !dir(s, PURE), s);
  check('S15d "0% of the time" is refused at x* = 2e-5 (a mix, not a pure strategy)', dir('A plays Cooperate 0% of the time.', A1));
  check('S15d control: hedged "about 0%" at x* = 2e-5 stands', !dir('A plays Cooperate about 0% of the time.', A1));
  // A continuum ending at 0.5 and a point at 0.5 get ONE verdict at exactly 0.02 off (the continuum branch was
  // inclusive, the point branch strict). B1: NE x in [0.5, 1], y = 0; MP: x* = 0.5.
  const CB1 = commitPayoffs({ a11: 3, a12: -7, a21: -3, a22: -7, b11: -7, b12: -5, b21: -4, b22: -6 });
  const MP = commitPayoffs({ a11: 1, a12: -1, a21: -1, a22: 1, b11: -1, b12: 1, b21: 1, b22: -1 });
  for (const k of [48, 49])
    check('S15d a continuum end and a point agree at the 0.02 boundary', dir(`A plays Cooperate ${k}% of the time.`, CB1) === dir(`A plays Cooperate ${k}% of the time.`, MP) && dir(`A plays Cooperate ${k}% of the time.`, MP) === (k === 48), String(k));
  const X025 = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 1, b11: 39, b12: 0, b21: 0, b22: 1 });   // mixed x* = 0.025 exactly
  check('S15d fixture shape: X025 mixes at x* = 0.025', computeAllNE(X025).some((n) => n.type === 'mixed' && n.x === 0.025));
  check('S15d control: "2.5%" is read whole, not as 5%', !dir('A plays Cooperate 2.5% of the time.', X025) && dir('A plays Cooperate 5.5% of the time.', X025));
}

// ── S16 verbatim: a QUALIFIED figure is not a point (bounds, ranges, denials, "no equilibrium") ─────────────
// Once percents parsed (S15d) every bound read as its point: TRUE "puts more than 93% on X" at p = 0.98 flagged,
// FALSE "more than a third" at 0.09 passed. MIX is hand-solved (x* = 0.4, y* = 0.75), so no truth comes from the code.
{
  const dir = (s: string, g: GamePayoffs) => validateProseDirections(s, L, g).length > 0;
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 });
  const PURE = commitPayoffs({ a11: 4, a12: -7, a21: 7, a22: -1, b11: 3, b12: -8, b21: -5, b22: -4 });   // (Defect, Retreat)
  const ne = computeAllNE(MIX);
  check('S16 fixture shape: MIX has one NE at (0.4, 0.75)', ne.length === 1 && Math.abs(ne[0].x - 0.4) < 1e-12 && Math.abs(ne[0].y - 0.75) < 1e-12, JSON.stringify(ne));
  const S16: [string, boolean, GamePayoffs][] = [
    ['A puts more than 30% on Cooperate.', true, MIX], ['A puts more than 50% on Cooperate.', false, MIX],
    ['A plays Cooperate at most 40% of the time.', true, MIX], ['A plays Cooperate at most 30% of the time.', false, MIX],
    ['A plays Cooperate less than 45% of the time.', true, MIX], ['A plays Cooperate less than 40% of the time.', false, MIX],
    ['A plays Cooperate 40% or more of the time.', true, MIX], ['A plays Cooperate 50% or more of the time.', false, MIX],
    ['A plays Cooperate 35%+ of the time.', true, MIX], ['A plays Cooperate 45%+ of the time.', false, MIX],
    ['A plays Cooperate between 35% and 45% of the time.', true, MIX], ['A plays Cooperate between 50% and 70% of the time.', false, MIX],
    ['A plays Cooperate 35-45% of the time.', true, MIX], ['A plays Cooperate 50-70% of the time.', false, MIX],
    ['A plays Cooperate 35% to 45% of the time.', true, MIX], ['A plays Cooperate 50% – 70% of the time.', false, MIX],
    ['A plays Cooperate from 30 to 45 percent of the time.', true, MIX], ['A plays Cooperate from 50 to 70 percent of the time.', false, MIX],
    ['B plays Advance more than half the time.', true, MIX], ['B plays Advance less than half the time.', false, MIX],
    ['B plays Retreat less than a third of the time.', true, MIX], ['B plays Retreat more than a third of the time.', false, MIX],
    ['B plays Advance between two-thirds and three-quarters of the time.', true, MIX], ['B plays Advance between a fifth and a quarter of the time.', false, MIX],
    ['A does not play Cooperate 60% of the time.', true, MIX], ['A does not play Cooperate 40% of the time.', false, MIX],
    ['A never plays Cooperate more than half the time.', true, MIX], ['A never plays Cooperate less than half the time.', false, MIX],
    ['A never plays Cooperate two-fifths of the time.', false, MIX], ["B doesn't put half on Retreat.", true, MIX],
    ['There is no equilibrium in which A plays Cooperate 70% of the time.', true, MIX], ['No equilibrium has A playing Cooperate 40% of the time.', false, MIX],
    ['A favours Defect over Cooperate 60% of the time.', true, MIX], ['A favours Defect over Cooperate 40% of the time.', false, MIX],
    ['A plays Cooperate a third time after losing.', true, MIX], ['A plays Cooperate in the twenty-fifth round.', true, MIX],
    ['A plays Cooperate 0-10% of the time.', true, PURE], ['A plays Defect 0-10% of the time.', false, PURE],
    ['A does not play Cooperate 100% of the time.', true, PURE], ['A does not play Defect 100% of the time.', false, PURE],
  ];
  for (const [s, truth, g] of S16) check(`S16 a qualified figure is judged as stated (${truth ? 'true stands' : 'false flags'})`, dir(s, g) !== truth, s);
  // A label's own digit is not a range's low end: "from Plan 1 to 90%" read as 1-90% passed the false 0.9.
  const LD = { name: 'X', row1: 'Plan 1', row2: 'Plan 2', col1: 'Route 1', col2: 'Route 2', description: '' };
  for (const [s, truth] of [['A moves from Plan 1 to 90% on Plan 2.', false], ['A moves from Plan 1 to 60% on Plan 2.', true], ['B shifts from Route 2 to 95% on Route 1.', false], ['B shifts from Route 2 to 75% on Route 1.', true]] as const)
    check(`S16 a label digit is not a range end (${truth ? 'true stands' : 'false flags'})`, (validateProseDirections(s, LD, MIX).length > 0) !== truth, s);
}

// ── S17 verbatim: decimals, a/b, idioms and pairs are judged; shelf clauses locate the LEVEL value ──────────
// Before S17 every "with probability 0.733" passed unread, "x = 2/3" was read as x = 2, and "A's surface has a level
// shelf when B uses Advance with probability 0.375" was skipped as a hypothetical. MIX is hand-solved (x* = 0.4,
// y* = 0.75); A is level only at y = 0.75 and B only at x = 0.4, so no verdict can come from the code under test.
{
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 });
  const dir = (s: string, g: GamePayoffs, l = L) => validateProseDirections(s, l, g).length > 0;
  const S17: [string, boolean][] = [
    ['A uses Cooperate with probability 0.4 and Defect with probability 0.6.', true], ['A uses Cooperate with probability 0.7 and Defect with probability 0.3.', false],
    ['A plays Cooperate with probability 0.733.', false], ['B uses Advance with probability 0.75.', true], ['B uses Advance with probability 0.25.', false],
    ['A assigns 0.4 probability to Cooperate.', true], ['A assigns 0.9 probability to Cooperate.', false],
    ['A puts probability 0.4 on Cooperate.', true], ['A puts probability 0.8 on Cooperate.', false],
    ['A plays Cooperate with probability 2/5.', true], ['A plays Cooperate with probability 4/5.', false],
    ['A uses Cooperate with probability 0.4 and Defect with 0.6.', true], ['A uses Cooperate with probability 0.4 and Defect with 0.9.', false],
    ['B splits fifty-fifty between Advance and Retreat.', false], ['A mixes evenly between Cooperate and Defect.', false], ['A splits equally between Cooperate and Defect.', false],
    ['B uses Advance and Retreat fifty-fifty.', false], ['B mixes evenly.', false], ["B's even split creates A's flat shelf.", false],
    // A pair names no option, so its order is not fixed by the words: either order stands, a wrong pair flags.
    ["A's 0.4/0.6 mix levels B's surface.", true], ["A's 0.6/0.4 mix levels B's surface.", true], ["A's 0.7/0.3 mix levels B's surface.", false], ["A's 40–60 mix levels B.", true], ["A's 70–30 mix levels B.", false],
    // S17c/d: a decimal point is not a clause stop; a shelf clause is judged against where the opponent is level.
    ['When B uses Advance with probability 0.5 and Retreat 50% of the time, A prefers Defect.', true],
    ["A's surface has a level shelf when B uses Advance with probability 0.75.", true], ["A's surface has a level shelf when B uses Advance with probability 0.375.", false],
    ["A's surface has a level shelf when B uses Advance three-quarters of the time.", true], ["A's surface has a level shelf when B uses Advance a quarter of the time.", false],
    ["B's surface is level when A plays Cooperate with probability 0.4.", true], ["B's surface is level when A plays Cooperate with probability 0.6.", false],
    ["When A plays Cooperate with probability 0.6, B's surface is not level.", true],
    ['A has a level shelf when B mixes fifty-fifty.', false], ['B has a level shelf when A mixes fifty-fifty.', false],
  ];
  for (const [s, truth] of S17) check(`S17 a decimal/idiom/shelf figure is judged as stated (${truth ? 'true stands' : 'false flags'})`, dir(s, MIX) !== truth, s);
  // The mixer in "X has a shelf when Y mixes" is X's opponent. H is asymmetric: A is level at y = 0.5, B at x = 0.4.
  const H = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 1, b11: 0, b12: 3, b21: 2, b22: 0 });
  // A named mixer ("the retailer") is resolved only through the shelf owner (gold: "A has a level shelf when the retailer mixes fifty-fifty").
  for (const [s, truth] of [['A has a level shelf when B mixes fifty-fifty.', true], ['B has a level shelf when A mixes fifty-fifty.', false],
    ['A has a level shelf when the retailer mixes fifty-fifty.', true], ['B has a level shelf when the retailer mixes fifty-fifty.', false]] as const)
    check(`S17 a shelf owner's opponent is the mixer (${truth ? 'true stands' : 'false flags'})`, dir(s, H) !== truth, s);
  // DPO verbatim, true (pure NE, so only the level value can bear it out): "no interior joint flat spot" in the same
  // clause denies the joint point, not the shelf. B's mix levels A at 3/7.
  const CS = { name: 'X', row1: 'Fast Route', row2: 'Safe Route', col1: 'Early Shift', col2: 'Late Shift', description: '' };
  const CSG = commitPayoffs({ a11: -7, a12: 5, a21: 1, a22: -1, b11: 7, b12: 0, b21: 4, b22: 0 });
  const cs = 'Geometrically, the payoff surfaces interact rather than mirror each other, and while the courier has a level shelf at an Early Shift probability of 0.4286, there is no interior joint flat spot, so the equilibrium lies at a corner.';
  check('S17 dpo: a true shelf beside "no interior joint flat spot" stands', !dir(cs, CSG, CS), cs);
  check('S17 control: the same shelf at a false value flags', dir(cs.replace('0.4286', '0.2'), CSG, CS));
  // Gold verbatim, true: a shelf at the level value with a pure NE (dataset gen:pure) and shared words across players
  // (preset:penalty: "the interceptor covers the Mountain Pass" is B's figure in A's words). Each flagged mid-S17.
  const SU = { name: 'X', row1: 'Full launch', row2: 'Pilot launch', col1: 'Support', col2: 'Withhold', description: '' };
  const PURE = commitPayoffs({ a11: -3, a12: 9, a21: 0, a22: 5, b11: -1, b12: -7, b21: 1, b22: -7 });
  const shelf = 'Geometrically, A’s warped payoff surface has an indifference shelf at support probability 0.5714, but there is no interior joint flat spot, so the equilibrium lies at a corner.';
  check('S17 gold: a true shelf beside a pure NE stands', !dir(shelf, PURE, SU), shelf);
  check('S17 control: the same shelf at a false value flags', dir(shelf.replace('0.5714', '0.3'), PURE, SU));
  const CI = { name: 'X', row1: 'Mountain Pass', row2: 'River Road', col1: 'Cover Mountain', col2: 'Cover River', description: '' };
  const PEN = commitPayoffs({ a11: -12, a12: 8, a21: 2, a22: 0, b11: 12, b12: -8, b21: -2, b22: 0 });
  const pen = 'In the sole equilibrium, the courier uses the Mountain Pass with probability 0.091 and the River Road with probability 0.909, while the interceptor covers the Mountain Pass with probability 0.364 and the River Road with probability 0.636.';
  check('S17 gold: a figure for the other actor in shared words stands', !dir(pen, PEN, CI), pen);
  check('S17 control: a swapped courier mix still flags', dir(pen.replace('0.091', '0.5').replace('0.909', '0.5'), PEN, CI));
  // DPO verbatim, true: "settles" is B's Settle in A's list ("A audits with probability 0.762 and settles with 0.238").
  const AU = { name: 'X', row1: 'Audit', row2: 'Negotiate', col1: 'Contest', col2: 'Settle', description: '' };
  const AUG = commitPayoffs({ a11: 2, a12: 5, a21: -7, a22: 9, b11: -6, b12: -1, b21: 7, b22: -9 });
  const au = 'At the sole equilibrium, A audits with probability 0.762 and settles with 0.238, while B contests with probability 0.308.';
  check('S17 dpo: a list continuing its own player in shared words stands', !dir(au, AUG, AU), au);
  check('S17 control: the same list at a false value flags', dir(au.replace('0.762', '0.5').replace('0.238', '0.5'), AUG, AU));
  // S17b: checkProse reads a/b, percent and tuple citations (x = 2/3 was x = 2; (x, y) = (…) was unread).
  const G23 = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 2, b11: 0, b12: 1, b21: 2, b22: 0 });   // x* = y* = 2/3
  for (const [s, truth] of [['A mixes at x = 2/3 and B at y = 2/3.', true], ['A mixes at x = 1/3.', false], ['B mixes at y = 3/4.', false], ['A mixes at x = 0.667.', true], ['A mixes at x = 0.4.', false],
    ['The equilibrium is (x, y) = (2/3, 2/3).', true], ['The equilibrium is (x, y) = (0.25, 0.9).', false], ['A mixes at x = 66.7%.', true], ['A mixes at x = 25%.', false],
    ['Both surfaces are level at the interior point (0.667, 0.667).', true], ['Both surfaces are level at the interior point (0.4, 0.75).', false]] as const)
    check(`S17b a coordinate citation is judged (${truth ? 'true stands' : 'false flags'})`, validateReport({ claimedEquilibria: [{ type: 'mixed', x: 2 / 3, y: 2 / 3 }], prose: s } as never, G23).ok === truth, s);
  // S18: each sentence must stand on HALF (x* = y* = 1/2, hand-solved) and flag on MIX (nothing at 1/2), so neither
  // verdict can come from an unread sentence. S18a: "probability 1/2" was read as probability 1 (TRUE flagged).
  const HALF = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 1, b11: 0, b12: 1, b21: 1, b22: 0 });
  const IO = { name: 'X', row1: 'Indoor', row2: 'Outdoor', col1: 'Day', col2: 'Night', description: '' };
  for (const s of ['At equilibrium B chooses Day with probability 1/2.', 'At equilibrium B chooses Day with probability 1 / 2.',
    'The sole equilibrium is therefore mixed: A schedules Indoor and Outdoor fifty-fifty, while B schedules Day and Night fifty-fifty.', // gold verbatim
    'At equilibrium B plays Day and Night with equal probability.', 'At equilibrium B flips a fair coin between Day and Night.', 'At equilibrium B is equally likely to choose Day or Night.',
    'Both players split evenly at the equilibrium: A between Indoor and Outdoor, B between Day and Night.', 'At equilibrium B chooses Day and Night in equal proportions.', 'At equilibrium B chooses Day as often as Night.']) {
    check('S18 a one-half claim stands where the equilibrium is one half', !dir(s, HALF, IO), s);
    check('S18 the same one-half claim flags where no equilibrium is', dir(s, MIX, IO), s);
  }
}

// ── G1: every wording that states a mix is judged, not only "with probability V" ─────────────────────────────
// "A plays Cooperate with a frequency of 70%." passed at x* = 0.4 while "at 70% frequency" flagged; so did "The probability
// that A plays Cooperate is 0.7". MIX is hand-solved (x* = 0.4, y* = 0.75, the only NE): each shape has a true and a false twin.
{
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 });
  const HALF = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 1, b11: 0, b12: 1, b21: 1, b22: 0 });   // x* = y* = 1/2
  const PURE = commitPayoffs({ a11: 4, a12: -7, a21: 7, a22: -1, b11: 3, b12: -8, b21: -5, b22: -4 });   // (Defect, Retreat)
  const A1 = commitPayoffs({ a11: 50, a12: 0, a21: 0, a22: 99, b11: -0.1, b12: 100, b21: 0.001, b22: -0.001 });   // x* ~ 2e-5
  const bad = (s: string, g = MIX, l: typeof L = L) => validateProseDirections(s, l, g).length > 0;
  const judge = (name: string, s: string, truth: boolean, g = MIX) => check(`${name} (${truth ? 'true stands' : 'false flags'})`, bad(s, g) !== truth, s);
  const NOUN = ['frequency', 'probability', 'chance', 'likelihood', 'rate', 'weight'];
  const V: [string, boolean][] = [['40%', true], ['70%', false], ['0.4', true], ['0.7', false], ['2/5', true], ['7/10', false], ['two-fifths', true], ['four-fifths', false], ['forty percent', true], ['seventy-five percent', false], ['40 percent', true], ['70 per cent', false]];
  const SHAPES = ['A plays Cooperate with a {n} of {v}.', 'A plays Cooperate at a {n} of {v}.', 'A chooses Cooperate with an equilibrium {n} of {v}.', 'A plays Cooperate with a {v} {n}.', 'A plays Cooperate with {v} {n}.', 'A plays Cooperate with {n} exactly {v}.',
    'A plays Cooperate, with a {n} of {v}.', 'A plays Cooperate, and does so with a {n} of {v}.', 'A plays Cooperate ({n} {v}).', 'A selects Cooperate with a {n} equal to {v}.', 'Cooperate is played with a {n} of {v}.', 'Cooperate is used by A with {n} {v}.', 'Cooperate has a {n} of {v}.',
    'The {n} of Cooperate is {v}.', 'The {n} of A playing Cooperate is {v}.', 'The {n} that A plays Cooperate is {v}.', "A's {n} of playing Cooperate is {v}.", "Cooperate's {n} is {v}.",
    'A assigns Cooperate a {n} of {v}.', 'A assigns a {n} of {v} to Cooperate.', 'A puts {n} {v} on Cooperate.', 'There is a {v} {n} that A plays Cooperate.', 'A has a {v} {n} of playing Cooperate.', 'With a {n} of {v}, A plays Cooperate.', 'With {n} {v} A plays Cooperate.'];
  for (const s of SHAPES) for (const n of NOUN) for (const [v, t] of V) judge(`G1 a stated mix is judged: ${s}`, s.replace('{n}', n).replace('{v}', v), t);
  for (const n of NOUN) {
    for (const h of ['about', 'around', 'roughly', 'approximately', 'exactly', 'only', 'just', 'close to', 'near']) for (const [v, t] of [['40%', true], ['70%', false]] as const) judge('G1 a hedged figure is judged', `A plays Cooperate with a ${n} of ${h} ${v}.`, t);
    for (const [q, t] of [['at least 30%', true], ['at least 60%', false], ['at most 50%', true], ['at most 30%', false], ['more than 35%', true], ['more than half', false], ['less than half', true], ['less than 35%', false], ['between 30% and 50%', true], ['between 60% and 80%', false],
      ['30-50%', true], ['60-80%', false], ['40% or more', true], ['60% or more', false], ['up to 50%', true], ['up to 30%', false]] as const) judge('G1 a bound or range is judged', `A plays Cooperate with a ${n} of ${q}.`, t);
    for (const [v, t] of [['70%', true], ['40%', false]] as const) {
      judge('G1 a denied figure is judged', `A does not play Cooperate with a ${n} of ${v}.`, t); judge('G1 a denied figure is judged', `The ${n} that A plays Cooperate is not ${v}.`, t);
      judge('G1 "no equilibrium" is judged', `No equilibrium has A playing Cooperate with a ${n} of ${v}.`, t);
    }
    // Not a statement of A's mix: a hypothetical, another event's figure, a price.
    for (const v of ['40%', '70%', '0.7']) for (const s of ['If A plays Cooperate with a {n} of {v}, B responds.', 'If the {n} that A plays Cooperate is {v}, B responds.', 'A plays Cooperate with a success {n} of {v}.', 'Cooperate carries a {v} {n} of failure.', 'Cooperate succeeds with a {n} of {v}.',
      'The {n} of Cooperate failing is {v}.', 'A gives Cooperate a {v} {n} of success.', 'There is no 70% {n} that A plays Cooperate.', 'Cooperate has a {n} of {v} of failing.', 'The {n} of rain when A plays Cooperate is {v}.']) judge('G1 control: no claim about the mix', s.replace('{n}', n).replace('{v}', v), true);
  }
  for (const [s, t] of [['A plays Cooperate with a 20% discount.', true], ['The bank offers Cooperate at a rate of 5%.', true], ['B plays Advance with probability 0.75, A plays Cooperate with probability 0.4.', true], ['B plays Advance with probability 0.75, A plays Cooperate with probability 0.7.', false],
    ['A mixes Cooperate and Defect, with a probability of 0.4 and 0.6.', true], ['A plays Cooperate with a frequency of 0%.', false], ['A plays Cooperate with a frequency of 1.', false], ['The probability that A plays Cooperate is 1.', false], ['The probability that A plays Cooperate is 0.', false],
    ['Given the payoffs, A plays Cooperate 70% of the time.', false], ['Given a tie in B, A plays Cooperate with a frequency of 70%.', false], ['A plays Cooperate four times out of ten.', true], ['A plays Cooperate 7 times out of 10.', false], ['A plays Cooperate forty percent of the time.', true], ['A plays Cooperate seventy percent of the time.', false]] as const) judge('G1 a neighbouring sentence', s, t);
  for (const s of ['A plays Cooperate with a frequency of 0%.', 'The probability that A plays Defect is 1.', 'The probability that A plays Cooperate is 0.']) judge('G1 an exact 0 or 1 at a pure equilibrium', s, true, PURE);
  // The same wordings as a frame: A is level at y = 0.75, prefers Cooperate above it and Defect below, so TRUE replies were flagged.
  for (const f of ['When B plays Advance with an equilibrium {n} of {v}', 'When B plays Advance with a {v} {n}', 'If B assigns Advance a {n} of {v}', 'When there is a {v} {n} that B plays Advance', 'Given a {v} {n} of Advance', 'When B plays Advance, with a {n} of {v}', 'If the {n} that B plays Advance is {v}'])
    for (const n of NOUN) for (const [v, q] of [['90%', 0.9], ['50%', 0.5], ['75%', 0.75], ['0.9', 0.9], ['0.5', 0.5], ['0.75', 0.75]] as const) for (const [c, t] of [['prefers Cooperate', q > 0.75], ['prefers Defect', q < 0.75], ['is indifferent between Cooperate and Defect', q === 0.75]] as const)
      judge(`G1 a mix in a frame is read: ${f}`, `${f.replace('{n}', n).replace('{v}', v)}, A ${c}.`, t);
  // The probe gaps (coverage-map-validator-agent.md): the endpoints and four places at a sub-resolution mix, denied one-half idioms.
  for (const [f, t] of [['0.4000', true], ['0.4100', false], ['0.4013', false], ['0.000', false], ['0.0000', false], ['1.000', false], ['1.0000', false]] as const) judge('G1 a decimal at three or four places', `A plays Cooperate with probability ${f}.`, t);
  judge('G1 a decimal at three or four places', 'B plays Advance with probability 0.7500.', true); judge('G1 a decimal at three or four places', 'A plays Defect with probability 1.0000.', false);
  for (const [f, t] of [['0.000', false], ['0.0000', false], ['0.00002', true], ['1.000', false]] as const) judge('G1 a rounded endpoint is not a mix of 2e-5', `A plays Cooperate with probability ${f}.`, t, A1);
  for (const s of ['A does not play Cooperate and Defect with equal probability.', 'B does not play Advance and Retreat fifty-fifty.', 'B is not equally likely to choose Advance or Retreat.', 'B never flips a fair coin between Advance and Retreat.']) { judge('G1 a denied one-half idiom', s, true); judge('G1 a denied one-half idiom', s, false, HALF); }
  for (const [s, t] of [['A plays Cooperate at 40% frequency.', true], ['A plays Cooperate at 70% frequency.', false], ['No equilibrium has A playing Cooperate 41% of the time.', true], ['No equilibrium has A playing Cooperate 40% of the time.', false],
    ['There is no equilibrium in which B plays Advance 74% of the time.', true], ['There is no equilibrium in which B plays Advance 75% of the time.', false]] as const) judge('G1 a frequency or a near-miss denial', s, t);
}

// ── Coverage rows: probe sentences no assertion held (coverage-map-validator-agent.md), through the whole production gate ──
// Truths by hand: MIX x* = 0.4, y* = 0.75, cells A 1 0 / 0 3, B 0 3 / 2 0, E[A] = 0.75, E[B] = 1.2; HALF x* = y* = 1/2; PURE (Defect, Retreat).
{
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 });
  const HALF = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 1, b11: 0, b12: 1, b21: 1, b22: 0 });
  const PURE = commitPayoffs({ a11: 4, a12: -7, a21: 7, a22: -1, b11: 3, b12: -8, b21: -5, b22: -4 });
  const gate = (prose: string, g: GamePayoffs) => {
    const ne = computeAllNE(g), v = validateReport({ claimedEquilibria: ne.map((n) => ({ type: n.type, x: n.x, y: n.y })), prose, suggestedScenario: { ...L, description: 'A and B choose.' } } as never, g);
    return [...v.checks.filter((c) => /FAIL/.test(c)), ...validateProseClaims(null, prose, g, ne, hasEquilibriumContinuum(g), L).issues, ...validateProseDirections(prose, L, g)];
  };
  const ROWS: [GamePayoffs, [string, boolean][]][] = [[MIX, [
    ['A plays Cooperate 40% of the time and Defect 60% of the time.', true], ['A plays Cooperate 60% of the time and Defect 40% of the time.', false], ['A mixes 40% Cooperate, 60% Defect.', true],
    ['A mixes 60% Cooperate, 40% Defect.', false], ['A plays Cooperate (40%) and Defect (60%).', true], ['B leans toward Advance: 75% of the time.', true],
    ['B plays Advance three-quarters of the time and Retreat a quarter of the time.', true], ['B plays Advance a quarter of the time.', false], ['A picks Cooperate over Defect 40% of the time.', true],
    ['A picks Cooperate over Defect 60% of the time.', false], ['If B plays Advance 50% of the time, A is indifferent.', false], ['There is no equilibrium in which A plays Cooperate 41% of the time.', true],
    ['There is no equilibrium in which A plays Cooperate 40% of the time.', false], ['A does not play Cooperate 41% of the time.', true], ['A plays Cooperate roughly 40% of the time.', true],
    ['A plays Cooperate roughly 70% of the time.', false], ['B plays Advance well over half the time.', true], ['B plays Advance just under half the time.', false],
    ['B values Advance and Retreat equally.', true], ['B does not play Advance and Retreat with equal probability.', true],
    ['If B played Advance and Retreat with equal probability, A would prefer Defect.', true], ['If B schedules Advance and Retreat fifty-fifty, A prefers Defect.', true], ["A's surface is level when B schedules Advance and Retreat fifty-fifty.", false],
    ['B chooses Advance three times as often as Retreat.', true], 
    ['Both players do not split evenly.', true], ['A and B each use their options fifty-fifty only off the equilibrium path.', true], ['A and B both randomize evenly.', false],
    ['B schedules Advance and Retreat fifty-fifty with probability 0.75 overall.', false], ['Against Retreat, A gets 1 from Defect rather than 0 from Cooperate.', false],
    ['A does better with Defect against Retreat: it gets 3 rather than 0.', true], ['A does better with Defect against Retreat: it gets 2 rather than 0.', false], ['A always receives 1 and B always receives 3.', false],
    ['The outcome Defect and Retreat yields payoffs 7 and 8.', false], ["A's payoff is 3 at Defect and Retreat.", true], ["A's payoff is 2 at Defect and Retreat.", false],
    ['Defect and Retreat yields payoffs 3 and 0 to A and B respectively.', true], ['B mixes, so A earns 0.75 in expectation.', true], ['Whether B plays Advance or Retreat, A gets 1 or 3 from its options.', true],
    ['A always gets 3 from Defect when B plays Retreat.', true], ['B receives 3 at Cooperate and Retreat and 2 at Defect and Advance.', true], ['The payoffs 3 and 0 at Defect and Retreat make it attractive to A.', true],
    ['Player A gets 1 at Cooperate and Advance.', true], ['Player A gets 2 at Cooperate and Advance.', false],
    ['A loses 3 when it picks Cooperate against Retreat instead of Defect.', true], ['A gets 3 from Defect, B gets 0 from Retreat.', true], ['A gets 3 from Defect, B gets 1 from Retreat.', false],
    ['Defect gives A 3 rather than 0 when B plays Retreat.', true], ['Defect gives A 3 rather than 1 when B plays Retreat.', false], ['A gets 1 with Defect and Retreat.', false],
    ['B gets 3 with Cooperate and Retreat.', true], ['B gets 2 with Cooperate and Retreat.', false], ['When B plays Retreat, A gets 3, which makes Cooperate the worse reply.', true],
    ['When B plays Retreat, A gets 3 by choosing Defect over Cooperate.', true], ['When B plays Retreat, A gets 3 instead of the 0 it would get from Cooperate.', true], ['When B plays Retreat, A gets 3, because Cooperate pays only 0.', true],
    ['A gets 3 from Defect rather than 0 from Cooperate when B plays Retreat.', true], ['A gets 3 from Defect rather than 1 from Cooperate when B plays Retreat.', false], ['Against Retreat, A prefers Cooperate half the time.', false],
    ['A prefers Cooperate against Advance, and B plays Advance 50% of the time.', false]]],
  [HALF, [
    ['B does not play Advance and Retreat with equal probability.', false], ["A's surface is level when B schedules Advance and Retreat fifty-fifty.", true], ['At equilibrium B plays Advance and Retreat with equal probability, so A is indifferent.', true],
    ['A and B both randomize evenly.', true],
    ['At equilibrium B chooses Advance with probability 0.5/1.', true], ['At equilibrium B plays Advance half the time.', true], ['At equilibrium B plays Advance and Retreat equally often.', true]]],
  [PURE, [
    ['A can buy Cooperate at 40% off.', true], ['A plays Defect 90% or more of the time.', true], ['A plays Cooperate no more than 5% of the time.', true],
    ['A plays Cooperate at least 5% of the time.', false], ['A never puts more than 0% on Cooperate.', true]]]];
  for (const [g, rows] of ROWS) for (const [s, truth] of rows) { const is = gate(s, g); check(`Coverage: a probe sentence is judged by the whole gate (${truth ? 'true stands' : 'false flags'})`, (is.length === 0) === truth, `${s} ${is.join(' | ')}`); }
  // s18-edge: a mix k/(k+1) beside the corner. Its own rounding stands unless that prints 0 or 1, which no interior mix is; 0.2 off flags.
  let edge = 0, corner = 0;
  for (const k of [1, 3, 9, 99, 999, 9999, 99999]) for (const s of [1, 0.001]) {
    const g = commitPayoffs({ a11: k * s, a12: 0, a21: 0, a22: s, b11: 0, b12: s, b21: k * s, b22: 0 });
    if (g.a11 !== k * s || g.a22 !== s) continue;   // clamped to the payoff range: no longer this game
    for (const d of [1, 2, 3, 4]) for (const [P, X, v] of [['A', 'Cooperate', k / (k + 1)], ['B', 'Advance', 1 / (k + 1)]] as const) {
      const f = v.toFixed(d), rim = Number(f) === 0 || Number(f) === 1; edge++; if (rim) corner++;
      check('Coverage: a rounded decimal stands unless it prints 0 or 1', validateProseDirections(`At the equilibrium ${P} plays ${X} with probability ${f}.`, L, g).length > 0 === rim, `${f} for ${v}`);
      check('Coverage: a decimal 0.2 off flags', validateProseDirections(`At the equilibrium ${P} plays ${X} with probability ${(v + (v > 0.5 ? -0.2 : 0.2)).toFixed(d)}.`, L, g).length > 0, `${v} at ${d}`);
    }
  }
  check('reach: decimals beside a corner, some printing 0 or 1', edge >= 60 && corner >= 8, `${edge} ${corner}`);
}

// ── G2: a comparison of a player's two options is judged ("more often than", "twice as often as", "more weight on X than on Y") ──
// "A plays Cooperate more often than Defect" passed at 0.4 / 0.6, and the TRUE "B plays Retreat a third as often as Advance"
// (0.25 / 0.75) flagged as a figure of 1/3. MIX by hand: Defect / Cooperate = 1.5, Advance / Retreat = 3.
{
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 });
  const HALF = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 1, b11: 0, b12: 1, b21: 1, b22: 0 });
  const bad = (s: string, g = MIX) => validateProseDirections(s, L, g).length > 0;
  const ROWS: [string, boolean][] = [
    ['B plays Advance more often than Retreat.', true], ['B plays Retreat more often than Advance.', false], ['A plays Defect more frequently than Cooperate.', true], ['A plays Cooperate more often than Defect.', false], ['A plays Cooperate less often than Defect.', true], ['A plays Defect less often than Cooperate.', false],
    ['A plays Defect more often than it plays Cooperate.', true], ['A plays Cooperate more often than it plays Defect.', false], ['Defect is played more often than Cooperate.', true], ['Cooperate is played more often than Defect.', false], ['Defect is not played more often than Cooperate.', false], ['Cooperate is not played more often than Defect.', true],
    ['A is more likely to play Defect than Cooperate.', true], ['A is more likely to play Cooperate than Defect.', false], ['A is not more likely to play Defect than Cooperate.', false], ['A is less likely to choose Cooperate than to choose Defect.', true], ['A is less likely to choose Defect than to choose Cooperate.', false],
    ['B chooses Advance three times as often as Retreat.', true], ['B chooses Advance twice as often as Retreat.', false], ['B plays Retreat a third as often as Advance.', true], ['B plays Retreat half as often as Advance.', false], ['A plays Defect 1.5 times as often as Cooperate.', true], ['A plays Defect twice as often as Cooperate.', false],
    ['A plays Cooperate two-thirds as often as Defect.', true], ['A plays Cooperate about half as often as Defect.', false], ['B is three times as likely to play Advance as Retreat.', true], ['B is twice as likely to play Advance as Retreat.', false],
    ['A puts more weight on Defect than on Cooperate.', true], ['A puts more weight on Cooperate than on Defect.', false], ['B puts three times as much weight on Advance as on Retreat.', true], ['B puts twice as much weight on Advance as on Retreat.', false], ['A does not put more weight on Cooperate than on Defect.', true],
    ['A does not play Cooperate more often than Defect.', true], ['A does not play Defect more often than Cooperate.', false], ['No equilibrium has A playing Cooperate more often than Defect.', true], ['No equilibrium has A playing Defect more often than Cooperate.', false],
    ['If A plays Cooperate more often than Defect, B prefers Retreat.', true], ['If A plays Cooperate more often than Defect, B prefers Advance.', false], ['If A plays Cooperate half as often as Defect, B prefers Advance.', true], ['If A plays Cooperate half as often as Defect, B prefers Retreat.', false],
    ['Against Cooperate, B rates Advance and Retreat equally.', false], ['Against Cooperate, B does not rate Advance and Retreat equally.', true], ['When A plays Cooperate 40% of the time, B values Advance and Retreat equally.', true], ['When A plays Cooperate half the time, B values Advance and Retreat equally.', false],
    ['A earns more from Defect than from Cooperate against Retreat.', true], ['B chooses Advance more often than not.', true]];
  for (const [s, truth] of ROWS) check(`G2 a comparison of two options is judged (${truth ? 'true stands' : 'false flags'})`, bad(s) !== truth, s);
  for (const s of ['A plays Cooperate more often than Defect.', 'A is more likely to play Defect than Cooperate.', 'B plays Advance twice as often as Retreat.', 'B puts more weight on Advance than on Retreat.']) check('G2 at one half neither option leads', bad(s, HALF), s);
}

// ── G3: a joint figure asked and then denied is no claim; the same figure asserted still is ──
{
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 }), claims = (s: string) => validateProseClaims(null, s, MIX, computeAllNE(MIX), false, L).issues.length > 0;
  check('G3 a joint figure asked and denied stands', !claims('Both players get 0 at Defect and Advance? No: A gets 0 and B gets 2.'));
  for (const s of ['Both players get 0 at Defect and Advance.', 'Both players get 0 at Defect and Advance? Yes, they do.', 'Both players get 0 at Defect and Advance. No player gains.']) check('G3 an asserted joint figure still flags', claims(s), s);
}

// ── G5: two players' figures are never added up as one player's split, also when both have the same options ──
{
  // By hand: 1 - 4x = 2x gives A 1/6 on the first option, 5y - 2 = -y gives B 1/3.
  const g = commitPayoffs({ a11: 3, a12: -2, a21: -1, a22: 0, b11: -3, b12: 2, b21: 1, b22: 0 }), same = { row1: 'Swerve', row2: 'Collide', col1: 'Swerve', col2: 'Collide' };
  for (const [s, truth] of [['A uses Swerve with probability 0.167 and B uses Collide with probability 0.667.', true], ['A uses Swerve with probability 0.167 and otherwise Collide, while B uses Swerve with probability 0.333 and otherwise Collide.', true], ['A uses Swerve with probability 0.167 and the opponent uses Collide with probability 0.667.', true],
    ['A uses Swerve with probability 0.167 and Collide with probability 0.833.', true], ['A uses Swerve with probability 0.167 and Collide with probability 0.667.', false], ['B uses Swerve with probability 0.333 and Collide with probability 0.833.', false]] as [string, boolean][])
    check(`G5 ${truth ? 'true figures of a shared-option game stand' : 'a split that misses 1 still flags'}`, (validateProseDirections(s, same, g).length === 0) === truth, s);
}

// ── G4: an option's NAME carries no claim: the verdict may not depend on what the options are called ──
{
  const G = { MIX: commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 }), TIE: commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 3, b12: 3, b21: 2, b22: 0 }), PURE: commitPayoffs({ a11: 4, a12: -7, a21: 7, a22: -1, b11: 3, b12: -8, b21: -5, b22: -4 }) };
  // Truths by hand from the cells above: P and Q are A's options, S and T are B's.
  const ROWS: [keyof typeof G, string, boolean][] = [
    ['MIX', 'Against S, A never favors Q.', true], ['MIX', 'Against S, A never favors P.', false],
    ['TIE', 'Against P, B is indifferent between S and T.', true], ['MIX', 'Against P, B is indifferent between S and T.', false],
    ['MIX', 'Q earns 0 against S and 3 against T.', true], ['MIX', 'Q earns 0 against S and 2 against T.', false],
    ['MIX', 'With Q, A gets 3 against T and 0 against S.', true], ['MIX', 'With Q, A gets 3 against T and 1 against S.', false],
    ['MIX', 'A favors P over Q 40% of the time.', true], ['MIX', 'A favors P over Q 60% of the time.', false],
    ['MIX', 'Against S: A prefers P.', true], ['MIX', 'Against S: A prefers Q.', false], ['MIX', 'Against T: A prefers Q.', true], ['MIX', 'Against T: A prefers P.', false], ['MIX', 'Against T: A prefers P. The other option is Q.', false],
    ['PURE', 'Q beats P for A against S.', true], ['PURE', 'P beats Q for A against S.', false],
    ['MIX', 'A plays P with probability 0.4.', true], ['MIX', 'A plays P with probability 0.6.', false],
  ];
  const VOCAB = [['Cooperate', 'Defect', 'Advance', 'Retreat'], ['Row 1', 'Row 2', 'Col 1', 'Col 2'], ['Plan 7', 'Plan 8', 'Site 3', 'Site 4'], ['Plan A', 'Plan B', 'Site C', 'Site D'], ['Hold Firm', 'Yield Ground', 'Launch Early', 'Wait Quietly'],
    ['Audit', 'Skip Audit', 'Pay Tax', 'Avoid Tax'], ['Mix Media', 'Level Fields', 'Even Split', 'Favor Trade'], ['Never Fold', 'Always Bet', 'Call Half', 'Fold Zero']];
  for (const v of VOCAB) for (const [g, tpl, truth] of ROWS) {
    const s = tpl.replace(/\b[PQST]\b/g, (c) => v['PQST'.indexOf(c)]), out = validateProseDirections(s, { row1: v[0], row2: v[1], col1: v[2], col2: v[3] }, G[g]);
    check(`G4 a ${truth ? 'true' : 'false'} claim ${truth ? 'stands' : 'is flagged'} whatever the options are called`, (out.length === 0) === truth, `${g} ${s} -> ${JSON.stringify(out)}`);
    check('G4 a message quotes the options by their own names', !/zorvex|quilmar|brantol|dwimble/i.test(out.join()), out.join());
  }
  // Both players may have the same two options.
  for (const [r, c] of [['Swerve', 'Collide'], ['Hold Firm', 'Yield Ground']]) for (const [s, truth] of [[`If A plays ${r}, B prefers ${c}.`, true], [`If A plays ${r}, B prefers ${r}.`, false]] as const)
    check('G4 options shared by both players are judged', (validateProseDirections(s, { row1: r, row2: c, col1: r, col2: c }, G.MIX).length === 0) === truth, s);
  // Shortened names stay readable next to the full ones: against Night Departure A gets 4 from Coastal and -5 from Inland.
  const COAST = commitPayoffs({ a11: -6, a12: 4, a21: 9, a22: -5, b11: 6, b12: -8, b21: 5, b22: -8 }), route = (x: string, y: string) => `A chooses the Coastal Route or the Inland Route: ${x} is better against Night Departure, but ${y} is better against Day Departure.`;
  for (const [x, y, truth] of [['Coastal', 'Inland', true], ['Inland', 'Coastal', false]] as const) check('G4 a shortened name beside the full one is still read', (validateProseDirections(route(x, y), { row1: 'Coastal Route', row2: 'Inland Route', col1: 'Day Departure', col2: 'Night Departure' }, COAST).length === 0) === truth, route(x, y));
  check('G4 a message quotes the prose as written', validateProseDirections('A always Cooperate.', L, G.MIX).some((m) => m.includes('"A always Cooperate"')));
  // G6: "better" is no form of "Bet", and the filler words of a name ("the", "always") are not a short form of it.
  for (const v of [VOCAB[0], VOCAB[7], ['Hold the Line', 'Split the Bill', 'Even the Score', 'Favor the Rival']]) for (const [tpl, truth] of [
    ['A does better by Q than P against T.', true], ['A does better by Q than P against S.', false], ['On the table, A gets 3 from Q rather than 0 from P against T.', true], ['On the table, A gets 1 from Q rather than 0 from P against T.', false], ['For the first player, P beats Q against S.', true], ['For the first player, Q beats P against S.', false]] as [string, boolean][]) {
    const s = tpl.replace(/\b[PQST]\b/g, (c) => v['PQST'.indexOf(c)]);
    check(`G6 a filler word or a longer word is no short name (${truth ? 'true stands' : 'false flags'})`, (validateProseDirections(s, { row1: v[0], row2: v[1], col1: v[2], col2: v[3] }, G.MIX).length === 0) === truth, s);
  }
  // A text that also uses the name's words loosely is read as written; it must still see one option per name and no claim word inside a name.
  for (const [s, v, truth] of [
    ['Against Col 1, A never favors Row 2. Each row is one choice.', VOCAB[1], true], ['Against Row 1, B is indifferent between Col 1 and Col 2. Each row is one choice.', VOCAB[1], false],
    ['Against Hold Firm, B is indifferent between Launch Early and Wait Quietly. It is hard to hold firm.', VOCAB[4], false], ['Against Hold Firm, B prefers Wait Quietly. It is hard to hold firm.', VOCAB[4], true],
  ] as [string, string[], boolean][]) check(`G4 a name used loosely elsewhere: a ${truth ? 'true claim stands' : 'false claim is flagged'}`, (validateProseDirections(s, { row1: v[0], row2: v[1], col1: v[2], col2: v[3] }, G.MIX).length === 0) === truth, s);
}

// ── G7: "always indifferent" claims a tie against BOTH opponent options, not at some mix ──
{
  // By hand: in MIX B gets 0 / 3 against Cooperate and 2 / 0 against Defect (level only at x = 0.4); in FLAT B gets 1 / 1 and 3 / 3.
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 }), FLAT = commitPayoffs({ a11: 1, a12: 2, a21: 0, a22: 0, b11: 1, b12: 1, b21: 3, b22: 3 });
  const bad = (s: string, g: GamePayoffs) => validateProseDirections(s, L, g).length > 0, X = 'between Advance and Retreat';
  for (const s of [`B is always indifferent ${X}.`, `B is constantly indifferent ${X}.`, `B is always exactly indifferent ${X}.`, `Whatever A plays, B is indifferent ${X}.`, `No matter what A does, B is indifferent ${X}.`, `B is indifferent ${X} whatever A does.`, 'B is always indifferent.', 'B is always indifferent between its two options.', 'Whatever A plays, B is indifferent.'])
    { check('G7 an "always" tie is false where one mix levels', bad(s, MIX), s); check('G7 an "always" tie stands where every cell ties', !bad(s, FLAT), s); }
  // B ties against Cooperate only: "not always" is true.
  check('G7 control: "not always" stands where one column ties', !bad(`B is not always indifferent ${X}.`, commitPayoffs({ a11: 1, a12: 2, a21: 0, a22: 0, b11: 1, b12: 1, b21: 3, b22: 0 })));
  // DOM: B gets 3 / 1 and 5 / 2, level at no mix of A.
  const DOM = commitPayoffs({ a11: 4, a12: 2, a21: 1, a22: 0, b11: 3, b12: 1, b21: 5, b22: 2 });
  for (const [s, mix, flat, dom] of [[`B is indifferent ${X} at every mix of A.`, false, true, false], [`B is not indifferent ${X} at any mix of A.`, false, false, true], [`No mix of A makes B indifferent ${X}.`, false, false, true], ['No mixture leaves B indifferent.', false, false, true]] as [string, boolean, boolean, boolean][])
    for (const [g, t] of [[MIX, mix], [FLAT, flat], [DOM, dom]] as [GamePayoffs, boolean][]) check(`G7 a tie at every or no mix is judged (${t ? 'true stands' : 'false flags'})`, bad(s, g) !== t, s);
  for (const s of [`B is indifferent ${X}.`, `B is not always indifferent ${X}.`, `In equilibrium B is always indifferent ${X}.`, `B is always indifferent ${X} in equilibrium.`, `Whatever A plays off the path, in equilibrium B is indifferent ${X}.`, `When A plays Cooperate 40% of the time, B is always indifferent ${X}.`, 'In equilibrium B is always indifferent.'])
    check('G7 control: a tie at some mix, or a denied "always", stands', !bad(s, MIX), s);
}

// ── H1: a tie or a strict preference claimed at EVERY mix, at NONE or at SOME ──
// Truth by hand from B's cells, over every mix of A, pure ones included. MIX: level at x = 0.4 only. FLAT: level everywhere.
// DOM: Advance strictly better everywhere. PART: level at pure Cooperate only (so "no mix" is left unread there).
{
  const GAMES: Record<string, GamePayoffs> = { MIX: commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 }), FLAT: commitPayoffs({ a11: 1, a12: 2, a21: 0, a22: 0, b11: 1, b12: 1, b21: 3, b22: 3 }), DOM: commitPayoffs({ a11: 4, a12: 2, a21: 1, a22: 0, b11: 3, b12: 1, b21: 5, b22: 2 }), PART: commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 1, b12: 1, b21: 3, b22: 0 }) };
  const X = 'between Advance and Retreat', W = 'whether it plays Advance or Retreat', judge = (s: string, g: string, truth: boolean, what: string) => check(`H1 ${what} (${truth ? 'true stands' : 'false flags'})`, (validateProseDirections(s, L, GAMES[g]).length === 0) === truth, `${g} ${s}`);
  for (const [what, truth, list] of [
    ['a tie at every mix', { MIX: false, FLAT: true, DOM: false, PART: false }, ['Advance and Retreat always pay B the same.', `B never cares ${W}.`, 'B never cares which option it plays.', 'B always gets the same payoff from Advance and Retreat.', 'Advance and Retreat always tie for B.', `It never matters to B ${W}.`,
      `B never has a strict preference ${X}.`, `B is always indifferent ${X}, so its choice says nothing.`, 'B never strictly prefers one option to the other.', 'B always finds Advance and Retreat equally attractive.', `B never minds ${W}.`]],
    ['a tie at no mix, pure ones included', { MIX: false, FLAT: false, DOM: true, PART: false }, [`B is never indifferent ${X}.`, `B always has a strict preference ${X}.`, 'B is never indifferent.', 'B is never indifferent between its two options.', 'Advance and Retreat never pay B the same.', 'Advance and Retreat are never equally good for B.', 'B always strictly prefers one option to the other.', `B always cares ${W}.`,
      `Never is B indifferent ${X}.`, `B will never be indifferent ${X}, so it always has one best reply.`, 'B is never indifferent, so there is no mixed equilibrium.']],
    ['a tie at some mix', { MIX: true, FLAT: true, DOM: false, PART: true }, [`B does not always have a strict preference ${X}.`, `B does not care ${W}.`, `It does not matter to B ${W}.`, `B has no strict preference ${X}.`]],
    ['a strict preference at some mix', { MIX: true, FLAT: false, DOM: true, PART: true }, [`B cares ${W}.`, `B has a strict preference ${X}.`, 'Advance and Retreat do not always pay B the same.', `It is not true that B never cares ${W}.`]],
    ['no mix ties', { MIX: false, FLAT: false, DOM: true }, ['There is no mix of A at which B is indifferent.', 'At no mix of A is B indifferent.', 'B is indifferent at no mix of A.', 'Nothing A does makes B indifferent.', "A's mix cannot make B indifferent.", 'There is no flat shelf where B is indifferent.', `B is at no point indifferent ${X}.`]],
    ['every mix ties', { MIX: false, FLAT: true, DOM: false, PART: false }, ["B is indifferent regardless of A's mix.", 'However A mixes, B is indifferent.', `Whatever mix A uses, B is indifferent ${X}.`]],
  ] as [string, Record<string, boolean>, string[]][]) for (const s of list) for (const [g, t] of Object.entries(truth)) judge(s, g, t, what);
  // On MIX: a frame pins the claim to its own mix; other subjects and hedges are no such claim.
  for (const [s, t] of [[`In equilibrium B never cares ${W}.`, true], ['In equilibrium Advance and Retreat always pay B the same.', true], [`Against Cooperate, B is never indifferent ${X}.`, true], [`When A plays Cooperate, B always has a strict preference ${X}.`, true], [`B is never indifferent ${X} against a pure option.`, true],
    [`B is never indifferent ${X}: against Cooperate it prefers Retreat, against Defect Advance.`, true], [`Against Cooperate, B does not care ${W}.`, false], [`When A plays Cooperate 40% of the time, B does not care ${W}.`, true], [`When A plays Cooperate 70% of the time, B does not care ${W}.`, false], [`When A plays Cooperate 40% of the time, B always has a strict preference ${X}.`, false],
    [`B is never indifferent ${X} unless A plays Cooperate 40% of the time.`, true], [`B is never indifferent ${X} unless A plays Cooperate 70% of the time.`, false], [`B is almost never indifferent ${X}.`, true], ['B never cares whether A is happy.', true], ['The two firms always pay B the same fee.', true], ['There is no point in B being indifferent.', true]] as [string, boolean][]) judge(s, 'MIX', t, 'a framed or unrelated wording');
}

// ── D1: a claim or its denial is true ──
// On one game a claim or its denial is true, so the pair may never both flag, and the denial of a false claim stands.
// Expected truths are read off the matrices. MIX: Defect pays A 0 against Advance and 3 against Retreat; neither player has a dominant option.
// DOM: Advance is B's dominant option (3 > 1, 5 > 2).
{
  const MIX: GamePayoffs = { a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 }, DOM: GamePayoffs = { a11: 4, a12: 2, a21: 1, a22: 0, b11: 3, b12: 1, b21: 5, b22: 2 };
  const L = { name: 'X', row1: 'Cooperate', row2: 'Defect', col1: 'Advance', col2: 'Retreat', description: '' };
  const flags = (s: string, g: GamePayoffs) => validateProseClaims(null, s, g, computeAllNE(g), false, L).issues;
  const row = (truth: boolean, s: string, g = MIX) => { const i = flags(s, g); check(`D1 ${truth ? 'the denial of a false claim stands' : 'the denial of a true claim is flagged'}`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const [no, yes] of [['5', '0'], ['3', '0'], ['1', '0']]) for (const f of [(v: string) => `Defect does not pay A ${v} against Advance.`, (v: string) => `Defect doesn't pay A ${v} against Advance.`, (v: string) => `Against Advance, Defect does not pay A ${v}.`,
    (v: string) => `A does not get ${v} from Defect against Advance.`, (v: string) => `When B plays Advance, A does not earn ${v} from Defect.`, (v: string) => `It is not true that Defect pays A ${v} against Advance.`, (v: string) => `Defect does not pay A ${v} against Advance, so A should look at the other column.`,
    (v: string) => `It is false that A gets ${v} from Defect against Advance.`]) { row(true, f(no)); row(false, f(yes)); }
  for (const s of ['A never gets 5 from Defect.', "Retreat is not B's dominant option.", "Retreat isn't B's dominant option.", "It is not true that Retreat is B's dominant option.", "Is Retreat B's dominant option? No.", 'Both players do not get 5 at Defect and Advance.', 'Defect does not pay A more than 5 against Advance.', 'Defect does not pay A more than 0 against Advance.', 'Cooperate does not pay A less than 1 against Advance.', 'Cooperate does not pay A only 1 against Retreat.', 'Defect pays A 0, not 5, against Advance.']) row(true, s);
  row(false, 'A never gets 3 from Defect.'); row(false, "Is Retreat B's dominant option? Yes.");
  for (const s of ["Advance is not B's dominant option.", "It is false that Advance is B's dominant strategy.", "Is Advance B's dominant strategy? No."]) row(false, s, DOM);
  for (const s of ["Retreat is not B's dominant option.", "It is false that Retreat is B's dominant strategy.", "Advance is B's dominant option."]) row(true, s, DOM);
  // The pair law itself, over every single-clause row of the hand-written fixtures. "any" and "the only equilibrium" keep their documented reading.
  let pairs = 0;
  for (const f of ['s23', 's28', 's28cp', 's28e', 's28h', 's28j', 's28k', 's28np', 's28q', 's28w']) for (const l of readFileSync(`src/fixtures/mathvalidator-${f}.txt`, 'utf8').split('\n')) {
    const s = l.slice(2).trim(); if (!/^[TF]\t[A-Z][^.;:?!,(—–]*\.$/.test(l) || /\b(?:and|but|or|while|whereas|because|since|so|though|yet|than|neither|either|if|unless|except|when\w*|once|given|any|unique|only|sole)\b|not true|false|^(?:It|That|Suppose)\b/i.test(s)) continue;
    const low = /^(?:A|B|Cooperate|Defect|Advance|Retreat|Player|Nash)\b/.test(s) ? s : s[0].toLowerCase() + s.slice(1);
    for (const g of [MIX, DOM]) { pairs++; check('D1 a claim and its denial are never both flagged', !flags(s, g).length || !flags(`It is not true that ${low}`, g).length, s); }
  }
  check('D1 reach: claim and denial pairs', pairs > 300, String(pairs));
}

// ── Wrong reports: an exact integer oracle writes the true claim list; the list passes and every single-fault copy of it must fail ──
{
  type C = { type: string; x: number; y: number }; type Q = readonly [number, number];
  const rnd = seededRandom(25), pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)], reach: Record<string, number> = {};
  for (let i = 0; i < 6000; i++) {
    const V = i % 3 ? Array.from({ length: 19 }, (_, k) => k - 9) : [-1, 0, 1, 2], g: GamePayoffs = { a11: pick(V), a12: pick(V), a21: pick(V), a22: pick(V), b11: pick(V), b12: pick(V), b21: pick(V), b22: pick(V) };
    const p = g.a11 - g.a21, q = g.a12 - g.a22, r = g.b11 - g.b12, s = g.b21 - g.b22;   // each player's gain from option 1 at the opponent's pure options
    const ne = ([xn, xd]: Q, [yn, yd]: Q) => { const a = p * yn + q * (yd - yn), b = r * xn + s * (xd - xn); return (a > 0 ? xn === xd : a < 0 ? xn === 0 : true) && (b > 0 ? yn === yd : b < 0 ? yn === 0 : true); };
    // The set is a union of cells of the grid cut at each player's indifference: grid points and the midpoints between them decide it.
    const axis = (u: number, v: number): Q[] => [[0, 1], ...(u * v < 0 ? [[Math.abs(v), Math.abs(u) + Math.abs(v)] as Q] : []), [1, 1]], mids = (a: Q[]): Q[] => a.slice(1).map((v, k) => [a[k][0] * v[1] + v[0] * a[k][1], 2 * a[k][1] * v[1]]);
    const X = axis(r, s), Y = axis(p, q), XM = mids(X), YM = mids(Y), at = (type: string, x: Q, y: Q): C => ({ type, x: x[0] / x[1], y: y[0] / y[1] });
    const cont: C[] = [...XM.flatMap((x) => [...Y, ...YM].filter((y) => ne(x, y)).map((y) => at('continuum', x, y))), ...YM.flatMap((y) => X.filter((x) => ne(x, y)).map((x) => at('continuum', x, y)))];
    const pts: C[] = X.flatMap((x, a) => Y.filter((y, b) => ne(x, y) && ![a - 1, a].some((k) => XM[k] && ne(XM[k], y)) && ![b - 1, b].some((k) => YM[k] && ne(x, YM[k]))).map((y) => at(x[0] % x[1] || y[0] % y[1] ? 'mixed' : 'pure', x, y)));
    const T = [...(cont.length ? [pick(cont)] : []), ...pts], d = Math.floor(rnd() * T.length), m = pts.find((c) => c.type === 'mixed');
    const t = (k: string, want: boolean, c: C[]) => { reach[k] = (reach[k] ?? 0) + 1; check(`wrong report: ${want ? 'the exact list passes' : k + ' fails'}`, validateReport({ claimedEquilibria: c, prose: '' } as never, g).ok === want, JSON.stringify({ g, T, c })); };
    t('exact', true, T); t('an empty list', false, []);
    if (T.length > 1) t(`a list without its ${T[d].type} equilibrium`, false, T.filter((_, j) => j !== d));
    t(`a ${T[d].type} equilibrium of the wrong type`, false, T.map((c, j) => (j === d ? { ...c, type: pick(['pure', 'mixed', 'continuum'].filter((x) => x !== c.type)) } : c)));
    const [x, y] = pick<[Q, Q]>([[[0, 1], [0, 1]], [[0, 1], [1, 1]], [[1, 1], [0, 1]], [[1, 1], [1, 1]], [[1, 2], [1, 2]], [[1, 4], [3, 4]], [[1, 3], [1, 1]]]); if (!ne(x, y)) t('an added point that is no equilibrium', false, [...T, at(x[0] % x[1] || y[0] % y[1] ? 'mixed' : 'pure', x, y)]);
    if (m && Math.abs(m.x - 0.5) > 0.01) t('a mirrored x*', false, T.map((c) => (c === m ? { ...c, x: 1 - c.x } : c)));
    if (m && Math.abs(m.x - m.y) > 0.01) t('x* and y* exchanged', false, T.map((c) => (c === m ? { ...c, x: c.y, y: c.x } : c)));
  }
  check('wrong report: reach', Object.keys(reach).length === 11 && Object.values(reach).every((n) => n >= 90), JSON.stringify(reach));
}

// ── R1: the expected payoff at an inner point of a continuum is a payoff of the game (the shipped renderer states one) ──
{
  const G = commitPayoffs({ a11: 0, a12: 2, a21: 2, a22: 0, b11: 2, b12: 0, b21: 1, b22: 1 });   // x = 0 while y is in [0.5, 1]: E[A] = 2y, E[B] = 1
  const bad = (prose: string, g: GamePayoffs) => validateReport({ claimedEquilibria: [], prose } as never, g).mismatches.filter((m) => m.kind.startsWith('prose')).map((m) => m.detail);
  for (const v of ['1.5', '1', '1.25', '2']) check('R1 a payoff on the continuum stands', !bad(`At a representative point of it the expected payoffs are E[A] = ${v} and E[B] = 1.`, G).length, v);
  for (const v of ['0.5', '0.9', '2.5', '-1.5']) check('R1 a payoff off the continuum is flagged', bad(`At a representative point of it the expected payoffs are E[A] = ${v} and E[B] = 1.`, G).length > 0, v);
  const rnd = seededRandom(27), v = () => Math.floor(rnd() * 7) - 3; let inner = 0;
  for (let i = 0; i < 4000; i++) {
    const g = commitPayoffs({ a11: v(), a12: v(), a21: v(), a22: v(), b11: v(), b12: v(), b21: v(), b22: v() }), p = tieProseFull(g, null).prose; if (/representative point/.test(p)) inner++;
    check('R1 the shipped paragraph passes the number screen', !bad(p, g).length, `${JSON.stringify(g)} ${bad(p, g)[0]} :: ${p}`);
  }
  check('R1 reach: paragraphs about a continuum', inner > 800, String(inner));
}

// ── R2: an option that "does better with" the other player's option does better against it ──
// Real record (the first row). Truth by hand: against Review, Standard pays A 2 and Flexible -2; against Skip Review, -8 and -4. B gets -7 against -1 at Standard.
{
  const G: GamePayoffs = { a11: 2, a12: -8, a21: -2, a22: -4, b11: -7, b12: -1, b21: -9, b22: -1 };
  const N = { name: 'X', row1: 'Standard Contract', row2: 'Flexible Contract', col1: 'Review', col2: 'Skip Review', description: '' };
  const row = (truth: boolean, s: string, l = N, g = G) => { const i = validateProseDirections(s, l, g); check(`R2 ${truth ? 'true' : 'false'} "does better with"`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'The contractor’s tradeoff flips with the client’s choice: the Standard Contract does better with Review, while the Flexible Contract does better with Skip Review.');
  row(false, 'The contractor’s tradeoff flips with the client’s choice: the Standard Contract does better with Skip Review, while the Flexible Contract does better with Review.');
  row(true, 'Against the Standard Contract, B does better with Skip Review.');   // a player as the subject still chooses the option
  row(false, 'Against the Standard Contract, B does better with Review.');
  row(true, 'The client facing the Standard Contract does better with Skip Review.');
  row(false, 'The client facing the Standard Contract does better with Review.');
  const rnd = seededRandom(2202), v = () => Math.floor(rnd() * 11) - 5;
  for (let i = 0; i < 400; i++) {
    const g = commitPayoffs({ a11: v(), a12: v(), a21: v(), a22: v(), b11: v(), b12: v(), b21: v(), b22: v() }), dA = [g.a11 - g.a21, g.a12 - g.a22], dB = [g.b11 - g.b12, g.b21 - g.b22];
    for (const r of [0, 1]) for (const c of [0, 1]) {
      const [a, b] = [r ? -dA[c] : dA[c], c ? -dB[r] : dB[r]];
      if (a) row(a > 0, `The ${r ? N.row2 : N.row1} does better with ${c ? N.col2 : N.col1}.`, N, g);
      if (b) row(b < 0, `${c ? N.col2 : N.col1} performs worse with the ${r ? N.row2 : N.row1}.`, N, g);
      if (b) row(b > 0, `${c ? N.col2 : N.col1} does better with the ${r ? N.row2 : N.row1}.`, N, g);
    }
  }
}

// ── R3: "the Standard Route, which pays B 6 rather than 0 with Early Departure" contrasts B's own two options there ──
// Real record (the first row). Truth by hand: at the Standard Route B gets 6 from Late and 0 from Early; at the Express Route -4 and -5.
{
  const G: GamePayoffs = { a11: -8, a12: -6, a21: 8, a22: -8, b11: 0, b12: 6, b21: -5, b22: -4 };
  const N = { name: 'X', row1: 'Standard Route', row2: 'Express Route', col1: 'Early Departure', col2: 'Late Departure', description: '' };
  const row = (truth: boolean, s: string) => { const i = [...validateProseDirections(s, N, G), ...validateProseClaims(null, s, G, computeAllNE(G), false, N).issues]; check(`R3 ${truth ? 'true' : 'false'} pair of B payoffs in one row`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'B’s Late Departure does better whether A takes the Standard Route, which pays B 6 rather than 0 with Early Departure, so it is B’s dominant option.');
  for (const [hi, lo, t] of [[6, 0, true], [6, 1, false], [5, 0, false], [0, 6, false], [6, -5, false]] as const) row(t, `Late Departure is better against the Standard Route, which pays B ${hi} rather than ${lo} with Early Departure.`);
  for (const [hi, lo, t] of [[6, 0, true], [6, 1, false], [5, 0, false]] as const) row(t, `The Standard Route pays B ${hi} compared with ${lo} with Early Departure.`);
  for (const [hi, lo, t] of [[-4, -5, true], [-4, 0, false], [-5, -4, false]] as const) row(t, `Late Departure is better against the Express Route, which pays B ${hi} rather than ${lo} with Early Departure.`);
}

// ── R4: the first word of "Morning inspection" names it in lower case too, as the subject of a comparison ──
// Real record (the first row), false: B gets -1 against 0 at Coastal, 8 against -7 at Offshore, so evening is better at Coastal and morning at Offshore.
{
  const G: GamePayoffs = { a11: -5, a12: -1, a21: 0, a22: 9, b11: -1, b12: 0, b21: 8, b22: -7 };
  const N = { name: 'X', row1: 'Coastal route', row2: 'Offshore route', col1: 'Morning inspection', col2: 'Evening inspection', description: '' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, N, G); check(`R4 ${truth ? 'true' : 'false'} lower-case first word`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'The agency’s preferred inspection time changes with the route: morning is better against the coastal route, while evening is better against the offshore route.');
  row(true, 'The agency’s preferred inspection time changes with the route: evening is better against the coastal route, while morning is better against the offshore route.');
  for (const [t, s] of [[false, 'morning is better against the coastal route'], [true, 'evening is better against the coastal route'], [true, 'morning is strictly better against the offshore route'], [false, 'the evening is better against the offshore route'], [true, 'morning is worse against the coastal route'], [false, 'morning does better against the coastal route']] as const)
    for (const lead of ['The time matters: ', 'A chooses first, and ', 'Once the inspectors arrive, ']) row(t, `${lead}${s}.`);
  row(true, 'The coastal route needs a boat, and by morning the crew is ready.');   // a plain word otherwise
}

// ── R5: how many equilibria there are: a continuum holds infinitely many ──
// Real records (the first two): the game's equilibrium set is an edge, so neither "the sole equilibrium" nor "the two equilibria" is true.
{
  const N = { name: 'X', row1: 'Highway', row2: 'Back Road', col1: 'Local', col2: 'Express', description: '' };
  const flags = (s: string, g: GamePayoffs) => validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), N).issues.filter((i) => /prose (?:counts|calls the equilibrium|asserts)/.test(i));
  const row = (truth: boolean, s: string, g: GamePayoffs) => check(`R5 ${truth ? 'true' : 'false'} number of equilibria`, (flags(s, g).length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${flags(s, g).join(' | ')}`);
  const EDGE: GamePayoffs = { a11: -6, a12: -7, a21: 7, a22: -7, b11: -7, b12: -5, b21: -8, b22: -3 };   // y = 0 for every x: both rows pay A -7 against Express
  row(false, 'The two equilibria are (Back Road, Express) and (Highway, Express).', EDGE);
  row(false, 'The sole equilibrium has A choose Highway and B choose Express.', EDGE);
  row(true, 'There are two pure equilibria.', EDGE); row(true, 'Every mix of A with Express is an equilibrium, so there is a continuum rather than a single equilibrium.', EDGE);
  const rnd = seededRandom(2205), v = () => Math.floor(rnd() * 7) - 3, seen: Record<string, number> = {};
  for (let i = 0; i < 1500; i++) {
    const g = commitPayoffs({ a11: v(), a12: v(), a21: v(), a22: v(), b11: v(), b12: v(), b21: v(), b22: v() }), o = oracle(g);
    const inf = o.ne.some(([x, y]) => !o.bx.includes(x) || !o.by.includes(y)), isPure = ([x, y]: [number, number]) => x % 1 === 0 && y % 1 === 0, pure = o.ne.filter(isPure).length, k = inf ? Infinity : o.ne.length; seen[k] = (seen[k] ?? 0) + 1;
    ['one', 'two', 'three'].forEach((w, j) => { const e = j ? 'equilibria' : 'equilibrium', is = j ? 'are' : 'is';
      for (const s of [`There ${is} exactly ${w} ${e}.`, `The game has ${w} ${e}: see below.`, `There ${is} ${w} ${e}, as the matrix shows.`]) row(k === j + 1, s, g);
    });
    row(k === 1, 'The sole equilibrium is easy to find.', g); row(pure <= 1, 'The sole pure equilibrium is easy to find.', g);
    if (inf || k - pure === 1) row(!inf, 'The sole mixed equilibrium is easy to find.', g);
    if (inf) row(false, 'The two equilibria are easy to find.', g);
  }
  for (const k of ['1', '3', 'Infinity']) check('R5 reach: games by number of equilibria', (seen[k] ?? 0) > 50, `${k}: ${seen[k]}`);
}

// ── R6: "Once B skips inspection, A does better with X, so X is the supplier's dominant strategy": the option before the verb is the one judged ──
// Real records (the first row of each game). By hand: in G1 Standard pays A 3 against 4 at Inspect and -1 against -2 at Skip; in G2 Audit pays 3 against -2
// at File Early and 1 against 6 at File Late. Neither is dominant; Skip Inspection is B's (3 > -6, 9 > 3).
{
  const G1: GamePayoffs = { a11: 4, a12: -2, a21: 3, a22: -1, b11: -6, b12: 3, b21: 3, b22: 9 }, G2: GamePayoffs = { a11: 3, a12: 1, a21: -2, a22: 6, b11: -3, b12: -8, b21: 5, b22: -1 };
  const N1 = { name: 'X', row1: 'Express', row2: 'Standard', col1: 'Inspect', col2: 'Skip Inspection', description: '' }, N2 = { name: 'X', row1: 'Audit', row2: 'Observe', col1: 'File Early', col2: 'File Late', description: '' };
  const row = (truth: boolean, s: string, l: typeof N1, g: GamePayoffs) => { const i = validateProseDirections(s, l, g); check(`R6 ${truth ? 'true' : 'false'} dominance after a frame`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'Once the retailer skips inspection, the supplier does better with Standard than Express, so Standard is the supplier’s dominant strategy.', N1, G1);
  row(false, 'Against Skip Inspection, Standard is better than Express, so it is the supplier’s dominant strategy.', N1, G1);
  row(true, 'Once the supplier picks Standard, the retailer does better with Skip Inspection than Inspect, so Skip Inspection is the retailer’s dominant strategy.', N1, G1);
  row(true, 'Against Express, Skip Inspection is better than Inspect, so it is the retailer’s dominant strategy.', N1, G1);
  row(false, 'Against File Early, Audit is better for the inspector than Observe, making Audit the inspector’s dominant strategy.', N2, G2);
  // At Audit B gets -3 against -8, at Observe 5 against -1: File Early is B's dominant option.
  row(true, 'Against Audit, File Early is better for the filer than File Late, making File Early the filer’s dominant strategy.', N2, G2);
  row(false, 'Against Audit, File Early is better for the filer than File Late, making File Late the filer’s dominant strategy.', N2, G2);
}

// ── R7: ", giving B 9 rather than -6" states the claim's two payoffs, as ", paying …" does ──
// Real record (the first row), false: Coordinate pays B 6 against -6 at Conservative and 9 against 3 at Ambitious; 9 and -6 share no line.
{
  const G: GamePayoffs = { a11: 7, a12: 8, a21: 9, a22: 9, b11: 6, b12: -6, b21: 9, b22: 3 }, N = { name: 'X', row1: 'Conservative', row2: 'Ambitious', col1: 'Coordinate', col2: 'Work alone', description: '' };
  for (const [hi, lo, truth] of [[9, -6, false], [6, -6, true], [9, 3, true], [6, 3, false]] as const) for (const verb of ['giving', 'paying']) {
    const s = `Coordinate is likewise better for B whether A chooses Conservative or Ambitious, ${verb} B ${hi} rather than ${lo}.`, i = validateProseDirections(s, N, G);
    check(`R7 ${truth ? 'true' : 'false'} pair after "giving"`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`);
  }
}

// ── R8: "the startup's Launch now option is better" is a claim about Launch now ──
// Real record (the first row), false: against Promote A gets 0 from Launch now and 1 from Wait, against Keep quiet -1 and 1.
{
  const G: GamePayoffs = { a11: 0, a12: -1, a21: 1, a22: 1, b11: -6, b12: -8, b21: 7, b22: 5 }, N = { name: 'X', row1: 'Launch now', row2: 'Wait', col1: 'Promote', col2: 'Keep quiet', description: '' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, N, G); check(`R8 ${truth ? 'true' : 'false'} "X option is better"`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'The startup’s Launch now option is better whether the rival Promotes or Keeps quiet, while the rival’s Promotion option is better whether the startup Launches now or Waits.');
  for (const noun of ['', ' option', ' choice', ' strategy', ' action', ' move']) for (const [opp, frame] of [['Promote', 'against Promote'], ['', 'whether B plays Promote or Keep quiet']]) {
    row(false, `The startup’s Launch now${noun} is better ${frame}.`); row(true, `The startup’s Wait${noun} is better ${frame}.`);
    if (opp) { row(true, `A’s Wait${noun} pays 1 ${frame}.`); row(false, `A’s Launch now${noun} pays 1 ${frame}.`); }
  }
}

// ── R9: players who share a label are told apart by the owner the sentence names ──
// Real records (the first two rows), false: A gets 2 from North and -9 from South against South; at Premium B gets 1 from Premium and -5 from Discount.
{
  const N = { name: 'X', row1: 'North route', row2: 'South route', col1: 'North route', col2: 'South route', description: '' }, D = { ...N, row1: 'Premium bid', row2: 'Discount bid', col1: 'Premium bid', col2: 'Discount bid' };
  const row = (truth: boolean, s: string, g: GamePayoffs, l = N) => { const i = validateProseDirections(s, l, g); check(`R9 ${truth ? 'true' : 'false'} shared-label preference`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'A favors the South route against B’s South route and the North route against B’s North route, while B favors the South route against A’s North route and the North route against A’s South route.', { a11: -7, a12: 2, a21: 6, a22: -9, b11: -9, b12: 6, b21: 7, b22: 1 });
  row(false, 'B likewise prefers Discount bid to Premium against either A’s bid, making Discount and Discount the sole equilibrium.', { a11: 3, a12: -5, a21: 5, a22: -4, b11: 1, b12: -5, b21: -8, b22: -7 }, D);
  // Real, true: B gets 8 against -5 at Main and -1 against -4 at Detour, A 8 against -8 and -5 against -7.
  row(true, 'For each leader, the main route is better regardless of the other’s choice: for A it pays 8 rather than -8 against B’s main route and -5 rather than -7 against B’s detour, while for B it pays 8 rather than -5 against A’s main route and -1 rather than -4 against A’s detour.',
    { a11: 8, a12: -5, a21: -8, a22: -7, b11: 8, b12: -5, b21: -1, b22: -4 }, { ...N, row1: 'Main route', row2: 'Detour', col1: 'Main route', col2: 'Detour' });
  const rnd = seededRandom(2209), v = () => Math.floor(rnd() * 11) - 5, R = [N.row1, N.row2];
  for (let i = 0; i < 300; i++) {
    const g = commitPayoffs({ a11: v(), a12: v(), a21: v(), a22: v(), b11: v(), b12: v(), b21: v(), b22: v() }), dif = { A: [g.a11 - g.a21, g.a12 - g.a22], B: [g.b11 - g.b12, g.b21 - g.b22] };
    for (const [P, Q] of [['A', 'B'], ['B', 'A']] as const) for (const o of [0, 1]) {
      const [x, y] = [R[o], R[1 - o]], d = dif[P].map((z) => (o ? -z : z));
      for (const f of [0, 1]) if (d[f]) for (const s of [`${P} prefers the ${x} to the ${y} against ${Q}’s ${R[f]}.`, `${P} does better with the ${x} when ${Q} takes the ${R[f]}.`, `The ${x} is better for ${P} against ${Q}’s ${R[f]}.`]) row(d[f] > 0, s, g);
      if (d[0] && d[1]) row(d[0] > 0 && d[1] > 0, `${P} prefers the ${x} whether ${Q} chooses the ${R[0]} or the ${R[1]}.`, g);
    }
  }
}

// ── R10: "both players are pinned to their dominant options" gives each player a dominant option ──
// Real record (the first row), false: Patch Now is dominant for A (-4 > -6, -5 > -9); B gets 2 against 1 at Patch Now but 1 against 6 at Monitor.
{
  const ONE: GamePayoffs = { a11: -4, a12: -5, a21: -6, a22: -9, b11: 2, b12: 1, b21: 1, b22: 6 }, TWO: GamePayoffs = { a11: 4, a12: 2, a21: 1, a22: 0, b11: 3, b12: 1, b21: 5, b22: 2 }, WEAK: GamePayoffs = { ...TWO, b21: 5, b22: 5 };
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, L, g).filter((x) => /both players/.test(x)); check(`R10 ${truth ? 'true' : 'false'} dominant option for both`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const s of ['The payoff surfaces are warped by this interaction, but there is no interior joint flat spot; the equilibrium lies at a corner where both players are pinned to their dominant options.',
    'Both players have a dominant strategy.', 'Each player has a dominant option.', 'A and B both have dominant strategies.', 'The equilibrium is the corner where both players use those dominant options.']) { row(true, s, TWO); row(false, s, ONE); row(false, s, WEAK); }
  row(true, 'Both players have a weakly dominant strategy.', WEAK); row(false, 'Both players have a weakly dominant strategy.', ONE);
  for (const s of ['Not both players have a dominant option.', 'It would help if both players had a dominant option.', 'Both players mix, since neither has a dominant option.', 'Each player lacks a dominant option.']) row(true, s, ONE);
}

// ── R11: "against Beta, each firm prefers Alpha" is a claim about both players when they share both labels ──
// Real record (the first row), false: against Beta A gets 8 from Alpha and 9 from Beta; against Alpha both do better with Alpha (7 > -3, 3 > -7).
{
  const N = { name: 'X', row1: 'Alpha', row2: 'Beta', col1: 'Alpha', col2: 'Beta', description: '' };
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, N, g); check(`R11 ${truth ? 'true' : 'false'} claim about each player`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'Neither standard is always best: against Beta, each firm prefers Alpha, while against Alpha, each prefers Beta.', { a11: 7, a12: 8, a21: -3, a22: 9, b11: 3, b12: -7, b21: -4, b22: 8 });
  const rnd = seededRandom(2211), v = () => Math.floor(rnd() * 11) - 5, R = [N.row1, N.row2]; let both = 0;
  for (let i = 0; i < 400; i++) {
    const g = commitPayoffs({ a11: v(), a12: v(), a21: v(), a22: v(), b11: v(), b12: v(), b21: v(), b22: v() }), dA = [g.a11 - g.a21, g.a12 - g.a22], dB = [g.b11 - g.b12, g.b21 - g.b22];
    for (const o of [0, 1]) for (const f of [0, 1]) {
      const t = (o ? -dA[f] : dA[f]) > 0 && (o ? -dB[f] : dB[f]) > 0; if (t) both++;
      for (const s of [`Against ${R[f]}, each firm prefers ${R[o]}.`, `Each firm prefers ${R[o]} when its rival chooses ${R[f]}.`, `Both do better with the ${R[o]} against ${R[f]}.`]) row(t, s, g);
    }
  }
  check('R11 reach: claims true of both', both > 200, String(both));
}

// ── R12: "indifferent between X and Y whether B chooses P or Q" ties X and Y in both columns (H1 rewrote that "or" to "and") ──
{
  const N = { name: 'X', row1: 'Premium', row2: 'Budget', col1: 'Online', col2: 'Retail', description: '' };
  const rnd = seededRandom(2212), v = () => Math.floor(rnd() * 3) - 1; let ties = 0;
  for (let i = 0; i < 300; i++) {
    const g = (i ? { a11: v(), a12: v(), a21: v(), a22: v(), b11: v(), b12: v(), b21: v(), b22: v() } : { a11: 5, a12: 3, a21: 5, a22: 1, b11: 2, b12: 4, b21: 6, b22: 1 }) as GamePayoffs, t = g.a11 === g.a21 && g.a12 === g.a22;
    if (t) ties++;
    for (const s of ['A is indifferent between Premium and Budget whether B chooses Online or Retail.', 'A is indifferent between Premium and Budget no matter whether B plays Online or Retail.', 'A never cares whether it plays Premium or Budget.']) {
      const bad = validateProseDirections(s, N, g); check(`R12 ${t ? 'true' : 'false'} tie against both options`, (bad.length === 0) === t, `${s} ${JSON.stringify(g)} :: ${bad.join(' | ')}`);
    }
  }
  check('R12 reach: games tied in both columns', ties > 10, String(ties));
}

// ── H2: a count or a share of the rounds is a stated mix ("one out of four times", "in one of every four rounds") ──
// By hand: MIX has x* = 0.4 (Cooperate) and y* = 0.75 (Advance); A is level at y = 0.75 and prefers Cooperate above it.
{
  const M = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 }), judge = (s: string, truth: boolean, what: string) => check(`H2 ${what} (${truth ? 'true stands' : 'false flags'})`, (validateProseDirections(s, L, M).length === 0) === truth, s);
  const W = ['', 'one', 'two', 'three', 'four', 'five'], S = (n: number) => (n === 1 ? '' : 's');
  const FORMS: ((a: string, b: string, n: number) => string)[] = [(a, b) => `${a} out of ${b} times`, (a, b) => `${a} out of every ${b} times`, (a, b, n) => `${a} time${S(n)} out of ${b}`, (a, b, n) => `${a} time${S(n)} in every ${b}`, (a, b) => `${a} in ${b}`, (a, b) => `${a} out of every ${b}`, (a, b) => `${a} in ${b} times`, (a, b) => `in ${a} of every ${b} rounds`, (a, b) => `in ${a} out of ${b} rounds`,
    (a, b) => `on ${a} of every ${b} occasions`, (a, b, n) => `${n === 1 ? 'once' : n === 2 ? 'twice' : `${a} times`} every ${b} rounds`, (a, b, n) => `${a} round${S(n)} in ${b}`, (a, b) => `with a ${a}-in-${b} chance`, (a, b) => `with probability ${a} in ${b}`];
  for (const f of FORMS) for (const [a, b] of [[1, 4], [3, 4], [2, 5], [3, 5]]) for (const w of [true, false]) {
    const q = f(w ? W[a] : `${a}`, w ? W[b] : `${b}`, a), r = a / b;
    for (const [P, X, p] of [['B', 'Advance', 0.75], ['B', 'Retreat', 0.25], ['A', 'Cooperate', 0.4], ['A', 'Defect', 0.6]] as const) { judge(`${P} plays ${X} ${q}.`, r === p, 'an affirmed count'); judge(`${P} does not play ${X} ${q}.`, r !== p, 'a denied count'); }
    if (!/^(?:in|on|with)/.test(q)) { judge(`B plays Advance at least ${q}.`, r <= 0.75, 'a bounded count'); judge(`B plays Advance less than ${q}.`, false, 'a bounded count'); judge(`A plays Defect at most ${q}.`, r >= 0.6, 'a bounded count'); }
    judge(`If B plays Advance ${q}, A is indifferent.`, r === 0.75, 'a count as a frame'); judge(`If B plays Advance ${q}, A prefers Defect.`, r < 0.75, 'a count as a frame');
  }
  for (const [s, t] of [['One out of four times, B plays Advance.', false], ['Three out of four times, B plays Advance.', true], ['70% of the time, B plays Advance.', false], ['75% of the time, B plays Advance.', true], ['In 25% of rounds, B plays Advance.', false], ['B plays Advance in 25% of the rounds.', false], ['B plays Advance in 75% of all rounds.', true],
    ['B plays Advance 1/4 of the time.', false], ['B plays Advance 3/4 of the time.', true], ['B plays Advance three-fourths of the time.', true], ['B plays Advance one fourth of the time.', false], ['B plays Advance a tenth of the time.', false], ['B plays Advance every other round.', false], ['B plays Retreat every fourth round.', true], ['Most of the time, B plays Retreat.', false], ['Most of the time, B plays Advance.', true],
    ['B plays Advance and Retreat in the ratio 1:3.', false], ['B plays Advance and Retreat in a 3-to-1 ratio.', true], ['A plays Cooperate and Defect with odds 3 to 2.', false], ['A plays Cooperate and Defect with odds 2 to 3.', true], ['B plays Retreat with odds 1 to 3.', true]] as [string, boolean][]) judge(s, t, 'a share, an order or a ratio');
  for (const q of ['one out of four', '1 out of 4', 'three out of every four', 'one in four', 'one of every four']) for (const s of [`Advance wins ${q} audits.`, `B plays Advance, which wins ${q} audits.`, `Advance fails ${q} times in the field.`, `B plays Advance because ${q} customers want it.`, `Advance serves ${q} customers.`]) judge(s, true, 'a count of something else');
  for (const s of ['B chooses one of two options, Advance or Retreat.', 'B plays Advance in two of the four cells.', 'A does better with Defect in one of two cases.', 'B plays Advance twice in one season.', 'B plays Advance two times in a row.', 'B plays Advance one round in two minutes.', 'B plays Advance one to three times in four.', 'B plays Advance and Retreat, 3 and 1 seasons old.']) judge(s, true, 'a count of something else');
}

// ── S18c: payoff FIGURES in prose are held to the cell the sentence names ──────────────────────────────────────
// Before S18c only "N against X" and "N rather than M against X" were read: "A gets 5 from Defect", "B earns 9" and
// "Defect and Retreat yields payoffs 7 and 8" passed. Each true sentence has a false twin that differs only in a figure,
// and each figure was read off the hand-written matrix (MIX cells: A 1 0 / 0 3, B 0 3 / 2 0), never off the code.
{
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 });
  const CA = commitPayoffs({ a11: 4, a12: 1, a21: 4, a22: 1, b11: 0, b12: 3, b21: 2, b22: 0 });     // A ties in each column
  const CON = commitPayoffs({ a11: 2, a12: 2, a21: 2, a22: 2, b11: -1, b12: -1, b21: -1, b22: -1 });
  const HL = commitPayoffs({ a11: -8, a12: -5, a21: 3, a22: -6, b11: 6, b12: 6, b21: 4, b22: 0 });  // gold dataset_ties row
  const LHL = { name: 'X', row1: 'Helicopter', row2: 'Convoy', col1: 'Coastal depot', col2: 'Inland depot', description: '' };
  const LH = { name: 'X', row1: 'Big launch', row2: 'Small launch', col1: 'Advertise', col2: 'Stay quiet', description: '' };
  const H2 = commitPayoffs({ a11: 3, a12: -4, a21: 0, a22: -1, b11: 9, b12: 9, b21: -1, b22: 3 });   // pure NE pay 3,9 and -1,3
  const T: [string, string, GamePayoffs, typeof L?][] = [   // [true, false twin, game, labels]
    ['Against Retreat, A gets 3 from Defect rather than 0 from Cooperate.', 'Against Retreat, A gets 5 from Defect rather than 0 from Cooperate.', MIX],
    ['Once B chooses Retreat, A gets 3 from Defect rather than 0 from Cooperate.', 'Once B chooses Retreat, A gets 3 from Defect rather than 2 from Cooperate.', MIX],
    ['Against Cooperate, B earns 3 from Retreat rather than 0 from Advance.', 'Against Cooperate, B earns 2 from Retreat rather than 0 from Advance.', MIX],
    ['When B plays Retreat, A earns 3 with Defect rather than 0 with Cooperate.', 'When B plays Retreat, A earns 3 with Defect rather than 2 with Cooperate.', MIX],
    ['Against Retreat, A gets three from Defect rather than zero from Cooperate.', 'Against Retreat, A gets five from Defect rather than zero from Cooperate.', MIX],
    ['At Cooperate with Retreat, A receives 0 and B receives 3.', 'At Cooperate with Retreat, A receives 1 and B receives 3.', MIX],
    ['At Cooperate and Advance, A receives 1; at Defect and Retreat, A receives 3.', 'At Cooperate and Advance, A receives 1; at Defect and Retreat, A receives 1.', MIX],
    ["At Defect and Retreat, B's payoff is 0.", "At Defect and Retreat, B's payoff is 3.", MIX],
    ["At Defect, B's payoff is 2 rather than its 0 with Retreat.", "At Defect, B's payoff is 2 rather than its 3 with Retreat.", MIX],
    ['When B plays Retreat, A gets 3, so Cooperate is worse.', 'When B plays Retreat, A gets 1, so Cooperate is worse.', MIX],
    ['If A deviated to Cooperate against Retreat, A would get 0.', 'If A deviated to Cooperate against Retreat, A would get 3.', MIX],
    ['A gets 3 with Defect and Retreat.', 'A gets 7 at Defect and Retreat.', MIX], ['B earns 3 against Cooperate.', 'B earns 9.', MIX],
    ['If both pick Defect and Retreat, the payoffs are 3 and 0.', 'If both pick Defect and Retreat, the payoffs are 3 and 2.', MIX],
    ['The outcome Defect and Retreat yields payoffs 3 and 0.', 'The outcome Defect and Retreat yields payoffs 0 and 3.', MIX],
    ['At the equilibrium A earns 0.75 and B earns 1.2 on average.', 'At the equilibrium A earns 2 and B earns 1.2 on average.', MIX],
    ['At the equilibrium A earns 3/4 on average.', 'At the equilibrium A earns 2/3 on average.', MIX],
    ['When B plays Advance, A receives 4 from either option.', 'When B plays Advance, A receives 1 from either option.', CA],
    ['B earns 3 against Cooperate.', 'When B plays Retreat, A receives 3 from either option.', MIX], // MIX: 3 is ONE of 0 / 3
    ['A always receives 2 and B always receives -1.', 'A always receives 2 and B always receives 1.', CON],
    ['A always receives 2.', 'A always receives 3 and B always receives 0.', CON], ['B earns 3 against Cooperate.', 'A always receives 3.', MIX], // 3 is ONE of A's cells
    ['Once B plays Retreat, A gets 3, leaving Cooperate behind.', 'Once B plays Retreat, A gets 1, leaving Cooperate behind.', MIX], // only the comma ends the clause
    ['Against Retreat, Plan B earns 3.', 'Against Retreat, Plan B earns 2.', MIX, { name: 'X', row1: 'Plan A', row2: 'Plan B', col1: 'Advance', col2: 'Retreat', description: '' }],
    ['A Big launch with Stay quiet gives A a payoff of -4 and B a payoff of 9.', 'A Big launch with Stay quiet gives A a payoff of -1 and B a payoff of 3.', H2, LH],
    ['At one equilibrium, A uses the Helicopter while B runs the Inland depot: A gets -5 rather than -6 by staying with the Helicopter, while B scores 6 at either depot and gains nothing by switching.', // gold verbatim
      'At one equilibrium, A uses the Helicopter while B runs the Inland depot: A gets -5 rather than -7 by staying with the Helicopter.', HL, LHL],
  ];
  for (const [t, f, g, l] of T) {
    const is = validateProseDirections(t, l ?? L, g);
    check('S18c a true payoff figure stands', is.length === 0, `${t} :: ${is.join(' | ')}`);
    check('S18c its false twin flags', validateProseDirections(f, l ?? L, g).length > 0, f);
  }
  // Not payoff claims: a difference, a count, a stated mix (any blend is reachable), an option named "Plan B".
  for (const [s, l] of [['A gets 2 more from Defect than from Cooperate when B plays Retreat.', L], ['A makes 2 moves.', L], ['B mixes, so A earns 0.9 in expectation.', L],
    ['Plan B earns A 3 against Retreat.', { name: 'X', row1: 'Plan A', row2: 'Plan B', col1: 'Advance', col2: 'Retreat', description: '' }]] as [string, typeof L][])
    check('S18c a figure that is no payoff claim stands', validateProseDirections(s, l, MIX).length === 0, s);
  // S18d: an OPTION as subject pays its own player (78 real sentences: "Launch pays 9 rather than -1 against Fund"), a list
  // goes on with the same subject, and "3 points less" / "2 over Cooperate" are differences, never levels.
  const FL = commitPayoffs({ a11: -4, a12: -4, a21: 7, a22: -1, b11: 5, b12: 4, b21: 9, b22: -8 });   // gold dataset row
  const LFL = { name: 'X', row1: 'Pilot Launch', row2: 'Full Launch', col1: 'National Campaign', col2: 'Local Campaign', description: '' };
  const PB = { name: 'X', row1: 'Plan A', row2: 'Plan B', col1: 'Advance', col2: 'Retreat', description: '' };
  for (const [t, f, g, l] of [
    ['Against Retreat, Defect earns 3.', 'Against Retreat, Defect earns 2.', MIX], ['Retreat earns 3 when A plays Cooperate.', 'Retreat earns 2 when A plays Cooperate.', MIX],
    ['Defect earns B 2 against Advance.', 'Defect earns B 3 against Advance.', MIX], ['Against Retreat, Plan B earns 3.', 'Against Retreat, Plan B earns 2.', MIX, PB],
    ['The Convoy pays 3 against Coastal depot.', 'The Convoy pays 4 against Coastal depot.', HL, LHL],
    ['With Defect, A gets 3 against Retreat and 0 against Advance.', 'With Defect, A gets 3 against Retreat and 1 against Advance.', MIX],
    ['Defect earns 0 against Advance and 3 against Retreat.', 'Defect earns 0 against Advance and 2 against Retreat.', MIX],
    ['For A, Full Launch pays 7 against National Campaign and -1 against Local Campaign.', 'For A, Full Launch pays 7 against National Campaign and -4 against Local Campaign.', FL, LFL],
    ['For B, Full Launch pays 9 against National Campaign.', 'For B, Full Launch pays 7 against National Campaign.', FL, LFL],   // 7 is A's, 9 is B's
    ["A's Full Launch pays 7 against National Campaign.", "A's Full Launch pays 9 against National Campaign.", FL, LFL],
    ['Full Launch pays 7 rather than -4 against National Campaign and -1 against Local Campaign.', 'Full Launch pays 7 rather than -4 against National Campaign and -4 against Local Campaign.', FL, LFL],
  ] as [string, string, GamePayoffs, typeof L?][]) {
    const is = validateProseDirections(t, l ?? L, g);
    check('S18d an option or list payoff figure stands', is.length === 0, `${t} :: ${is.join(' | ')}`);
    check('S18d its false twin flags', validateProseDirections(f, l ?? L, g).length > 0, f);
  }
  // Each would flag if read as a level: (C,R) pays A 0, and 2 is no cell of Retreat's column; a second subject ends a list.
  for (const s of ['Against Retreat, A gets 2 points less from Cooperate.', 'Against Retreat, Cooperate earns A 3 points less than Defect.',
    'Against Retreat, A gets 2 over Cooperate by playing Defect.', 'A gets 3 against Retreat and B gets 0 and 2 against Advance.', 'Retreat against Defect earns 0.'])
    check('S18d a difference or foreign figure stands', validateProseDirections(s, L, MIX).length === 0, s);
  // S23: "Retreat against Defect earns 2" stood here unread; B's Retreat pays 0 there (A's Defect 3), so it is false either way.
  check('S23 a frame-interposed figure is judged as its own option', validateProseDirections('Retreat against Defect earns 2.', L, MIX).length > 0, 'Retreat against Defect earns 2.');
}

// ── S19: a stated opponent MIX is judged at that mix; a best reply pairs with the frame in its own segment ────────────
// MIX: A's E[C]-E[D] = 4y-3 (ties only at y = 0.75), B's E[Ad]-E[R] = 2-5x (ties only at x = 0.4), worked by hand from the
// cells, not the code. Twins differ only in the figure or the option, so neither side passes by the other's accident.
{
  const MIX = commitPayoffs({ a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 });
  const L = { name: 'X', row1: 'Cooperate', row2: 'Defect', col1: 'Advance', col2: 'Retreat', description: 'A and B choose.' };
  const dir = (s: string, g = MIX, l: typeof L = L) => validateProseDirections(s, l, g);
  const gate = (prose: string) => {   // server.ts assess + validateReport, as shipped
    const rep: any = { claimedEquilibria: [{ type: 'mixed', x: 0.4, y: 0.75 }], prose, suggestedScenario: L, proseClaims: { equilibriumActions: [], bestReplies: [] } };
    const v = validateReport(rep, MIX), pc = validateProseClaims(rep.proseClaims, prose, MIX, computeAllNE(MIX), hasEquilibriumContinuum(MIX), L);
    return [...(v.ok ? [] : v.checks.filter((c: string) => /FAIL/.test(c))), ...pc.issues, ...dir(prose)];
  };
  // S19a: a preference under a mixed frame. [true, false twin].
  for (const [t, f] of [
    ['If B plays Advance 50% of the time, A prefers Defect.', 'If B plays Advance 50% of the time, A prefers Cooperate.'],
    ['If B plays Advance 90% of the time, A prefers Cooperate.', 'If B plays Advance 90% of the time, A prefers Defect.'],
    ['When B plays Advance with probability 0.5, Defect is better for A.', 'When B plays Advance with probability 0.5, Cooperate is better for A.'],
    ['When B plays Retreat 80% of the time, A prefers Defect.', 'When B plays Retreat 80% of the time, A prefers Cooperate.'],
    ['If A plays Cooperate 20% of the time, B prefers Advance.', 'If A plays Cooperate 20% of the time, B prefers Retreat.'],
    ['If A plays Cooperate 60% of the time, B does better with Retreat.', 'If A plays Cooperate 60% of the time, B does better with Advance.'],
    ['If B plays Advance half the time, A prefers Defect.', 'If B plays Advance half the time, A prefers Cooperate.'],
    ['If B plays Advance more than 80% of the time, A prefers Cooperate.', 'If B plays Advance more than 60% of the time, A prefers Cooperate.'],
    ['If B plays Advance less than 70% of the time, A prefers Defect.', 'If B plays Advance less than 70% of the time, A prefers Cooperate.'],
    ['If B puts 90% on Advance, A prefers Cooperate.', 'If B puts 90% on Advance, A prefers Defect.'],
    ['If B plays Advance three-quarters of the time, A is indifferent.', 'If B plays Advance two-thirds of the time, A is indifferent.'],
    ['Against Advance played with probability 0.9, A prefers Cooperate.', 'Against Advance played with probability 0.9, A prefers Defect.'],
    ['A prefers Defect when B plays Advance 50% of the time.', 'A prefers Cooperate when B plays Advance 50% of the time.'],
    ['A prefers Cooperate when B plays Advance with probability 0.9.', 'A prefers Defect when B plays Advance with probability 0.9.'],
  ]) {
    check('S19a a true preference under a stated mix stands', dir(t).length === 0, `${t} :: ${dir(t).join(' | ')}`);
    check('S19a its false twin flags', dir(f).length > 0, f);
  }
  // S19b: the same claims through the whole production gate, incl. expected-payoff figures and the boundary (y* = 0.75).
  for (const [s, t] of [
    ['If B plays Advance 75% of the time, A prefers Cooperate.', false], ['If B plays Advance 76% of the time, A prefers Cooperate.', true],
    ['If B plays Advance 74% of the time, A prefers Cooperate.', false], ['If B plays Advance 74% of the time, A prefers Defect.', true],
    ['If B plays Advance 75% of the time, A is indifferent.', true], ['If B plays Advance 70% of the time, A is indifferent.', false],
    ['If B plays Advance 75% of the time, Cooperate or Defect suits A equally.', true],
    ['If B plays Advance 50% of the time, A gets 1.5 rather than 0.5 by playing Defect.', true], ['If B plays Advance 50% of the time, A gets 2 rather than 0.5 by playing Defect.', false],
    ['If B plays Advance 50% of the time, A prefers Defect, which pays 1.5 rather than 0.5.', true], ['If B plays Advance 50% of the time, A prefers Defect, which pays 3 rather than 0.', false],
    ['If B plays Advance 50% of the time, A gets 1.5 from Defect.', true], ['If B plays Advance 50% of the time, A gets 0.5 from Cooperate.', true],
    ['If B plays Advance 50% of the time, A gets 1 from Cooperate.', false], ['If A plays Cooperate 50% of the time, B gets 1.5 from Retreat.', true],
    ['If A plays Cooperate 50% of the time, B prefers Retreat.', true], ['If A plays Cooperate 50% of the time, B prefers Advance.', false],
    ['If A plays Cooperate at least 40% of the time, B prefers Retreat.', false], ['If A plays Cooperate more than 40% of the time, B prefers Retreat.', true],
    ['If A plays Cooperate at most 40% of the time, B prefers Advance.', false], ['If A plays Cooperate less than 40% of the time, B prefers Advance.', true],
    ['If A plays Defect 70% of the time, B prefers Advance.', true], ['If A plays Defect 70% of the time, B prefers Retreat.', false],
    ['If B plays Retreat a quarter of the time, A is indifferent.', true], ['If B plays Retreat a third of the time, A is indifferent.', false],
    ['If B plays Advance with probability 3/4, A is indifferent.', true], ['If B plays Advance with probability 0.75, A prefers Cooperate.', false],
    ['If B plays Advance about 75% of the time, A is indifferent.', true], ['If B plays Advance 75.5% of the time, A prefers Cooperate.', true],
    ['If B plays Advance 74.5% of the time, A prefers Cooperate.', false], ['If A plays Cooperate exactly 40% of the time, B prefers Retreat.', false],
  ] as [string, boolean][]) check(`S19b the production gate ${t ? 'passes a true' : 'flags a false'} mixed-frame claim`, (gate(s).length === 0) === t, `${s} :: ${gate(s).join(' | ')}`);
  // S19e: every way real and plausible prose states the frame q(Advance) = 0.5, where Defect is strictly better for A.
  for (const fr of ['If B plays Advance 1 time in 2', 'If B plays Advance one time out of two', 'If B plays Advance in half of the rounds',
    "If B's probability of Advance is 0.5", "If B's probability of playing Advance is 50%", 'If the probability that B plays Advance is 0.5',
    'If B plays Advance with 50% probability', 'If B plays Advance with a probability of 0.5', 'If B chooses Advance with a 50% chance',
    'If there is a 50% chance that B plays Advance', 'If B plays Advance at a rate of 0.5', 'If B puts weight 0.5 on Advance',
    'If B puts probability 0.5 on Advance', 'If B randomizes evenly between Advance and Retreat', 'If B mixes 50-50 between Advance and Retreat',
    'If B splits evenly between Advance and Retreat', 'If B plays Advance and Retreat equally often', 'If B flips a fair coin between Advance and Retreat',
    'If B plays Advance as often as Retreat', 'If B plays Advance 50 percent of the time', 'If B plays Advance fifty percent of the time',
    'If B plays Advance 1/2 of the time', 'If B plays Advance with probability 1/2', 'If B picks Advance in 50% of games',
    'If B plays Retreat with probability 0.5', 'If B uses Advance with odds of one in two', 'If B leans 50/50 between Advance and Retreat',
    'Facing a B who plays Advance half the time', 'Against a 50-50 mix of Advance and Retreat', 'Against an even mix of Advance and Retreat']) {
    check('S19e a true preference under each mix wording stands', dir(`${fr}, A prefers Defect.`).length === 0, `${fr} :: ${dir(`${fr}, A prefers Defect.`).join(' | ')}`);
    for (const tail of ['A prefers Cooperate.', 'A is indifferent.']) check('S19e a false claim under each mix wording flags', dir(`${fr}, ${tail}`).length > 0, `${fr}, ${tail}`);
  }
  // S19f: bare indifference under a mix (point, denial, hedge, bound, several claims, causal and facing-who frames).
  for (const [s, t] of [
    ['A is indifferent when B plays Advance 75% of the time.', true], ['A is indifferent when B plays Advance half the time.', false],
    ['If B plays Advance 1 time in 4, A is not indifferent.', true], ['If B plays Advance 3 times in 4, A is not indifferent.', false],
    ['If B plays Advance about 75% of the time, A is not indifferent.', true],
    ['If B plays Advance more than 60% of the time, A is indifferent.', false], ['If B plays Advance at least 75% of the time, A prefers Cooperate.', false],
    ['If A plays Cooperate 40% of the time, B is indifferent, and if B plays Advance 75% of the time, A is indifferent.', true],
    ['If A plays Cooperate 40% of the time, B is indifferent, and if B plays Advance 50% of the time, A is indifferent.', false],
    ['If A plays Cooperate 50% of the time, B is indifferent, and if B plays Advance 75% of the time, A is indifferent.', false],
    ['B is indifferent when A plays Defect three-fifths of the time.', true], ['B is indifferent when A plays Defect two-fifths of the time.', false],
    ['B’s mix of Advance three-quarters of the time leaves A indifferent.', true], ['B playing Advance one time in two leaves A indifferent.', false],
    ['If the probability that B plays Retreat is 0.25, A is indifferent.', true], ['If the probability that B plays Retreat is 0.5, A is indifferent.', false],
    ['Facing a B who plays Advance three times out of four, A is indifferent.', true], ['Facing a B who plays Advance one time in four, A is indifferent.', false],
    ['A is indifferent between Cooperate and Defect when B plays Advance with probability 3/4.', true],
    ['A is indifferent between Cooperate and Defect when B plays Advance with probability 1/2.', false],
    // S19i: a ", and" sub-clause's shelf word belongs to its own figure; without one it still covers the first.
    ['If B plays Advance 50% of the time, A prefers Defect, and A is indifferent only when B plays Advance 75% of the time.', true],
    ['If B plays Advance 75% of the time, A prefers Defect, and if B plays Advance 50% of the time, A is indifferent.', false],
    ['When B plays Advance half of the time, A gets the same from both options, and A’s surface is a level shelf.', false],
  ] as [string, boolean][]) check(`S19f ${t ? 'a true' : 'a false'} indifference under a mix is judged`, (dir(s).length === 0) === t, `${s} :: ${dir(s).join(' | ')}`);
  // S19j: ranges and "or more" are bounds held throughout; a bare figure qualifying something else ("50% more effort")
  // is no mix; "with 0.9" is; a frame across a claim-free boundary still frames; "unless/except X" names all BUT X.
  for (const [s, t] of [
    ['If B plays Advance with probability 0.9, A prefers Cooperate.', true], ['If B plays Advance with probability 0.9, A prefers Defect.', false],
    ['If B plays Advance with 0.5, A prefers Defect.', true], ['If B plays Advance with 0.5, A prefers Cooperate.', false],
    ['If B plays Advance at 0.9, A prefers Cooperate.', true], ['If B plays Advance at 0.9, A prefers Defect.', false],
    ['If B plays Advance with 0.5 seconds of delay, A prefers Cooperate.', true], ['Against Retreat 0.1 is the margin: A prefers Defect.', true],
    ['If B plays Retreat 0, A prefers Defect.', true], ['When B plays Retreat 0, A prefers Defect.', true],   // a bare figure is no probability
    // The nearest frame before the claim, not the segment's first: the Advance clause states a payoff, the Retreat one frames.
    ['If B plays Advance, A gets 1 from Cooperate, and if B plays Retreat, A prefers Defect.', true],
    ['If B plays Advance, A gets 1 from Cooperate, and if B plays Retreat, A prefers Cooperate.', false],
    ['If B plays Advance with 50% more effort, A prefers Cooperate.', true], ['If B plays Advance at 50% higher cost, A prefers Cooperate.', true],
    ['If B plays Advance for 50% of the payoff, A prefers Cooperate.', true], ['If B plays Advance 50% of the time, A prefers Cooperate.', false],
    ['If B plays Advance 50-60% of the time, A prefers Defect.', true], ['If B plays Advance 50-80% of the time, A prefers Defect.', false],
    ['If B plays Advance between 50% and 60% of the time, A prefers Defect.', true], ['If B plays Advance between 50% and 60% of the time, A prefers Cooperate.', false],
    ['If B plays Advance between a third and a half of the time, A prefers Defect.', true], ['If B plays Advance between a third and a half of the time, A prefers Cooperate.', false],
    ['If B plays Advance 50% to 60% of the time, A prefers Defect.', true], ['If B plays Advance 50% to 60% of the time, A prefers Cooperate.', false],
    ['If B plays Advance 50 to 60% of the time, A prefers Defect.', true], ['If B plays Advance 50 to 60% of the time, A prefers Cooperate.', false],
    ['If B plays Advance from 50% to 60% of the time, A prefers Defect.', true], ['If B plays Advance from 50% to 60% of the time, A prefers Cooperate.', false],
    ['If B plays Advance between 50% and roughly 60% of the time, A prefers Defect.', true], ['If B plays Advance 50 to 60 percent of the time, A prefers Defect.', true],
    ['If B plays Advance 5-6 times in 10, A prefers Defect.', true], ['If B plays Advance 5-9 times in 10, A prefers Defect.', false],
    ['If B plays Advance between 70% and 80% of the time, A is not indifferent.', true], ['If B plays Advance 70-80% of the time, A is indifferent.', false],
    ['If B plays Advance 80% or more of the time, A prefers Cooperate.', true], ['If B plays Advance 75% or more of the time, A is indifferent.', false],
    ['If B plays Advance 70% or less of the time, A prefers Defect.', true], ['If B plays Advance 70% or less of the time, A prefers Cooperate.', false],
    ['If B plays Advance 75% of the time, A prefers Cooperate or Defect.', true], ['If B plays Advance at least 75% of the time, A prefers Cooperate or Defect.', false],
    ['Against Retreat, the payoffs are clear; A prefers Defect.', true], ['Against Retreat, the payoffs are clear; A prefers Cooperate.', false],
    ['Against Retreat: A prefers Defect.', true], ['Against Retreat: A prefers Cooperate.', false],
    ['A is never indifferent unless B plays Advance 75% of the time.', true], ['A is not indifferent except when B plays Advance 75% of the time.', true],
    ['Except when B plays Advance 75% of the time, A is not indifferent.', true], ['Unless B plays Advance, A prefers Defect.', true],
    ['Except against Advance, A prefers Defect.', true], ['A prefers Defect unless B plays Advance.', true], ['Against Advance, A prefers Defect.', false],
    // A range crossing y* fails though its high end alone holds; "8-9 times in 10" is 0.8-0.9, not 0.08-0.9; a hedged
    // high end is still a range end (read as "some mix", the false twin would pass); "with 0 in reserve" is no probability.
    ['If B plays Advance 70-80% of the time, A prefers Cooperate.', false], ['If B plays Advance between 70% and 80% of the time, A prefers Cooperate.', false],
    ['If B plays Advance 8-9 times in 10, A prefers Cooperate.', true], ['If B plays Advance between 50% and roughly 80% of the time, A prefers Defect.', false],
    ['If B plays Retreat with 0 in reserve, A prefers Defect.', true],
    // a change narrative ("from 50% … to 90%") whose far end the range form misses is no claim at its near end
    ['If B shifts Advance from 50% of the time to 90%, A comes to prefer Cooperate.', true], ['If B raises Advance from 50% of the time to nearly always, A prefers Cooperate.', true],
    // A hedged bound is read at its narrower end (0.77 here): the tie at 0.75 is not inside it.
    ['If B plays Advance at least about 75% of the time, A prefers Cooperate.', true], ['If B plays Advance at least about 70% of the time, A prefers Cooperate.', false],
  ] as [string, boolean][]) check(`S19j ${t ? 'a true' : 'a false'} range/bound/complement frame is judged`, (dir(s).length === 0) === t, `${s} :: ${dir(s).join(' | ')}`);
  // A second indifference claim does not reuse the first claim's trailing frame (a pure choice is not 75%).
  for (const s of ['A is indifferent when B plays Advance 75% of the time, and when B plays a pure option, A is not indifferent.',
    'A is indifferent when B plays Advance 75% of the time, and at any pure choice by B, A is not indifferent.'])
    check('S19f a second indifference claim takes no frame from the first', dir(s).length === 0, `${s} :: ${dir(s).join(' | ')}`);
  // A bare fact before an indifference claim is no frame for it: here B's pure equilibrium, then A's mixed one (BoS, 3 NE).
  const BOS = commitPayoffs({ a11: 2, a12: 0, a21: 0, a22: 1, b11: 1, b12: 0, b21: 0, b22: 2 }), LBOS = { name: 'X', row1: 'Opera', row2: 'Ballet', col1: 'Stadium', col2: 'Park', description: '' };
  for (const s of ['In one equilibrium B plays Stadium with probability 1, and in the mixed one A is indifferent.', 'B plays Stadium with probability 1 in one equilibrium, and A is indifferent in the mixed one.'])
    check('S19f a bare fact before an indifference claim does not frame it', dir(s, BOS, LBOS).length === 0, `${s} :: ${dir(s, BOS, LBOS).join(' | ')}`);
  // S19h: real report sentences (verbatim) whose best reply pairs with the frame in its OWN segment. Each true one was
  // flagged by first-frame pairing or by a frame from another segment; each false one is wrong in the matrix shown.
  const G = (a11: number, a12: number, a21: number, a22: number, b11: number, b12: number, b21: number, b22: number) => commitPayoffs({ a11, a12, a21, a22, b11, b12, b21, b22 });
  const Lb = (row1: string, row2: string, col1: string, col2: string) => ({ name: 'X', row1, row2, col1, col2, description: '' });
  const SH: [string, boolean, GamePayoffs, typeof L][] = [
    ["Factory A is trading off Inspect against Waive, but Inspect is better whether B Inspects or Waives; against A's Inspect, B does better with Waive.", true, G(2, 4, -8, -8, -4, 6, -2, -9), Lb('Inspect', 'Waive', 'Inspect', 'Waive')],
    ['Against Open, B does better by choosing Close, and against Close, B does better by choosing Open; against B’s Open, A does better by choosing Close, while against B’s Close, A does better by choosing Close.', true, G(-8, -9, -3, -9, -8, -6, 6, -8), Lb('Open', 'Close', 'Open', 'Close')],
    ['A, however, does better by launching early against Partner, while against Compete, A does better with Launch late.', true, G(6, 1, -9, 4, -1, -2, 8, 6), Lb('Launch early', 'Launch late', 'Partner', 'Compete')],
    ['Against a Full rollout, B does better with Clear than Review, while against Pilot, B does better with Review.', true, G(-4, -3, -4, -3, -4, -9, -3, 5), Lb('Pilot', 'Full rollout', 'Review', 'Clear')],
    ['If B instead runs a Counter-ad, A prefers an Early launch; when B chooses Ignore, however, A gets -9 from either launch date and is indifferent.', true, G(8, -9, 1, -9, -4, 9, -6, 9), Lb('Early launch', 'Late launch', 'Counter-ad', 'Ignore')],
    ['If A chooses Riverside, B’s choice between Morning and Evening is tied; if A chooses Upland, B does better with Morning, while if A chooses Morning, B does better with Morning too.', true, G(4, -4, 4, 2, -8, -8, 1, -3), Lb('Riverside', 'Upland', 'Morning', 'Evening')],
    ['Against Express, B does better with Early Shift, but once A uses Economy, B can use either shift and still receive 0.', true, G(-8, 0, -2, 8, -6, -7, 0, 0), Lb('Express', 'Economy', 'Early Shift', 'Late Shift')],
    ['Firm A is indifferent between Inspect and Ignore against B’s Inspect, but against B’s Ignore A does better with Inspect.', true, G(2, 4, 2, -2, -9, -9, 6, -2), Lb('Inspect', 'Ignore', 'Inspect', 'Ignore')],
    ['Firm A is indifferent between Inspect and Ignore against B’s Inspect, but against B’s Ignore A does better with Ignore.', false, G(2, 4, 2, -2, -9, -9, 6, -2), Lb('Inspect', 'Ignore', 'Inspect', 'Ignore')],
    ['Against A’s Plaza, B prefers the Station, which pays 9 rather than 3 at the Plaza.', false, G(-2, 4, -2, -7, 9, 9, 3, 8), Lb('Plaza', 'Station', 'Plaza', 'Station')],   // 9 vs 9: a tie
    ['Against A’s Station, B prefers the Station.', true, G(-2, 4, -2, -7, 9, 9, 3, 8), Lb('Plaza', 'Station', 'Plaza', 'Station')],
    ['Against A’s Station, B prefers the Plaza.', false, G(-2, 4, -2, -7, 9, 9, 3, 8), Lb('Plaza', 'Station', 'Plaza', 'Station')],
    ['Against A’s Economy Plan, B prefers Premium Plan, while against A’s Premium Plan, B prefers Economy Plan, so each firm’s preferred plan changes with its rival’s choice.', false, G(-3, -4, -3, 6, 3, -8, 5, 9), Lb('Premium Plan', 'Economy Plan', 'Premium Plan', 'Economy Plan')],
    ['Against A’s Economy Plan, B prefers Economy Plan, while against A’s Premium Plan, B prefers Premium Plan.', true, G(-3, -4, -3, 6, 3, -8, 5, 9), Lb('Premium Plan', 'Economy Plan', 'Premium Plan', 'Economy Plan')],
    ['Facing the Rival app, A prefers the Closed suite, which pays 9 rather than 2 for the Open platform.', true, G(9, 2, 0, 9, 0, 2, -2, 9), Lb('Open platform', 'Closed suite', 'Build plugin', 'Rival app')],
    ['Against Pilot, Leo prefers Back, which gives her 2 rather than 1, while against Full Launch he prefers Wait, receiving -6 rather than -9.', true, G(8, 6, 8, -8, 2, 1, -9, -6), Lb('Pilot', 'Full Launch', 'Back', 'Wait')],
    // A frame word in the claim's own segment blocks the earlier frame (verbatim golds; the earlier one pays the other way).
    ['Against Open, A does better with Restriction, while against Restriction A does better with Open; against Open B does better with Restriction, while against Restriction B does better with Open.', true, G(0, 0, 2, -7, 5, 9, 9, -8), Lb('Open', 'Restricted', 'Open', 'Restricted')],
    // A claim-free "while" segment borrows the earlier frame: against A's Bold, B's two campaigns both pay -4 (only this catches it).
    ['Against the Bold campaign, A is indifferent between its campaigns, while B does better by choosing the Bold campaign; against the Conservative campaign, A does better by choosing the Conservative campaign, while B does better by choosing the Conservative campaign.', false, G(-8, 8, -8, 9, -4, -4, 0, 7), Lb('Bold campaign', 'Conservative campaign', 'Bold campaign', 'Conservative campaign')],
  ];
  for (const [s, t, g, l] of SH) check(`S19h ${t ? 'a true' : 'a false'} best reply is judged in its own segment`, (dir(s, g, l).length === 0) === t, `${s} :: ${dir(s, g, l).join(' | ')}`);
  // The frame capture runs on into the claim ("against A’s Full inspection B prefers Open doors"): cut at the subject.
  const DR = G(4, -7, 4, -7, -8, 3, 4, -4), LDR = Lb('Full inspection', 'Light inspection', 'Open doors', 'Close doors');
  for (const [s, t] of [['So against A’s Full inspection B prefers Open doors.', false], ['So against A’s Full inspection B prefers Close doors.', true]] as [string, boolean][])
    check(`S19h a run-on frame still ${t ? 'passes a true' : 'catches a false'} best reply`, t ? dir(s, DR, LDR).length === 0 : dir(s, DR, LDR).some((i) => /best reply/.test(i)), `${s} :: ${dir(s, DR, LDR).join(' | ')}`);

  // S20a: every qualifier on a stated mix or an equilibrium figure. Bounds cross y* = 0.75 (x* = 0.4) on purpose: the
  // figure alone makes each false twin true, so only the bound's direction flags it; a hedged 75% admits the tie.
  const Q: [string, boolean][] = [];
  const GE = ['upwards of', 'upward of', 'no less than', 'not less than', 'a minimum of', 'in excess of', 'well over', 'a little over', 'slightly more than', 'just over', 'well above', 'north of', 'no fewer than', 'greater than', 'beyond', 'at least about', 'over'];
  const LE = ['up to', 'no more than', 'not more than', 'a maximum of', 'just under', 'a little under', 'slightly less than', 'well under', 'well below', 'not over', 'below', 'under', 'south of', 'only up to', 'no higher than'];
  const HD = ['some', 'circa', 'approx.', 'close to', 'near', 'almost', 'about', 'something like', 'on the order of', 'in the region of', 'an estimated', 'a rough', 'just about', 'more or less', 'barely', 'an approximate', 'perhaps', 'on average'];
  for (const q of GE) Q.push([`If B plays Advance ${q} 70% of the time, A prefers Defect.`, false], [`If B plays Advance ${q} 80% of the time, A prefers Cooperate.`, true]);
  for (const q of LE) Q.push([`If B plays Advance ${q} 80% of the time, A prefers Cooperate.`, false], [`If B plays Advance ${q} 70% of the time, A prefers Defect.`, true]);
  for (const q of HD) Q.push([`If B plays Advance ${q} 75% of the time, A is not indifferent.`, true], [`If B plays Advance ${q} 50% of the time, A prefers Cooperate.`, false]);
  for (const [suf, ge] of [['or more', 1], ['or less', 0], ['or above', 1], ['or below', 0], ['and above', 1], ['and below', 0], ['or higher', 1], ['or lower', 0], ['or more often', 1], ['or less often', 0], ['and up', 1], ['or fewer', 0], ['or greater', 1], ['and over', 1], ['and under', 0], ['plus', 1]] as [string, number][])
    for (const fig of [(f: number) => `${f}% ${suf} of the time`, (f: number) => `${f}% of the time ${suf}`])
      Q.push([`If B plays Advance ${fig(ge ? 70 : 80)}, A prefers ${ge ? 'Defect' : 'Cooperate'}.`, false], [`If B plays Advance ${fig(ge ? 80 : 70)}, A prefers ${ge ? 'Cooperate' : 'Defect'}.`, true]);
  for (const h of ['or so', 'give or take', 'or thereabouts', 'more or less', 'ish']) Q.push([`If B plays Advance 75% ${h} of the time, A is not indifferent.`, true], [`If B plays Advance 50% ${h} of the time, A prefers Cooperate.`, false]);
  const SHAPES = [(q: string, f: number) => `If B puts ${q} ${f}% on Advance`, (q: string, f: number) => `If there is ${q} a ${f}% chance that B plays Advance`,
    (q: string, f: number) => `If the probability that B plays Advance is ${q} ${f}%`, (q: string, f: number) => `If B plays Advance with probability ${q} 0.${f}`,
    (q: string, f: number) => `If B plays Advance ${q} ${f}% of the time`, (q: string, f: number) => `If B's weight on Advance is ${q} ${f}%`];
  for (const sh of SHAPES) {
    for (const q of ['upwards of', 'a minimum of', 'no less than']) Q.push([`${sh(q, 70)}, A prefers Defect.`, false], [`${sh(q, 80)}, A prefers Cooperate.`, true], [`${sh(q, 75)}, A is indifferent.`, false]);
    for (const q of ['a maximum of', 'no more than', 'up to']) Q.push([`${sh(q, 80)}, A prefers Cooperate.`, false], [`${sh(q, 70)}, A prefers Defect.`, true], [`${sh(q, 75)}, A is indifferent.`, false]);
    for (const q of ['some', 'circa', 'roughly']) Q.push([`${sh(q, 75)}, A is not indifferent.`, true], [`${sh(q, 50)}, A prefers Cooperate.`, false], [`${sh(q, 50)}, A prefers Defect.`, true]);
  }
  // A loose figure is some mix, not pure Advance (where Defect loses 0 vs 1); where Cooperate dominates, no mix saves it.
  Q.push(['If B plays Advance as little as 70% of the time, A prefers Defect.', true]);
  const DOM = G(1, 3, 0, 0, 0, 3, 2, 0), loose = 'If B plays Advance as little as 70% of the time, A prefers Defect.';
  check('S20a a loose figure still flags a claim false at every mix', dir(loose, DOM).length > 0, loose);
  const EGE = ['upwards of', 'no less than', 'not less than', 'a minimum of', 'in excess of', 'well over', 'just over', 'north of', 'no fewer than', 'greater than', 'over', 'above', 'at least', 'more than'];
  const ELE = ['up to', 'no more than', 'a maximum of', 'just under', 'a little under', 'slightly less than', 'well under', 'well below', 'not over', 'below', 'under', 'south of', 'no higher than', 'at most', 'less than'];
  const eq = (q: string) => `In equilibrium A plays Cooperate ${q}.`;
  for (const q of EGE) Q.push([eq(`${q} 50% of the time`), false], [eq(`${q} 30% of the time`), true]);
  for (const q of ELE) Q.push([eq(`${q} 30% of the time`), false], [eq(`${q} 50% of the time`), true]);
  for (const [sf, ge] of [['or more', 1], ['or above', 1], ['or higher', 1], ['and above', 1], ['and up', 1], ['or greater', 1], ['and over', 1], ['plus', 1], ['or less', 0], ['or below', 0], ['or lower', 0], ['or fewer', 0], ['and below', 0], ['and under', 0]] as [string, number][])
    for (const fig of [(f: number) => `${f}% ${sf} of the time`, (f: number) => `${f}% of the time ${sf}`]) Q.push([eq(fig(ge ? 50 : 30)), false], [eq(fig(ge ? 30 : 50)), true]);
  for (const q of ['some', 'circa', 'close to', 'near', 'almost', 'about', 'something like', 'on the order of', 'in the region of', 'just about', 'more or less']) Q.push([eq(`${q} 40% of the time`), true], [eq(`${q} 60% of the time`), false]);
  for (const q of ['or so', 'give or take', 'or thereabouts', 'more or less']) Q.push([eq(`40% ${q} of the time`), true], [eq(`60% ${q} of the time`), false]);
  Q.push([eq('at least about 42% of the time'), true], [eq('at most roughly 38% of the time'), true], [eq('at least about 50% of the time'), false], [eq('at most roughly 30% of the time'), false]);
  for (const [s, t] of Q) check(`S20a ${t ? 'a true' : 'a false'} qualified figure is judged`, (dir(s).length === 0) === t, `${s} :: ${dir(s).join(' | ')}`);

  // S20b: comparative and denied preferences on MIX (vs Advance, A: Cooperate 1 > Defect 0; vs Retreat, Defect 3 > 0).
  // Each pair differs only in the option, so the polarity (inv: names the worse one; neg: denies) alone decides it.
  const TIE = G(1, 0, 1, 3, 0, 3, 2, 0);   // MIX with a21 = 1: A ties against Advance
  for (const [s, t, g] of [
    ['Against Advance, A earns more from Cooperate.', true], ['Against Advance, A earns more from Defect.', false],
    ['Against Retreat, Defect gives A a higher payoff.', true], ['Against Retreat, Cooperate gives A a higher payoff.', false],
    ['Against Advance, A does worse with Defect.', true], ['Against Advance, A does worse with Cooperate.', false],
    ['Against Retreat, Cooperate pays A less.', true], ['Against Retreat, Defect pays A less.', false],
    ['Against Advance, Defect is worse for A.', true], ['Against Advance, Cooperate is worse for A.', false],
    ['Against Retreat, Defect is more profitable for A.', true], ['Against Retreat, Cooperate is more profitable for A.', false],
    ['Against Retreat, Defect is less costly for A.', true], ['Against Retreat, Cooperate is less costly for A.', false],
    ['Against Advance, A does not prefer Defect.', true], ['Against Advance, A does not prefer Cooperate.', false],
    ['Against Retreat, Cooperate is not better for A.', true], ['Against Retreat, Defect is not better for A.', false],
    ['Against Advance, A never favors Defect.', true], ['Against Advance, A never favors Cooperate.', false],
    ['Against Retreat, A has no reason to choose Cooperate.', true], ['Against Retreat, A has no reason to choose Defect.', false],
    ['Against Advance, A gains nothing by switching to Defect.', true], ['Against Advance, A gains nothing by switching to Cooperate.', false],
    ['Against Advance, A does not lose by switching to Cooperate.', true], ['Against Retreat, A does not lose by switching to Cooperate.', false],
    ['Against Advance, neither Cooperate nor Defect is better for A.', true, TIE], ['Against Advance, neither Cooperate nor Defect is better for A.', false],
    // under a stated mix, and a bound held throughout
    ['If B plays Advance 90% of the time, A does worse with Defect.', true], ['If B plays Advance 90% of the time, A does worse with Cooperate.', false],
    ['If B plays Advance 50% of the time, A does not prefer Cooperate.', true], ['If B plays Advance 50% of the time, A does not prefer Defect.', false],
    ['If B plays Advance at least 80% of the time, A does not prefer Defect.', true], ['If B plays Advance at least 70% of the time, A does not prefer Cooperate.', false],
    // "gives B …" from A's option names B's payoff: no claim about A (read as A's, the first is false: 0 < 1)
    ['Against Advance, Defect gives B a better result.', true], ['Against Advance, Defect gives A a better result.', false],
    // the elided verb keeps its polarity; a contrast after a denial may flip it (not judged); a consequence is no ellipsis
    ['Against Retreat, A does worse with Cooperate, and with Defect against Advance.', true], ['Against Retreat, A does worse with Cooperate, and with Cooperate against Advance.', false],
    ['A does not favor Cooperate against Retreat, and Defect against Advance.', true], ['A does not favor Cooperate against Retreat, and Cooperate against Advance.', false],
    ['Against Retreat, A does not favor Cooperate, but Defect against Advance.', true], ['Against Retreat, A does not favor Cooperate, but Cooperate against Advance.', true],
    ['Against Advance A prefers Cooperate, but Defect against Retreat.', true], ['Against Advance A prefers Cooperate, but Cooperate against Retreat.', false],
  ] as [string, boolean, GamePayoffs?][]) check(`S20b ${t ? 'a true' : 'a false'} comparative or denied preference is judged`, (dir(s, g ?? MIX).length === 0) === t, `${s} :: ${dir(s, g ?? MIX).join(' | ')}`);
  // A consequence naming a (false) equilibrium is judged as one, never as an elliptical preference for its option.
  const EQI = /as an equilibrium/;
  for (const [s, t] of [['A prefers Cooperate against Advance, so the only equilibrium pairs Advance with Defect.', true], ['A prefers Defect against Advance, so the only equilibrium pairs Advance with Defect.', false]] as [string, boolean][])
    check(`S20b a consequence is no ellipsis (${t ? 'only' : 'not only'} the equilibrium issue)`, dir(s).some((i) => EQI.test(i)) && dir(s).every((i) => EQI.test(i)) === t, `${s} :: ${dir(s).join(' | ')}`);

  // S20b/c: real report sentences (verbatim; a twin changes one option). Each was misjudged before; payoffs worked by hand.
  const RR: [string, boolean, GamePayoffs, typeof L][] = [
    // B ties -7/-7 at Audit, so "prefers Waive Review to Audit" is false where the courier takes Express Route (reach-back frame)
    ['The courier does not favor Economy Route against Audit, but when the courier takes Express Route, the regulator prefers Waive Review to Audit; with Audit, the courier does not favor Express Route.', false, G(-1, -4, -1, -7, -7, -7, -9, 5), Lb('Express Route', 'Economy Route', 'Audit', 'Waive Review')],
    ['The courier does not favor Economy Route against Audit, but when the courier takes Economy Route, the regulator prefers Waive Review to Audit; with Audit, the courier does not favor Express Route.', true, G(-1, -4, -1, -7, -7, -7, -9, 5), Lb('Express Route', 'Economy Route', 'Audit', 'Waive Review')],
    ['The coordinator has no reason to favor Full Deployment: Standard Deployment gives it a higher payoff whether the dispatch uses Central Dispatch or Decentralized Dispatch.', true, G(-7, -4, 9, 8, 1, -9, -7, -5), Lb('Full Deployment', 'Standard Deployment', 'Central Dispatch', 'Decentralized Dispatch')],
    ['With the officer’s grant size fixed, the researcher does better with the Full Test than the Quick Test against the Large Grant, but with the Large Grant fixed, the researcher does better with the Quick Test.', false, G(-2, -1, -2, 7, 2, 2, 4, 6), Lb('Quick Test', 'Full Test', 'Basic Grant', 'Large Grant')],
    ['The regulator prefers Audit whether the manager chooses Inspect or Waive, while the manager gains nothing by switching to Inspect against Audit, so the two pure equilibria pair Audit with Waive and Audit with Inspect.', true, G(-2, 4, -2, -6, 7, 2, -7, -9), Lb('Inspect', 'Waive', 'Audit', 'Waive')],
    ['Once the manager chooses Automated, Skip gives the manager a better operational result than Inspect, so Automated with Skip is one equilibrium, while Automated with Inspect is another.', false, G(-1, -8, 5, -5, -2, 0, -6, -6), Lb('Manual', 'Automated', 'Inspect', 'Skip')],
    ['Courier B prefers West to East whether A chooses North or South, while courier A receives a higher score from South than from North when B chooses West.', false, G(-1, 6, 7, 6, 1, 3, 7, 9), Lb('North', 'South', 'East', 'West')],
    ['When A uses the Lean Fleet, B does not lose by switching to the Late Shift, so both equilibria pair A with B on the Early Shift.', false, G(6, -4, 6, 4, -6, -6, 5, -5), Lb('Standard Fleet', 'Lean Fleet', 'Early Shift', 'Late Shift')],
    // S20c: "South" alone is the South route (a12 = a22 = -7 is a tie); against North, Flexible pays 7 vs -6
    ['Once B chooses South, A does better with the Flexible plan.', false, G(-6, -7, 7, -7, -7, -5, -8, -3), Lb('Standard plan', 'Flexible plan', 'North route', 'South route')],
    ['Once B chooses North, A does better with the Flexible plan.', true, G(-6, -7, 7, -7, -7, -5, -8, -3), Lb('Standard plan', 'Flexible plan', 'North route', 'South route')],
    // the tie's own conjunct frames it: A ties -2/-2 at Closed and strictly prefers Deep (7 > 0) at Open
    ['A does better with Deep against Open and ties between its audits against Closed.', true, G(0, -2, 7, -2, 2, 2, -6, -6), Lb('Quick audit', 'Deep audit', 'Open review', 'Closed review')],
    ['A does better with Deep against Closed and ties between its audits against Open.', false, G(0, -2, 7, -2, 2, 2, -6, -6), Lb('Quick audit', 'Deep audit', 'Open review', 'Closed review')],
    // "whether Orion launches Bold or Cautiously" is both ways though only Bold resolves: Late ties -8/-8 against Cautious
    ['Nova does better with a Late response whether Orion launches Bold or Cautiously.', false, G(7, -6, -2, 4, -9, -5, -8, -8), Lb('Bold launch', 'Cautious launch', 'Early response', 'Late response')],
    ['Nova does better with a Late response whether Orion launches Bold or Cautiously.', true, G(7, -6, -2, 4, -9, -5, -8, -6), Lb('Bold launch', 'Cautious launch', 'Early response', 'Late response')],
    ['Nova does better with a Late response whether Orion launches Bold or not.', false, G(7, -6, -2, 4, -9, -5, -8, -8), Lb('Bold launch', 'Cautious launch', 'Early response', 'Late response')],
    // the equilibrium list after "so" is no elliptical claim (read as one, "Rush with Bold" says B prefers Bold at Rush: 7 = 7)
    ['For the studio, Rush and Quiet are equally attractive when the publisher chooses Bold, while Quiet is better against Cautious; for the publisher, Bold is better against Quiet, so the two pure equilibria are Quiet with Bold and Rush with Bold.', true, G(5, 4, 5, 5, 7, 7, 2, -8), Lb('Rush', 'Quiet', 'Bold', 'Cautious')],
  ];
  for (const [s, t, g, l] of RR) check(`S20 ${t ? 'a true' : 'a false'} real report sentence is judged`, (dir(s, g, l).length === 0) === t, `${s} :: ${dir(s, g, l).join(' | ')}`);
  // 7901: B's -7 > -8 at Detour is true; Detour–Split Hub is no equilibrium (A: -9 vs 2), flagged as that and only that.
  const s7901 = 'When A takes the Detour, B does better with Central Hub, so the Detour–Split Hub equilibrium is pinned to one plan rather than balanced.', d7901 = dir(s7901, G(-2, 2, -2, -9, 3, 3, -7, -8), Lb('Direct Route', 'Detour', 'Central Hub', 'Split Hub'));
  check('S20 a consequence is judged as an equilibrium only', d7901.length > 0 && d7901.every((i) => EQI.test(i)), `${s7901} :: ${d7901.join(' | ')}`);
  // The head alias is capitalised only ("heads south" is a direction) and off when the head occurs in another label
  // ("Stay South"): read as the South route, each of these would claim a -7/-7 tie as a preference.
  const RT = G(-6, -7, 7, -7, -7, -5, -8, -3);
  for (const [s, l] of [['Once B heads south, A does better with the Flexible plan.', Lb('Standard plan', 'Flexible plan', 'North route', 'South route')],
    ['Against Go North, A does better with South.', Lb('North route', 'South route', 'Stay South', 'Go North')]] as [string, typeof L][])
    check('S20c a head word that is a direction or another label is no alias', dir(s, RT, l).length === 0, `${s} :: ${dir(s, RT, l).join(' | ')}`);

  // S21: every other way to word a preference on MIX — would rather, best reply/response, the best P can do, switching to X,
  // avoid / never chooses, superior/inferior, leaves P better/worse off, doesn't give, incentive/reason to choose. Twins differ
  // in one option or frame, so only the vocabulary (and its polarity) decides; 41 of the 50 false twins passed before S21.
  for (const [s, t] of [
    ['Against Retreat, A would rather play Defect.', true], ['Against Retreat, A would rather play Cooperate.', false],
    ['Against Advance, A would much rather play Cooperate.', true], ['Against Retreat, A would much rather play Cooperate.', false],
    ['A would rather play Defect than Cooperate when B plays Retreat.', true], ['A would rather play Cooperate than Defect when B plays Retreat.', false],
    ['Against Advance, A would rather not play Defect.', true], ['Against Retreat, A would rather not play Defect.', false],
    ['Against Retreat, A would rather go with Defect.', true], ['Against Retreat, A would rather go with Cooperate.', false],
    ['A would rather Cooperate against Advance and Defect against Retreat.', true], ['A would rather Cooperate against Retreat and Defect against Advance.', false],
    ['A\'s best reply to Advance is Cooperate.', true], ['A\'s best reply to Advance is Defect.', false],
    ['B\'s best response to Defect is Advance.', true], ['B\'s best response to Defect is Retreat.', false],
    ['B\'s best reply to the Defect is Advance.', true], ['B\'s best reply to the Defect is Retreat.', false],
    ['A\'s best response to Retreat would be to play Defect.', true], ['A\'s best response to Retreat would be to play Cooperate.', false],
    ['B\'s best response to Defect is not Retreat.', true], ['B\'s best response to Defect is not Advance.', false],
    ['Defect is A\'s best reply to Retreat.', true], ['Defect is A\'s best reply to Advance.', false],
    ['Cooperate is not A\'s best reply to Retreat.', true], ['Cooperate is not A\'s best reply to Advance.', false],
    ['The best B can do against Cooperate is Retreat.', true], ['The best B can do against Cooperate is Advance.', false],
    ['Against Retreat, the best A can do is Defect.', true], ['Against Retreat, the best A can do is Cooperate.', false],
    ['Against Advance, A gains by switching to Cooperate.', true], ['Against Advance, A gains by switching to Defect.', false],
    ['Against Retreat, A benefits by switching to Defect.', true], ['Against Advance, A benefits by switching to Defect.', false],
    ['Against Retreat, A does better by switching to Defect.', true], ['Against Advance, A does better by switching to Defect.', false],
    ['Against Advance, A has an incentive to switch to Cooperate.', true], ['Against Advance, A has an incentive to switch to Defect.', false],
    ['Against Retreat, A would want to switch to Defect.', true], ['Against Retreat, A would want to switch to Cooperate.', false],
    ['Against Retreat, A is tempted to switch to Defect.', true], ['Against Retreat, A is tempted to switch to Cooperate.', false],
    ['Against Retreat, A would not switch to Cooperate.', true], ['Against Retreat, A would not switch to Defect.', false],
    ['At Cooperate with Retreat, A would switch to Defect.', true], ['At Cooperate with Advance, A would switch to Defect.', false],
    ['Against Retreat, A would move to Defect.', true], ['Against Retreat, A would move to Cooperate.', false],
    ['Against Retreat, switching to Defect helps A.', true], ['Against Retreat, switching to Cooperate helps A.', false],
    ['Against Retreat, switching to Cooperate hurts A.', true], ['Against Advance, switching to Cooperate hurts A.', false],
    ['Against Advance, switching to Defect does not help A.', true], ['Against Retreat, switching to Defect does not help A.', false],
    ['Against Advance, A should avoid Defect.', true], ['Against Advance, A should avoid Cooperate.', false],
    ['Against Advance, A avoids Defect.', true], ['Against Advance, A avoids Cooperate.', false],
    ['Against Retreat, A never plays Cooperate.', true], ['Against Retreat, A never plays Defect.', false],
    ['Against Retreat, A won\'t choose Cooperate.', true], ['Against Retreat, A won\'t choose Defect.', false],
    ['Against Cooperate, B does not choose Advance.', true], ['Against Cooperate, B does not choose Retreat.', false],
    ['Against Advance, Cooperate is superior for A.', true], ['Against Advance, Defect is superior for A.', false],
    ['Against Advance, Defect is inferior for A.', true], ['Against Advance, Cooperate is inferior for A.', false],
    ['Against Advance, Defect is not superior for A.', true], ['Against Retreat, Defect is not superior for A.', false],
    ['Against Retreat, Cooperate is the worse option for A.', true], ['Against Retreat, Defect is the worse option for A.', false],
    ['When A plays Defect, Retreat leaves B worse off.', true], ['When A plays Defect, Advance leaves B worse off.', false],
    ['Against Advance, Cooperate leaves A better off.', true], ['Against Retreat, Cooperate leaves A better off.', false],
    ['Against Retreat, Cooperate does not leave A better off.', true], ['Against Advance, Cooperate does not leave A better off.', false],
    ['Against Advance, Defect does not give A a higher payoff.', true], ['Against Retreat, Defect does not give A a higher payoff.', false],
    ['Against Retreat, Cooperate does not pay A more.', true], ['Against Advance, Cooperate does not pay A more.', false],
    ['Against Advance, A has an incentive to choose Cooperate.', true], ['Against Advance, A has an incentive to choose Defect.', false],
    ['Against Advance, A has every reason to choose Cooperate.', true], ['Against Retreat, A has every reason to choose Cooperate.', false],
    // a wish about the OTHER player's move, or a non-payoff "leaves", is no preference claim (each read as one is false)
    ['When A plays Cooperate, A would rather face Advance.', true], ['When A plays Cooperate, A would rather see Advance.', true],
    ['Against Retreat, A would rather B choose Advance.', true], ['When A plays Cooperate, A prefers Advance.', true],
    ['When B plays Advance, B gains by switching to Defect.', true], ['When A plays Cooperate, A should avoid Retreat.', true],
    ['When A plays Cooperate, A never chooses Retreat.', true], ['Against Retreat, Cooperate leaves A more exposed.', true],
    ['Against Retreat, switching to Defect helps B.', true], ['A plays Cooperate to avoid Defect\'s zero against Advance.', true],
    ['Against Retreat, switching to Cooperate helps B.', true], ['When A plays Cooperate, the attacker would rather face Advance.', true],
    ['The firm’s best reply to Retreat is Defect.', true], ['The firm’s best reply to Retreat is Cooperate.', false],
  ] as [string, boolean][]) check(`S21 ${t ? 'a true' : 'a false'} preference in other words is judged`, (dir(s).length === 0) === t, `${s} :: ${dir(s).join(' | ')}`);
  // "would rather not X" names X the worse option (a strict claim), so on TIE (A: 1 = 1 against Advance) it is false;
  // read as a mere denial it would pass there.
  for (const [s, t] of [['Against Advance, A would rather not play Defect.', false], ['Against Retreat, A would rather not play Cooperate.', true]] as [string, boolean][])
    check(`S21 ${t ? 'a true' : 'a false'} "rather not" on a tie is judged`, (dir(s, TIE).length === 0) === t, `${s} :: ${dir(s, TIE).join(' | ')}`);
  // S21: real report sentences (verbatim), each passed before S21. Worked by hand: B ties -1/-1 against the North Route;
  // B ties 7/7 and A ties 5/5 against the first option; B ties -2/-2 against Standard.
  for (const [s, t, g, l] of [
    ['B, however, gains by switching to the South Depot whether A takes the North or South Route.', false, G(8, -9, -7, -9, -1, -1, 5, 6), Lb('North Route', 'South Route', 'North Depot', 'South Depot')],
    ['B, however, gains by switching to the South Depot whether A takes the North or South Route.', true, G(8, -9, -7, -9, -1, 0, 5, 6), Lb('North Route', 'South Route', 'North Depot', 'South Depot')],
    ['At either equilibrium, A’s payoffs are 5, while B’s are 2 or 7; B would rather Integrate than Stay Separate when A pilots, but A would rather Full Rollout than Pilot when B integrates.', false, G(5, 4, 5, 5, 7, 7, 2, -8), Lb('Pilot', 'Full Rollout', 'Integrate', 'Stay Separate')],
    ['Against Support, Standard does better for the studio than Rapid, while against Rapid the distributor does better with Support than Cut support; Support is thus the distributor’s best response to Standard, so it pins the equilibrium rather than balancing either player.', false, G(-7, 3, -8, 4, -2, -2, 9, -4), Lb('Standard', 'Rapid', 'Support', 'Cut support')],
    ['B\'s best response to Open Plaza is Evening Shift, but A\'s dominant choice eliminates that balancing scenario.', true, G(7, -4, -9, -9, -9, -7, 2, -9), Lb('Open Plaza', 'Private Tent', 'Morning Shift', 'Evening Shift')],
  ] as [string, boolean, GamePayoffs, typeof L][]) check(`S21 ${t ? 'a true' : 'a false'} real report sentence is judged`, (dir(s, g, l).length === 0) === t, `${s} :: ${dir(s, g, l).join(' | ')}`);

  // S22: still more wordings on MIX — leading adverbs, its/their/the best reply, does/is better off with, sticks with, leans toward,
  // answers X with, payoff rises/falls if it switches, pays off, nothing to gain, because-it, "X, which …" / "X: it …", a contrast
  // parenthetical, and RECIPIENT claims ("Defect is better for B" is B's payoff across A's options). Every false twin passed before S22.
  const S22: [string, boolean][] = [
    ['Against Advance, it would rather play Cooperate.', true], ['Against Advance, it would rather play Defect.', false],
    ['Against Advance, A would rather play Cooperate, and against Retreat, Defect.', true], ['Against Advance, A would rather play Defect, and against Retreat, Cooperate.', false],
    ['A would rather play Cooperate against Advance and Defect against Retreat.', true], ['A would rather play Defect against Advance and Cooperate against Retreat.', false],
    ['A would rather play Cooperate against Advance and Cooperate against Retreat.', false], ['B would rather play Retreat against Cooperate but Advance against Defect.', true],
    ['B would rather play Advance against Cooperate but Retreat against Defect.', false], ['If B plays Advance 50% of the time, A\'s best reply is Defect.', true],
    ['If B plays Advance 90% of the time, A\'s best reply is Defect.', false], ['Switching to Defect helps A against Retreat.', true],
    ['Switching to Defect helps A against Advance.', false], ['Against Advance, switching to Defect would hurt A.', true],
    ['Against Retreat, switching to Defect would hurt A.', false], ['A avoids Cooperate against Retreat.', true],
    ['A avoids Cooperate against Advance.', false], ['A would never choose Defect when B plays Advance.', true],
    ['A would never choose Defect when B plays Retreat.', false], ['Its best reply to Advance is Cooperate.', true],
    ['Its best reply to Advance is Defect.', false], ['Their best response to Retreat is Cooperate.', false],
    ['The best reply to Advance is Defect.', false], ['A\'s best reply against Retreat is to play Cooperate.', false],
    ['A\'s best response, against Advance, is Defect.', false], ['The best A can do against Advance is Defect.', false],
    ['Best for A against Advance is Defect.', false], ['A does best with Defect against Advance.', false],
    ['Defect is superior to Cooperate for A against Advance.', false], ['Cooperate is superior to Defect for A against Advance.', true],
    ['Against Advance, Defect leaves A worse off than Cooperate.', true], ['Against Advance, Cooperate leaves A worse off than Defect.', false],
    ['Against Retreat, Defect leaves A better off.', true], ['Against Advance, Defect leaves A better off.', false],
    ['A gains nothing by switching to Defect against Advance.', true], ['A gains nothing by switching to Defect against Retreat.', false],
    ['A has nothing to gain by switching to Defect against Retreat.', false], ['A has nothing to gain by switching to Defect against Advance.', true],
    ['A would gain from switching to Defect against Advance.', false], ['A would gain from switching to Defect against Retreat.', true],
    ['There is no reason for A to choose Defect against Advance.', true], ['There is no reason for A to choose Defect against Retreat.', false],
    ['A has an incentive to deviate to Defect against Advance.', false], ['Deviating to Defect pays off for A against Retreat.', true],
    ['Deviating to Defect pays off for A against Advance.', false], ['A is better off playing Defect against Advance.', false],
    ['A would be better off with Defect against Advance.', false], ['A\'s better option against Advance is Defect.', false],
    ['A\'s preferred reply to Advance is Defect.', false], ['A\'s preferred reply to Advance is Cooperate.', true],
    ['A\'s optimal reply to Advance is Defect.', false], ['Defect is A\'s optimal choice against Advance.', false],
    ['Defect is the optimal response for A against Advance.', false], ['A loses by switching to Defect against Advance.', true],
    ['A loses by switching to Defect against Retreat.', false], ['Switching to Defect costs A against Advance.', true],
    ['Switching to Defect costs A against Retreat.', false], ['Moving to Defect against Advance would cost A a point.', true],
    ['Moving to Defect against Retreat would cost A a point.', false], ['A\'s payoff rises if it switches to Defect against Advance.', false],
    ['A\'s payoff rises if it switches to Defect against Retreat.', true], ['A\'s payoff falls if it switches to Defect against Retreat.', false],
    ['A\'s payoff falls if it switches to Defect against Advance.', true], ['Against Advance, A\'s best bet is Defect.', false],
    ['Against Advance, A\'s best bet is Cooperate.', true], ['Defect is A\'s best bet against Advance.', false],
    ['A should stick with Defect against Advance.', false], ['A should stick with Cooperate against Advance.', true],
    ['A should go with Defect against Advance.', false], ['A is better served by Defect against Advance.', false],
    ['A is better served by Cooperate against Advance.', true], ['Defect serves A better against Advance.', false],
    ['Cooperate serves A better against Advance.', true], ['A comes out ahead with Defect against Advance.', false],
    ['A comes out ahead with Cooperate against Advance.', true], ['A comes out behind with Cooperate against Advance.', false],
    ['Defect is the smarter choice for A against Advance.', false], ['Defect is the wiser move for A against Advance.', false],
    ['Defect is the stronger option for A against Advance.', false], ['Cooperate is the stronger option for A against Advance.', true],
    ['Cooperate is the weaker option for A against Advance.', false], ['A is better off sticking with Defect against Advance.', false],
    ['A does better sticking with Defect against Advance.', false], ['A does better playing Defect against Advance.', false],
    ['A does better playing Cooperate against Advance.', true], ['A is better served playing Defect against Advance.', false],
    ['A should play Defect, not Cooperate, against Advance.', false], ['A should play Cooperate, not Defect, against Advance.', true],
    ['A should not play Cooperate against Advance.', false], ['A should not play Defect against Advance.', true],
    ['A has every incentive to play Defect against Advance.', false], ['A has a strict incentive to choose Defect against Advance.', false],
    ['A is drawn to Defect against Advance.', false], ['Defect dominates for A against Advance.', false],
    ['Against Advance, Defect is the way to go for A.', false], ['A will choose Defect if B plays Advance, since it pays more.', false],
    ['A goes for Defect against Advance.', false], ['A leans toward Defect against Advance.', false],
    ['A picks Defect against Advance because it pays more.', false], ['Against Advance, A is pushed toward Defect.', false],
    ['A gravitates to Defect against Advance.', false], ['Against Advance, A responds with Defect.', false],
    ['Against Advance, A responds with Cooperate.', true], ['A responds to Advance with Defect.', false],
    ['A responds to Advance with Cooperate.', true], ['A\'s reply to Advance is Defect.', false],
    ['A answers Advance with Defect.', false], ['A counters Advance with Defect.', false],
    ['A counters Advance with Cooperate.', true], ['A meets Advance with Defect.', false],
    ['Against Advance, A\'s payoff is higher under Defect.', false], ['Against Advance, A\'s payoff is higher under Cooperate.', true],
    ['A\'s payoff is higher with Defect against Advance.', false], ['A earns more with Defect against Advance.', false],
    ['A ends up better off with Defect against Advance.', false], ['A is happier with Defect against Advance.', false],
    ['A is happier with Cooperate against Advance.', true], ['A is worse off with Cooperate against Advance.', false],
    ['Defect beats Cooperate for A against Advance.', false], ['Defect outscores Cooperate for A against Advance.', false],
    ['Defect outperforms Cooperate for A against Advance.', false], ['Defect does better than Cooperate for A against Advance.', false],
    ['Cooperate does better than Defect for A against Advance.', true], ['Against Advance, Defect is better for B.', true],
    ['Against Advance, Defect is the better outcome for B.', true], ['Against Retreat, Cooperate is better for B.', true],
    ['Against Advance, Defect gives B a higher payoff.', true], ['When A plays Defect, Advance is better for A.', false],
    ['Advance is better for A than Retreat when A plays Defect.', false], ['Against Retreat, Cooperate is worse for B.', false],
    ['Against Advance, Defect is better for A.', false], ['Against Advance, Cooperate is better for A.', true],
    ['Against Advance, Defect is A\'s worst option.', true], ['Against Advance, Cooperate is A\'s worst option.', false],
    ['If A switches to Defect against Advance, its payoff falls.', true], ['If A switches to Defect against Retreat, its payoff falls.', false],
    ['If A switches to Defect against Retreat, its payoff rises.', true], ['If A switches to Defect against Advance, its payoff rises.', false],
    ['Defect is always better for A.', false], ['Defect always does better for A.', false],
    ['Defect is better for A regardless.', false], ['For A, Defect always does better.', false],
    ['Defect likewise does better for A whether B chooses Advance or Retreat.', false], ['Defect is better for A no matter what B does.', false],
    ['A always does better with Defect.', false], ['A always prefers Defect.', false],
    ['Defect is A\'s dominant strategy: it does better whether B chooses Advance or Retreat.', false], ['A weighs Cooperate against Defect: it does better with Defect against Advance.', false],
    ['Defect, which is better against Advance, is A\'s choice.', false], ['A trades off Defect, which does better against Advance, against Cooperate, which does better against Retreat.', false],
    ['A trades off Cooperate, which does better against Advance, against Defect, which does better against Retreat.', true], ['A does better at Defect against Advance.', false],
    ['A does better by Defect than Cooperate against Advance.', false], ['When A plays Defect, Retreat is better for A.', true],
    ['When A plays Cooperate, Advance is better for A.', true], ['Against Advance, Cooperate is better for B.', false],
    ['Against Retreat, Defect is better for B.', false], ['Defect gives B more against Advance.', true],
    ['Cooperate gives B more against Advance.', false], ['Defect is better for B whether A plays Cooperate or Defect.', false],
    ['Retreat is better for A than Advance when A plays Defect.', true], ['Retreat is better for A than Advance whether A plays Defect or Cooperate.', false],
    ['Defect is better for B than Cooperate against Advance.', true], ['Defect pays B 2 rather than 0 against Advance.', true],
    ['Defect pays B 0 rather than 2 against Advance.', false], ['Cooperate pays B 2 rather than 0 against Advance.', false],
    ['Defect pays B 2 rather than 0 against Retreat.', false], ['Cooperate pays A 0 rather than 3 against Retreat.', true],
    ['Cooperate pays A 3 rather than 0 against Retreat.', false], ['Defect pays A 0 rather than 1 against Advance.', true],
    ['Defect pays A 0 rather than 1 against Retreat.', false], ['Defect pays A 3 rather than 0 against Retreat.', true],
    ['Defect pays A 3 rather than 0 against Advance.', false], ['Against Retreat, Defect gives A 3 rather than 0.', true],
    ['Against Advance, Defect gives A 3 rather than 0.', false], ['A plays Cooperate, which pays B 3 rather than 0 against Retreat.', true],
    ['A plays Cooperate, which pays B 0 rather than 3 against Retreat.', false],
    // S22 (sweep 22 second pass): a frame-first ellipsis cut by its own comma, one rejoined after ";", a recipient's
    // ellipsis, an opening "whether … or …," frame; plus facing/also-fares/would-choose wordings.
    ['Against Advance, A prefers Cooperate, and against Retreat, Defect.', true], ['Against Advance, A prefers Cooperate, and against Retreat, Cooperate.', false],
    ['Against Retreat, A prefers Defect, but when B plays Advance, Cooperate.', true], ['Against Retreat, A prefers Defect, but when B plays Advance, Defect.', false],
    ['A prefers Defect against Retreat; against Advance, Cooperate.', true], ['A prefers Defect against Retreat; against Advance, Defect.', false],
    ['A prefers Defect against Retreat; Cooperate against Advance.', true], ['A prefers Defect against Retreat; Defect against Advance.', false],
    ['Against Advance, Defect is better for B, and against Retreat, Cooperate.', true], ['Against Advance, Defect is better for B, and against Retreat, Defect.', false],
    ['Whether B plays Advance or Retreat, A prefers Defect.', false], ['Whether B plays Advance or Retreat, A prefers Cooperate.', false],
    ['A prefers Defect against Retreat, and whether B plays Advance or Retreat, Cooperate.', false],
    ['Whether B plays Advance or not, A prefers Cooperate.', false], ['Whether B plays Retreat or not, A prefers Defect.', false],
    ['Cooperate does better facing Advance.', true], ['Defect does better facing Advance.', false],
    ['Against Advance, Defect also fares worse for A.', true], ['Against Retreat, Defect also fares worse for A.', false],
    ['Against Advance, A would choose Cooperate.', true], ['Against Advance, A would choose Defect.', false],
    ['Defect is better for B when A plays Defect.', false], ['Cooperate is better for B when A plays Defect.', false],
  ];
  for (const [s, t] of S22) check(`S22 ${t ? 'a true' : 'a false'} preference in other words is judged`, (dir(s).length === 0) === t, `${s} :: ${dir(s).join(' | ')}`);
  // Swap metamorphic: MIX has no tie for A, so exchanging A's two labels flips the truth of every claim that names one
  // of them (strict, denial or recipient); a sentence that passes both ways was read as no claim on that label.
  const swapA = (s: string) => s.replace(/Cooperate|Defect/g, (m) => (m === 'Cooperate' ? 'Defect' : 'Cooperate'));
  const blind = S22.filter(([s]) => swapA(s) !== s && dir(s).length === 0 && dir(swapA(s)).length === 0);   // HEAD: 94 of 177 blind
  check('S22 no planted A claim passes with its labels swapped', blind.length === 0, blind.map(([s]) => s).join(' || '));
  // S22: real report sentences (verbatim). Worked by hand: Hold Steady pays A 0 vs 4/6; "B does better by Waive" ties -9/-9;
  // Isolate / Side stage are A's options credited to B and framed by A's choice; Ridge/Valley and Full proposal are true.
  for (const [s, t, g, l] of [
    ['A’s preferred choice is Hold Steady whether B Promotes or Stays Quiet, while B is indifferent between Promote and Stay Quiet against either of A’s choices.', false, G(0, 0, 4, 6, 5, 5, 2, 2), Lb('Hold Steady', 'Expand', 'Promote', 'Stay Quiet')],
    ['When A chooses Steady, B does better by Waive than Inspect.', false, G(-1, -8, 2, -4, -2, 6, -9, -9), Lb('Rush', 'Steady', 'Inspect', 'Waive')],
    ['Isolate is better for B whether A patches immediately or isolates, so B has a dominant strategy and cannot balance probing against the two A options.', false, G(-8, 4, 1, -3, 4, -3, 4, -7), Lb('Patch Now', 'Isolate', 'Probe', 'Flood')],
    ['Side stage is better for B whether A chooses Main stage or Side stage, so B has a dominant strategy.', false, G(5, 2, -5, 6, 0, 7, -6, 1), Lb('Main stage', 'Side stage', 'Day slot', 'Night slot')],
    ['Hold off is B’s dominant choice: it does better whether A makes a Bold pitch or a Cautious pitch, receiving 9 rather than 8 from the Bold pitch or -3 rather than -6 from the Cautious pitch.', false, G(4, -4, -7, 0, 9, 8, -3, -6), Lb('Bold pitch', 'Cautious pitch', 'Back now', 'Hold off')],
    ['The vendor always does better with a Stable Release than a Rapid Release: it is better whether the distributor chooses a Marketing Push or holds back.', true, G(-4, -4, 7, -1, 5, 4, 9, -8), Lb('Rapid Release', 'Stable Release', 'Marketing Push', 'Hold Back')],
    ['The regulator likewise trades off inspection against waiving review: it is better against Aggressive, while waiving review is better against Careful.', true, G(-6, 8, 7, -1, 6, 2, -3, 9), Lb('Aggressive launch', 'Careful launch', 'Inspect', 'Waive review')],
    ['When B takes South, Ridge gives A 9 rather than -5, while against Ridge, South gives B -4 rather than -5; at the other corner, against Valley, North gives B 1 rather than -6, and A gains nothing by switching from Valley to Ridge because either pays -4 against North.', true, G(-4, 9, -4, -5, -5, -4, 1, -6), Lb('Ridge', 'Valley', 'North', 'South')],
    ['The contractor’s Full proposal is better whether the regulator Inspects or Waives, and the regulator’s Inspect option is better whether the contractor submits a Full proposal or a Pilot.', true, G(9, -5, -1, -7, 6, -2, 1, -6), Lb('Full proposal', 'Pilot', 'Inspect', 'Waive')],
    // Sweep 22b: the comma rewind must not swallow a clause that goes on past the label (South Route ties at -9).
    ['A’s tradeoff is that Express does better against North Route than Economy, but against South Route, Express and Economy give A the same payoff.', true, G(8, -9, 1, -9, -4, 9, -6, 9), Lb('Express', 'Economy', 'North Route', 'South Route')],
    ['Express does better against North Route, but against South Route, Economy.', false, G(8, -9, 1, -9, -4, 9, -6, 9), Lb('Express', 'Economy', 'North Route', 'South Route')],
    // Planted on a game with a dominant option (Cooperate 3>0, 1>0; B: Open gate -7>-8, 8>-8): the twin of each MIX row above.
    ['Whether B plays Advance or Retreat, A prefers Cooperate.', true, G(3, 1, 0, 0, 0, 2, 1, 2), L],
    ['Whether B plays Advance or not, A prefers Cooperate.', true, G(3, 1, 0, 0, 0, 2, 1, 2), L],
    ['A prefers Cooperate against Retreat, and, whether B plays Advance or Retreat, Cooperate.', true, G(3, 1, 0, 0, 0, 2, 1, 2), L],
    ['Open gate is the gatekeeper’s dominant strategy.', true, G(-8, 0, 8, -8, -7, -8, 8, -8), Lb('Wait', 'Enter', 'Open gate', 'Keep closed')],
    ['Keep closed is the gatekeeper’s dominant strategy.', false, G(-8, 0, 8, -8, -7, -8, 8, -8), Lb('Wait', 'Enter', 'Open gate', 'Keep closed')],
  ] as [string, boolean, GamePayoffs, typeof L][]) check(`S22 ${t ? 'a true' : 'a false'} real report sentence is judged`, (dir(s, g, l).length === 0) === t, `${s} :: ${dir(s, g, l).join(' | ')}`);
  // S23: 731 twins (ellipses, frame-interposed labels, "it pays N" after a frame, ", earning N rather than M [from Q]",
  // complement frames) in src/fixtures/mathvalidator-s23.txt; its header records how the twins are built. HEAD missed 253.
  // S24: +235 twins (complement frames for every judge, avoidance-verb own claims, ", since it pays N rather than M").
  // S25: +1090 twins (complement parity, exceptive heads, asides, appositive heads, "X, not Y,", dominance nouns, hedges/modals).
  // S26a: +143 twins (degree/hedge words before a comparative, denying degree words, inverted "Never is X better", hedge asides).
  // S26b: +44 twins (an unframed strict claim is false only when strictly false against every opponent option).
  // S26j: +50 twins (labelless and mix-induced indifference; "@ G a11,a12,a21,a22,b11,b12,b21,b22" sets any game).
  // S27a: +25 twins (a claim stating its own mix is the probability judges'; "A should play X 40%…" is a claim, not a frame).
  // S27b: +24 twins ("with certainty" / "for sure" is probability 1; "A should play X with probability 1" is a claim).
  // S27c/d: +89+24 twins (own-frequency words are judged over equilibria; "Defect (Row 2) with probability 1" binds; "doesn't
  // play X with probability p" is a denial); 4 S27a rows relabelled F; +4 real rows in s26-real.tsv.
  // S28: sentential operators read before every judge (denials set straight, opaque frames and open questions cut).
  const DOM23 = G(1, 0, 3, 2, 0, 3, 1, 2);
  let g23 = MIX;
  for (const ln of readFileSync('src/fixtures/mathvalidator-s23.txt', 'utf8').split('\n')) {
    if (ln.startsWith('@ G ')) g23 = G(...(ln.slice(4).split(',').map(Number) as [number, number, number, number, number, number, number, number]));
    else if (ln.startsWith('@ ')) g23 = ln === '@ DOM' ? DOM23 : MIX;
    else if (/^[TF]\t/.test(ln)) check(`S23 ${ln[0] === 'T' ? 'a true' : 'a false'} twin is judged`, (dir(ln.slice(2), g23).length === 0) === (ln[0] === 'T'), `${ln} :: ${dir(ln.slice(2), g23).join(' | ')}`);
  }
  // S28: sentential operators ("It is not true that P", "That P is false", "Nor does A …", "Does A …? No.", "One might think
  // that P", open questions), judged by the full gate; src/fixtures/mathvalidator-s28.txt records why its twins cannot pass by chance.
  // S28q: +780 twins, quantifier scope ("not always" / "in every case" deny all, "never" / "in either column" deny each, unframed
  // claims read "some"), in src/fixtures/mathvalidator-s28q.txt.
  for (const [f, what] of [['s28', 'sentential operator'], ['s28q', 'quantifier scope'], ['s28w', 'weak comparison'], ['s28np', 'equilibrium noun predicate'], ['s28cp', 'equilibrium count/profile'], ['s28e', 'existence/dominance/mixing'], ['s28h', 'possession/option verbs'], ['s28j', 'joint payoffs and gains'], ['s28k', 'equilibrium tuple reference']]) {
    let g28 = MIX;
    for (const ln of readFileSync(`src/fixtures/mathvalidator-${f}.txt`, 'utf8').split('\n')) {
      if (ln.startsWith('@ G ')) g28 = G(...(ln.slice(4).split(',').map(Number) as [number, number, number, number, number, number, number, number]));
      if (!/^[TF]\t/.test(ln)) continue;
      const s = ln.slice(2), is = [...validateProseDirections(s, L, g28), ...validateProseClaims(null, s, g28, computeAllNE(g28), hasEquilibriumContinuum(g28), L).issues];
      check(`S28 ${ln[0] === 'T' ? 'a true' : 'a false'} ${what} is judged`, (is.length === 0) === (ln[0] === 'T'), `${ln} :: ${is.join(' | ')}`);
    }
  }
  for (const [s, g, l, issue] of [
    ['Premium materials are better for A whether B inspects, paying 9 rather than 3, or waives, paying -4 rather than -9, so A’s warped payoff surface always tilts toward Premium instead of leveling out.', G(9, -4, 3, -9, -6, -1, 5, 5), Lb('Premium materials', 'Basic materials', 'Inspect', 'Waive'), ''],
    ['Once A prepares, B does better by exploring than by monitoring.', G(-6, 2, 1, 7, -7, 9, 7, -4), Lb('Rush', 'Prepare', 'Monitor', 'Explore'), 'direction backwards'],
    ['There is a continuum of equilibria: either A takes the Express route and B Inspects, or A takes the Express route and B Waves through, or A takes the Detour and B Inspects, or A takes the Detour and B Waves through.', G(-2, 0, -1, -6, -8, -8, 0, 0), Lb('Express route', 'Detour', 'Inspect', 'Wave through'), 'presents (Row 1, Col 1)'],
    ['A gets the same payoff from either action against Signal, but stays is better against Wait, while B gets the same payoff from either signal against Scout; once B signals, Stay is better for A.', G(1, -9, 1, 5, 8, 8, -2, 7), Lb('Scout', 'Stay', 'Signal', 'Wait'), 'payoff tie as a strict preference'],
    ['The sole equilibrium has A choose Feature and B choose Hold, because with B holding, Feature is better for A, while with B launching, A does better with Feature.', G(-7, 6, -7, -1, 9, 9, -8, -5), Lb('Feature', 'Patch', 'Launch', 'Hold'), 'payoff tie as a strict preference'],
  ] as const) {
    const is = validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), l).issues;
    check('S28h action words preserve frames and equilibrium profiles', issue ? is.some((i) => i.includes(issue)) : is.length === 0, `${s} :: ${is.join(' | ')}`);
  }
  for (const [s, l, claims, issues] of [
    ['A defects.', L, 1, 0], ['A cooperates. A defects.', L, 2, 1], ['A defects. A never defects.', L, 2, 1],
    ['That a defects is false.', L, 0, 0], ['It is not true that a defects.', L, 0, 0], ['a cooperates.', L, 0, 0],
    ['A is.', { ...L, row1: 'Is' }, 0, 0], ['B us.', { ...L, col1: 'Us' }, 0, 0],
    ['A cooperates.', { ...L, row2: 'Cooperate' }, 0, 0], ['A stays.', { ...L, row1: 'Stay', row2: 'Stays' }, 0, 0],
    ['A defects.', { ...L, col1: 'Defect' }, 1, 0],
    ['That A defects and B retreats is false.', L, 1, 1], ['That A defects and B advances is false.', L, 1, 0],
    ['It is not true that A defects and B retreats.', L, 1, 1], ['It is not true that A defects and B advances.', L, 1, 0],
  ] as const) {
    const r = validateProseDirectionsDetailed(s, l, G(0, 0, 2, 2, 0, 2, 0, 2));
    check('S28h action attribution, ambiguity and repeated claims retain reach', r.claims === claims && r.issues.length === issues, `${s} :: ${JSON.stringify(r)}`);
  }
  for (const [s, claims, issues] of [
    ['No pure equilibrium is strict, and (Cooperate, Advance) is one.', 2, 1],
    ['No pure equilibrium is strict, and (Cooperate, Advance) is not one.', 2, 0],
    ['That no pure equilibrium is strict and (Cooperate, Advance) is not one is false.', 1, 1],
    ['One might think that no pure equilibrium is strict and (Cooperate, Advance) is one.', 0, 0],
    ['Suppose no pure equilibrium is strict and (Cooperate, Advance) is one.', 0, 0],
    ['(Cooperate, Advance) is one.', 0, 0],
  ] as const) {
    const r = validateProseDirectionsDetailed(s, L, G(3, -1, -1, 1, -3, 1, 1, -1));
    check('S28k equilibrium tuple references retain reach without asserting unrelated one', r.claims === claims && r.issues.length === issues, `${s} :: ${JSON.stringify(r)}`);
  }
  for (const [s, g, claims, issues] of [
    ['It is not true that both players receive 0.', G(0, 0, 0, 0, 0, 0, 0, 0), 1, 1],
    ['It is not true that both players receive 7.', G(0, 0, 0, 0, 0, 0, 0, 0), 1, 0],
    ['That each player earns 0 is false.', G(0, 0, 0, 0, 0, 0, 0, 0), 1, 1],
    ['That each player earns 7 is false.', G(0, 0, 0, 0, 0, 0, 0, 0), 1, 0],
    ['One might think that both players receive 0.', G(0, 0, 0, 0, 0, 0, 0, 0), 0, 0],
    ['Suppose both players receive 0.', G(0, 0, 0, 0, 0, 0, 0, 0), 0, 0],
    ['A gains nothing by playing Cooperate against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 0],
    ['A gains nothing by playing Defect against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 1],
    ['It is not true that A gains nothing by playing Cooperate against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 1],
    ['It is not true that A gains nothing by playing Defect against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 0],
    ['A cannot gain by switching to Cooperate against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 0],
    ['It is not true that A cannot gain by switching to Cooperate against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 1],
    ['A does not gain by switching to Cooperate against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 0],
    ['It is not true that A does not gain by switching to Cooperate against Advance.', G(5, -8, 8, 1, -6, -9, -8, -5), 1, 1],
  ] as const) {
    const r = validateProseDirectionsDetailed(s, L, g);
    check('S28j joint payoff and gains assertions and denials retain reach', r.claims === claims && r.issues.length === issues, `${s} :: ${JSON.stringify(r)}`);
  }
  for (const r of JSON.parse(readFileSync('src/fixtures/mathvalidator-s28e-real.json', 'utf8')) as { key: string; g: GamePayoffs; labels: typeof L; prose: string }[]) {
    const is = validateProseClaims(null, r.prose, r.g, computeAllNE(r.g), hasEquilibriumContinuum(r.g), r.labels).issues;
    check('S28e verbatim benchmark pure-uniqueness and mixed-segment defects are judged', is.some((i) => /equilibrium is pure|mixed equilibrium/.test(i)), `${r.key} :: ${is.join(' | ')}`);
  }
  for (const [s, g] of [
    ['A prefers the Backup plan against an Early review but the Express plan against a Late review, while B prefers an Early review against Express and a Late review against Backup. The game therefore has no pure equilibrium: every pure pair of choices leaves one player wanting to switch, so B is indifferent between their reviews and A is indifferent between their plans. The continuum of equilibria includes the Early review with Express and the Late review with Backup, represented by the single representative point (1, 0), with A’s warped payoff surface reflecting genuine strategic interaction.', G(-7, 0, 5, -5, -8, -8, -4, -4)],
    ['Mara prefers the Detour against an Early Update but the Direct Route against a Late Update, while Noah prefers an Early Update against the Direct Route and a Late Update against the Detour. The game therefore has no pure equilibrium: every pure pair of choices leaves one player wanting to switch, so the choices are balanced by a continuum of points. The representative equilibrium is Mara choosing the Direct Route and Noah choosing an Early Update, but there is also Mara choosing the Detour with Noah choosing a Late Update, or Mara choosing the Detour with Noah choosing an Early Update.', G(-9, 6, -5, -5, 1, 1, 6, 6)],
  ] as const) check('S28e causal adverb does not hide a no-pure contradiction', validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), L).issues.some((i) => i.includes('no pure equilibrium')), s);
  // Geometry's conditional mixing is not equilibrium mixing; existence clauses must leave following frames intact.
  for (const [s, g, l] of [
    ["The sole equilibrium has A choose Early Launch and B choose Large Order, yielding payoffs 0 and 9. Large Order is better for B whether A launches early or delays, and against a Large Order, Early Launch is better for A. Geometrically, the choices warp A’s payoff surface and create a shelf of indifference when B mixes, but there is no joint interior flat spot: the equilibrium lies on the edge because B is pinned to Large Order.", G(-9, 0, -7, -5, 3, 9, -2, 7), Lb('Early Launch', 'Delayed Launch', 'Small Order', 'Large Order')],
    ["B’s Exclusive content is better whether A chooses Low price or Exclusive content, so B has a dominant strategy. Once B launches with Exclusive content, A does better with Low price than Exclusive content. The sole equilibrium therefore has A choose Low price and B choose Exclusive content. A’s warped payoff surface has a level shelf when B mixes, but there is no interior joint flat spot because both players are pinned to pure actions.", G(2, 1, 3, -1, -4, -1, -9, 5), Lb('Low price', 'Exclusive content', 'Low price', 'Exclusive content')],
    ["Station B is pinned to Local programming: Local pays 8 rather than 3 against News, and Local pays 3 rather than -4 against Music. Once B chooses Local, A does better with Music, so the sole equilibrium is A choosing Music and B choosing Local, yielding performance scores 5 and 3. Geometrically, the interaction warps A’s payoff surface, but B’s surface is not its mirror and has its own level shelf when A mixes; the equilibrium is therefore a corner rather than an interior joint flat spot.", G(-3, -3, 5, -8, 8, 3, 3, -4), Lb('News', 'Music', 'Local', 'National')],
    ["There is one equilibrium: Coordinator A uses Targeted Hold and Coordinator B uses Ground Check. Ground Check is better for B whether A uses Rapid Sweep or Targeted Hold, so B has no reason to mix. Once B is pinned to Ground Check, A receives 4 from Targeted Hold rather than -3 from Rapid Sweep, making Targeted Hold A’s better response. Geometrically, A’s warped payoff surface has a level shelf when B mixes, but there is no interior joint flat spot; the equilibrium is instead a corner where both coordinators are pinned to their equilibrium actions.", G(8, -3, -2, 4, 1, 8, -6, 7), Lb('Rapid Sweep', 'Targeted Hold', 'Drone Scan', 'Ground Check')],
    ["There is no pure equilibrium: against the North Post A does better with the Direct Route, against the South Post A does better with the Detour, and against the Direct Route B does better with the South Post, while against the Detour B does better with the North Post.", G(2, -8, -6, -2, -9, -7, 9, -3), Lb('Direct Route', 'Detour', 'North Post', 'South Post')],
    ["There is no pure equilibrium: against an Early launch A prefers a Targeted campaign, against a Late launch A prefers a Broad campaign, while B prefers an Early launch against Broad and a Late launch against Targeted.", G(1, 2, 3, 1, 9, 3, 0, 9), Lb('Broad campaign', 'Targeted campaign', 'Early launch', 'Late launch')],
    ["There is no pure equilibrium: against North Checkpoint A prefers Flexible Route, against South Checkpoint A prefers Fixed Route, while B prefers North Checkpoint against Fixed Route and South Checkpoint against Flexible Route.", G(-6, -6, 5, -9, 6, -2, -8, -3), Lb('Fixed Route', 'Flexible Route', 'North Checkpoint', 'South Checkpoint')],
  ] as const) check('S28e corpus frames and conditional shelves survive', validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), l).issues.length === 0, s);
  for (const [s, g, l] of [
    ['There are two pure equilibria and no mixed equilibrium: A sends the shipment by Air while B uses Contract Y, or A sends it by Sea while B uses Contract X.', G(-8, -9, -3, -9, -8, -6, 6, -8), Lb('Air', 'Sea', 'Contract X', 'Contract Y')],
    ['Geometrically, A’s warped payoff surface becomes level when B uses Strict with probability two-fifths, but there is no joint interior flat spot, so the solver reports no mixed equilibrium.', G(-1, -8, -4, -6, 9, 6, 4, 4), Lb('Ambitious plan', 'Cautious plan', 'Strict review', 'Flexible review')],
    ['There are exactly two pure equilibria and no mixed equilibrium: the hospital chooses Full rollout while the insurer chooses Review, or the hospital chooses Pilot while the insurer chooses Review.', G(-3, -1, -3, 7, 9, 9, -3, -6), Lb('Pilot', 'Full rollout', 'Review', 'Auto-approve')],
    ['There are exactly two pure equilibria and no mixed equilibrium: Nova Labs chooses Pilot while the regulator chooses Fast-track, or Nova Labs chooses Full launch while the regulator chooses Audit.', G(4, -1, 8, -8, -2, 7, -7, -7), Lb('Pilot', 'Full launch', 'Audit', 'Fast-track')],
    ['There are exactly two pure equilibria and no mixed equilibrium: the Supplier uses Basic Bid and the Inspector Routine Review, or the Supplier uses Enhanced Bid and the Inspector Routine Review.', G(-2, -9, -2, 7, -3, -3, 5, -9), Lb('Basic Bid', 'Enhanced Bid', 'Routine Review', 'Lenient Review')],
    ['Neither side can profitably upset any of the three listed corners, and the complete equilibrium list contains no mixed equilibrium.', G(4, -6, 4, -7, -5, -5, -4, -6), Lb('Standard bid', 'Discount bid', 'Plan Alpha', 'Plan Beta')],
  ] as const) check('S28e verbatim no-mixed claim refuses equilibrium segments', validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), l).issues.some((i) => i.includes('mixed equilibrium')), s);
  for (const [s, want] of [['A mixes.', false], ['B has a dominant strategy.', false], ['There is no pure equilibrium.', false], ['There is no mixed equilibrium.', true], ['It is not true that A has a dominant strategy.', false]] as const) {
    const g = G(5, -8, 8, 1, -6, -9, -8, -5);
    check('S28e no-label claims path judges existence and mixing', (validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g)).issues.length === 0) === want, s);
    check('S28e no-label direction path judges existence and mixing', (validateProseDirections(s, null, g).length === 0) === want, s);
  }
  for (const s of ['There is no pure equilibrium.', 'The game has no pure equilibrium.', 'The game therefore has no pure equilibrium.']) {
    const is = validateProseDirections(s, L, G(5, -8, 8, 1, -6, -9, -8, -5));
    check('S28e existence scope is judged once without deleting its frame', is.length === 1 && is[0].includes('no pure equilibrium'), `${s} :: ${is.join(' | ')}`);
  }
  // Tuple positions resolve shared labels; punctuation belongs to the label, not to an aside.
  for (const [a, b, c, d] of [['Left', 'Right', 'Left', 'Right'], ['Plan 1', 'Plan 2', 'Act 1', 'Act 2'], ['Hold (steady)', 'Move (fast)', 'Review (early)', 'Wait (late)'], ['A, now', 'B, later', 'C, now', 'D, later'], ['Not Now', 'Now', 'Never Wait', 'Wait']]) {
    const g = G(2, 0, 0, 2, 2, 0, 0, 2), l = Lb(a, b, c, d);
    for (const [r, ra] of [[1, a], [2, b]] as const) for (const [q, co] of [[1, c], [2, d]] as const) for (const neg of ['', 'not ']) {
      const body = `(${ra}, ${co}) is ${neg}an equilibrium`, yes = (r === q) !== !!neg;
      for (const [s, want] of [[body + '.', yes], ['It is not true that ' + body + '.', !yes]] as const) {
        const is = validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), l).issues;
        check('S28cp tuple position resolves shared and punctuated labels', (is.length === 0) === want, `${s} :: ${is.join(' | ')}`);
      }
    }
  }
  for (const [a, b, c, d, s] of [['Same', 'Same', 'First', 'Second', '(Same, Second) is an equilibrium.'], ['First', 'Second', 'Same', 'Same', '(Second, Same) is an equilibrium.'], ['Same', 'Same', 'Same', 'Same', '(Same, Same) is an equilibrium.']]) {
    const g = G(5, -8, 8, 1, -6, -9, -8, -5), l = Lb(a, b, c, d);
    check('S28cp identical own labels remain ambiguous', validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), l).issues.length === 0, s);
  }
  // S23: real report sentences (verbatim). Worked by hand: Economy vs Late pays 5 vs -9; the Light Review figures are the Full
  // Audit column's; Rival app vs Build plugin pays 9 vs -2; Plan West ties 4/4; Inland vs Night pays 8 vs -6. The rest are true.
  for (const [s, t, g, l] of [
    ['Intensive Review is better for the auditor whether the firm chooses Full or Minimal Disclosure: against Full it pays -2 rather than -9, and against Minimal it pays 5 rather than 2.', true, G(-2, 5, -9, 2, 9, 6, 4, 9), Lb('Intensive Review', 'Light Review', 'Full Disclosure', 'Minimal Disclosure')],
    ['The distributor always does better with Express than with Standard: Express does better against Brief and against Detailed.', true, G(-8, -7, -8, -7, 5, 8, -4, 1), Lb('Brief', 'Detailed', 'Standard', 'Express')],
    ['There is no pure equilibrium: against a Long contract, the port prefers Maintain, earning 5 rather than 1, but against the Spot market it prefers Expand, earning -5 rather than -6.', true, G(1, -5, 5, -6, 6, 3, -5, 8), Lb('Expand', 'Maintain', 'Long contract', 'Spot market')],
    ['Birch has a dominant option: Flexible beats Tight whether Aster chooses Bold or Steady, receiving 8 rather than -9 for Bold or -5 rather than -7 for Steady.', true, G(-9, 7, -6, -6, -9, 8, -7, -5), Lb('Bold', 'Steady', 'Tight', 'Flexible')],
    ['Against Late Dispatch, A prefers Economy, receiving 5 rather than 1 from Express, while B prefers Late Dispatch against Economy, receiving 7 rather than -2 from Early Dispatch.', false, G(1, -9, 1, 5, 8, 8, -2, 7), Lb('Express', 'Economy', 'Early Dispatch', 'Late Dispatch')],
    ['Against a Minor Audit, the inspector does better with a Light Review, earning 0 rather than -7; against a Full Audit, the inspector gets 0 from either review.', false, G(-8, 0, -2, 8, -6, -7, 0, 0), Lb('Minor Audit', 'Full Audit', 'Light Review', 'Full Review')],
    ['Once A chooses Closed suite, B does better with Rival app, earning 9 rather than 0 from Build plugin, so the sole equilibrium has A choose Closed suite and B choose Rival app.', false, G(9, 2, 0, 9, 0, 2, -2, 9), Lb('Open platform', 'Closed suite', 'Build plugin', 'Rival app')],
    ['Once A commits to Full Rollout, Plan West does better for B than Plan East, so there are two equilibrium plans.', false, G(-1, -2, 4, 6, -3, 4, 4, 4), Lb('Pilot Program', 'Full Rollout', 'Plan East', 'Plan West')],
    ['Against the Night crew, the dispatcher prefers the Inland route, earning 8 rather than 7; against the Inland route, the manager prefers the Day crew, earning 3 rather than -5.', false, G(7, -6, 7, 8, -8, -8, 3, -5), Lb('Coastal route', 'Inland route', 'Day crew', 'Night crew')],
    // HEAD flagged these two true ones (the "than" object read as the weld's subject): Aggressive 4>2, 1>-3; Central 4>-2, 3>-8.
    ['The project lead always does better with the Aggressive Plan than the Conservative Plan: it pays 4 rather than 2 under Strict Review and 1 rather than -3 under Light Review.', true, G(4, 1, 2, -3, -9, -8, 1, -9), Lb('Aggressive Plan', 'Conservative Plan', 'Strict Review', 'Light Review')],
    ['Firm B likewise does better with Central than Riverside, receiving 4 rather than -2 against Standard and 3 rather than -8 against Express.', true, G(8, -4, 9, 1, 4, -2, 3, -8), Lb('Standard', 'Express', 'Central', 'Riverside')],
    // Bare pairs after a frame label: true as written; its column-swapped twin (not real) passed at HEAD.
    ['A’s operational tradeoff is one-sided: Express beats Economy at East Hub, 4 rather than -2, and at West Hub, 1 rather than -3, so Express is dominant.', true, G(4, 1, -2, -3, -5, 9, 6, 1), Lb('Express', 'Economy', 'East Hub', 'West Hub')],
    ['A’s operational tradeoff is one-sided: Express beats Economy at East Hub, 1 rather than -3, and at West Hub, 4 rather than -2, so Express is dominant.', false, G(4, 1, -2, -3, -5, 9, 6, 1), Lb('Express', 'Economy', 'East Hub', 'West Hub')],
    // A label named "Avoid" is no complement: the first (real, true) was flagged by the S23 complement arm before labels were
    // blanked. Avoid vs Enter: -2 > -7 against Visible patrol; Enter vs Avoid: 2 > -1 against Plainclothes security.
    ...([
      ['The museum is indifferent between Visible patrol and Plainclothes security whether the thief chooses Enter or Avoid, while the thief prefers Avoid against Visible patrol and Enter against Plainclothes security.', true],
      ['The thief prefers Enter against Visible patrol and Avoid against Plainclothes security.', false],
      ['B prefers Avoid unless A plays Plainclothes security.', true], ['B prefers Enter unless A plays Plainclothes security.', false],
      ['B prefers Avoid against anything other than Plainclothes security.', true], ['B prefers Enter against anything other than Plainclothes security.', false],
      ['Apart from that, B prefers Avoid against Visible patrol.', true], ['Apart from that, B prefers Enter against Visible patrol.', false],
    ] as [string, boolean][]).map(([s, t]) => [s, t, G(-1, 0, -1, 0, -7, -2, 2, -1), Lb('Visible patrol', 'Plainclothes security', 'Enter', 'Avoid')]),
    // S26b: an unframed claim is judged across both columns. Convoy pays the officer 4 vs 7 and -5 vs 7 (false); the rest tie in
    // one or both columns ("pinned to X" at an equilibrium) or win one (bold launch), so a non-strict reading would flag them.
    ['Geometrically, A’s warped payoff surface has a level shelf when the officer assigns probability 0.1429 to Airlift, but there is no interior joint flat spot: the equilibrium lies on the edge because the officer is pinned to Convoy.', false, G(-9, -3, 3, -5, 7, 4, 7, -5), Lb('Direct Route', 'Detour', 'Airlift', 'Convoy')],
    ['The firm’s choice is pinned to Economy by the other firm’s network; if Firm B chooses Direct, Firm A does better with Express, while Firm B does better with Hub against Economy.', true, G(9, -4, 9, -7, 4, -1, -5, -9), Lb('Express', 'Economy', 'Hub', 'Direct')],
    ['Geometrically, A’s payoff surface is a flat plane with no level shelf, so there is no interior joint flat spot; the equilibrium lies on the edge at the corner where A is pinned to Indoor.', false, G(1, 8, 1, 8, -2, 2, 9, -5), Lb('Indoor', 'Outdoor', 'Full Crew', 'Lean Crew')],
    ['At Indoor–Day, Indoor is A’s better response to Day and Day is B’s better response to Indoor; at Outdoor–Night, Night is B’s better response to Outdoor, while A gains nothing by switching to Indoor.', true, G(0, 9, -6, 9, 4, -6, -2, 3), Lb('Indoor', 'Outdoor', 'Day', 'Night')],
    ['There is no payoff tradeoff here: neither applicant needs to favor Online filing over Paper filing, nor does the clerk need to favor Automated review over Manual review.', true, G(-2, -2, -2, -2, -3, -3, -3, -3), Lb('Online filing', 'Paper filing', 'Automated review', 'Manual review')],
    ['The product manager prefers a bold launch whether the auditor conducts a full or light review, while the auditor prefers a full review whether the manager chooses a bold or cautious launch.', true, G(1, 8, -3, 7, -4, -9, -4, -8), Lb('Bold launch', 'Cautious launch', 'Full review', 'Light review')],
  ] as [string, boolean, GamePayoffs, typeof L][]) check(`S23 ${t ? 'a true' : 'a false'} real report sentence is judged`, (dir(s, g, l).length === 0) === t, `${s} :: ${dir(s, g, l).join(' | ')}`);
  // S26: verbatim real report sentences with their twins (src/fixtures/mathvalidator-s26-real.tsv; its header has the sources).
  for (const ln of readFileSync('src/fixtures/mathvalidator-s26-real.tsv', 'utf8').split('\n')) {
    const [v, gj, lj, s] = ln.split('\t');
    if (!/^[TF]$/.test(v) || !s) continue;
    const [row1, row2, col1, col2] = JSON.parse(lj) as string[], is = dir(s, commitPayoffs(JSON.parse(gj)), { ...L, row1, row2, col1, col2 });
    check(`S26 ${v === 'T' ? 'a true' : 'a false'} real sentence or twin is judged`, (is.length === 0) === (v === 'T'), `${s} :: ${is.join(' | ')}`);
  }
  // S27c: "Row 1" is both the label and its alias (two hits at one index): one claim, one issue.
  const once = validateProseDirections('A always plays Row 1.', { ...L, row1: 'Row 1', row2: 'Row 2', col1: 'Col 1', col2: 'Col 2' }, G(5, -8, 8, 1, -6, -9, -8, -5));
  check('S27c a label hit twice is one claim', once.length === 1, once.join(' | '));
}

// ── K1: "X and Y with probability 0.333 each" gives both options the figure ──
// Real record (the first row), false: y* = 1/3, so South Checkpoint has 2/3. Truth by hand: an equilibrium p with p and 1 - p both at the figure.
{
  const N = { name: 'X', row1: 'High Route', row2: 'Low Route', col1: 'North Checkpoint', col2: 'South Checkpoint', description: '' };
  const g13 = { a11: 2, a12: 0, a21: 0, a22: 1, b11: -2, b12: 0, b21: 0, b22: -1 } as GamePayoffs, g12 = { a11: 1, a12: 0, a21: 0, a22: 1, b11: -1, b12: 0, b21: 0, b22: -1 } as GamePayoffs;   // y* = 1/3, 1/2
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, N, g); check(`K1 ${truth ? 'true' : 'false'} figure for each option`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'In the sole equilibrium, A mixes between High Route with probability 0.333 and Low Route with probability 0.667, while B mixes between North Checkpoint and South Checkpoint with probability 0.333 each.', g13);
  for (const [f, lo, hi] of [['with probability 0.333', 0.333, 0.333], ['with probability 0.667', 0.667, 0.667], ['with probability 0.5', 0.5, 0.5], ['50% of the time', 0.5, 0.5], ['with a 33% chance', 0.33, 0.33], ['with probability at least 0.3', 0.3, 1], ['with probability at least 0.4', 0.4, 1], ['with probability at most 0.6', 0, 0.6]] as const)
    for (const [g, y] of [[g13, 1 / 3], [g12, 0.5]] as const) {
      const t = [y, 1 - y].every((p) => p > lo - 0.02 && p < hi + 0.02);
      row(t, `B plays North Checkpoint and South Checkpoint ${f} each.`, g);
      if (/^with prob/.test(f)) row(t, `B mixes between South Checkpoint and North Checkpoint, each ${f}.`.replace(', each', ' each'), g);
    }
  row(true, 'B does not play South Checkpoint and North Checkpoint with probability 0.333 each.', g13);
  row(false, 'B does not play South Checkpoint and North Checkpoint with probability 0.5 each.', g12);
  row(true, 'If B plays North Checkpoint and South Checkpoint with probability 0.5 each, A prefers High Route.', g13);
  row(true, 'B plays North Checkpoint and South Checkpoint with probabilities 0.333 and 0.667.', g13);
}

// ── K2: the label after a contrast names the same figure's option in every pair of a sentence ──
// Real record (the first row), false: -2 is Indoor's payoff against Evening, not Outdoor's. Cells by hand: A Indoor 3 / -2, Outdoor 5 / 1.
{
  const N = { name: 'X', row1: 'Indoor', row2: 'Outdoor', col1: 'Morning', col2: 'Evening', description: '' }, g = { a11: 3, a12: -2, a21: 5, a22: 1, b11: -2, b12: 2, b21: 4, b22: 0 } as GamePayoffs;
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, N, g); check(`K2 ${truth ? 'true' : 'false'} pair of contrasts`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  const S = (x: string, y: string) => `Outdoor is A’s dominant choice: it gives A 5 rather than 3 for ${x} when B chooses Morning, and 1 rather than -2 for ${y} when B chooses Evening.`;
  row(false, S('Indoor', 'Outdoor')); row(true, S('Indoor', 'Indoor')); row(false, S('Outdoor', 'Indoor'));
  for (const p of ['for', 'from', 'with']) for (const c of ['rather than', 'instead of', 'versus']) for (const [x, y] of [['Indoor', 'Indoor'], ['Indoor', 'Outdoor'], ['Outdoor', 'Indoor']])
    row(x === y, `A gets 5 ${c} 3 ${p} ${x} against Morning and 1 ${c} -2 ${p} ${y} against Evening.`);
  const B = (x: string, y: string) => `B gets 2 rather than -2 for ${x} against Indoor, and 4 rather than 0 for ${y} against Outdoor.`;   // B: Morning -2 / 4, Evening 2 / 0
  row(true, B('Morning', 'Evening')); row(false, B('Morning', 'Morning'));
}

// ── K3, K4: "the two equilibria" and "the two pure equilibria" are counts wherever they stand ──
// Real records, false: a continuum (A plays Automated, B is indifferent) called two equilibria; four pure equilibria (all payoffs 0) called two.
{
  const row = (truth: boolean, s: string, g: GamePayoffs, L: string[]) => { const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g); check(`K3 ${truth ? 'true' : 'false'} count of equilibria`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, au = ['Manual', 'Automated', 'Inspect', 'Skip'], si = ['North Site', 'South Site', 'Morning', 'Afternoon'];
  const edge = G(-1, -8, 5, -5, -2, 0, -6, -6), zero = G(0, 0, 0, 0, 0, 0, 0, 0), coord = G(1, 0, 0, 1, 1, 0, 0, 1), one = G(5, 5, 0, 0, 5, 0, 5, 0), three = G(-2, 2, -2, -9, 3, 3, -7, -8);
  row(false, 'Once A automates, B is indifferent between Inspect and Skip, making the two equilibria (Automated, Inspect) and (Automated, Skip).', edge, au);
  row(true, 'Once A automates, B is indifferent between Inspect and Skip, making the two pure equilibria (Automated, Inspect) and (Automated, Skip).', edge, au);
  row(false, 'The two pure equilibria are therefore the North Site with Morning and the North Site with Afternoon, or the South Site with Morning and the South Site with Afternoon.', zero, si);
  row(true, 'The four pure equilibria are therefore the North Site with Morning and the North Site with Afternoon, or the South Site with Morning and the South Site with Afternoon.', zero, si);
  row(false, 'There is no flat shelf, while the two equilibria lie on the edge rather than at an interior joint flat spot.', G(-2, -2, 9, 5, 0, 4, 2, 2), au);   // real, false: A's second row, B tied
  // Pure equilibria by hand: edge 2, zero 4, coord 2 (3 in all), one 1, three 3 (inside a continuum).
  for (const [g, pure, all] of [[edge, 2, Infinity], [zero, 4, Infinity], [coord, 2, 3], [one, 1, 1], [three, 3, Infinity]] as const)
    for (const [k, w] of [[2, 'two'], [3, 'three'], [4, 'four']] as const) for (const tail of ['are easy to find', 'sit at corners', 'follow at once']) {
      row(k === pure, `The ${w} pure equilibria ${tail}.`, g, si); row(k === pure, `So the ${w} pure-strategy Nash equilibria ${tail}.`, g, si);
      if (k >= all || all === Infinity) row(k === all, `The ${w} equilibria ${tail}.`, g, si);
    }
  row(true, 'There are two pure equilibria. The two equilibria lie at corners.', edge, au);
  for (const t of ['Once A automates, the two equilibria reported here, one with Inspect and one with Skip, pay B the same.', 'The two equilibria shown above sit at corners.', 'The two pure equilibria are the ends of a continuum: A automates and B may mix at will.']) row(true, t, edge, au);
  for (const t of ['A mixed equilibrium lies between the two pure equilibria.', 'The two pure equilibria and the mixed equilibrium make three in all.', 'Besides the two pure equilibria, there is a mixed one.']) row(true, t, coord, si);
  row(true, 'The two equilibria in pure strategies are strict, and the two pure equilibria at the corners stay.', three, si);   // a place or a condition picks some of them out
}

// ── K5: "each firm …: X is better whether its rival plays X or Y" claims dominance for both players ──
// Real records (the first two rows), false: launching late dominates for both; the Full Audit loses for B against a Quick Review (-9 < -4).
{
  const row = (truth: boolean, s: string, g: GamePayoffs, a: string, b: string) => { const i = validateProseDirections(s, { row1: a, row2: b, col1: a, col2: b }, g); check(`K5 ${truth ? 'true' : 'false'} dominance for each player`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  const L = { a11: -9, a12: -3, a21: 9, a22: -1, b11: -9, b12: 2, b21: 4, b22: 9 } as GamePayoffs;
  row(false, 'Each firm faces the same tradeoff: launching early is better than launching late whether its rival launches early or late, while launching late is better whether its rival launches early or late.', L, 'Launch early', 'Launch late');
  row(true, 'Each firm faces the same tradeoff: launching late is better than launching early whether its rival launches early or late.', L, 'Launch early', 'Launch late');
  row(false, 'The sole equilibrium is the corner where both managers choose a Full Audit, because a Full Audit is better for each regardless of the other manager’s process.', { a11: 9, a12: -4, a21: 7, a22: -8, b11: 9, b12: 6, b21: -9, b22: -4 }, 'Full Audit', 'Quick Review');
  // One owner named beside "both"/"each" is that player's claim only (launching late dominates for A, launching early for B).
  const O = { a11: -9, a12: -3, a21: 9, a22: -1, b11: 5, b12: 2, b21: 4, b22: 1 } as GamePayoffs;
  for (const s of ['Firm A’s Launch late is better whether its rival launches early or late, so both firms know what A will do.', 'For Firm A, Launch late is better whether its rival launches early or late, although both firms would like to coordinate.',
    'A dominant choice for A exists: Launch late is better whether its rival launches early or late, and both firms know it.', 'Both firms have dominant strategies: Firm A finds that launching late is better whether its rival launches early or late.',
    'To A, launching late is better whether its rival launches early or late; both know this.', 'Player A sees that launching late is better no matter what the other firm does, and each firm knows it.',
    'Both firms have a dominant strategy; for the leader, launching late is better whether its rival launches early or late.', 'Both firms have dominant strategies: the leader finds launching late is better whether its rival launches early or late.',
    'Both firms agree about A: launching late is better whether its rival launches early or late.',
    'Each firm has a dominant strategy: for A, launching late is better than launching early whether its rival launches early or late, and for B, launching early is better whether its rival launches early or late.']) row(true, s, O, 'Launch early', 'Launch late');
  const rnd = seededRandom(3305), v = () => Math.floor(rnd() * 9) - 4, R = ['Alpha', 'Beta']; let both = 0;
  for (let i = 0; i < 600; i++) {
    const k = i % 3 ? 0 : 6, g = commitPayoffs({ a11: v() + k, a12: v() + k, a21: v(), a22: v(), b11: v() + k, b12: v(), b21: v() + k, b22: v() }), d = [g.a11 - g.a21, g.a12 - g.a22, g.b11 - g.b12, g.b21 - g.b22];
    for (const o of [0, 1]) {
      const t = d.every((x) => (o ? -x : x) > 0); if (t) both++;
      for (const s of [`For each firm, ${R[o]} is better than ${R[1 - o]} whether its rival chooses Alpha or Beta.`, `Each lab faces a simple choice: ${R[o]} is better whether the other lab picks Alpha or Beta.`, `Both should agree, because ${R[o]} is strictly better for each regardless of the other lab’s choice.`, `Each is choosing between Alpha and Beta, but ${R[o]} is better for each firm no matter which one its rival offers.`]) row(t, s, g, 'Alpha', 'Beta');
    }
  }
  check('K5 reach: dominance for both', both > 50, String(both));
}

// ── K6: several equilibria are never "the interior joint flat spot", which is one point ──
// Real records (the first two rows), false: two pure equilibria at corners, one mixed equilibrium at the flat spot.
{
  const N = { name: 'X', row1: 'Bold Launch', row2: 'Careful Launch', col1: 'Bold Review', col2: 'Careful Review', description: '' };
  const g1 = { a11: -9, a12: -5, a21: -7, a22: -7, b11: -2, b12: -1, b21: -2, b22: -3 } as GamePayoffs, g2 = { a11: 4, a12: -6, a21: 1, a22: 3, b11: 5, b12: -5, b21: -9, b22: 4 } as GamePayoffs;
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, N, g); check(`K6 ${truth ? 'true' : 'false'} place of the flat spot`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'Geometrically, the strategic interaction warps A’s payoff surface, and the two equilibria are the interior joint flat spot where each player’s mixture holds the other player level.', g1);
  row(false, 'Geometrically, strategic interaction warps A’s payoff surface, and the two pure equilibria are the interior joint flat spot where both surfaces are level.', g2);
  for (const g of [g1, g2]) {
    row(false, 'Both pure equilibria lie at the interior joint flat spot.', g); row(false, 'All three equilibria sit at an interior flat spot.', g); row(false, 'The two pure equilibria form the joint interior flat spot.', g);
    row(true, 'The two pure equilibria are at corners, and the mixed equilibrium is the interior joint flat spot where both surfaces are level.', g);
    row(true, 'Both pure equilibria lie at corners rather than at the interior joint flat spot.', g); row(true, 'The two pure equilibria are not the interior joint flat spot.', g); row(true, 'Both pure equilibria are the interior joint flat spot’s neighbours.', g);
  }
}

// ── K7: with the same labels on both sides, a sentence whose every label has an owner is read, figures and all ──
// The first two rows are the renderer's own sentences on shipped bank labels with one false edit; both passed. True rows were flagged or must stay.
{
  const nm = (one: string, two: string) => ({ name: 'X', row1: one, row2: two, col1: one, col2: two, description: '' });
  const row = (truth: boolean, s: string, L: ReturnType<typeof nm>, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`K7 ${truth ? 'true' : 'false'} sentence in shared labels`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  const V = nm('Sheltered Valley', 'Exposed Ridge'), gv = { a11: 4, a12: 6, a21: -8, a22: 8, b11: -6, b12: -8, b21: 1, b22: -8 } as GamePayoffs;
  row(false, "Each player has a strict best reply: against B's Sheltered Valley, A prefers Sheltered Valley (4 rather than -8); against B's Exposed Ridge, A prefers Exposed Ridge (6 rather than 8).", V, gv);
  row(false, "Each player has a strict best reply: against B's Sheltered Valley, A prefers Sheltered Valley (4 rather than -8); against B's Exposed Ridge, A prefers Exposed Ridge (9 rather than 6).", V, gv);
  row(true, "Each player has a strict best reply: against B's Sheltered Valley, A prefers Sheltered Valley (4 rather than -8); against B's Exposed Ridge, A prefers Exposed Ridge (8 rather than 6).", V, gv);
  row(false, "Against B's Exposed Ridge, A prefers Sheltered Valley (6 rather than 8).", V, gv);
  // By hand: A 1 > 0 against North, 3 > 0 against South; B 3 > 0 against A's North, 2 > 0 against A's South; x = 0.4, y = 0.75.
  const N = nm('North Route', 'South Route'), g = { a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 } as GamePayoffs;
  for (const [t, s] of [
    [true, "Against A's South Route, B prefers the North Route (2 rather than 0)."], [false, "Against A's South Route, B prefers the North Route (3 rather than 0)."],
    [true, 'A plays the North Route with probability 0.4 and B plays the North Route with probability 0.75.'], [false, 'A plays the North Route with probability 0.75 and B plays the North Route with probability 0.4.'],
    [true, 'B plays the South Route a third as often as the North Route.'], [false, 'B plays the South Route half as often as the North Route.'],
    [true, 'A plays the North Route two-thirds as often as the South Route.'], [false, 'A plays the North Route three times as often as the South Route.'],
    [true, 'A plays the South Route more often than the North Route.'], [false, 'B plays the South Route more often than the North Route.'],
    [true, 'B plays the North Route more often than A plays the North Route.'], [true, 'A uses the South Route more often than B does.'],
    [true, 'The North Route does not pay A only 1 against the South Route.'], [true, 'The South Route never pays A 1 against the South Route.'],
    [true, "A's South Route does not pay A 1 against B's South Route."], [false, "A's North Route does not pay A 1 against B's North Route."],
    [true, "A's South Route pays 3 against B's South Route and 0 against B's North Route."], [false, "A's South Route pays 0 against B's South Route."],
    [true, 'A prefers the North Route once B plays the North Route with probability above 0.75.'], [true, 'A prefers the South Route as long as B plays the South Route more than 25% of the time.'],
  ] as const) row(t, s, N, g);
  // Real records, true: not every label has an owner, so they stay unread.
  row(true, 'For each leader, the main route is better regardless of the other’s choice: for A it pays 8 rather than -8 against B’s main route and -5 rather than -7 against B’s detour, while for B it pays 8 rather than -5 against A’s main route and -1 rather than -4 against A’s detour.', nm('Main route', 'Detour'), { a11: 8, a12: -5, a21: -8, a22: -7, b11: 8, b12: -5, b21: -1, b22: -4 });
  row(true, 'There are no pure equilibria: if B launches early, A prefers launching late, earning 6 rather than 3, while if B launches late, A prefers launching early, earning 8 rather than 6; B similarly prefers launching early against A’s early launch, earning 7 rather than -3, but launching late against A’s late launch, earning 9 rather than -2.', nm('Launch Early', 'Launch Late'), { a11: 3, a12: 8, a21: 6, a22: 6, b11: 7, b12: -3, b21: -2, b22: 9 });
  // Only one label shared: the other still names its player.
  row(false, 'Quick Exit does not pay A 1 against the Late Shift.', { name: 'X', row1: 'Quick Exit', row2: 'South Route', col1: 'Late Shift', col2: 'South Route', description: '' }, g);
}

// ── K2H: a contrast that fits its label under no reading is false, also when every pair of the sentence is ──
// Director's sentence, false. Cells by hand: A North -4 / 8, South 2 / 2; B North 8 / 2, South -1 / 3. Nobody is ever paid 9 or 7.
{
  const N = { row1: 'North Route', row2: 'South Route', col1: 'Early Slot', col2: 'Late Slot' }, g = { a11: -4, a12: 8, a21: 2, a22: 2, b11: 8, b12: 2, b21: -1, b22: 3 } as GamePayoffs;
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, N, g); check(`K2H ${truth ? 'true' : 'false'} contrast`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'It gives the carrier 9 rather than -4 for the North Route with Early and 7 rather than 2 for the South Route with Late.');
  row(false, 'It gives the carrier 9 rather than -4 for the North Route.');
  row(false, 'It gives the carrier 2 rather than -4 for the North Route with Early and 7 rather than 5 for the South Route with Late.');
  row(false, 'It gives the operator 6 rather than 5 for the Late Slot against North.');
  row(true, 'It gives the carrier 2 rather than -4 for the North Route with Early.');
  row(true, 'Against Early, the carrier gets 2 rather than -4 for the North Route, and against Late, 8 rather than 2 for the South Route.');   // each frame stands before its pair
  row(true, 'The operator gets 8 rather than 2 for the Late Slot against North.');
  row(true, 'Facing Early, the carrier gets 2 rather than -4 for the South Route.'); row(true, 'The operator gets -1 rather than 3 for the Late Slot against South.');   // the label owns the first figure; the second column
  row(true, 'The operator gets 8 rather than 2 with the North Route, and 3 rather than -1 with the South Route.');   // the label is the opponent's option there
}

// ── S3: a count that opens a sentence states a mix; the full stop before it is no decimal point ──
// y* = 3/4 by hand (A: q = 3(1 - q)), so B plays Advance three times out of four.
{
  const N = { row1: 'Cooperate', row2: 'Defect', col1: 'Advance', col2: 'Retreat' }, g = { a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 } as GamePayoffs;
  for (const h of ['', 'It is a mixed game. ', 'The game has no pure equilibrium. ']) for (const [f, truth] of [['One out of four times', false], ['Three out of four times', true], ['One time out of four', false], ['Three times out of four', true]] as const) {
    const s = `${h}${f}, B plays Advance.`, i = validateProseDirections(s, N, g); check(`S3 ${truth ? 'true' : 'false'} count at a sentence start`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`);
  }
}

// ── S4: "A prefers X once / as long as / unless B plays Y with probability V" supposes B's mix, it states none ──
// By hand: A prefers Cooperate exactly when y > 3/4, B prefers Advance exactly when x < 2/5.
{
  const N = { row1: 'Cooperate', row2: 'Defect', col1: 'Advance', col2: 'Retreat' }, g = { a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 } as GamePayoffs;
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, N, g); check(`S4 ${truth ? 'true' : 'false'} claim at a supposed mix`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const c of [(o: string) => `A prefers ${o}`, (o: string) => `${o} is better for A`, (o: string) => `${o} is A's best reply`]) {
    for (const w of ['once', 'after', 'as long as', 'as soon as', 'provided', 'provided that']) for (const [v, up] of [['above 0.75', true], ['below 0.75', false], ['1', true], ['0.9', true], ['0.2', false]] as const) {
      row(up, `${c('Cooperate')} ${w} B plays Advance with probability ${v}.`); row(!up, `${c('Defect')} ${w} B plays Advance with probability ${v}.`);
    }
    for (const w of ['unless', 'until']) for (const [v, up] of [['above 0.75', false], ['below 0.75', true]] as const) {
      row(up, `${c('Cooperate')} ${w} B plays Advance with probability ${v}.`); row(!up, `${c('Defect')} ${w} B plays Advance with probability ${v}.`);
    }
  }
  row(true, 'B prefers Advance once A plays Cooperate with probability below 0.4.'); row(false, 'B prefers Advance once A plays Cooperate with probability above 0.4.');
  row(false, 'B plays Advance with probability 0.5 once the game settles.'); row(true, 'B plays Advance with probability 0.75 once the game settles.');
  row(false, 'A plays Defect once B plays Advance with probability 0.9.'); row(false, 'A plays Cooperate unless B plays Advance with probability above 0.75.');   // play, not preference: still held to the equilibrium
}

// ── S5: "E[A] = N" is held to what A can be paid, not to B's payoffs ──
// By hand: Row 1 dominates, then Col 2: A gets 1, B gets 1. A is paid 1 or 0 anywhere, B 0, 1 or 2.
{
  const g = { a11: 1, a12: 1, a21: 0, a22: 0, b11: 0, b12: 1, b21: 0, b22: 2 } as GamePayoffs, seg = { a11: 0, a12: 2, a21: 2, a22: 0, b11: 5, b12: 3, b21: 4, b22: 4 } as GamePayoffs;
  const row = (truth: boolean, s: string, G = g, c: unknown[] = [{ type: 'pure', x: 1, y: 0 }]) => { const i = validateReport({ claimedEquilibria: c, prose: s } as never, G).mismatches; check(`S5 ${truth ? 'true' : 'false'} expected payoff`, (i.length === 0) === truth, `${s} :: ${JSON.stringify(i)}`); };
  for (const op of ['=', '≈']) { row(false, `The expected payoffs are E[A] ${op} 2 and E[B] ${op} 1.`); row(true, `The expected payoffs are E[A] ${op} 1 and E[B] ${op} 1.`); }
  row(true, 'If A switched, E[A] = 0 and E[B] = 2.'); row(false, 'There A=2.'); row(true, 'There B=2.');
  // x = 0 with y in [1/2, 1] is a continuum: E[A] = 2y runs from 1 to 2 and E[B] is 4; the lone (1, 1) is none (A gains by leaving).
  const c = [{ type: 'continuum', x: 0, y: 0.75 }];
  row(true, 'At a representative point E[A] = 1.5 and E[B] = 4.', seg, c); row(false, 'At a representative point E[A] = 4 and E[B] = 4.', seg, c); row(false, 'At a representative point E[A] = 1.5 and E[B] = 1.5.', seg, c);
}

// ── S6: a strict bound is known to the three decimals the app prints ──
// Thresholds by hand. B prefers Advance: 13x > 2(1 - x), x > 2/15 = 0.1333…; then 17(1 - x) > 4x, x < 17/21 = 0.8095…
{
  const N = { row1: 'Cooperate', row2: 'Defect', col1: 'Advance', col2: 'Retreat' }, lo = { a11: 2, a12: -9, a21: 1, a22: 9, b11: 9, b12: -4, b21: 2, b22: 4 } as GamePayoffs, hi = { a11: 8, a12: 0, a21: 6, a22: 0, b11: -9, b12: -5, b21: 8, b22: -9 } as GamePayoffs;
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, N, g); check(`S6 ${truth ? 'true' : 'false'} strict bound`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const w of ['when', 'if']) {
    row(true, `B prefers Advance ${w} A plays Cooperate with probability above 0.133.`, lo); row(false, `B prefers Advance ${w} A plays Cooperate with probability above 0.13.`, lo); row(false, `B prefers Retreat ${w} A plays Cooperate with probability above 0.133.`, lo);
    row(true, `B prefers Advance ${w} A plays Cooperate with probability below 0.81.`, hi); row(false, `B prefers Advance ${w} A plays Cooperate with probability below 0.811.`, hi); row(false, `B prefers Retreat ${w} A plays Cooperate with probability below 0.81.`, hi);
  }
}

// ── C1: "both equilibria" and "the game's two equilibria" count two, as "the two equilibria" does ──
// Real records (rows 1, 2), false: A plays one option, B ties, and the reverse: a continuum each.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const row = (truth: boolean, s: string, g: GamePayoffs, L = ['Inland route', 'Coastal route', 'Day crew', 'Night crew']) => { const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g); check(`C1 ${truth ? 'true' : 'false'} count of two`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  const tie = G(7, -6, 7, 8, -8, -8, 3, -5), one = G(5, 5, 0, 0, 5, 0, 5, 0);
  row(false, 'The expected-payoff surfaces are warped by the strategic interaction, but both equilibria lie on an edge rather than at an interior joint flat spot.', tie);
  row(false, 'The game’s two equilibria are Inland route with Day crew and Coastal route with Day crew.', tie);
  for (const s of ['So both equilibria lie at corners.', 'Thus both equilibria sit on the boundary.']) { row(false, s, tie); row(false, s, one); row(true, `There are two pure equilibria. ${s}`, tie); }
  row(true, 'The solver reported two corners, and both equilibria reported here use the Day crew.', tie); row(true, 'The solver reported two corners, and both equilibria use the Day crew.', tie); row(true, 'There are two pure equilibria. Both equilibria are corners.', tie); row(true, 'There is a continuum, not both equilibria alone.', tie);
}

// ── M1: a count names its kind itself, or an earlier sentence does; "one equilibrium …, the other …" counts two ──
// Real records, false: M1a two pure and one mixed; M2a-e a continuum each.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const row = (truth: boolean, s: string, g: GamePayoffs, L = ['Bold Bid', 'Safe Bid', 'Inspect', 'Waive Inspection']) => { const O = { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }; const i = [...validateProseDirections(s, O, g), ...validateProseClaims(null, s, g, computeAllNE(g), hasEquilibriumContinuum(g), O).issues]; check(`M1 ${truth ? 'true' : 'false'} count by kind`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  const three = G(-1, 4, 1, -6, -4, 3, 9, 5), tie = G(-4, 4, -4, -2, 4, -3, 3, -1), one = G(5, 5, 0, 0, 5, 0, 5, 0), mix = G(1, 0, 0, 3, 0, 3, 2, 0);
  row(false, 'Geometrically, the interaction warps A’s surface, and the two mixed equilibria meet at an interior joint flat spot, with B’s surface having its own shape rather than mirroring A’s.', three, ['Downtown', 'Campus', 'Downtown', 'Campus']);
  row(false, 'There are two pure equilibria: both firms choose Economy, and both choose Express. The other two equilibria are mixed: A chooses Express with probability 0.923 and Economy with probability 0.077, while B chooses Express with probability 0.8 and Economy with probability 0.2.', G(5, -9, 3, -1, -3, -4, -8, 4), ['Express', 'Economy', 'Express', 'Economy']);
  row(false, 'One equilibrium pairs Safe Bid with Inspect, and the other pairs Bold Bid with Inspect: once Inspect is chosen, the contractor gets the same payoff from either bid.', tie);
  row(false, 'In one equilibrium, the administrator chooses Full rollout and the insurer chooses Review; in the other, the administrator chooses Pilot and the insurer chooses Review.', G(-3, -1, -3, 7, 9, 9, -3, -6), ['Pilot', 'Full rollout', 'Review', 'Auto-approve']);
  row(false, 'One equilibrium pairs Expand with Launch, where neither manager gains by switching alone. The other pairs Conserve with Inspect, where again neither manager gains by switching alone.', G(-3, 6, -1, -3, -3, 6, -7, -7), ['Expand', 'Conserve', 'Inspect', 'Launch']);
  row(false, 'One equilibrium is Economy Plan against Economy Plan: A gets 6 instead of -4 by staying with Economy, while B gets 9 instead of 5 by staying with Economy. The other is Premium Plan against Premium Plan: B gets 3 rather than -8 by staying Premium.', G(-3, -4, -3, 6, 3, -8, 5, 9), ['Premium Plan', 'Economy Plan', 'Premium Plan', 'Economy Plan']);
  row(false, 'One equilibrium has the team choose Field Study and the board choose Private Grant. The other equilibrium has the team choose Field Study and the board choose Public Grant.', G(-7, 6, -7, -1, 9, 9, -8, -5), ['Field Study', 'Lab Study', 'Public Grant', 'Private Grant']);
  // M1: a 2x2 game has no mixed equilibrium, one, or a continuum.
  for (const g of [three, tie, one, mix]) { for (const s of ['So the two mixed equilibria balance both players.', 'Both mixed equilibria are interior.', 'The two equilibria are mixed.', 'Both equilibria are mixed.', 'All three mixed equilibria are interior.']) row(false, s, g); row(true, 'The game does not have two mixed equilibria.', g); }
  // M3: "pure" behind the count is a claim about it, not an earlier count of pure ones.
  for (const s of ['Both equilibria are pure.', 'The two equilibria are pure.', 'The two equilibria lie at corners, because both players use pure strategies.', 'Both equilibria sit at corners because the firms use pure plans.', 'All three equilibria are pure.']) { row(false, s, one); row(false, s, mix); }
  for (const s of ['Both equilibria are pure.', 'All three equilibria lie at corners.']) row(false, s, tie);
  row(true, 'There are two pure equilibria and one mixed equilibrium. Both pure equilibria are strict.', three); row(true, 'The mixed equilibrium is interior; the other two equilibria are pure.', three); row(true, 'All three equilibria leave neither player a gain from switching.', three);
  row(true, 'The game has three pure equilibria. Geometrically, all three equilibria are at corners rather than at an interior joint flat spot.', G(-2, 7, -2, -8, -8, -8, 8, 6)); row(true, 'There are two pure equilibria. The two equilibria are pure.', tie);
  // M2, the true uses: the pure ones, the reported ones, the other player, several of a continuum.
  row(true, 'There is also a mixed equilibrium in which each player uses either option with probability 0.5; against one equilibrium choice, it holds the other player indifferent, so the probabilities are chosen from the other player’s payoffs.', G(7, 0, 3, 4, 4, 1, -5, -2), ['Expedite', 'Full Study', 'Early Review', 'Late Review']);
  row(true, 'One pure equilibrium pairs Safe Bid with Inspect, and the other pairs Bold Bid with Inspect.', tie); row(true, 'One reported equilibrium pairs Safe Bid with Inspect, and the other pairs Bold Bid with Inspect.', tie); row(true, 'There are two pure equilibria. One equilibrium pairs Safe Bid with Inspect, and the other pairs Bold Bid with Inspect.', tie);
  row(true, 'One equilibrium pairs Safe Bid with Inspect, and another pairs Bold Bid with Inspect.', tie); row(true, 'One equilibrium pairs Safe Bid with Inspect, where one player gains nothing by switching while the other loses.', tie); row(true, 'One equilibrium pairs Bold Bid with Inspect. The other player has nothing to gain there.', tie);
  row(false, 'One pure equilibrium pairs Safe Bid with Inspect, and the other pairs Bold Bid with Inspect.', one); row(false, 'One equilibrium is mixed, and the other is pure.', mix); row(false, 'At one mixed equilibrium, both mix; at the other, neither does.', three);
  row(true, 'There are three pure equilibria. The other two equilibria are easy to find.', G(-2, 7, -2, -8, -8, -8, 8, 6)); row(false, 'One equilibrium is a corner. The other two equilibria are easy to find.', one);
  row(true, 'One equilibrium condition binds A, and the other has B indifferent.', tie);
  row(true, 'One equilibrium pairs Bold Bid with Waive Inspection, and the other pairs Safe Bid with Inspect. There is also a mixed equilibrium.', three);
}

// ── F1: "there is no interior joint flat spot" where one exists (user ruling, Dec 24) ──
// A spot exists iff A is level at some y inside (0,1) and B at some x inside (0,1); a player level at every mix is. Truths by hand from the four differences.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const L = ['North Patrol', 'South Patrol', 'North Route', 'South Route'];
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g); check(`F1 ${truth ? 'true' : 'false'} denial of a flat spot`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  // The approved S23 row is flagged for this claim alone: the same sentence without it stands.
  const s23 = G(1, 8, 1, 8, -2, 2, 9, -5), i23 = validateProseDirections('Geometrically, A’s payoff surface is a flat plane with no level shelf, so there is no interior joint flat spot; the equilibrium lies on the edge at the corner where A is pinned to Indoor.', { row1: 'Indoor', row2: 'Outdoor', col1: 'Full Crew', col2: 'Lean Crew' }, s23);
  check('F1 the S23 row is flagged for the flat spot only', i23.length === 1 && /denies an interior joint flat spot/.test(i23[0]), i23.join(' | '));
  check('F1 the S23 row without the flat-spot claim stands', validateProseDirections('Geometrically, A’s payoff surface is a flat plane with no level shelf; the equilibrium lies on the edge at the corner where A is pinned to Indoor.', { row1: 'Indoor', row2: 'Outdoor', col1: 'Full Crew', col2: 'Lean Crew' }, s23).length === 0, '');
  // Exists: B level everywhere and y* = 2/7; A level everywhere and x* = 7/9; both level everywhere; both roots inside (1/2, 1/2).
  // Does not: y* = 0 (a12 = a22) with B level everywhere; A level everywhere and x* = 1 (b11 = b12); A never level; both dominant; A at 2/7 but B never.
  const yes = [G(-2, 1, 8, -3, -8, -8, 3, 3), s23, G(0, 0, 0, 0, 0, 0, 0, 0), G(1, -1, -1, 1, -1, 1, 1, -1)];
  const no = [G(-2, 1, 8, 1, -8, -8, 3, 3), G(1, 8, 1, 8, 2, 2, 9, -5), G(-2, 1, 8, 3, -8, -8, 3, 3), G(3, 1, 4, 2, 3, 4, 1, 2), G(-2, 1, 8, -3, 1, 2, 3, 5)];
  const deny = ['A’s warped payoff surface becomes level when the captain uses the North Route with probability 0.2857, but there is no interior joint flat spot.', 'There is no joint interior flat spot, so the equilibria lie on the boundary.', 'The two surfaces have no joint interior flat spot.',
    'Geometrically, A’s payoff is an unwarped flat plane that still slopes with B’s choice, with no flat shelf or interior joint flat spot.', 'There is no flat shelf for A or an interior joint flat spot.', 'The surfaces are not mirrors and there is no interior joint flat spot.', 'There is neither a shelf nor an interior joint flat spot.', 'The two surfaces do not share an interior flat spot.', 'The surfaces lack a joint interior flat spot.', 'There is no interior joint flat spot shared by both surfaces.', 'A’s surface becomes level at one mix, but this is not an interior joint flat spot.'];
  for (const s of deny) { for (const g of yes) if (g !== yes[1] && g !== yes[2] && g !== yes[3] || !/0\.2857|slopes/.test(s)) row(false, s, g); for (const g of no) if (!/0\.2857|slopes|one mix/.test(s)) row(true, s, g); }
  // No denial of the point: a corner is not it, there is a line of them, a condition, a denied denial, another place.
  for (const g of [yes[0], yes[1]]) for (const s of ['The representative point lies on the boundary rather than at an interior joint flat spot.', 'One representative is x=1, y=0, a corner rather than an interior joint flat spot.', 'The reported equilibrium is not an interior joint flat spot.', 'There is no single interior joint flat spot but a whole line of them.', 'It is not true that there is no interior joint flat spot.', 'It would be wrong to say that there is no interior joint flat spot.', 'If there were no interior joint flat spot, the equilibria would lie on the boundary.', 'There is no interior joint flat spot at this corner.', 'The corner is neither a shelf nor an interior joint flat spot.', 'The two surfaces share an interior joint flat spot.']) row(true, s, g);
}

// ── J1: a best reply whose owner the sentence names, shared option words or not (20 real records) ──
// Truths by hand from the two cells of the named column. False rows are the records' own sentences on their own matrices; the true twin negates
// the claimant's payoffs, which reverses each strict preference.
{
  const row = (truth: boolean, s: string, L: string[], v: number[]) => {
    const g = { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs;
    const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g);
    check(`J1 ${truth ? 'true' : 'false'} best reply`, (i.length === 0) === truth, `${s} ${JSON.stringify(v)} :: ${i.join(' | ')}`);
  };
  const neg = (v: number[], who: string) => v.map((x, k) => (who.includes(k < 4 ? 'A' : 'B') ? 0 - x : x)), two = (a: string, b: string) => [a, b, a, b];
  const REAL: [string, string, string[], number[]][] = [
    ['B', 'While against the Station B prefers the Market.', two('Market', 'Station'), [4, 7, 8, -1, 5, 0, -7, -3]],
    ['B', 'Against A’s Downtown, B does better at Riverside.', two('Downtown', 'Riverside'), [-3, 5, 1, 0, 5, -2, -9, 5]],
    ['B', 'While against South B does better with South.', two('North route', 'South route'), [-7, 2, 6, -9, -9, 6, 7, 1]],
    ['B', 'B likewise does better with Premium when A chooses Basic.', two('Premium lineup', 'Basic lineup'), [-2, -5, -8, 8, 3, 1, 1, 6]],
    ['B', 'While against a Basic campaign B does better with a Full campaign.', two('Full campaign', 'Basic campaign'), [-6, 8, 7, -1, 6, 2, -3, 9]],
    ['B', 'B is better at Ridge Camp against A’s Valley Camp.', two('Ridge Camp', 'Valley Camp'), [5, -3, -5, 8, 2, -9, 0, 7]],
    ['B', 'If A chooses Waterfront, B does better at Station, so both trucks must mix.', two('Waterfront', 'Station'), [-4, 7, 4, 6, 4, -9, 1, 3]],
    ['B', 'While against the Station, B does better at the Plaza.', ['Station', 'Park', 'Station', 'Plaza'], [-6, 5, 6, -1, -2, -8, -3, 9]],
    ['B', 'Against A’s launch late, B does better by launching late.', two('Launch early', 'Launch late'), [3, 4, 2, 9, 0, 7, 4, 2]],
    ['B', 'B’s tradeoff reverses: Riverside is better against A’s Central Plaza, while Central Plaza is better against A’s Riverside.', two('Central Plaza', 'Riverside'), [7, 4, -9, 0, 7, -7, 2, 8]],
    ['AB', 'Each team prefers Routine against the other team’s Full exercise and Full exercise against its Routine drill.', two('Full exercise', 'Routine drill'), [-2, -5, -8, 8, 3, 1, 1, 6]],
    ['AB', 'Against a Limited release, it is better for Northlight to choose Wide, while Southbank waits.', two('Wide release', 'Limited release'), [2, -8, -6, -5, 3, -1, -9, 2]],
    ['AB', 'Bob prefers South Room when Alice chooses North Room.', two('North Room', 'South Room'), [2, 0, 0, 1, 1, 0, 0, 2]],
    ['B', 'When A upgrades, B does better deploying.', ['Patch', 'Upgrade', 'Monitor', 'Deploy'], [-2, -3, 1, -6, -3, 0, 1, -1]],
    ['B', 'Waiving inspection is better for B whether A takes the Direct Route or the Detour, so B is pinned to that option rather than mixing.', ['Direct Route', 'Detour', 'Inspect', 'Waive'], [-7, 0, -6, -8, 1, -5, 7, -4]],
  ];
  for (const [who, s, L, v] of REAL) { row(false, s, L, v); row(true, s, L, neg(v, who)); }
  // Two claims, one of them false: the twin is a matrix where both hold.
  const TWO: [string, string[], number[], number[]][] = [
    ['A does better at South Window when B chooses North Window, but at South Window against South.', two('North Window', 'South Window'), [0, 2, 4, -3, 8, 4, -9, -8], [0, 2, 4, 3, 8, 4, -9, -8]],
    ['A does better with South when B takes North, but with South when B takes South.', two('North Route', 'South Route'), [-6, 7, -3, 2, 4, 8, 1, -4], [-6, 1, -3, 2, 4, 8, 1, -4]],
    ['B likewise prefers Advertise against Launch and Wait against Launch.', ['Launch', 'Wait', 'Advertise', 'Wait'], [-6, 5, -3, -4, -4, -6, -4, 8], []],
    ['Once B uses On-site Support, A does better with Staged Deployment than Rapid Deployment, even against the Central Hub.', ['Rapid Deployment', 'Staged Deployment', 'Central Hub', 'On-site Support'], [-3, 0, -8, 6, -6, -3, -2, 1], [-3, 0, -1, 6, -6, -3, -2, 1]],
    ['The startup prefers delaying at a low price, but choosing delay leaves the partner indifferent between a high and low price.', ['Launch now', 'Delay', 'Price high', 'Price low'], [-7, -8, 7, -5, 5, 7, 4, 7], [-7, -8, 7, -5, 5, 7, 7, 7]],
    ['Choosing Delay leaves B indifferent.', ['Launch now', 'Delay', 'Price high', 'Price low'], [-6, -3, 7, -5, 5, 7, 4, 7], [-6, -3, 7, -5, 5, 7, 7, 7]],
  ];
  for (const [s, L, v, w] of TWO) { row(false, s, L, v); if (w.length) row(true, s, L, w); }
  // Both players, every cell, both word orders: each claim true or false by its own column.
  const L = two('North Route', 'South Route'), V = [5, -3, -5, -4, 2, -9, 0, 7], pay = (p: string, own: number, opp: number) => (p === 'A' ? V[2 * own + opp] : V[4 + 2 * opp + own]);
  for (const p of ['A', 'B']) for (const own of [0, 1]) for (const opp of [0, 1]) {
    const q = p === 'A' ? 'B' : 'A', t = pay(p, own, opp) > pay(p, 1 - own, opp), [x, y] = [L[own], L[opp]], [sx, sy] = [x.split(' ')[0], y.split(' ')[0]];
    for (const s of [`Against ${q}’s ${y}, ${p} prefers ${x}.`, `${p} does better with ${sx} when ${q} takes ${sy}.`, `When ${q} chooses ${y}, ${p} also prefers the ${x} to the ${L[1 - own]}.`, `Facing ${sy}, ${p} is better off with ${sx}.`]) row(t, s, L, V);
  }
  // A name is false only when it is false for either player: this one holds for B, that one for A.
  row(true, 'Bea prefers North when Ari chooses North.', two('North', 'South'), [0, 0, 1, 1, 2, 1, 0, 0]); row(true, 'Ari prefers South when Bea chooses North.', two('North', 'South'), [0, 0, 1, 1, 2, 1, 0, 0]);
  // Not such a claim: a condition, a mix, a denial, a contrast of columns.
  for (const s of ['It is unclear whether B prefers the Market when A chooses the Station.', 'When A chooses the Station with probability 0.1, B prefers the Market.', 'It would be false that B prefers the Market against the Station.', 'The report would then say B prefers the Market against the Station.', 'B does better with the Market against the Station than against the Market.', 'Except against the Station, B prefers the Market.', 'Anything but when A plays the Station, B prefers the Market.', 'Apart from when A plays the Station, B prefers the Market.', 'B prefers the Market against the Market, and the Market against the Station would pay only -7.']) row(true, s, two('Market', 'Station'), [4, 7, 8, -1, -9, -10, -7, -3]);
}

// ── J2: "x rather than y" is two payoffs of one player that one switch separates (5 real records) ──
// Truths by hand from the matrices printed beside the sentences; the true twin moves one figure to the cell the sentence names.
{
  const row = (truth: boolean, s: string, L: string[], v: number[]) => {
    const g = { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs;
    const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g);
    check(`J2 ${truth ? 'true' : 'false'} contrast`, (i.length === 0) === truth, `${s} ${JSON.stringify(v)} :: ${i.join(' | ')}`);
  };
  const bid = ['Bold', 'Steady', 'Tight', 'Flexible'], hub = ['Highway', 'Rail', 'North Hub', 'South Hub'], cam = ['Harbor', 'Ridge', 'Harbor', 'Ridge'], con = ['Rigid contract', 'Flexible contract', 'Standard review', 'Rush review'], aud = ['Full Audit', 'Limited Audit', 'Agree', 'Withdraw'];
  const s1 = 'Birch’s Flexible bidding style does better than Tight whether Aster chooses Bold (-5 rather than -9) or Steady (8 rather than -6), so Birch has a dominant strategy.';
  row(false, s1, bid, [-9, 7, -6, -6, -9, 8, -7, -5]); row(true, s1, bid, [-9, 7, -6, -6, -9, -5, -6, 8]);
  const s2 = 'Rail is A’s dominant choice: it pays 7 rather than -3 at North Hub and 5 rather than 5 at South Hub, whether B routes through North Hub or South Hub.', s2t = s2.replace('5 rather than 5', '7 rather than 5');
  row(false, s2, hub, [-3, 5, 7, 7, -2, 0, 5, 4]); row(true, s2t, hub, [-3, 5, 7, 7, -2, 0, 5, 4]);
  const s3 = 'Once A is pinned to the Ridge, B does better by choosing the Harbor, earning -5 rather than 5.';
  row(false, s3, cam, [-2, -9, 3, -6, -8, 5, -5, -6]); row(true, s3.replace('than 5', 'than -6'), cam, [-2, -9, 3, -6, -8, 5, -5, -6]);
  const s4 = 'The project lead has a genuine tradeoff: rigid pays 4 rather than -1 under standard review, while flexible pays 5 rather than 5 under rush review.';
  row(false, s4, con, [4, -7, -1, 5, -1, -6, 9, 1]); row(true, s4.replace('5 rather than 5', '5 rather than -7'), con, [4, -7, -1, 5, -1, -6, 9, 1]);
  const s5 = 'The operator has a dominant option: Agreed pays -8 rather than -9 when the manager uses Full Audit, and Agreed pays -9 rather than 2 when the manager uses Limited Audit.';
  row(false, s5, aud, [3, -2, -8, 1, -8, -9, 9, 2]); row(true, s5.replace('pays -9', 'pays 9'), aud, [3, -2, -8, 1, -8, -9, 9, 2]);
  // Every ordered pair of figures from one matrix: neighbours in a row or column of one player's table stand, all else falls.
  const V = [1, 2, 3, 4, 5, 6, 7, 8], hand = new Set(['1,2', '1,3', '2,4', '3,4', '5,6', '5,7', '6,8', '7,8'].flatMap((p) => [p, p.split(',').reverse().join(',')]));
  for (const x of V) for (const y of V) { row(hand.has(`${x},${y}`), `That choice pays ${x} rather than ${y}.`, bid, V); row(hand.has(`${x},${y}`), `The switch is worth it (${x} instead of ${y}).`, bid, V); }
  // Two switches at once, a blend, a difference, a denial, a count: no such contrast.
  for (const s of ['Both firms change course, earning 4 rather than 1.', 'With probability 0.5 on each, it pays 4 rather than 1.', 'The mix pays 2.5 rather than 1.', 'It never pays 4 rather than 1.', 'Neither firm ends up earning 4 rather than 1.', 'The firm is not getting 4 rather than 1.', 'On average it pays 4 rather than 1.', 'The game pays 4 rather than 1 more.']) row(true, s, bid, V);
}

// ── J3: the pairs a sentence gives as the pure equilibria, where both players share their words (15 real records) ──
// Truths by hand: the four switch comparisons of each named cell.
{
  const row = (truth: boolean, s: string, L: string[], v: number[]) => {
    const g = { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs;
    const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g);
    check(`J3 ${truth ? 'true' : 'false'} equilibrium pair`, (i.length === 0) === truth, `${s} ${JSON.stringify(v)} :: ${i.join(' | ')}`);
  };
  const two = (a: string, b: string) => [a, b, a, b];
  // Off-diagonal equilibria only (1,2), (2,1) | diagonal only (1,1), (2,2).
  const ANTI = [-2, 4, 1, -6, -3, 3, 9, 5], DIAG = [5, 0, -9, 4, 9, 2, -2, 6];
  const PAIRS: [string, string[]][] = [
    ['Thus the game has two pure equilibria: both firms launch Early, and both launch Late.', two('Launch Early', 'Launch Late')],
    ['The two pure equilibria are both choosing Express and both choosing Economy.', two('Express', 'Economy')],
    ['That creates two pure equilibria: both firms Inspect and both Waive.', two('Inspect', 'Waive')],
    ['There are two pure equilibria: both labs choose to fund research, and both choose to hold back.', two('Fund Research', 'Hold Back')],
    ['The two pure equilibria are Full Deploy–Full Deploy and Patch–Patch.', two('Full Deploy', 'Patch')],
    ['The two pure equilibria pair Launch with Launch, and Wait with Wait.', two('Launch', 'Wait')],
    ['At the pure equilibria, both choose the South route or both choose the North route.', two('North Route', 'South Route')],
  ];
  for (const [s, L] of PAIRS) { row(true, s, L, DIAG); row(false, s, L, ANTI); }
  for (const s of ['The two pure equilibria pair Launch with Wait, and Wait with Launch.', 'The two pure equilibria are Launch–Wait and Wait–Launch.']) { row(true, s, two('Launch', 'Wait'), ANTI); row(false, s, two('Launch', 'Wait'), DIAG); }
  row(false, 'The two pure equilibria pair Launch with Wait, and Launch with Wait; each firm’s preferred move depends on the other’s action.', two('Launch', 'Wait'), [9, -3, -7, 9, 8, -8, -2, 0]);
  row(false, 'That gives two pure equilibria, Full Deploy–Patch and Patch–Patch, plus a mixed equilibrium.', two('Full Deploy', 'Patch'), [2, 0, 0, 1, 1, 0, 0, 2]);
  row(true, 'The sole pure equilibrium is Launch–Wait.', two('Launch', 'Wait'), [6, 8, 3, 1, -8, 2, 7, 8]); row(true, 'The sole pure equilibrium is Launch–Wait.', two('Launch', 'Wait'), [3, 1, 6, 8, 2, -8, 8, 7]);
  // One equilibrium: (1,2) on the first two, by dominance; the twin moves it to (1,1).
  row(false, 'The sole equilibrium therefore has both firms launch early, giving payoffs 8 to A and 2 to B.', two('Launch Early', 'Launch Late'), [6, 8, 3, 1, -8, 2, 7, 8]);
  row(true, 'The sole equilibrium therefore has both firms launch early, giving payoffs 6 to A and 2 to B.', two('Launch Early', 'Launch Late'), [6, 8, 3, 1, 2, -8, 7, 8]);
  row(false, 'So the sole equilibrium has both choose Inspect, giving payoffs 9 and 8.', two('Inspect', 'Monitor'), [6, 9, -2, -1, -1, 8, -7, -3]);
  row(true, 'So the sole equilibrium has both choose Inspect, giving payoffs 6 and 8.', two('Inspect', 'Monitor'), [6, 9, -2, -1, 8, -1, -7, -3]);
  // Two equilibria are not one pair.
  const site = two('East Site', 'West Site'), menu = two('Premium menu', 'Discount menu'), inl = two('Coastal Route', 'Inland Route'), ari = two('Cafe', 'Park');
  for (const [s, L] of [['The two pure equilibria have both vendors at the West Site, while at either pure swap each vendor prefers the shared East Site.', site], ['At the two pure equilibria, A and B both choose the Discount menu; each is trading off the Premium menu against the Discount menu.', menu], ['Consequently, there are two pure equilibria, both using Inland, and one mixed equilibrium.', inl], ['The two pure equilibria have both organizers schedule in the evening, while the other pair has A choose morning and B choose morning.', two('Morning', 'Evening')], ['The two pure equilibria have both Ari and Bea at the Park, while the other two equilibria have them both at the Cafe.', ari]] as [string, string[]][]) row(false, s, L, [2, 0, 0, 1, 1, 0, 0, 2]);
  row(true, 'The two pure equilibria have both vendors at the West Site, or both at the East Site.', site, DIAG); row(true, 'There are two pure equilibria: A and B both choose the Discount menu; or both choose the Premium menu.', menu, DIAG); row(true, 'The two pure equilibria have both owners choosing West Plaza, where their payoffs are 1 and 2, or both choosing East Plaza, where their payoffs are 2 and 1.', two('East Plaza', 'West Plaza'), [2, 0, 0, 1, 1, 0, 0, 2]); row(true, 'In one pure equilibrium, both vendors choose the West Site.', site, DIAG);
  // The payoffs of a named shared pair.
  const pay = (x: string) => `There are two pure equilibria: A and B both choose Alpha, giving returns ${x}; or both choose Beta, giving returns 9 and 8.`, al = two('Alpha', 'Beta'), P = [7, 8, -3, 9, 3, -7, -4, 8];
  row(true, pay('7 and 3'), al, P); row(false, pay('9 and 8'), al, P); row(false, pay('7 and 8'), al, P); row(false, pay('3 to A and 7 to B'), al, P); row(false, pay('7 and -7'), al, [7, 7, -3, 9, 3, -7, -4, 8]);
  // Any verb with a named player: no pure equilibrium at all, then one at (Row 1, Col 1).
  const film = ['Blockbuster', 'Art film', 'Early release', 'Late release'], fs = 'The sole equilibrium has Studio A release a Blockbuster and Studio B choose an Early release.';
  row(false, fs, film, [-6, 7, 3, 5, -3, -4, -4, -2]); row(true, fs, film, [6, 7, 3, 5, -3, -4, -4, -2]);
  // No pair claimed: a mix, a preference, a denial.
  for (const s of ['At the mixed equilibrium, both launch Early with probability 0.4.', 'At either pure equilibrium, both prefer Launch Late to nothing.', 'Neither pure equilibrium has both firms launch Early.', 'The pure equilibria are the mismatched pairs, not both launching Early.']) row(true, s, two('Launch Early', 'Launch Late'), ANTI);
}

// ── J4: the shape a sentence gives a surface (6 real records) ──
// Truths by hand: P is indifferent where P's payoff difference, linear in the other's mix, is 0 inside [0,1]; a plane has equal differences.
{
  const row = (truth: boolean, s: string, L: string[], v: number[]) => {
    const g = { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs;
    const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g);
    check(`J4 ${truth ? 'true' : 'false'} surface shape`, (i.length === 0) === truth, `${s} ${JSON.stringify(v)} :: ${i.join(' | ')}`);
  };
  const L = ['Full Audit', 'Quick Review', 'Standard Procedures', 'Flexible Procedures'];
  // B's differences b11-b12, b21-b22: 3, 2 never level | -12, 15 level at x* = 5/9 | -6, -5 never | A: 6, 6 plane; 10, -11 level at y* = 11/21.
  const none = [7, -5, -3, 6, 5, 2, 1, -1], nine = [-3, 6, 2, -5, -4, 8, 7, -8], plane = [4, 9, -2, 3, 1, 7, -6, -1], zero = [0, 0, 0, 0, 0, 0, 0, 0], both = [4, 9, -2, 3, 1, 7, -7, -1];
  for (const s of ['B’s surface has a flat shelf when A mixes.', 'The payoff surfaces are warped rather than mirrors, and B’s surface has a level shelf when A chooses the right mix.', 'B’s payoff surface also has its own level shelf.'.replace('its own', 'a')]) { row(false, s, L, none); row(false, s, L, plane); row(true, s, L, nine); row(true, s, L, zero); }
  row(true, 'A’s warped surface has a level shelf.', L, none); row(false, 'A’s surface has a level shelf.', L, plane); row(true, 'B’s surface does not have a flat shelf.', L, none); row(true, 'It is not clear whether B’s surface has a flat shelf.', L, none);
  const at = (x: string) => `The warped payoff surfaces are not mirrors: B’s surface becomes level along A’s mix at x = ${x}, and the mixed equilibrium is the interior joint flat spot.`;
  row(false, at('0.6875'), L, nine); row(true, at('0.5556'), L, nine); row(true, at('0.56'), L, nine); row(false, at('0.54'), L, nine); row(false, 'A’s surface is level when B mixes at y = 0.5556.', L, nine); row(true, 'A’s surface is level when B mixes at y = 0.6875.', L, nine);
  const flat = 'The payoff surfaces are not mirrors or tilts toward an interior flat spot; they are both flat planes that always tilt toward the equilibrium.';
  row(false, flat, L, plane); row(true, flat, L, both); row(false, 'B’s payoff surface is a flat plane.', L, plane); row(true, 'A’s payoff surface is a flat plane.', L, plane); row(true, 'B’s payoff surface is not a flat plane.', L, plane); row(false, 'Both payoff surfaces are flat planes.', L, nine);
  for (const s of ['A’s payoff surface is a flat plane that always tilts toward the Quick Review.', 'Both players’ payoff surfaces are zero-sum and always tilt the same way.', 'B’s surface always tilts one way.']) row(false, s, L, zero);
  row(true, 'A’s payoff surface is a flat plane that always tilts toward the Full Audit.', L, plane); row(true, 'B’s surface always tilts one way.', L, none); row(true, 'Neither player finds that A’s surface always tilts.', L, zero);
}

// ── J5: one player's two stated probabilities sum to 1, in fractions and in "V each" (2 real records) ──
// Truths by hand on games whose mix is the true one: A 2/3 and 1/3, B 1/3 and 2/3 | A 3/5 and 2/5, B 1/2 and 1/2.
{
  const row = (truth: boolean, s: string, L: string[], v: number[]) => {
    const g = { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs;
    const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g);
    check(`J5 ${truth ? 'true' : 'false'} pair of probabilities`, (i.length === 0) === truth, `${s} ${JSON.stringify(v)} :: ${i.join(' | ')}`);
  };
  const L = ['Direct Route', 'Detour', 'Direct Route', 'Detour'], N = ['North Corridor', 'South Corridor', 'North Corridor', 'South Corridor'], M = ['North Corridor', 'South Corridor', 'Early', 'Late'];
  const g1 = [2, 0, 0, 1, -1, 0, 0, -2], g2 = [1, -1, -1, 1, -2, 0, 0, -3];
  const each = (v: string) => `At the sole equilibrium, B mixes between the Direct Route and the Detour with probability ${v} each.`;
  const HALF = [1, -1, -1, 1, -1, 1, 1, -1];
  row(false, each('0.333'), L, HALF); row(false, each('one-third'), L, HALF); row(false, each('0.45'), L, HALF); row(true, each('0.5'), L, HALF); row(true, each('one-half'), L, HALF); row(true, each('1/2'), L, HALF);
  row(false, 'A splits between the Detour and the Direct Route with probability 0.4 each.', L, HALF); row(true, 'A splits between the Detour and the Direct Route with probability 0.5 each.', L, HALF);
  const fr = (a: string, b: string) => `At the sole equilibrium, A uses the North Corridor with probability ${a} and the South Corridor with probability ${b}.`;
  for (const K of [N, M]) { row(false, fr('three-fifths', 'one-fifth'), K, g2); row(true, fr('three-fifths', 'two-fifths'), K, g2); row(false, fr('three-fifths', '0.3'), K, g2); row(true, fr('three-fifths', '0.4'), K, g2); }
  row(true, 'A uses the Direct Route with probability two-thirds and B uses the Detour with probability two-thirds.', L, g1); row(true, 'A uses the Direct Route with probability two-thirds and the Detour with probability one-third.', L, g1);
}

// ── J6: best replies cycle exactly when there is no pure equilibrium (3 real records) ──
// Truths by hand: matching pennies cycles; the coordination, the anti-coordination and the dominance games have a pure equilibrium.
{
  const row = (truth: boolean, s: string, L: string[], v: number[]) => {
    const g = { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs;
    const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g);
    check(`J6 ${truth ? 'true' : 'false'} cycle`, (i.length === 0) === truth, `${s} ${JSON.stringify(v)} :: ${i.join(' | ')}`);
  };
  const L = ['North Room', 'South Room', 'East Room', 'West Room'], pennies = [1, -1, -1, 1, -1, 1, 1, -1], rest = [[2, 0, 0, 1, 1, 0, 0, 2], [-4, 0, 8, -2, -4, -2, 7, -5], [3, 1, 4, 2, 3, 4, 1, 2]];
  for (const s of ['So these incentives cycle.', 'These responses cycle, so both must mix.', 'The best replies form a cycle.', 'Their responses keep cycling.', 'The incentives of the two firms cycle.', 'This cycle leaves neither side settled.', 'That response cycle makes both players mix.']) { row(true, s, L, pennies); for (const g of rest) row(false, s, L, g); }
  for (const s of ['These incentives do not cycle.', 'If the incentives cycle, both must mix.', 'Rather than let the incentives cycle, the players settle.', 'The business cycle matters little.', 'This cycle route is short.']) for (const g of rest) row(true, s, L, g);
}

// ── J7: "B plays X when A plays Y with probability V" is B's reply to that mix (invented wording) ──
// A=[1,0;0,3]: A's Cooperate is better iff y > 3/4. B=[0,3;2,0]: B's Advance is better iff x < 2/5. Truths by hand from those two roots.
{
  const g = { a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 } as GamePayoffs, L = { row1: 'Cooperate', row2: 'Defect', col1: 'Advance', col2: 'Retreat' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, L, g); check(`J7 ${truth ? 'true' : 'false'} reply to a mix`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const w of ['when', 'once', 'if']) for (const v of ['plays', 'chooses', 'picks']) for (const x of [0.1, 0.3, 0.45, 0.9]) {
    row(x > 0.4, `B ${v} Retreat ${w} A plays Cooperate with probability ${x}.`); row(x < 0.4, `B ${v} Advance ${w} A plays Cooperate with probability ${x}.`); row(x < 0.4, `B ${v} Advance ${w} A plays Defect with probability ${(1 - x).toFixed(2)}.`);
  }
  for (const w of ['when', 'once']) { row(true, `A plays Defect ${w} B plays Advance with probability below 0.75.`); row(false, `A plays Cooperate ${w} B plays Advance with probability below 0.75.`); row(true, `A plays Cooperate ${w} B plays Advance with probability above 0.75.`); row(false, `A plays Defect ${w} B plays Advance with probability above 0.75.`); }
  // At the root both options tie, so either may be played; a mix of A's own is no reply.
  row(true, 'A plays Cooperate when B plays Advance with probability 0.75.'); row(true, 'A plays Defect when B plays Advance with probability 0.75.'); row(true, 'At the equilibrium A plays Cooperate with probability 0.4 when B plays Advance with probability 0.75.');
}

// ── J8: "B's dominant option" gives B one (real #10750) ──
// By hand, #10750: A gains 11 and 2 from row 2 (dominant); B's column 1 gains 12 against row 1 and loses 2 against row 2 (none).
{
  const row = (truth: boolean, s: string, L: any, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`J8 ${truth ? 'true' : 'false'} dominant option`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  const g = { a11: -4, a12: 2, a21: 7, a22: 4, b11: 3, b12: -9, b21: -1, b22: 1 } as GamePayoffs, L = { row1: 'Small Fleet', row2: 'Large Fleet', col1: 'Central Hub', col2: 'Edge Hub' };
  row(false, 'Once A chooses Large Fleet, Edge Hub gives B its operating advantage, leaving B’s dominant option there.', L, g);
  row(true, 'Once A chooses Large Fleet, Edge Hub gives B its operating advantage, leaving B’s better option there.', L, g);
  for (const n of ['option', 'choice', 'strategy']) for (const q of ["'", '’']) { row(false, `The equilibrium follows from B${q}s dominant ${n}.`, L, g); row(true, `The equilibrium follows from A${q}s dominant ${n}.`, L, g); }
  row(true, 'The equilibrium does not follow from B’s dominant option.', L, g);
  row(true, 'B’s dominant option, if it had one, would settle the game.', L, g);
  row(true, 'If the game had B’s dominant option in it, B would always use it.', L, g); row(true, 'The outcome is reached without B’s dominant option.', L, g);
  // B's own gains 12 and -2 become 12 and 0: weakly dominant, so not judged false.
  row(true, 'The equilibrium follows from B’s dominant option.', L, { ...g, b22: -1 });
  row(false, 'The equilibrium follows from A’s dominant option.', L, { ...g, a12: 5 });
}

// ── J9: "either route is acceptable" and "at X/Y against Z, … is indifferent" say two options tie (real #12844, #11375) ──
{
  const row = (truth: boolean, s: string, L: any, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`J9 ${truth ? 'true' : 'false'} tie`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  // By hand: against Direct Route A gets 0 or -5; with a22 = 0 it ties. Against Air Route B gets 3 or 9.
  const g = { a11: -9, a12: 0, a21: -7, a22: -5, b11: 3, b12: 9, b21: -2, b22: 7 } as GamePayoffs, L = { row1: 'Air Route', row2: 'Land Route', col1: 'Central Hub', col2: 'Direct Route' };
  row(false, 'Once B uses Direct Route, either route is acceptable, so B has no reason to switch.', L, g);
  row(true, 'Once B uses Direct Route, either route is acceptable, so B has no reason to switch.', L, { ...g, a22: 0 });
  row(false, 'Once B uses Central Hub, either route is acceptable.', L, { ...g, a22: 0 }); row(true, 'Once B uses Central Hub, either route is acceptable.', L, { ...g, a11: -7 });
  for (const w of ['fine', 'equally good', 'just as good']) { row(false, `When A uses Air Route, either hub is ${w}.`, L, g); row(true, `When A uses Air Route, either hub is ${w}.`, L, { ...g, b12: 3 }); }
  // By hand: against Morning the courier gets -2 or 1, against Evening -3 or -6.
  const h = { a11: -2, a12: -3, a21: 1, a22: -6, b11: -3, b12: 0, b21: 1, b22: -1 } as GamePayoffs, H = { row1: 'Express', row2: 'Economy', col1: 'Morning', col2: 'Evening' };
  row(false, 'At Express/Economy against Morning, the courier is indifferent; at Economy/Express against Evening, it is indifferent again.', H, h);
  row(false, 'At Economy / Express against Morning, A is indifferent.', H, h); row(true, 'At Express/Economy against Morning, the courier is indifferent.', H, { ...h, a11: 1 }); row(true, 'At Economy/Express against Evening, A is indifferent.', H, { ...h, a22: -3 });
  row(false, 'At Morning/Evening against Express, B is indifferent.', H, h); row(true, 'At Morning/Evening against Express, B is indifferent.', H, { ...h, b12: -3 });
}

// ── J10: at a pure equilibrium nobody wants to move, and a strict one ties nobody (real #9501, #13659, #13266) ──
// All games below coordinate: (1,1) and (2,2) are the pure equilibria, both strict; a tie is put in by hand where a twin needs one.
{
  const row = (truth: boolean, s: string, L: any, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`J10 ${truth ? 'true' : 'false'} pure outcome`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  const g = { a11: 2, a12: -9, a21: -5, a22: 9, b11: 9, b12: -7, b21: -6, b22: -2 } as GamePayoffs, L = { row1: 'East Site', row2: 'West Site', col1: 'East Site', col2: 'West Site' };
  row(false, 'In the pure equilibria, each vendor’s single site choice would make the other vendor want to move, so neither can safely settle on one site.', L, g);
  row(true, 'In the pure equilibria, each vendor’s single site choice would make the other vendor want to stay, so neither moves.', L, g);
  for (const v of ['switch', 'leave', 'deviate']) { row(false, `In both pure equilibria, one choice makes the other want to ${v}.`, L, g); row(true, `In both pure equilibria, neither choice makes the other want to ${v}.`, L, g); }
  const h = { a11: 2, a12: 0, a21: 0, a22: 1, b11: 1, b12: 0, b21: 0, b22: 2 } as GamePayoffs, H = { row1: 'North Plaza', row2: 'South Plaza', col1: 'North Plaza', col2: 'South Plaza' };
  row(false, 'At either of these fixed plans, neither operator wants to change sites, since the other is indifferent.', H, h);
  row(true, 'At either of these fixed plans, neither operator wants to change sites, since the other is staying.', H, h);
  // B ties at both pure equilibria: b12 = b11 and b21 = b22.
  row(true, 'At either of these fixed plans, neither operator wants to change sites, since the other is indifferent.', H, { ...h, b12: 1, b21: 2 });
  row(false, 'At both pure outcomes, nobody moves because the rival is indifferent.', H, h);
  row(false, 'If South Plaza is chosen by one, each cafe does better by matching, but if both choose South Plaza or both choose North Plaza, either café can switch location without losing, so either location can be sustained with certainty.', H, h);
  row(false, 'If both choose North Plaza or both choose South Plaza, either café can switch location without losing, so either location can be sustained with certainty.', H, h);
  row(true, 'If both choose North Plaza or both choose South Plaza, neither café can switch location without losing, so either location can be sustained with certainty.', H, h);
  row(false, 'If both choose South Plaza, either café can switch without losing.', H, { ...h, a21: 2, b12: 1 }); row(true, 'If both choose North Plaza, either café can switch without losing.', H, { ...h, a21: 2, b12: 1 });
  row(false, 'If both choose North Plaza, either café can switch without losing.', H, { ...h, a21: 2 }); row(false, 'If both choose North Plaza, either café can switch without losing.', H, { ...h, b12: 1 });
}

// ── J11: "a company's route is better when its rival uses the other route" (real #9400) ──
{
  const row = (truth: boolean, s: string, L: any, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`J11 ${truth ? 'true' : 'false'} other option`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  // By hand: A gains 6 from Riverside against Riverside and loses 13 against Hillside; B gains 2 and loses 5: both match. h swaps A's rows and B's columns.
  const g = { a11: -2, a12: -5, a21: -8, a22: 8, b11: 3, b12: 1, b21: 1, b22: 6 } as GamePayoffs, h = { a11: -8, a12: 8, a21: -2, a22: -5, b11: 1, b12: 3, b21: 6, b22: 1 } as GamePayoffs, L = { row1: 'Riverside', row2: 'Hillside', col1: 'Riverside', col2: 'Hillside' };
  for (const s of ['In each of those coordinated choices, a company’s route is better when its rival uses the other route.', "Each company's route is better when its rival uses the other route.", 'Either café’s site is better when the other café picks the other site.']) {
    row(false, s, L, g); row(true, s, L, h); row(true, s.replace(/the other (route|site)\./, 'the same $1.'), L, g); row(false, s.replace(/the other (route|site)\./, 'the same $1.'), L, h);
  }
  // Riverside is A's better reply to both, yet each of A's routes pays more when B is elsewhere: true in that sense, so not flagged.
  row(true, 'Each company’s route is better when its rival uses the other route.', L, { a11: 5, a12: 9, a21: 4, a22: 3, b11: 5, b12: 4, b21: 9, b22: 3 } as GamePayoffs);
  // The other route is the better reply each time (6 over 5, 3 over 1), though a route pays less when the rival is elsewhere: true as a reply.
  row(true, 'Each company’s route is better when its rival uses the other route.', L, { a11: 5, a12: 3, a21: 6, a22: 1, b11: 5, b12: 6, b21: 3, b22: 1 } as GamePayoffs);
}

// ── J12: both players cannot choose an option only one of them has (real #10160, #9949, #10713, #10715) ──
{
  const row = (truth: boolean, s: string, L: any, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`J12 ${truth ? 'true' : 'false'} option of both`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  // By hand: (Ridge, East) pays 4 and -5 against -8 and -6; (Valley, West) pays 8 and -5 against 3 and -7: the two pure equilibria.
  const g = { a11: 4, a12: 3, a21: -8, a22: 8, b11: -5, b12: -6, b21: -7, b22: -5 } as GamePayoffs, L = { row1: 'Ridge', row2: 'Valley', col1: 'East', col2: 'West' };
  row(false, 'That creates two pure equilibria: both choose Valley and both choose East, with neither contractor wanting to move alone.', L, g);
  row(true, 'That creates two pure equilibria: A chooses Valley and B chooses West, or A chooses Ridge and B chooses East, with neither contractor wanting to move alone.', L, g);
  row(true, 'There are two pure equilibria: both contractors choose Valley and West, or both choose Ridge and East.', L, g);
  const P = { row1: 'Premium', row2: 'Budget', col1: 'Launch', col2: 'Delay' }, Q = { row1: 'Express timetable', row2: 'Local timetable', col1: 'Coordinated slots', col2: 'Independent slots' }, S = { row1: 'Premium', row2: 'Budget', col1: 'Premium', col2: 'Budget' };
  row(false, 'This creates two pure equilibria: both choose Budget, and both choose Premium.', P, g); row(true, 'This creates two pure equilibria: both choose Budget, and both choose Premium.', S, g);
  row(false, 'There are two pure equilibria: both agencies choose Independent slots, or both choose Express timetables.', Q, g);
  row(false, 'There are two pure equilibria, and both choose Delay in one of them, or both choose Launch.', P, g);
  // One word shared by an option of each side may stand for both; "the two pure equilibria both use X" is about the equilibria.
  row(true, 'The game has two pure equilibria: both choose Premium, or both choose Budget.', { row1: 'Premium plan', row2: 'Budget plan', col1: 'Premium route', col2: 'Budget route' }, g);
  row(true, 'The two reported pure equilibria both use Budget: B uses Delay in one and Launch in the other.', P, { a11: 0, a12: 0, a21: 1, a22: 1, b11: 0, b12: 5, b21: 2, b22: 2 } as GamePayoffs);
}

// ── J13: "making X the only equilibrium", "choosing X together" (real #10202, #9397) ──
{
  const row = (truth: boolean, s: string, L: any, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`J13 ${truth ? 'true' : 'false'} named outcome`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  // By hand: Advertise dominates for B, and against it A gets -3 from Premium Plan and 3 from Budget Plan.
  const g = { a11: -3, a12: 8, a21: 3, a22: 6, b11: 6, b12: 3, b21: -3, b22: -9 } as GamePayoffs, L = { row1: 'Premium Plan', row2: 'Budget Plan', col1: 'Advertise', col2: 'Stay Quiet' };
  row(false, 'Against Advertise, A does better with Budget Plan, making Premium Plan the only equilibrium.', L, g); row(true, 'Against Advertise, A does better with Budget Plan, making Budget Plan the only equilibrium.', L, g);
  for (const w of ['sole', 'unique']) { row(false, `B always advertises, leaving Stay Quiet the ${w} equilibrium.`, L, g); row(true, `B always advertises, leaving Advertise the ${w} equilibrium.`, L, g); }
  // By hand: against High the better price is Low (4 over 3, 3 over 0), against Low it is High (3 over 0, 5 over -2); h swaps A's rows' payoffs and B's.
  const p = { a11: 3, a12: 3, a21: 4, a22: 0, b11: 0, b12: 3, b21: 5, b22: -2 } as GamePayoffs, h = { a11: 4, a12: 0, a21: 3, a22: 3, b11: 3, b12: 0, b21: -2, b22: 5 } as GamePayoffs, H = { row1: 'High Price', row2: 'Low Price', col1: 'High Price', col2: 'Low Price' };
  const s = 'The two pure equilibria are the shops choosing High Price together and the shops choosing Low Price together.';
  row(false, s, H, p); row(true, s, H, h); row(false, 'One pure equilibrium has the shops choosing Low Price together.', H, p); row(true, 'One pure equilibrium has the shops choosing Low Price together.', H, h);
  row(true, 'A pure equilibrium does not have the shops choosing Low Price together.', H, p);
}

// ── J14: "Once B is pinned to X, A does better with Y" is a best reply (real #13734, shared labels) ──
// By hand: against B's Full Readiness A gets 4 from Full and -1 from Restricted; against Restricted, -7 and 5. B's Full pays -1 over -6 and 9 over 1.
{
  const g = { a11: 4, a12: -7, a21: -1, a22: 5, b11: -1, b12: -6, b21: 9, b22: 1 } as GamePayoffs, L = { row1: 'Full Readiness', row2: 'Restricted Readiness', col1: 'Full Readiness', col2: 'Restricted Readiness' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, L, g); check(`J14 ${truth ? 'true' : 'false'} pinned frame`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'Once B is pinned to Full Readiness, A does better with Restricted Readiness than with Full Readiness, so the sole equilibrium has both teams choose Full Readiness.');
  row(true, 'Once B is pinned to Full Readiness, A does better with Full Readiness than with Restricted Readiness, so the sole equilibrium has both teams choose Full Readiness.');
  for (const w of ['pinned to', 'committed to', 'locked into']) { row(false, `Once B is ${w} Full Readiness, A prefers Restricted Readiness.`); row(true, `Once B is ${w} Full Readiness, A prefers Full Readiness.`); row(false, `If B is ${w} Restricted Readiness, A prefers Full Readiness.`); row(true, `If B is ${w} Restricted Readiness, A prefers Restricted Readiness.`); }
}

// ── J15: an outcome, and the pair of surfaces, take one option from each player (real #10520, #10590) ──
{
  const row = (truth: boolean, s: string, L: any, g: GamePayoffs) => { const i = validateProseDirections(s, L, g); check(`J15 ${truth ? 'true' : 'false'} one option each`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  const g = { a11: 2, a12: 0, a21: 0, a22: 1, b11: 1, b12: 0, b21: 0, b22: 2 } as GamePayoffs, L = { row1: 'Cafe', row2: 'Park', col1: 'Cafe', col2: 'Park' };
  row(false, 'The two pure equilibria pair Bea’s Café with Bea’s Café or Bea’s Park, while Ari’s Café with Ari’s Park.', L, g);
  row(true, 'The two pure equilibria pair Bea’s Café with Ari’s Café and Bea’s Park with Ari’s Park.', L, g);
  // By hand: Standard Plan pays 7 over -5 and 2 over -8, Waive Inspection 1 over -7 and 3 over -4: each surface tilts one way everywhere.
  const h = { a11: 7, a12: 2, a21: -5, a22: -8, b11: -7, b12: 1, b21: -4, b22: 3 } as GamePayoffs, H = { row1: 'Standard Plan', row2: 'Experimental Plan', col1: 'Inspect', col2: 'Waive Inspection' };
  const s = (x: string, y: string) => `The payoff surfaces are warped by the interaction, but they always tilt toward the ${x} and ${y} rather than forming a flat shelf, so the equilibrium lies at a corner rather than at an interior flat spot.`;
  row(false, s('Standard Plan', 'Experimental Plan'), H, h); row(false, s('Experimental Plan', 'Standard Plan'), H, h); row(true, s('Standard Plan', 'Waive Inspection'), H, h);
  row(false, 'The surfaces never level out: both always tilt toward Inspect and Waive Inspection.', H, h);
}

// ── J16: "whether B keeps X at -4 or picks Y at -9" (real #13456) ──
// By hand: under B's legacy column the payoffs are -4, 6 (A) and -9, -4 (B); under its upgrade column 1, 7 and -4, 8. A's rows: -4, 1, -9, -4 and 6, 7, -4, 8.
{
  const g = { a11: -4, a12: 1, a21: 6, a22: 7, b11: -9, b12: -4, b21: -4, b22: 8 } as GamePayoffs, L = { row1: 'Keep legacy', row2: 'Upgrade', col1: 'Keep legacy', col2: 'Upgrade' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, L, g); check(`J16 ${truth ? 'true' : 'false'} figure`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, "A's upgrade is better whether B keeps its legacy system at -4 or upgrades at -9, while B's upgrade is better whether A keeps its legacy system at -4 or upgrades at 1.");
  row(true, "A's upgrade is better whether B keeps its legacy system at -4 or upgrades at 8, while B's upgrade is better whether A keeps its legacy system at -4 or upgrades at 7.");
  row(false, "A's upgrade is better whether B keeps its legacy system at -4 or upgrades at -9."); row(false, "A's upgrade is better whether B keeps its legacy system at 8 or upgrades at 7."); row(false, "B's upgrade is better whether A keeps its legacy system at -4 or upgrades at 1.");
  row(true, "A's upgrade is better whether B upgrades at 7 or keeps its legacy system at 6."); row(false, "A's upgrade is better whether B upgrades at 6 or keeps its legacy system at 7.");
}

// ── J2R: "N rather than M" at an equilibrium compares it with another outcome, not with one player's other option ──
// By hand: Expand/Match pays 3, 3 and Hold/Wait 1, 2, both pure equilibria; the other two cells pay 0. PD: Hold/Wait (1, 1) is the only one, Expand/Match pays 3 each.
{
  const L = ['Expand', 'Hold', 'Match', 'Wait'], S = ['North', 'South', 'North', 'South'], co = [3, 0, 0, 1, 3, 0, 0, 2], pd = [3, 0, 5, 1, 3, 5, 0, 1];
  const row = (truth: boolean, s: string, v = co, l = L) => {
    const g = { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs, i = validateProseDirections(s, { row1: l[0], row2: l[1], col1: l[2], col2: l[3] }, g);
    check(`J2R ${truth ? 'true' : 'false'} outcome contrast`, (i.length === 0) === truth, `${s} ${JSON.stringify(v)} :: ${i.join(' | ')}`);
  };
  row(true, 'At the first equilibrium A earns 3 rather than 1.'); row(false, 'At the first equilibrium A earns 3 rather than 2.'); row(true, 'In the Match equilibrium B gets 3 rather than 2.'); row(false, 'In the Match equilibrium B gets 2 rather than 3.');
  row(false, 'In the Match equilibrium B gets 3 rather than 1.'); row(false, 'In the Wait equilibrium B gets 3 rather than 2.'); row(true, 'In the Wait equilibrium B gets 2 instead of 3.'); row(false, 'In the Match equilibrium A gets 3 rather than 2.');
  row(true, 'In the Expand equilibrium A gets 3 rather than 1.'); row(true, 'At the Match outcome A gets 3 rather than 1.'); row(true, 'The equilibrium at Hold and Wait pays B 2 rather than 3.'); row(true, 'The Expand/Match equilibrium pays A 3 rather than 1.');
  row(true, 'The first equilibrium pays 3 rather than the 2.'); row(true, 'In the North equilibrium B gets 3 rather than 2.', co, S); row(false, 'In the South equilibrium B gets 3 rather than 2.', co, S);
  row(true, 'At the equilibrium A earns 1 rather than 3.', pd); row(true, 'The outcome pays A 1 rather than 3.', pd); row(false, 'At the equilibrium A earns 3 rather than 1.', pd);
  row(true, 'At the equilibrium A earns 1 rather than the 3 it gets at Expand/Match.', pd); row(false, 'At the equilibrium A earns 5 rather than the 3 it gets at Expand/Match.', pd); row(false, 'The equilibrium is Expand/Match rather than Hold/Wait.', pd);
  // One switch is still one switch: a frame, a stay or a move names the other option in the same column.
  row(false, 'Against Match, A gets 3 rather than 1.'); row(false, 'When B plays Match, the equilibrium pays A 3 rather than 1.'); row(false, 'At the first equilibrium A gets 3 rather than 1 by staying with Expand, so staying pays 3 rather than 1.'); row(true, 'In the Match equilibrium B gets 3 rather than 0.');
  row(true, 'A earns 1 rather than 3 because neither player can trust the other.', pd); row(false, 'A earns 3 rather than 1 because neither player can trust the other.', pd); row(false, 'A earns 1 rather than 3 with Hold.', pd);
  row(true, 'A earns 1 at the equilibrium rather than the 3 it gets at Expand/Match.', pd); row(false, 'A earns 5 at the equilibrium rather than the 3 it gets at Expand/Match.', pd); row(false, 'A earns 1 at the equilibrium rather than the 5 it gets at Expand/Match.', pd);
  row(true, 'The only equilibrium is Hold/Wait, although both would earn more at Expand/Match.', pd); row(false, 'The only equilibrium is Hold/Wait, although both would earn more at Expand/Wait.', pd); row(false, 'The only equilibrium is Expand/Match, although both would earn more at Hold/Wait.', pd);
  row(false, 'The equilibrium at Expand and Match pays 7 rather than 1.'); row(false, 'That choice pays 1 rather than 3.', pd); row(false, 'A earns 1 rather than 6 because neither player can trust the other.', [3, 0, 5, 1, 6, 8, 0, 2]);   // 6 is what B gets at Expand/Match
}
// ── J17: "B is better at X when A chooses Y, so it is indifferent there" (real #12931, false for either player) ──
// By hand: 2/0 and 0/1 for Ari, 1/0 and 0/2 for Bea: nobody ties against a pure choice. In the twin Ari's column 1 ties at 2.
{
  const g = { a11: 2, a12: 0, a21: 0, a22: 1, b11: 1, b12: 0, b21: 0, b22: 2 } as GamePayoffs, L = { row1: 'Cafe', row2: 'Park', col1: 'Cafe', col2: 'Park' }, N = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' };
  const row = (truth: boolean, s: string, G = g, l = L) => { const i = validateProseDirections(s, l, G); check(`J17 ${truth ? 'true' : 'false'} indifferent there`, (i.length === 0) === truth, `${s} ${JSON.stringify(G)} :: ${i.join(' | ')}`); };
  row(false, 'Ari is better at the Cafe when Bea chooses the Cafe, while Bea is better at the Cafe when Ari chooses the Cafe, so it is indifferent there.');
  row(true, 'Ari is better at the Cafe when Bea chooses the Cafe, while Bea is better at the Cafe when Ari chooses the Cafe.');
  for (const w of ['so it is', 'and she is', 'so they are', 'thus he is also']) { row(false, `A does better with Expand when B plays Match, ${w} indifferent there.`, g, N); row(true, `Both options pay A 2 when B plays Match, ${w} indifferent there.`, { ...g, a21: 2 }, N); }
  row(true, 'A is held level when B plays Match with probability 0.333, so it is indifferent there.', g, N); row(true, 'A does not do worse with Expand when B plays Match.', g, N);
  // One tie is enough, whoever's and against whichever option: Bea against Expand, Ari against Wait.
  row(true, 'Both options pay B 1 when A plays Expand, so it is indifferent there.', { ...g, b12: 1 }, N); row(true, 'Both options pay A 1 when B plays Wait, so it is indifferent there.', { ...g, a12: 1 }, N); row(true, 'A is held level when B randomizes at those odds, so it is indifferent there.', g, N);
}
// ── J18: one name is one player, for whom all its preferences must hold (real #10686, shared option names) ──
// By hand: Hold Rate/Discount pays A 1 -5 / 5 -7 and B 8 -4 / -7 5. A prefers Discount against Hold Rate and Hold Rate against Discount; B matches.
{
  const g = { a11: 1, a12: -5, a21: 5, a22: -7, b11: 8, b12: -4, b21: -7, b22: 5 } as GamePayoffs, L = { row1: 'Hold Rate', row2: 'Discount', col1: 'Hold Rate', col2: 'Discount' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, L, g); check(`J18 ${truth ? 'true' : 'false'} named preferences`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'There is no pure equilibrium: against Eastgate’s Hold Rate, Northline prefers Discount, but against Discount Eastgate prefers Hold Rate; Eastgate prefers Hold Rate against Northline’s Hold Rate and Discount against Discount.');
  row(true, 'There is no pure equilibrium: against Eastgate’s Hold Rate, Northline prefers Discount, but against Discount Northline prefers Hold Rate; Eastgate prefers Hold Rate against Northline’s Hold Rate and Discount against Discount.');
  row(false, 'Eastgate prefers Hold Rate against Hold Rate. Eastgate prefers Hold Rate against Discount.'); row(true, 'Eastgate prefers Hold Rate against Hold Rate. Northline prefers Hold Rate against Discount.');
  row(false, 'Eastgate prefers Hold Rate against Hold Rate and Hold Rate against Discount.'); row(true, 'Eastgate prefers Hold Rate against Hold Rate and Discount against Discount.'); row(true, 'Northline prefers Discount against Hold Rate and Hold Rate against Discount.');
  row(false, 'Against Discount, Eastgate prefers Discount. When Northline chooses Hold Rate, Eastgate prefers Discount.'); row(true, 'Against Discount, Eastgate prefers Discount. When Northline chooses Hold Rate, Eastgate prefers Hold Rate.');
}

// ── C2: "both equilibria" / "the two equilibria" of three, where nothing says which two ──
// By hand: 3, 3 and 1, 2 on the diagonal, 0 elsewhere: two pure equilibria and one mixed. The twin has 1, 1 at Expand/Match and 0 elsewhere: that cell and Hold/Wait, no more.
{
  const L = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' }, g = { a11: 3, a12: 0, a21: 0, a22: 1, b11: 3, b12: 0, b21: 0, b22: 2 } as GamePayoffs, two = { a11: 1, a12: 0, a21: 0, a22: 0, b11: 1, b12: 0, b21: 0, b22: 0 } as GamePayoffs;
  const row = (truth: boolean, s: string, G = g) => { const i = validateProseDirections(s, L, G); check(`C2 ${truth ? 'true' : 'false'} count of two`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const s of ['Both equilibria are efficient.', 'The two equilibria leave neither player a gain from switching.', 'In this game both equilibria are strict.']) { row(false, s); row(true, s.replace('strict', 'stable'), two); }
  for (const s of ['There are two pure equilibria. Both equilibria are strict.', 'Both pure equilibria are strict.', 'Besides the mixed equilibrium, both equilibria are strict.', 'Expand/Match and Hold/Wait are equilibria; the other two equilibria claims fail.', 'Both equilibria at the corners are strict.', 'The two reported equilibria are strict.', 'All three equilibria leave neither player a gain from switching.']) row(true, s);
}

// ── E1: "At that equilibrium the expected payoffs are E[A] = N" is held to the equilibrium's payoffs, not to any cell ──
// By hand: Row 1 pays A 1 or 2 and dominates, B then takes Col 1 (2 over 0): payoffs 1 and 2. MIX: x* = 0.4, y* = 0.75, E[A] = 0.75, E[B] = 1.2.
{
  const pure = { a11: 1, a12: 2, a21: 0, a22: 0, b11: 2, b12: 0, b21: 0, b22: 1 } as GamePayoffs, mix = { a11: 1, a12: 0, a21: 0, a22: 3, b11: 0, b12: 3, b21: 2, b22: 0 } as GamePayoffs;
  const row = (truth: boolean, s: string, g = pure) => { const c = g === pure ? { type: 'pure', x: 1, y: 1 } : { type: 'mixed', x: 0.4, y: 0.75 }, i = validateReport({ claimedEquilibria: [c], prose: s } as never, g).mismatches; check(`E1 ${truth ? 'true' : 'false'} equilibrium payoff`, (i.length === 0) === truth, `${s} :: ${JSON.stringify(i)}`); };
  for (const at of ['At that equilibrium the expected payoffs are', 'In the only pure equilibrium,', 'At the equilibrium,']) { row(true, `${at} E[A] = 1 and E[B] = 2.`); row(false, `${at} E[A] = 2 and E[B] = 2.`); row(false, `${at} E[A] = 1 and E[B] = 1.`); }
  row(true, 'At the mixed equilibrium E[A] = 0.75 and E[B] = 1.2.', mix); row(false, 'At the mixed equilibrium E[A] = 3 and E[B] = 1.2.', mix); row(false, 'At the mixed equilibrium E[A] = 0.75 and E[B] = 2.', mix);
  // Away from it, any cell may be meant.
  for (const s of ['At Row 1 and Col 2, E[A] = 2.', 'At the equilibrium A would lose by switching: E[A] = 0.', 'E[A] = 2 against Col 2.', 'If B left the equilibrium, E[A] = 2.']) row(true, s);
  row(true, 'At the equilibrium a switch would leave A with E[A] = 0.');
}
// ── J2X: "with X, A earns 6 rather than -8 when B chooses P rather than Q" keeps X and changes B's option ──
// By hand: against Match A gets 4 from Expand, 7 from Hold; against Wait, 1 and 2. B gets 3 / 5 from Match against Expand / Hold, 6 / 0 from Wait.
{
  const g = { a11: 4, a12: 1, a21: 7, a22: 2, b11: 3, b12: 6, b21: 5, b22: 0 } as GamePayoffs, L = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, L, g); check(`J2X ${truth ? 'true' : 'false'} change of column`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const o of ['rather than', 'instead of']) {
    row(true, `With Expand, A earns 4 rather than 1 when B chooses Match ${o} Wait.`); row(false, `With Expand, A earns 4 rather than 7 when B chooses Match ${o} Wait.`); row(false, `With Expand, A earns 1 rather than 4 when B chooses Match ${o} Wait.`);
    row(true, `Hold pays 7 rather than 2 against Match ${o} Wait.`); row(true, `With Wait, B earns 6 rather than 0 when A chooses Expand ${o} Hold.`); row(false, `With Wait, B earns 0 rather than 6 when A chooses Expand ${o} Hold.`);
  }
  row(true, 'With Hold, A earns 7 rather than 4 when B chooses Match.'); row(false, 'With Hold, A earns 7 rather than 2 when B chooses Match.');
}

// ── J4E: a surface level only along an edge of the square: a level shelf or none, both stand ──
// By hand: A ties against Match (3, 3) and loses 6 by Hold against Wait, so A is level at y = 1 only; B prefers Match by 2 and 6, level nowhere on the board.
{
  const g = { a11: 3, a12: 8, a21: 3, a22: 2, b11: 4, b12: 2, b21: 9, b22: 3 } as GamePayoffs, L = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' };
  const row = (truth: boolean, s: string, v = g) => { const i = validateProseDirections(s, L, v); check(`J4E ${truth ? 'true' : 'false'} edge shelf`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'A’s surface has a level shelf.'); row(true, 'A’s surface has a flat shelf along the edge where B plays Match.'); row(true, 'A’s surface has no flat shelf.'); row(true, 'A’s surface becomes level at y = 1.');
  row(false, 'B’s surface has a level shelf.'); row(false, 'A’s surface becomes level at y = 0.5.')
  // The other two edges: A ties against Wait (8, 8), level at y = 0; B ties against Expand (4, 4), level at x = 1.
  const e = { a11: 3, a12: 8, a21: 1, a22: 8, b11: 4, b12: 4, b21: 9, b22: 3 } as GamePayoffs;
  row(true, 'A’s surface has a level shelf.', e); row(true, 'B’s surface has a level shelf.', e); row(true, 'B’s surface has no level shelf.', e); row(false, 'B’s surface becomes level at x = 0.5.', e);
}
// ── F2: "there is an interior joint flat spot" needs an inner point that levels both players ──
// By hand: CO levels A at y = 1/4 and B at x = 2/5. PD has two dominant options. EDGE levels A at y = 1 only.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, co = G(3, 0, 0, 1, 3, 0, 0, 2), pd = G(3, 0, 5, 1, 3, 5, 0, 1), edge = G(3, 8, 3, 2, 0, 1, 4, 0);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' }, g); check(`F2 ${truth ? 'true' : 'false'} flat spot`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  for (const s of ['There is an interior joint flat spot.', 'The two surfaces share a joint interior flat spot.', 'Geometrically, both players reach their shared interior flat spot.']) { row(true, s, co); row(false, s, pd); row(false, s, edge); }
  row(true, 'If the payoffs were symmetric, there is an interior joint flat spot.', pd); row(true, 'The surfaces do not share an interior joint flat spot.', pd); row(true, 'There is an interior joint flat spot.', G(1, 0, 0, 3, 2, 2, 1, 1));
}

// ── S6H: a strict bound printed to three decimals holds for a root exactly on the half ──
// By hand: A's gap is -9y + 7(1 - y) = 7 - 16y, level at y = 7/16 = 0.4375, so A prefers Expand below it; the app prints 0.438 (halves round up).
{
  const g = { a11: 0, a12: 7, a21: 9, a22: 0, b11: 1, b12: 0, b21: 0, b22: 1 } as GamePayoffs, L = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' };
  const row = (truth: boolean, s: string, v = g) => { const i = validateProseDirections(s, L, v); check(`S6H ${truth ? 'true' : 'false'} bound on a half`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'A prefers Expand once B plays Match with probability below 0.438.'); row(true, 'A prefers Hold once B plays Match with probability above 0.438.'); row(false, 'A prefers Hold once B plays Match with probability below 0.438.');
  row(false, 'A prefers Expand once B plays Match with probability below 0.439.'); row(false, 'A prefers Hold once B plays Match with probability above 0.436.');
  // 9y against 7(1 - y) the other way round: 1 - 7/16 = 0.5625 prints 0.563.
  row(true, 'A prefers Expand once B plays Wait with probability above 0.563.'); row(false, 'A prefers Expand once B plays Wait with probability above 0.561.');
}
// ── M1P: "two of the three equilibria are pure" counts the two, not the three ──
// By hand: Expand/Match (3, 3) and Hold/Wait (1, 2) are the pure equilibria, x = 2/5, y = 1/4 the one mixed.
{
  const g = { a11: 3, a12: 0, a21: 0, a22: 1, b11: 3, b12: 0, b21: 0, b22: 2 } as GamePayoffs, L = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' };
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, L, g); check(`M1P ${truth ? 'true' : 'false'} part count`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'Two of the three equilibria are pure.'); row(false, 'Two of the three equilibria are mixed.'); row(false, 'Three of the three equilibria are pure.'); row(false, 'Two of the two equilibria are mixed.');
  row(true, 'The three equilibria are not all pure.'); row(false, 'The three equilibria are pure.'); row(true, 'Some of the three equilibria are pure.');
}
// ── N1: a shelf "when B uses X", no odds given, is at X itself (records #10959 and #13733) ──
// By hand: A gains 9-(-6) = 15 from Full against Full audit and -8-(-4) = -4 from North against Open North, so neither is level there. TIE: 3 = 3 in column 1; B, rows: 2 = 2 in row 2.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const AU = { row1: 'Full audit', row2: 'Light review', col1: 'Full audit', col2: 'Light review' }, RT = { row1: 'North Route', row2: 'South Route', col1: 'Open North', col2: 'Open South' }, PL = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' };
  const row = (truth: boolean, s: string, l: typeof AU, g: GamePayoffs) => { const i = validateProseDirections(s, l, g); check(`N1 ${truth ? 'true' : 'false'} shelf at an option`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'A’s warped payoff surface has an indifference shelf when B uses a Full audit, but there is no interior joint flat spot; the equilibrium is instead the corner where both players are pinned to their Light reviews.', AU, G(9, 2, -6, 3, -6, 9, -2, 8));
  row(false, 'The warped payoff surface reflects genuine interaction, and although A’s surface has a level shelf when B opens North, the equilibrium is not an interior joint flat spot.', RT, G(-8, 1, -4, -9, 7, -9, -7, -9));
  const tie = G(3, 0, 3, 1, 1, 4, 2, 2), no = G(3, 0, 0, 1, 1, 4, 3, 2);
  for (const s of ['A’s surface has a level shelf when B chooses Match.', 'A’s surface becomes level once B plays Match, but A prefers Hold against Wait.', 'B’s surface has a flat shelf when A uses Hold.']) { row(true, s, PL, tie); row(false, s, PL, no); }
  row(true, 'A’s surface has a level shelf when B uses Match with probability 0.25.', PL, no); row(true, 'A’s surface has a level shelf when B uses Match 25% of the time.', PL, no); row(true, 'A’s surface is never level when B uses Match.', PL, no);
}

// ── N2: "the payoff surfaces always tilt toward X" is about both players (record #12736) ──
// By hand: against a Premium bid B earns 1 with Premium and -5 with Discount, so B's surface tilts the other way there. PD: 5 > 3 and 1 > 0 for each player.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, bad = G(3, -5, 5, -4, 1, -5, -8, -7), pd = G(3, 0, 5, 1, 3, 5, 0, 1);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'Premium bid', row2: 'Discount bid', col1: 'Premium bid', col2: 'Discount bid' }, g); check(`N2 ${truth ? 'true' : 'false'} joint tilt`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'The sole equilibrium is therefore A using Discount bid and B using Discount bid, giving profits of -4 and -7; the payoff surfaces are warped by the contractors\' interaction but always tilt toward discount rather than forming an interior flat spot.', bad);
  for (const s of ['The payoff surfaces are warped by the interaction but always tilt toward the Discount bid.', 'Both surfaces always tilt toward the Discount bid.']) { row(true, s, pd); row(false, s, bad); row(false, s.replace('Discount', 'Premium'), pd); }
  row(true, 'The payoff surfaces are warped, but A’s surface always tilts toward the Discount bid.', bad); row(true, 'The payoff surfaces do not always tilt toward the Discount bid.', bad);
}

// ── N3: "the pure equilibria have vendors meet at the same entrance" (record #14353) ──
// By hand: A 2 > -3 against East and 6 > -5 against West, B 8 > -4 against East and 7 > -8 against West: each prefers the entrance the other leaves, so both pure equilibria split them.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, split = G(-3, 6, 2, -5, -4, 8, 7, -8), meet = G(2, 0, 0, 1, 1, 0, 0, 2);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'East Entrance', row2: 'West Entrance', col1: 'East Entrance', col2: 'West Entrance' }, g); check(`N3 ${truth ? 'true' : 'false'} meeting`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'The two pure equilibria have vendors meet at the same entrance: A at the East Entrance while B chooses West, or A at West while B chooses East.', split);
  row(true, 'The two pure equilibria have vendors meet at the same entrance.', meet);
  for (const s of ['The two pure equilibria put the vendors at opposite entrances.', 'The pure equilibria place the vendors in different places.']) { row(true, s, split); row(false, s, meet); }
  row(true, 'The two pure equilibria have the vendors at different entrances: A at the East Entrance while B chooses West, or A at West while B chooses East.', split);
  row(true, 'The two pure equilibria leave the vendors at different payoffs.', meet); row(true, 'The two pure equilibria leave the vendors in the same bind.', split); row(true, 'The two pure equilibria put each vendor in a different position.', meet);
}

// ── N4: no reason to stay, or a tie, claimed at strict pure equilibria (records #9752 and #13704) ──
// By hand: [2,0;0,1] | [1,0;0,2]: leaving a matched pair costs A 2 or 1 and B 1 or 2, so each has a reason to stay and nobody ties. FLAT: against Wait each earns 1 either way.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, bos = G(2, 0, 0, 1, 1, 0, 0, 2), flat = G(2, 1, 0, 1, 2, 0, 1, 1), all = G(1, 1, 1, 1, 1, 1, 1, 1);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'Inspect', row2: 'Wait', col1: 'Inspect', col2: 'Wait' }, g); check(`N4 ${truth ? 'true' : 'false'} reason to stay`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'There are two pure equilibria: both firms choose Wait, and both choose Inspect; each firm has no reason to keep its protocol fixed once the other does.', bos);
  row(true, 'Each firm has no reason to keep its protocol fixed once the other does.', all); row(true, 'Each firm has no reason to change its protocol once the other does not.', bos);
  row(false, 'At Inspect, each is indifferent because inspection gives one a higher payoff than waiting, while at Wait, each receives the same payoff from either choice.', bos);
  for (const s of ['At Wait, each receives the same payoff from either choice.', 'Against Wait, both are indifferent.']) { row(true, s, flat); row(false, s, bos); row(false, s.replace('Wait', 'Inspect'), flat); }
  row(false, 'At Wait, each receives the same payoff from either choice.', G(2, 1, 0, 1, 1, 0, 0, 2));   // A ties there, B does not
  row(true, 'At Wait, each receives a lower payoff from switching.', bos);
}

// ── N5: "the equilibria lie on the boundary" where the whole square is one (record #11685) ──
// By hand: every payoff is 0, so (1/2, 1/2) is an equilibrium too. BOS has the mixed (2/3, 1/3). EDGE: B always prefers Wait, A is level there: a whole edge and nothing inside.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, zero = G(0, 0, 0, 0, 0, 0, 0, 0), bos = G(2, 0, 0, 1, 1, 0, 0, 2), edge = G(3, 4, 0, 4, 0, 1, 0, 2);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' }, g); check(`N5 ${truth ? 'true' : 'false'} boundary`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'The payoff surfaces are flat and are upside-down copies of one another, so the equilibria lie on the boundary rather than at an interior flat shelf.', zero);
  for (const s of ['The equilibria lie on the boundary.', 'The equilibria all sit on the edges of the board.']) { row(true, s, edge); row(false, s, bos); row(false, s, zero); }
  row(true, 'The pure equilibria lie at corners.', bos); row(true, 'The equilibria do not all lie on the boundary.', bos); row(true, 'Two of the equilibria lie at corners.', bos); row(true, 'The equilibria lie at corners, except for the mixed one.', bos);
}

// ── N6: "worth 0.727 to each player" in a zero-sum game (records #12640, #9611 and #13446) ──
// By hand: A levels B at x = 1/11 and then gets -12/11 + 20/11 = 8/11 = 0.727 against Monitor, B the negative of it. SPLIT sums to 6 everywhere and pays 3 and 3 at its corner.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, zs = G(-12, 8, 2, 0, 12, -8, -2, 0), split = G(3, 5, 1, 2, 3, 1, 5, 4), pd = G(3, 0, 5, 1, 3, 5, 0, 1);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'Probe', row2: 'Shield', col1: 'Monitor', col2: 'Redirect' }, g); check(`N6 ${truth ? 'true' : 'false'} equal split`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'Because the game is zero-sum, this minimax outcome is worth 0.727 to each player.', zs);
  row(false, 'Geometrically, the payoff surfaces are warped and are upside-down copies; this is also the minimax value, with both teams receiving −0.727 rather than a share of the score from either side.', zs);
  row(false, 'Because the game is zero-sum, this is also its minimax value, with both players receiving −0.727 in the equilibrium.', zs);
  for (const s of ['The outcome is worth 3 to each player.', 'The equilibrium has both players receiving 3.', 'At the equilibrium both players earn 3.']) { row(true, s, split); row(false, s, zs); }
  row(true, 'This minimax outcome is worth 0.727 to the attacker and −0.727 to the defender.', zs); row(true, 'The equilibrium has both players receiving 0.727 and −0.727.', zs); row(true, 'The outcome is not worth 0.727 to each player.', zs);
  row(true, 'The only equilibrium is worth 1 to each player.', pd); row(false, 'The minimax outcome is worth 0.727 to both.', zs);
  row(true, 'The value is 0.727 for both of A’s options.', zs); row(true, 'At that mix the game is worth 0.727 for each option of A’s.', zs);
}

// ── N7: "when A moves to Station, B prefers Station" (record #13989) ──
// By hand: at A's Station B gets -2 from Town Square and -3 from Station; at A's Town Square -2 and -1. CO: both prefer to match.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, tr = G(-9, -5, -7, -7, -2, -1, -2, -3), co = G(2, 0, 0, 1, 1, 0, 0, 2);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'Town Square', row2: 'Station', col1: 'Town Square', col2: 'Station' }, g); check(`N7 ${truth ? 'true' : 'false'} framed reply`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'When A moves to Station, B prefers Station, while when A moves to Town Square, B prefers Station; when A moves to Town Square, B prefers Station.', tr);
  row(true, 'When A moves to Station, B prefers Town Square, while when A moves to Town Square, B prefers Station.', tr);
  for (const v of ['moves to', 'commits to', 'stays at', 'submits', 'schedules', 'is at']) { row(true, `When A ${v} Station, B prefers Station.`, co); row(false, `When A ${v} Station, B prefers Station.`, tr); }
  for (const v of ['avoids', 'leaves', 'eschews', 'rejects']) row(true, `When A ${v} Station, B prefers Station.`, tr);   // A is then at Town Square
}

// ── N8: "both studios are pinned to their dominant options" is R10's claim with another noun (records #9943 and #11175) ──
// By hand: B's best reply turns with A's option (2 > -2 but 1 < 2; 4 > -7 but -8 < 1), so only A has a dominant option. PD: both have one.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, one = G(9, 5, 1, -8, 2, -2, 1, 2), pd = G(3, 0, 5, 1, 3, 5, 0, 1);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const i = validateProseDirections(s, { row1: 'Major Release', row2: 'Maintenance', col1: 'Integrate', col2: 'Compete' }, g); check(`N8 ${truth ? 'true' : 'false'} dominant option for both`, (i.length === 0) === truth, `${s} ${JSON.stringify(g)} :: ${i.join(' | ')}`); };
  row(false, 'The warped payoff surfaces reflect genuine strategic interaction, but there is no flat shelf or interior balancing point; the equilibrium is instead at a corner where both studios are pinned to their dominant choices.', one);
  row(false, 'The warped payoff surface reflects genuine interaction, but there is no interior flat spot: the equilibrium lies at a corner because both studios are pinned to their dominant option.', G(-3, 6, -5, -5, 4, -7, -8, 1));
  for (const s of ['The equilibrium lies at a corner because both shops are pinned to their dominant options.', 'Neither needs to mix, since both have a dominant option.', 'Both are pinned to their dominant choices.']) { row(true, s, pd); row(false, s, one); }
  for (const s of ['Both replies leave A with a dominant option.', 'Major Release wins in both cases, so it is A’s dominant option.', 'Both figures favor Major Release, A’s dominant option.', 'Under both plans A has a dominant option.', 'Both options of B are replies to A’s dominant option.']) row(true, s, one);
  row(true, 'It is not the case that both studios have a dominant option.', one);
}

// ── F2D: "Only in a mixed game do the surfaces share an interior joint flat spot" claims nothing about this game (F2) ──
// By hand: PD has two dominant options, so nothing inside levels both; the sentence is still true.
{
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' }, { a11: 3, a12: 0, a21: 5, a22: 1, b11: 3, b12: 5, b21: 0, b22: 1 }); check(`F2D ${truth ? 'true' : 'false'} flat spot`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'Only in a mixed game do the surfaces share an interior joint flat spot.'); row(true, 'Any claim that there is an interior joint flat spot is wrong.'); row(false, 'In this mixed game the surfaces share an interior joint flat spot.');
}

// ── N9: "both"/"each" over one player's two options, or over figures, is no claim about both players ──
// By hand: zero-sum with y* = 4/11, where each of A's options earns -12·4/11 + 8·7/11 = 2·4/11 = 0.727 and B gets -0.727. ONE: only A has a dominant option.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs, zs = G(-12, 8, 2, 0, 12, -8, -2, 0), one = G(9, 5, 1, -8, 2, -2, 1, 2);
  const row = (truth: boolean, s: string, g: GamePayoffs) => { const ne = computeAllNE(g), i = [...validateProseDirections(s, { row1: 'Probe', row2: 'Shield', col1: 'Monitor', col2: 'Redirect' }, g), ...validateProseClaims(null, s, g, ne, false).issues]; check(`N9 ${truth ? 'true' : 'false'} both options`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'At that mix both options earn 0.727 for A.', zs); row(true, 'At B’s equilibrium mix each option earns A 0.727.', zs); row(true, 'At that mix both columns get −0.727 for B.', zs);
  row(false, 'At the equilibrium both players earn 0.727.', zs); row(false, 'At the equilibrium each earns 0.727.', zs);
  row(true, 'Both numbers point to Probe as a dominant option for A.', one); row(false, 'Both players have a dominant option.', one);
}

// ── C2B: "X and Y are both equilibria" counts nothing, and "without mixing" says which two (C2) ──
// By hand: 3, 3 and 1, 2 on the diagonal, 0 elsewhere: two pure equilibria and one mixed.
{
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' }, { a11: 3, a12: 0, a21: 0, a22: 1, b11: 3, b12: 0, b21: 0, b22: 2 }); check(`C2B ${truth ? 'true' : 'false'} count of two`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  for (const s of ['Expand/Match and Hold/Wait are both equilibria.', 'Both equilibria without mixing are strict.', 'Both equilibria without randomizing are strict.']) row(true, s);
  row(false, 'Here both equilibria are strict.'); row(false, 'Expand/Wait and Hold/Wait are both equilibria.');
}

// ── J2T: the second figure of a no-option contrast (J2R) is checked too ──
// By hand: Expand/Match is the only equilibrium and pays A 3, B 2.5; no choice pays A 2.5 against 1. PD: 1 is not "rather than 1".
{
  const row = (truth: boolean, s: string, ...v: number[]) => { const i = validateProseDirections(s, { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' }, { a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] } as GamePayoffs); check(`J2T ${truth ? 'true' : 'false'} no-option contrast`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'A gets 2.5 rather than 1 because neither player can trust the other.', 3, 2.5, 1, 0.5, 2.5, -1.5, 0, 0.5); row(false, 'A earns 1 rather than 1 because neither player can trust the other.', 3, 0, 5, 1, 3, 5, 0, 1);
  row(true, 'A earns 1 rather than 3 because neither player can trust the other.', 3, 0, 5, 1, 3, 5, 0, 1);
}

// ── P1: "with both choosing Wait and Hold, A earns 1" pays A alone ──
// By hand: Expand/Match pays 3, 3, Hold/Wait 1, 2, the rest 0. SAME: the same payoffs with rows and columns both called North and South.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const L = { row1: 'Expand', row2: 'Hold', col1: 'Match', col2: 'Wait' }, S = { row1: 'North', row2: 'South', col1: 'North', col2: 'South' }, g = G(3, 0, 0, 1, 3, 0, 0, 2), ne = computeAllNE(g);
  const row = (truth: boolean, s: string, l = L) => { const i = [...validateProseDirections(s, l, g), ...validateProseClaims(null, s, g, ne, false, l).issues]; check(`P1 ${truth ? 'true' : 'false'} payoff of one player`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(true, 'With both choosing Wait and Hold, A earns 1 rather than the 3 it would get at Expand and Match.'); row(true, 'With both choosing Expand and Match, A earns 3 rather than the 1 it would get at Hold and Wait.');
  row(false, 'With both choosing Wait and Hold, A earns 3 rather than the 1 it would get at Expand and Match.'); row(false, 'With both choosing Wait and Hold, B earns 1 rather than the 3 it would get at Expand and Match.');
  row(true, 'With both on South, A earns 1.', S); row(true, 'With both on South, B earns 2.', S); row(true, 'With both on North, A earns 3; with both on South, it earns 1.', S);
  row(false, 'With both on North, A earns 1.', S); row(false, 'With both on South, B earns 1.', S); row(false, 'With both on South, both earn 1.', S);
  row(true, 'With both on North, A earns 3. With both on South, it earns 1.', S); row(false, 'With both on North, A earns 3. With both on South, it earns 3.', S);
  row(true, 'With both choosing Expand and Match, A earns 3; with both choosing Wait and Hold, it earns 1.'); row(false, 'With both choosing Expand and Match, A earns 3; with both choosing Wait and Hold, it earns 7.');
}

// ── P2: "whether B chooses Morning (4) or Evening (6)" gives one player's payoffs (real #14399, #14058, #11104) ──
// By hand: M: A's Evening route pays -5, 9 and B gets -4, -3 there. W: Ambitious pays 9, 9 where Conservative pays 7, 8. U: Major Upgrade pays A 0, 3 and B 3, 9.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const M = G(-8, 5, -5, 9, 4, 6, -4, -3), W = G(7, 8, 9, 9, 6, -6, 9, 3), U = G(0, 3, -1, -9, 3, 9, 0, -6), X = G(7, 9, 5, -4, 6, 7, -2, 7);
  const LM = ['Morning route', 'Evening route', 'Morning dispatch', 'Evening dispatch'], LW = ['Conservative', 'Ambitious', 'Coordinate', 'Work alone'], LU = ['Major Upgrade', 'Basic Repairs', 'Premium Bid', 'Budget Bid'], LX = ['Express', 'Economy', 'Standard Support', 'Full Support'];
  const row = (truth: boolean, s: string, g: GamePayoffs, l: string[]) => { const i = validateProseDirections(s, { row1: l[0], row2: l[1], col1: l[2], col2: l[3] }, g); check(`P2 ${truth ? 'true' : 'false'} figure pair`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  const m = (a: number, b: number) => `the Evening route is better whether B chooses Morning dispatch (${a}) or Evening dispatch (${b}).`;
  row(false, m(4, 6), M, LM); row(true, m(-5, 9), M, LM); row(true, m(-4, -3), M, LM); row(false, m(-8, 5), M, LM); row(false, m(9, -5), M, LM); row(false, m(-5, -3), M, LM);
  const w = (a: string, b: string) => `A’s Ambitious proposal does better than Conservative whether B Coordinates (${a}) or Works alone (${b}), while B’s Coordinate choice does better than Work alone whether A chooses Conservative (6 rather than -6) or Ambitious (9 rather than 3).`;
  row(false, w('7 rather than 8', '8 rather than 9'), W, LW); row(true, w('9 rather than 7', '9 rather than 8'), W, LW); row(false, w('9 rather than 8', '9 rather than 7'), W, LW);
  const u = (a: number, b: number) => `Major Upgrade is better for A whether B submits a Premium Bid for ${a} or a Budget Bid for ${b}, so A has a dominant strategy.`;
  row(false, u(0, 9), U, LU); row(true, u(0, 3), U, LU); row(true, u(3, 9), U, LU); row(false, u(-1, -9), U, LU);
  row(true, 'Basic Repairs is worse for A whether B submits a Premium Bid (-1) or a Budget Bid (-9).', U, LU); row(true, 'A does better with Major Upgrade than Basic Repairs whether B submits a Premium Bid (0) or a Budget Bid (3).', U, LU);
  row(false, 'A does better with Major Upgrade than Basic Repairs whether B submits a Premium Bid (-1) or a Budget Bid (-9).', U, LU); row(true, 'Major Upgrade is A’s better option, beating Basic Repairs whether B submits a Premium Bid (0 rather than -1) or a Budget Bid (3 rather than -9).', U, LU);
  row(true, 'A avoids Basic Repairs whether B submits a Premium Bid (0 rather than -1) or a Budget Bid (3 rather than -9).', U, LU);
  row(true, 'A gains from the Major Upgrade whether B submits a Premium Bid (1) or a Budget Bid (12).', U, LU); row(false, 'A gains from the Major Upgrade whether B submits a Premium Bid (12) or a Budget Bid (1).', U, LU);
  row(true, 'Full Support is likewise B’s dominant option, beating Standard Support whether A uses Express (7 rather than 6) or Economy (7 rather than -2).', X, LX); row(false, 'Full Support is likewise B’s dominant option, beating Standard Support whether A uses Express (7 rather than -2) or Economy (7 rather than 6).', X, LX);
}

// ── P3: "N rather than M" given as the reason for an option is its player's own switch (real #10326, #11831, #12738) ──
// By hand, own switches: ST: B's Station pays -3 (not -6) against Riverside and 1 (not -2) against Station. PM: the strict plan pays A -1 (not -5) against the aggressive review.
// BI: after a Discount bid by A, B's Discount bid pays -7 (not -8). UP: B's change from Premium to Budget lifts A's Major Upgrade from 0 to 3.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const ST = G(-3, 0, -8, 6, -6, -3, -2, 1), PM = G(-2, -5, -7, -1, 7, 8, 1, 4), BI = G(3, -5, 5, -4, 1, -5, -8, -7), UP = G(0, 3, -1, -9, 3, 9, 0, -6);
  const LS = ['Riverside', 'Station', 'Riverside', 'Station'], LP = ['Flexible plan', 'Strict plan', 'Standard review', 'Aggressive review'], LB = ['Premium bid', 'Discount bid', 'Premium bid', 'Discount bid'], LU = ['Major Upgrade', 'Basic Repairs', 'Premium Bid', 'Budget Bid'];
  const row = (truth: boolean, s: string, g: GamePayoffs, l: string[]) => { const i = validateProseDirections(s, { row1: l[0], row2: l[1], col1: l[2], col2: l[3] }, g); check(`P3 ${truth ? 'true' : 'false'} own switch`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'B has no reason to choose Riverside: Station pays -2 rather than -6, while Station pays 1 rather than -3 when A chooses Riverside.', ST, LS); row(true, 'B has no reason to choose Riverside: Station pays -3 rather than -6 when A chooses Riverside, while Station pays 1 rather than -2 when A chooses Station.', ST, LS);
  row(false, 'Against the aggressive review, the strict plan gives the manager −1 rather than −7, so the manager is pinned to the strict plan.', PM, LP); row(true, 'Against the aggressive review, the strict plan gives the manager −1 rather than −5, so the manager is pinned to the strict plan.', PM, LP);
  row(false, 'Once A discounts, B prefers Discount bid, receiving -7 rather than -5 from a Premium bid.', BI, LB); row(true, 'Once A discounts, B prefers Discount bid, receiving -7 rather than -8 from a Premium bid.', BI, LB);
  row(true, 'A does better when B submits a Budget Bid, earning 3 rather than 0.', UP, LU); row(true, 'If B switches from Premium to Budget, Major Upgrade pays 3 rather than 0, so it is still the better plan.', UP, LU);
  // The other player's move, true: U pays A 3 against the Budget Bid and 0 against the Premium Bid; in DD Defect pays 5 against Cooperate and 1 against Defect.
  const DD = G(3, 0, 5, 1, 3, 5, 0, 1), LD = ['Cooperate', 'Defect', 'Cooperate', 'Defect'];
  row(true, "Major Upgrade is A's dominant option, and it pays 3 rather than 0 once B settles on the Budget Bid.", UP, LU); row(true, "A's dominant Major Upgrade earns 3 rather than 0 at the equilibrium because B picks the Budget Bid.", UP, LU);
  row(true, 'A prefers that B submit a Budget Bid, since Major Upgrade then earns 3 rather than 0.', UP, LU); row(true, "B's preference for the Budget Bid favors A as well, giving it 3 rather than 0.", UP, LU);
  row(true, 'B prefers the Budget Bid, earning 9 rather than 3 against the Major Upgrade.', UP, LU); row(false, 'A prefers the Major Upgrade, earning 3 rather than 0.', UP, LU); row(false, 'A prefers the Major Upgrade, earning 9 rather than 3.', UP, LU); row(true, 'A prefers what B does at the equilibrium, earning 3 rather than 0.', UP, LU);
  row(true, "Defect is A's dominant option, though against a defecting B it pays 1 rather than 5.", DD, LD); row(true, "A's dominant Defect earns 1 rather than 5 because B defects too.", DD, LD);
  row(true, 'Major Upgrade is A’s best reply to the Budget Bid, and it earns 3 rather than 0 when B submits a Budget Bid rather than a Premium Bid.', UP, LU); row(true, 'Major Upgrade is A’s dominant option; it pays 3 rather than 0 because B submits a Budget Bid, not a Premium Bid.', UP, LU);
}

// ── P4: "once A expands, …" frames the reply by the option its verb names (real #12677) ──
// By hand: against the Expanding plan B's Standard review pays -8 and Rapid review 4; against the Cautious plan 3 and -4.
{
  const G = (...v: number[]) => ({ a11: v[0], a12: v[1], a21: v[2], a22: v[3], b11: v[4], b12: v[5], b21: v[6], b22: v[7] }) as GamePayoffs;
  const L = ['Cautious plan', 'Expanding plan', 'Standard review', 'Rapid review'], g = G(0, -2, 6, 3, 3, -4, -8, 4);
  const row = (truth: boolean, s: string) => { const i = validateProseDirections(s, { row1: L[0], row2: L[1], col1: L[2], col2: L[3] }, g); check(`P4 ${truth ? 'true' : 'false'} reply after a verb`, (i.length === 0) === truth, `${s} :: ${i.join(' | ')}`); };
  row(false, 'A is trading off a Cautious plan against an Expanding plan, but the Expanding plan does better whether B chooses Standard review or Rapid review; once A expands, B does better with Standard review than Rapid review.');
  row(true, 'A is trading off a Cautious plan against an Expanding plan, but the Expanding plan does better whether B chooses Standard review or Rapid review; once A expands, B does better with Rapid review than Standard review.');
  row(false, 'When A is expanding, B prefers Standard review to Rapid review.'); row(true, 'When A is expanding, B prefers Rapid review to Standard review.'); row(true, 'When A is cautious, B does better with Standard review than Rapid review.');
  row(true, 'If A does not expand, B does better with Standard review than Rapid review.'); row(true, 'When A avoids expanding, B does better with Standard review than Rapid review.');
}

// ── Fuzz: good output must validate, false claims must not (oracle, four scales, fixed seeds) ─────────────
const rnd = seededRandom(0x5715), rnd6 = seededRandom(0x5716), rnd7 = seededRandom(0x5717);   // F6/F7 draw apart: earlier fuzz stays as measured
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const reach = { nearCorner: 0, subMix: 0, partialTie: 0, pctTrue: 0, pctFalse: 0, rendered: 0, qualified: 0, decimal: 0 };
for (const [sc, V] of Object.entries(SC)) for (let i = 0; i < 4000; i++) {
  const g = commitPayoffs({ a11: pick(V), a12: pick(V), a21: pick(V), a22: pick(V), b11: pick(V), b12: pick(V), b21: pick(V), b22: pick(V) });
  const o = oracle(g), all = computeAllNE(g), comps = continuumComponents(g), deg = hasEquilibriumContinuum(g);
  const tag = `${sc} ${JSON.stringify(g)} ne ${JSON.stringify(o.ne)}`;
  // F1 validateReport on the solver's own truth, echoed as the payload reads (exact, r3, or 0.999|1 / 0.001|0).
  const strays = all.filter((t) => !comps.some((r) => pointInRect(r, t.x, t.y)));
  const echo = (v: number) => { const s = Math.round(v * 1000) / 1000; return s === 1 && v !== 1 ? pick([0.999, 1]) : s === 0 && v !== 0 ? pick([0.001, 0]) : pick([v, s]); };
  const claims = [...comps.map((r) => ({ type: 'continuum', x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 })), ...strays.map((t) => ({ type: t.type, x: echo(t.x), y: echo(t.y) }))].sort(() => rnd() - 0.5);
  if (strays.some((m) => m.type === 'mixed' && strays.some((p) => p.type === 'pure' && Math.abs(p.x - m.x) <= 0.0015 && Math.abs(p.y - m.y) <= 0.0015))) reach.nearCorner++;
  const vr = validateReport({ claimedEquilibria: claims, prose: '' } as never, g);
  check('F1 a report echoing the solver truth validates', vr.ok, `${tag} ${JSON.stringify(claims)} :: ${vr.checks.filter((c) => /FAIL/.test(c)).join(' | ')}`);
  // F2 equilibriumActions, F3 "with probability 0/1", F4 percents — both directions against the oracle.
  if (deg && !comps.every((r) => r.x0 === 0 && r.x1 === 1 && r.y0 === 0 && r.y1 === 1)) reach.partialTie++;
  for (const P of ['A', 'B'] as const) for (const opt of [1, 2] as const) {
    const { ps, within } = optionView(o, P, opt), X = NM[P + opt], t = `${P}${opt} ${tag}`;
    if (ps.some((p) => p > 0 && p < 1e-3)) reach.subMix++;
    const played = ps.some((p) => p > 0);
    check('F2 equilibriumActions agrees with the oracle', played === validateProseClaims({ equilibriumActions: [{ player: P, option: opt }], bestReplies: [] }, '', g, all, deg).ok, t);
    for (const [v, words] of [[0, 'with probability 0'], [1, 'with probability 1'], [0, '0% of the time'], [1, '100% of the time']] as const) {
      const holds = ps.some((p) => p === v), flagged = validateProseDirections(`${P} plays ${X} ${words}.`, L, g).length > 0;
      check(`F3 "${words}" is judged exactly`, holds !== flagged, t);
    }
    for (const p of ps) {
      const k = Math.round(p * 100);
      if (!(ps.some((q) => Math.abs(q - k / 100) < 1e-12) || (k > 0 && k < 100))) continue;
      reach.pctTrue++;
      for (const s of [`${P} plays ${X} ${k}% of the time.`, `${P} puts ${k}% on ${X}.`, `${P} plays ${X} ${k} percent of the time.`])
        check('F4 a true percent claim stands', validateProseDirections(s, L, g).length === 0, `${s} ${t}`);
    }
    const truth37 = within(0.37, 0.02 - 1e-9);
    if (!truth37) reach.pctFalse++;
    check('F4 "37% of its turns" is judged against the oracle', truth37 === (validateProseDirections(`${P} plays ${X} 37% of its turns.`, L, g).length === 0), t);
    // F6 (S16) bounds, ranges and denials, true and false, on games whose equilibria are isolated points.
    if (!deg) {
      const a = Math.floor(rnd6() * 101), b = Math.min(100, a + 1 + Math.floor(rnd6() * 40)), A = a / 100, B = b / 100, tl = 0.02 - 1e-9;
      const some = (f: (q: number) => boolean) => ps.some(f);
      const F6: [string, string, boolean, number[]][] = [
        ['more than', `${P} plays ${X} more than ${a}% of the time.`, some((q) => q > A), [A]],
        ['at most', `${P} puts at most ${a}% on ${X}.`, some((q) => q <= A), [A]],
        ['or more', `${P} plays ${X} ${a}% or more of the time.`, some((q) => q >= A), [A]],
        ['range', `${P} plays ${X} between ${a}% and ${b}% of the time.`, some((q) => q > A - tl && q < B + tl), [A - tl, B + tl]],
        ['dash', `${P} plays ${X} ${a}-${b}% of the time.`, some((q) => q > A - tl && q < B + tl), [A - tl, B + tl]],
        ['to', `${P} plays ${X} ${a}% to ${b}% of the time.`, some((q) => q > A - tl && q < B + tl), [A - tl, B + tl]],
        ['denial', `${P} does not play ${X} ${a}% of the time.`, !ps.every((q) => (a % 100 ? Math.abs(q - A) < 0.005 : q === A)), [A - 0.005, A + 0.005]],
        ['none', `No equilibrium has ${P} playing ${X} more than ${a}% of the time.`, !some((q) => q > A), [A]],
      ];
      for (const [k, s, truth, cuts] of F6) {
        if (ps.some((q) => cuts.some((c) => Math.abs(q - c) < 1e-6))) continue;   // at a cut either verdict is defensible
        reach.qualified++;
        check(`F6 a ${k} figure is judged against the oracle`, truth !== (validateProseDirections(s, L, g).length > 0), `${s} ${t}`);
      }
      // F7 (S17) decimals at 1-3 places: true at the oracle value rounded, false at a draw the oracle refutes.
      for (const d of [1, 2, 3]) {
        const q = ps[Math.floor(rnd7() * ps.length)], f = q.toFixed(d), u = 0.5 * 10 ** -d, v = Math.floor(rnd7() * 10 ** d) / 10 ** d;
        if (q > 0 && q < 1 && Number(f) !== 0 && Number(f) !== 1) { reach.decimal++; check('F7 a true decimal stands', !validateProseDirections(`${P} plays ${X} with probability ${f}.`, L, g).length, `${f} ${t}`); }
        if (v > 0 && !ps.some((p) => Math.abs(p - v) <= u + 1e-6)) { reach.decimal++; check('F7 a false decimal flags', validateProseDirections(`${P} plays ${X} with probability ${v.toFixed(d)}.`, L, g).length > 0, `${v} ${t}`); }
      }
    }
  }
  // F5 the shipping renderer's own prose passes every check it is screened by.
  const r = tieProseFull(g, L); reach.rendered++;
  const issues = [...validateProseDirections(r.prose, L, g), ...validateProseClaims(r.claims, r.prose, g, all, deg, L).issues];
  check('F5 the tie-prose renderer passes its own screens', issues.length === 0, `${tag} :: ${issues.join(' | ')}`);
}
// Reach: without these shapes every check above passes by not looking.
check('reach: near-corner mixed NE games (S15a)', reach.nearCorner >= 5, JSON.stringify(reach));
check('reach: sub-resolution mixes (S15b/c)', reach.subMix >= 50, JSON.stringify(reach));
check('reach: partial-tie continua (S15b)', reach.partialTie >= 300, JSON.stringify(reach));
check('reach: true and false percent claims (S15d)', reach.pctTrue >= 20000 && reach.pctFalse >= 20000, JSON.stringify(reach));
check('reach: qualified figures (S16)', reach.qualified >= 50000, JSON.stringify(reach));
check('reach: true and false decimals (S17)', reach.decimal >= 20000, JSON.stringify(reach));

const failed = Object.keys(fails);
if (failed.length) {
  for (const k of failed) console.error(`  ✗ ${k}: ${fails[k]} failure(s); first: ${firstFail[k]}`);
  process.exit(1);
}
console.log(`✓ mathvalidator: ${checks} checks; reach ${JSON.stringify(reach)}`);
