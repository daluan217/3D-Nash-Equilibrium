/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Validates a model-generated report against the solver's ground truth.
 *
 * PURE MODULE — no SDK import, no network, no DOM. Client, server, and the
 * eval harness all import this, so it must stay dependency-free beyond
 * gameEngine.
 *
 * Every claim is checked with TWO INDEPENDENT KEYS:
 *
 *   1. regretA/regretB ≈ 0, computed straight from the payoff matrix.
 *      This shares no code with computeAllNE, so it is a genuine second
 *      opinion rather than a restatement of the first.
 *   2. computeAllNE lists the profile (when the solver enumerates any).
 *
 * Keeping those two computations separate is load-bearing. If computeAllNE
 * ever starts calling regretA/regretB, this check silently becomes circular
 * and stops proving anything — see the invariant comment in gameEngine.ts.
 *
 * Range checks live here rather than in the JSON schema because structured
 * outputs do not support numeric constraints (no minimum/maximum). The schema
 * constrains shape; this module constrains truth.
 */

import type {
  ClaimedEquilibrium,
  GamePayoffs,
  GeometryClaims,
  LlmReport,
  Mismatch,
  MismatchKind,
  NashEquilibrium,
  ProseActionClaims,
  SuggestedScenario,
  ValidationResult,
} from '../types';
import { computeAllNE, computeIndifference, regretA, regretB, equilibriumSet, hasEquilibriumContinuum, continuumComponents, pointInRect, normalizeProseMinus, EA, EB, type Rect } from './gameEngine';
// Pure like gameEngine — types in, numbers out, no I/O. Importing it keeps this
// module dependency-free in the sense the header means.
import { describeGeometry } from './geometry';
import { actorNounsOk } from './scenarioBank';
import { colorTermKey } from './colorTerms';

/** Matches the solver's own r3 rounding, so tolerance is consistent. */
const COORD_TOL = 0.0015;

/**
 * Regret is a payoff difference, evaluated at the solver's r3-rounded
 * coordinates — never the exact (generally irrational) mixed NE. A coordinate
 * off by δ becomes regret as large as δ·|swing|, where the swing is
 * dY = a11−a12−a21+a22 for A and dX = b11−b21−b12+b22 for B (each up to ~400
 * with payoffs clamped to ±100). A fixed 1e-6 tolerance therefore rejects
 * almost every *correct* mixed-NE report — the model can only ever echo the
 * 3-decimal coordinates it was given. So the tolerance is scaled per game by
 * the relevant swing, using the coordinate-match slack plus the r3 rounding on
 * top of it. This stays a genuine oracle: a truly-wrong claim is off by far
 * more than COORD_TOL and is caught by the coordsMatch key regardless.
 */
const REGRET_COORD_SLACK = COORD_TOL + 5e-4;
function regretTol(swing: number): number {
  return 1e-9 + REGRET_COORD_SLACK * Math.abs(swing);
}

function coordsMatch(a: { x: number; y: number }, b: { x: number; y: number }): boolean {
  return Math.abs(a.x - b.x) <= COORD_TOL && Math.abs(a.y - b.y) <= COORD_TOL;
}

/**
 * CodeRabbit finding on this PR (nashValidator.ts:2572): `pointInRect`
 * (gameEngine.ts) uses `NE_EPS = 1e-9` — correct for the EXACT, internally-
 * computed corner points it was built for (`splitEquilibriaByContinuum`'s
 * own onContinuum/stray split), but far too tight for a MODEL-SUPPLIED
 * claim coordinate, which is only ever a 3dp-rounded echo of the true value
 * (same reasoning `regretTol` above already documents for the regret
 * check). Director-reproduced: on the RED-MATH-8/001 fixture's continuum
 * (y in [0.615384..., 1]), a claim at y=0.6153 has regret 0.0022 — well
 * inside that game's own `tolA` (0.052) and so already ACCEPTED by the
 * regret oracle above as a genuine equilibrium — but `pointInRect`'s 1e-9
 * tolerance judged it "not on the continuum" (0.6153 < 0.615384...) and
 * fell through to corner-only matching, which then rejected the exact same
 * claim the regret check had just accepted, as `not-in-solver` +
 * `omitted`. Widened to COORD_TOL, matching `coordsMatch`'s own tolerance
 * for a claimed coordinate anywhere else in this file — a rounding
 * discrepancy this small is legitimate; a REAL falsehood is off by far
 * more than COORD_TOL and is still caught by the regret check that runs
 * first, unaffected by this widening.
 */
function claimOnContinuum(rects: Rect[], x: number, y: number): boolean {
  return rects.some((r) =>
    x >= r.x0 - COORD_TOL && x <= r.x1 + COORD_TOL
    && y >= r.y0 - COORD_TOL && y <= r.y1 + COORD_TOL);
}

function inUnitSquare(c: ClaimedEquilibrium): boolean {
  return (
    Number.isFinite(c.x) && Number.isFinite(c.y) &&
    c.x >= -COORD_TOL && c.x <= 1 + COORD_TOL &&
    c.y >= -COORD_TOL && c.y <= 1 + COORD_TOL
  );
}

function fmt(p: { x: number; y: number }): string {
  return `(${p.x}, ${p.y})`;
}

/**
 * Checks the PROSE — the only part of the report a user actually reads.
 *
 * The claim-level checks above validate a JSON array; a model can satisfy them
 * completely and still write a factually wrong sentence next to it (observed:
 * "at (x=0, y=0) ... B's Col 1 works best", when y=0 means Col 2). Nothing else
 * in the pipeline looks at this text before it is rendered.
 *
 * Deliberately tuned for very low false positives, because a noisy check would
 * corrupt the consistency metric it feeds:
 *  - Payoffs are matched against a GENEROUS allowlist — every cell in the matrix
 *    plus every equilibrium payoff — so only genuinely invented numbers flag.
 *    Legitimate counterfactuals ("switching drops A to 0") cite real cells.
 *  - Coordinates 0 and 1 are always allowed (they name pure strategies), and
 *    a citation on either axis that falls inside a continuum component's OWN
 *    range on that axis is allowed too — CodeRabbit's finding on this PR: the
 *    check used to take a bare `degenerate` BOOLEAN and skip ALL coordinate
 *    checking whenever it was true, which was correct back when `degenerate`
 *    meant "every point in [0,1]x[0,1] is an equilibrium" (full
 *    indifference) but became too broad the moment RED-MATH-8/002 widened
 *    `degenerate` to also cover PARTIAL continua — a segment like "A plays
 *    Row 2 while B mixes with y in [0.615, 1]" restricts y to that interval,
 *    so a prose citation of y=0.2 for that same game is a genuine falsehood
 *    the old boolean-skip let straight through. Takes the continuum
 *    components themselves now, and checks each citation against the
 *    ACTUAL range on its axis, never a blanket "anything goes".
 */
function checkProse(
  prose: string,
  g: GamePayoffs,
  truth: NashEquilibrium[],
  continuumComps: Rect[],
): Mismatch[] {
  const out: Mismatch[] = [];
  if (!prose) return out;

  // Generous: any payoff the matrix prints for that player (S5: not the other's), or any equilibrium payoff of theirs.
  const allowedPayoffs = {
    A: [g.a11, g.a12, g.a21, g.a22, ...truth.map((t) => t.eA)],
    B: [g.b11, g.b12, g.b21, g.b22, ...truth.map((t) => t.eB)],
  };
  // Absolute floor plus a relative term so large payoffs aren't held to an
  // unreasonably tight match when the model rounds them for readability.
  // An approx operator (≈ ≃ ~ — observed live: "x≈0.909") announces a rounded
  // value, so it earns a looser but still bounded tolerance; without that,
  // "x ≈ 0.33" for x*=1/3 would flag and corrupt the metric with a false
  // positive, which this file's philosophy forbids.
  const near = (v: number, allowed: number[], approx = false) =>
    allowed.some((a) =>
      Math.abs(a - v) <= (approx ? Math.max(0.05, Math.abs(a) * 0.02) : Math.max(0.01, Math.abs(a) * 0.005)));

  // R1: a true expected payoff at an inner point of a continuum is no cell and no corner's payoff ("At a representative point of it … E[B] = 1.5").
  // E is linear along each edge of a component, so its corners bound every value on it.
  const onContinuum = (p: 'A' | 'B', v: number) => continuumComps.map((r) => [r.x0, r.x1].flatMap((x) => [r.y0, r.y1].map((y) => (p === 'A' ? EA : EB)(x, y, g)))).some((e) => v >= Math.min(...e) && v <= Math.max(...e));

  // E[A]/E[B] forms are matched too — `\b([AB])=` can never see them (the `]`
  // blocks the word boundary), so those citations went unvalidated. Their
  // legitimate values (equilibrium payoffs) are already in the allowlist; a
  // model citing an off-equilibrium expectation would flag, but zero E[]-with-
  // value citations appeared across a 54-call QA sweep, so the false-positive
  // exposure is nil in practice.
  for (const m of prose.matchAll(/(?:\bE\[([AB])\]|\b([AB]))\s*([=≈≃~])\s*(-?\d+(?:\.\d+)?)/g)) {
    const value = Number(m[4]), p = (m[1] ?? m[2]) as 'A' | 'B';
    // E1: "At that equilibrium the expected payoffs are E[A] = 2": only what an equilibrium pays, not any cell. A switch away from it may pay any.
    const at = prose.slice(clauseStart(prose, m.index, '.;:!?'), m.index), here = !!m[1] && /\b(?:at|in)\s+(?:that|this|the|each|either|every|its)\s+(?:[\w-]+\s+){0,2}equilibri(?:um|a)\b/i.test(at) && !/\b(?:if|when|against|switch\w*|deviat\w*|mov\w+|instead|rather|not|than|away|off|out)\b/i.test(at);
    if (!Number.isFinite(value) || near(value, here ? truth.map((e) => (p === 'A' ? e.eA : e.eB)) : allowedPayoffs[p], m[3] !== '=') || onContinuum(p, value)) continue;
    const who = m[1] ? `E[${m[1]}]` : m[2];
    out.push({
      kind: 'prose-bad-payoff',
      claimed: null,
      expected: null,
      detail: `prose cites ${who}=${m[4]}, which is no payoff of ${p} in this game`,
    });
  }

  {
    // Indifference values are legitimate citations even when they are not
    // equilibrium coordinates: the grounding briefing itself tells the model
    // "A's surface goes level when B plays y = 0.5" (C7 draw 15 withheld a
    // fully true explanation for citing exactly that).
    const dA = g.a11 - g.a12 - g.a21 + g.a22, dB = g.b11 - g.b12 - g.b21 + g.b22;
    const yInd = dA !== 0 ? (g.a22 - g.a12) / dA : NaN;   // B's mix that levels A
    const xInd = dB !== 0 ? (g.b22 - g.b21) / dB : NaN;   // A's mix that levels B
    const allowedX = [0, 1, ...truth.map((t) => t.x), ...(xInd >= 0 && xInd <= 1 ? [xInd] : [])];
    const allowedY = [0, 1, ...truth.map((t) => t.y), ...(yInd >= 0 && yInd <= 1 ? [yInd] : [])];
    // CodeRabbit finding on this PR: a citation on either axis that falls
    // inside a continuum component's OWN range on that axis is a legitimate
    // description of the continuum itself — checked per-COMPONENT, per-AXIS,
    // never as a blanket "any degenerate game allows anything" (the old
    // `degenerate` boolean skip, correct only for the full-square case,
    // where the one component covers [0,1] on both axes and this reduces to
    // exactly that). A partial continuum (e.g. y in [0.615, 1] with x
    // pinned) now only tolerates a y-citation actually inside that range.
    const inContinuumRange = (axis: 'x' | 'y', v: number): boolean =>
      continuumComps.some((r) => {
        const [lo, hi] = axis === 'x' ? [r.x0, r.x1] : [r.y0, r.y1];
        return v >= lo - 0.01 && v <= hi + 0.01;
      });
    // The lookbehind skips complement notation: "1−x=0.833" is a TRUE
    // statement about Row 2's share, but the bare regex saw "x=0.833" inside
    // it and demoted correct prose (caught live on Spy vs. Analyst — a
    // checker false positive latent since the check shipped). A minus before
    // the letter means the citation is about 1−x/1−y, which the equilibrium
    // coordinate allowlist must not judge; a bare wrong "x=0.833" still
    // flags exactly as before.
    // A coordinate may be written 2/3 or 66.7% (S17b: "x = 2/3" was read as x=2, "x = 1/3" passed unread).
    const NUMX = String.raw`-?\d+(?:\.\d+)?(?:\s*\/\s*\d+(?!\d|\.\d))?(?:\s*%)?`;
    const val = (t: string) => { const [n, d] = t.replace(/%$/, '').split('/').map(Number); return t.endsWith('%') ? n / 100 : d === undefined ? n : n / d; };
    const cites: { axis: 'x' | 'y'; op: string; text: string; end: number }[] = [];
    for (const m of prose.matchAll(new RegExp(String.raw`(?<![−-]\s?)\b([xy])\s*\*?\s*([=≈≃~])\s*(${NUMX})`, 'gi')))
      cites.push({ axis: m[1].toLowerCase() as 'x' | 'y', op: m[2], text: m[3], end: (m.index ?? 0) + m[0].length });
    // "(x, y) = (0.25, 0.9)" and "the interior point (0.462, 0.875)" cite both coordinates at once.
    for (const m of prose.matchAll(new RegExp(String.raw`(?:\(\s*x\s*\*?\s*,\s*y\s*\*?\s*\)\s*([=≈≃~])|\b(?:interior\s+(?:joint\s+)?(?:flat\s+spot|point)|joint\s+(?:interior\s+)?flat\s+spot)\s+(?:is\s+|lies\s+)?(?:at\s+)?)\s*\(\s*(${NUMX})\s*,\s*(${NUMX})\s*\)`, 'gi')))
      for (const [axis, t] of [['x', m[2]], ['y', m[3]]] as const) cites.push({ axis, op: m[1] ?? '=', text: t, end: (m.index ?? 0) + m[0].length });
    for (const c of cites) {
      const { axis } = c;
      const value = val(c.text);
      if (!Number.isFinite(value)) continue;
      // "x=0.333 on Row 2" / "y=0.667 for Col 2": the letter is being used for
      // the SECOND option's share — judge it as the complement (C10 draw 7).
      const tail = prose.slice(c.end, c.end + 16);
      const onSecond = /^\s*(?:on|for|to|at)\s+(?:Row|Col|Column)\s*2\b/i.test(tail);
      const allowed = axis === 'x' ? allowedX : allowedY;
      const v = onSecond ? 1 - value : value;
      if (near(v, allowed, c.op !== '=') || inContinuumRange(axis, v)) continue;
      out.push({
        kind: 'prose-bad-coordinate',
        claimed: null,
        expected: null,
        detail: `prose cites ${axis}=${c.text}, which is not an equilibrium coordinate`,
      });
    }

    // REMOVED: a "does the prose falsely assert a pure equilibrium?" check.
    //
    // It was implemented as `/\bpure\b/` minus a negation-word window, and it
    // produced false positives on correct prose — "if the opponent played a
    // single pure strategy" (a counterfactual) and "neither side can commit to
    // a single pure action" (which asserts the exact opposite) both flagged.
    // Distinguishing an existence claim from a counterfactual or a negation is
    // a semantic judgement, not a lexical one, and a regex cannot do it. A
    // check that misfires on correct output is worse than no check: it corrupts
    // the consistency metric it feeds, and a false positive is indistinguishable
    // from a model regression.
    //
    // The underlying failure is already covered where it IS decidable: a model
    // that actually claims a nonexistent pure equilibrium must put it in
    // claimedEquilibria, where 'nonzero-regret' and 'not-in-solver' catch it
    // against ground truth. Only the numeric prose checks above survive here,
    // because "is this number in the allowlist?" is decidable and testable.
  }

  return out;
}

/**
 * Checks the DECLARED geometry against the computed geometry.
 *
 * The explainer is given the shape of the two payoff surfaces and told to
 * describe the equilibrium in those terms — a level shelf, a warp, the joint
 * flat spot. That widens what the prose can get wrong, and none of it was
 * covered: the older checks all validate coordinates and payoffs.
 *
 * The claims are checked HERE, in the structured output, and never by reading
 * the prose. That is deliberate and is the lesson recorded in checkProse above:
 * "does this sentence assert a flat shelf?" is a semantic judgement a regex
 * cannot make, so the model is required to state the claim as a boolean where
 * comparing it is a lookup.
 *
 * Checked in BOTH directions. The briefing states every one of these facts
 * explicitly, in the positive AND the negative ("A's surface is WARPED" /
 * "is a FLAT PLANE"), so the model is not guessing and a disagreement in either
 * direction means it contradicted material it was handed. Declining to declare
 * is the escape hatch — a null geometryClaims is skipped, not failed.
 */
function checkGeometry(
  claims: GeometryClaims | null | undefined,
  g: GamePayoffs,
): Mismatch[] {
  if (!claims) return [];
  const geo = describeGeometry(g);
  const EPS = 1e-9;

  const rows: {
    kind: MismatchKind;
    claimed: boolean;
    actual: boolean;
    yes: string;
    no: string;
  }[] = [
    {
      kind: 'geometry-bad-twist',
      claimed: claims.surfacesInteract,
      actual: Math.abs(geo.twistA) >= EPS,
      yes: "A's surface is warped",
      no: "A's surface is a flat plane",
    },
    {
      kind: 'geometry-bad-mirror',
      // Constant-sum counts: the briefing calls it "A's flipped, offset by a
      // constant", which is still a mirror. Only a genuinely non-constant-sum
      // game makes the claim false.
      claimed: claims.opponentSurfaceIsMirror,
      actual: geo.zeroSum || geo.constantSum,
      yes: "B's surface mirrors A's",
      no: "B's surface is its own shape",
    },
    {
      kind: 'geometry-bad-shelf',
      // THE FIELD THIS READS IS NOT `yStarInRange`, AND THAT IS THE FIX.
      //
      // The comment that stood here said `yStarInRange` "covers both ways a
      // shelf can fail to exist". There is a THIRD way, and in it the shelf does
      // not fail to exist — it is EVERYTHING. When twistA is 0 AND a11 === a21,
      // A's surface is level along A's own axis at every y, so the whole board
      // is a shelf; yStar is NaN, `yStarInRange` is false, and this row used to
      // REJECT A TRUE CLAIM. Verified against the payoff definition rather than
      // against the predicate: a=[[-5,-1],[-5,-1]] gives dE_A/dx = 0 at every y.
      //
      // Measured against sign-change ground truth read off E_A/E_B: the old
      // predicate was wrong 0.273% of the time on int[-9,9] and 2.023% on
      // int[-3,3]; `hasFlatShelfForA` is wrong 0 of 600,000 across three
      // alphabets and identical wherever twistA is non-zero.
      //
      // THE TWO HALVES HAD TO LAND TOGETHER. geometry.ts's briefing states the
      // same fact from the same predicate, so correcting only this row would
      // have turned a false rejection into a false rejection the other way — the
      // model told there is no shelf, then failed for agreeing. The predicate
      // moved first (BLUE-MATH), and this row follows it in the same branch.
      claimed: claims.hasFlatShelfForA,
      actual: geo.hasFlatShelfForA,
      yes: 'A has a flat shelf on the board',
      no: 'A has no flat shelf on the board',
    },
    {
      kind: 'geometry-bad-flatspot',
      // NO EDIT NEEDED HERE, BECAUSE THE FIELD ITSELF WAS REDEFINED.
      // `hasInteriorFlatSpot` was `inUnit(xStar) && inUnit(yStar)`, so when
      // twistB is 0 and B is level along its own axis EVERYWHERE, xStar is NaN
      // and a real joint flat spot read as none. a=[[-2,2],[4,-5]]
      // b=[[3,3],[4,4]]: both surfaces are level at (any x, 7/13) and both
      // regrets are zero there, and this row rejected the true claim. It is now
      // `hasFlatShelfForA && hasFlatShelfForB`, wrong 0 of 600,000 against the
      // same independent ground truth.
      //
      // HOW MUCH THE FIELD ACTUALLY MOVED, since a redefined field invalidates
      // reach numbers measured against the old one. Before -> after, and the
      // share of rows whose value CHANGED:
      //   int[-9,9]  20.18% -> 20.43%,  0.247% moved
      //   int[-3,3]  13.48% -> 15.03%,  1.557% moved
      //   int[-1,1]   4.87% -> 11.10%,  6.231% moved
      // and on `generateRandomGame`, the distribution the "New random game"
      // button actually produces, it does not move AT ALL: 0.000% of rows change
      // value on kind='pure' (level 14.74%), on kind='mixed' (level 100%), and
      // on the 50/50 mix the button issues (level 56.75%), 40,000 draws each.
      // That sampler rejects within-player ties, which is the same fact that
      // makes the degenerate class unreachable there. The change is real on
      // hand-typed matrices and NULL on generated ones.
      //
      // AN EARLIER VERSION OF THIS COMMENT SAID "0.00 points across all four
      // kinds", WHICH WAS COVERAGE THIS MEASUREMENT DID NOT HAVE.
      // `generateRandomGame` takes `'pure' | 'mixed'` and its body reads
      // `kind === 'mixed' ? … : pureCount > 0`, so every other string lands in
      // the 'pure' arm. I passed four invented names and measured ONE arm four
      // times; the four matching 14.0% readings looked like agreement and were
      // the same number. Re-run on the real arms, verified by passing a bogus
      // kind and watching it reproduce the 'pure' level exactly. The 0.000%
      // change survived; the word "four" did not.
      claimed: claims.equilibriumIsInteriorFlatSpot,
      actual: geo.hasInteriorFlatSpot,
      yes: 'the equilibrium is an interior joint flat spot',
      no: 'the equilibrium sits on an edge or corner',
    },
    {
      // The hole this check exists to close was observed, not hypothesised: a
      // report asserted "the mixed-strategy equilibrium is von Neumann's minimax
      // logic" about a game that is not zero-sum, and passed every other check at
      // 100% because each NUMBER in it was correct. Minimax is a claim about the
      // game's STRUCTURE, and structure is exactly what the other checks ignore.
      kind: 'geometry-bad-minimax',
      claimed: claims.invokesMinimax,
      actual: geo.minimaxApplies,
      yes: 'the minimax / value-of-the-game framing applies',
      no: 'the game is not constant-sum, so it has no single value to be a minimax of',
    },
    {
      kind: 'geometry-bad-dominance',
      claimed: claims.claimsDominantStrategy,
      actual: geo.dominantRowA || geo.dominantColB,
      yes: 'some player has a dominant strategy',
      no: 'neither player has a dominant strategy',
    },
  ];

  /**
   * ASYMMETRY, on purpose. The first four are checked both ways: the briefing
   * states each of those facts positively AND negatively, so disagreeing in
   * either direction contradicts material the model was handed.
   *
   * The last two are checked in ONE direction only — claiming them when they are
   * false. Declining to call a zero-sum game a minimax problem, or not
   * mentioning an available dominant strategy, is a stylistic choice in a
   * two-to-four sentence explanation, not an error. Flagging silence would make
   * the check fire on correct output, which is the failure mode this file exists
   * to avoid.
   */
  const oneWay = new Set<MismatchKind>(['geometry-bad-minimax', 'geometry-bad-dominance']);
  return rows
    .filter((r) => (oneWay.has(r.kind) ? r.claimed && !r.actual : r.claimed !== r.actual))
    .map((r) => ({
      kind: r.kind,
      claimed: null,
      expected: null,
      detail: `report declares ${r.claimed ? r.yes : r.no}, but ${r.actual ? r.yes : r.no}`,
    }));
}

export interface ScenarioValidation {
  ok: boolean;
  /** Human-readable reasons, empty when ok. */
  issues: string[];
}

// Cell accessors and the shared best-reply check, used by both the scenario
// story gate and the prose action gate — one comparison, one tolerance, so
// the two gates can never disagree about what "does better against" means.
const cellAOf = (g: GamePayoffs, r: number, c: number) => (r === 1 ? (c === 1 ? g.a11 : g.a12) : (c === 1 ? g.a21 : g.a22));
const cellBOf = (g: GamePayoffs, r: number, c: number) => (r === 1 ? (c === 1 ? g.b11 : g.b12) : (c === 1 ? g.b21 : g.b22));
const isOpt12 = (n: unknown): n is 1 | 2 => n === 1 || n === 2;

function bestReplyIssues(
  replies: Array<{ player: string; opponentOption: number; bestOption: number; bestPays?: number | null; altPays?: number | null }>,
  g: GamePayoffs,
  source: 'story' | 'prose',
): string[] {
  const issues: string[] = [];
  const near = (v: number, a: number) => Math.abs(a - v) <= Math.max(0.01, Math.abs(a) * 0.005);
  for (const r of replies) {
    if ((r.player !== 'A' && r.player !== 'B') || !isOpt12(r.opponentOption) || !isOpt12(r.bestOption)) {
      issues.push(`best-reply claim is malformed (player=${r.player}, opponent=${r.opponentOption}, best=${r.bestOption})`);
      continue;
    }
    const other = r.bestOption === 1 ? 2 : 1;
    // A's option indexes rows against B's fixed column; B's indexes columns
    // against A's fixed row.
    const mine = r.player === 'A' ? cellAOf(g, r.bestOption, r.opponentOption) : cellBOf(g, r.opponentOption, r.bestOption);
    const alt = r.player === 'A' ? cellAOf(g, other, r.opponentOption) : cellBOf(g, r.opponentOption, other);
    // Strictly worse fails; a tie passes (a weakly-best claim is not a lie).
    if (mine < alt - 1e-9) {
      issues.push(
        `${source} says ${r.player}'s option ${r.bestOption} does better against opponent option ${r.opponentOption}, but it pays ${mine} vs ${alt}`,
      );
    }
    // Declared compared payoffs must belong to the compared cells. Catches
    // the live seam where "gets 9 rather than −9" cited two REAL payoffs
    // (so every allowlist passed) welded onto the wrong row.
    if (r.bestPays !== null && r.bestPays !== undefined && (!Number.isFinite(r.bestPays) || !near(r.bestPays, mine))) {
      issues.push(
        `${source} pairs ${r.player}'s option ${r.bestOption} against opponent option ${r.opponentOption} with payoff ${r.bestPays}; that cell pays ${mine}`,
      );
    }
    if (r.altPays !== null && r.altPays !== undefined && (!Number.isFinite(r.altPays) || !near(r.altPays, alt))) {
      issues.push(
        `${source} pairs the alternative option ${other} against opponent option ${r.opponentOption} with payoff ${r.altPays}; that cell pays ${alt}`,
      );
    }
  }
  return issues;
}

/**
 * Checks an INVENTED scenario's declared story claims against the matrix.
 *
 * Same design as checkGeometry: "does this sentence claim Upload beats
 * Compress?" is a semantic judgement no regex can make (see the removed
 * /pure/ check above), so the model is required to restate each claim as
 * data — a (row, col) → (a, b) citation, or a (player, opponent option,
 * better option) best-reply — where checking is a lookup. A QA sweep found
 * ~1 in 4 invented descriptions asserting a backwards pairing or citing a
 * real payoff pair against the wrong cell, all invisible to the numeric
 * allowlist because the numbers themselves were real.
 *
 * Deliberately NOT part of validateReport: the report's prose is already
 * validated, and a bad optional story should cost the story, not demote the
 * whole report to the deterministic panel. Keeping it separate also leaves
 * the eval sweep's consistency metric untouched — the server gates on this,
 * the eval never crosses it.
 *
 * Residual (stated honestly): a claim the model makes in the description but
 * fails to DECLARE is only caught when it is payoff-anchored ("A=9"); a bare
 * "they get 8 and 3" or an undeclared "works best against" needs the model
 * to follow the declaration rule, which the prompt demands and the server's
 * one retry backs up.
 */
/**
 * An explicit MULTIPLE, spelled out. The digit screens catch "100000x"; this
 * catches the same claim written in words, which contains no digit at all —
 * "a choice worth a hundred thousand times more than the other party's",
 * "Hundredfold Expansion / No Change" as an option pair on a game whose every
 * swing is a thousandth of a unit.
 *
 * Scoped to constructions that carry a NUMBER, because that is the half that is
 * decidable. "twice", "double", "half" and "many times" are all left alone:
 * they are ordinary English ("a double shift", "half day"), they assert no
 * specific ratio, and a screen for them is the word list this file's other
 * comments spend their length arguing against. "manifold" is unreachable by
 * construction — the -fold alternation requires a numeral stem, so the engine
 * part and the adjective both pass.
 *
 * WHICH BRANCH ACTUALLY EARNS ITS PLACE. The numeral-bearing alternatives
 * ("10-fold", "10x", "12 times larger") are redundant against the caller as it
 * stands: every site that consults this constant screens for a numeral FIRST
 * and returns before reaching it. They are kept so the predicate is true to its
 * own name when read or called on its own, and they are marked here rather than
 * left to imply coverage they are not currently providing. The branch that
 * closes a real hole is the SPELLED-OUT one — "hundredfold", "a hundred
 * thousand times more", "orders of magnitude" — which contains no numeral and
 * is therefore invisible to every screen that runs before it.
 *
 * Reach: 0 of 890 stored real draws, in every field.
 */
const MULTIPLIER_CLAIM = new RegExp(
  [
    // twofold … thousandfold, and 10-fold. A numeral stem is required.
    String.raw`\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)[-\s]?fold\b`,
    String.raw`\b\p{N}+[-\s]?fold\b`,
    // 10x, 100 x. Not "3x3" — the trailing boundary fails against a digit.
    String.raw`\b\p{N}+\s?x\b`,
    String.raw`\p{N}\s?[×]`,
    // "a hundred thousand times more", "12 times larger", "ten times as costly"
    String.raw`\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|\p{N}+)\s+times\s+(?:more|less|larger|smaller|greater|bigger|higher|lower|worse|better|as\s+\w+)\b`,
    // `[-\s]+`, not `\s+`. RED 1's label oracle (hole L10) put the identical
    // claim in a label as "Order-of-Magnitude Expansion" and it walked straight
    // through this rule, because the rule was written for the spaced spelling
    // only. Not a missing screen — an EXISTING screen defeated by punctuation,
    // the same shape as the U+2212 minus this file normalizes, which has bitten
    // this repo three times. Cost of the widening, measured over 3,245
    // gate-passing draws across every corpus: zero.
    String.raw`\borders?[-\s]+of[-\s]+magnitude\b`,
  ].join('|'),
  'iu',
);

/**
 * A BARE LARGE QUANTITY IN A NAME OR AN OPTION LABEL.
 *
 * RED 1's label oracle, hole L7: rows "Ten Thousand Crates" / "One Crate" on a
 * matrix whose every swing is one thousandth of a unit. There is no digit, so
 * the `\p{N}` screen sees nothing; there is no "-fold", no "times more" and no
 * "orders of magnitude", so no branch of MULTIPLIER_CLAIM sees it either. The
 * label asserts a magnitude about a matrix it cannot see, and under rung 3 the
 * rendered paragraph beside it states the real number.
 *
 * SCOPE IS NAME AND LABELS ONLY, DELIBERATELY. Both scopes measure 0 false
 * positives today, but they are not the same bet on future output: a
 * DESCRIPTION may legitimately set a scene at scale ("a depot handling
 * thousands of crates"), whereas a large round number in a strategy NAME is an
 * assertion about the payoff. The description already carries the multiplier
 * screen for the form that is actually a claim ("a hundred thousand times
 * more", RED 2's case L5). Keeping the description free is the minimum
 * constraint that closes the hole.
 *
 * NARROWER THAN RED'S OWN D4 PREDICATE, and the differences are the point.
 * Theirs is `hundreds?|thousands?|millions?|billions?|dozens?|twice|thrice|
 * \w+fold`. Three of those are scene-noun collisions of exactly the kind this
 * campaign has hit four times:
 *   `\w+fold` matches "Manifold", which this suite already pins as a control
 *             ("Manifold is not a multiple — the -fold rule requires a numeral
 *             stem"); adopting D4 as written would have broken a passing test.
 *   `twice`   matches "a twice-weekly delivery", a SCHEDULE, not a magnitude.
 *   `dozens`  matches "dozens of crates", ordinary scene-setting.
 * None of the three appears in the 3,296 draws on this box, so all of them
 * measure 0% today. They are excluded on the shape of the word rather than on
 * a rate, because the rate is what would have hidden them.
 *
 * Reach: 0 of 3,245 gate-passing draws across 49 corpora
 * (_gen/blue_w5_spelledprice.mjs). CONTAINMENT, not detection — recorded that
 * way for the same reason the numeral screen is.
 */
const BIG_SPELLED_QUANTITY = /\b(?:hundreds?|thousands?|millions?|billions?|trillions?)\b/i;

/**
 * META VOCABULARY — the prompt's own words, and the mathematical object itself,
 * appearing in user-facing fiction.
 *
 * This is a REGISTER defect, not a falsehood. "Player A chooses between Early
 * Harvest and Late Harvest" asserts nothing false; it simply is not a story. It
 * is the app's own scaffolding shown to a reader who was promised a scenario,
 * and it is the largest remaining defect class with real reach on observed
 * output — the truth classes are measured at or near zero.
 *
 * NOT INHERITED FROM THE TEACHER. Measured per surface over 3,363 gate-passing
 * draws (_gen/blue_w6_metaprice.mjs, _gen/blue_w6_metadesign.mjs) — these are
 * two different populations and pooling them hides the finding:
 *
 *   sub-form                              local     cloud
 *   "Player A" / "Player B"                6.1%      6.2%    <- the one that IS equal
 *   a BARE LETTER as a character           4.0%      1.2%
 *   "the two players" / "each player"      3.0%      0.2%
 *   "the game" as the object               0.6%      0.0%
 *   ------------------------------------------------------
 *   union of the four                     14.0%      7.0%
 *
 * TWO TRAPS, both handed over already measured, both built in from the first
 * draft rather than discovered after shipping.
 *
 * TRAP A — "THE GAME" IS A PRODUCT IN THIS CORPUS. The domain rotation contains
 * film, software and theatre settings, and of 31 META hits in an earlier
 * training corpus TWELVE were video-game scenarios ("a game studio chooses…
 * for distributing the game") — not one game-theoretic. A bare "the game" rule
 * deletes a whole domain. TWO independent guards, and the measurement shows
 * each one spares a case the other does not:
 *   - the hyphen boundary `(?![-\w])` alone spares the real cloud draw
 *     "…Solo Sales for the GAME-DAY menu", which a bare `\bthe game\b` matches
 *     because `\b` sits happily before a hyphen. Same punctuation class as the
 *     `orders?\s+of\s+magnitude` hole and the U+2212 minus.
 *   - the product-vocabulary test alone spares "a small game studio chooses
 *     whether to give the game a Featured Slot", which the hyphen guard does
 *     NOT spare.
 * So the rule fires only where a sentence names the game AND carries
 * game-theory vocabulary AND carries no game-product vocabulary.
 *
 * TRAP B — THE BARE-LETTER FORM NEEDS A NEGATIVE LOOKBEHIND, and this is the
 * single most expensive thing in this screen to get wrong. `\b[AB]\s+chooses`
 * matches "Operator A chooses… while Operator B chooses…", which is ordinary
 * English for two indistinguishable parties and is CLOUD'S GOOD SHAPE.
 * Measured here, on this corpus:
 *
 *   naive, no lookbehind : local 4.8%   CLOUD 20.0%
 *   with the lookbehind  : local 4.0%   cloud  1.2%
 *
 * 229 draws separate those two numbers and every one inspected is the good
 * shape — "Agency A chooses Prime Slot or Off-Prime Slot, while Operator B
 * chooses…". RED 1's first draft of this predicate reported 20.4% on cloud and
 * 13 of 14 hand-checked matches were that shape. A rule that rejects a fifth of
 * all cloud output would have looked like a huge win right up until someone
 * read the rejections.
 *
 * THE FIFTH SUB-FORM, "payoff", AND WHY IT LOOKED LIKE A CONFLICT. Screening it
 * appears to contradict a control RED 1'S OWN ORACLE scores: "their choices
 * determine the resulting payoffs", asserted there as the vacuous closer the
 * model writes constantly. It is not a contradiction. The oracle asserts the
 * sentence is not FALSE — true on any matrix whose payoffs vary, and that
 * assertion still stands, untouched. This screen asserts it is not IN REGISTER.
 * Both are true and they are independent: a draw can be perfectly true and
 * still be prose the product should not ship.
 *
 * The apparent conflict came from HOW the control was written — as "nothing
 * rejects this", which is a stronger claim than the fact it was recruited to
 * protect. The controls in the suite are therefore expressed by REJECTION
 * REASON: the falsehood screens must not fire on that sentence, and the META
 * screen may. Measured: "payoff" is the ONLY meta marker in 1.2% of local draws
 * and 0.0% of cloud draws, so it adds a little to the union and nothing to
 * cloud.
 *
 * `\p{N}` forms ("Player 1") are not listed because they are unreachable: the
 * numeral screens above return first, in labels and in the description alike.
 * Marked rather than left to imply coverage they do not provide.
 */
const META_PROMPT_CAST = /\bplayers?\s+(?:[AB]|one|two)\b/i;
// The mathematical object by name. Screened for REGISTER, never for falsehood —
// the falsehood rule above deliberately still does not fire on the bare noun.
const META_PAYOFF = /\bpayoffs?\b/i;
const META_GAME_CAST = /\b(?:the\s+two\s+players|both\s+players|each\s+player)\b/i;
// "the players" BARE is excluded on SHAPE, not on rate. It is the one member
// with an ordinary non-game meaning — "the players" is the acting company, and
// the domain rotation contains "puppet theatre touring". It measures 0.1% local
// and 0.0% cloud, and the only two draws it uniquely catches are already caught
// by another form. W5's D4 refusal is the precedent: a zero rate is not grounds
// for including a word whose shape collides.
/**
 * THE CAST NOUN IN A GAME-THEORETIC CONSTRUCTION — the exclusion above, kept,
 * with the leak it was letting through now closed.
 *
 * The comment above is still right that the bare noun collides, and this rule
 * does not reopen it. What it adds is the five constructions in which "player"
 * cannot mean a performer: "the row player", "the first player", "X are the
 * players", "the players' decisions", "either player". All are user-visible and
 * gate-clean today:
 *
 *   "The players are two rival truffle cooperatives sharing access to a
 *    high-value forest…"
 *   "Two textile firms booking capacity at the same dyehouse are the players."
 *   "Farmer A (the row player) chooses whether to plant Wheat or Barley."
 *
 * THE ARGUMENT FOR THE NARROW FORM RATHER THAN THE BARE NOUN IS A MEASUREMENT,
 * not a preference. Over 7,989 unique draws that pass all three shipping gates,
 * pooled from every corpus either team holds, the narrow form finds 19 and the
 * bare noun finds the SAME 19 — hand-read, all 19 genuine register leaks, zero
 * false positives either way. So refusing the collision costs nothing HERE.
 *
 * It is not free everywhere, and the two surfaces are priced differently on
 * purpose. Over the wider pool that includes gate-FAILING output the bare noun
 * finds 14 more ("Each player's choice concerns…", "the game's two-player,
 * normal-form setup"), all real; `_gen/trainset_screens.ts` therefore uses the
 * BARE noun, because a build-time screen that over-fires costs one row out of
 * ~2,300 while this gate over-firing costs a user their generation.
 */
/**
 * `(?:row|column|col)\s+player` already caught "the row player". It did NOT
 * catch the matrix's axes named any OTHER way, and the model writes those:
 *
 *   "Studio A chooses Early Release or Late Release AS ITS ROW OPTION, while
 *    Studio B chooses Early Release or Late Release AS ITS COLUMN OPTION."
 *   "The land trust MAKES THE ROW CHOICE, while the operator makes the column
 *    choice for the same stretch."
 *
 * That is the payoff matrix's own coordinate system inside a story that is
 * supposed to read as a world — the same class as "the row player", one noun
 * over. Measured over 9,656 unique scenarios from every corpus on this box:
 * 8 hits, ALL EIGHT otherwise gate-clean, one of them SHIPPED IN THE BANK, all
 * 8 hand-read and all 8 genuine.
 *
 * THE NOUN LIST IS CLOSED AND THAT IS THE WHOLE SAFETY ARGUMENT. A bare
 * `\b(row|column)\b` runs 1 genuine to 3 false on the shipped bank alone —
 * "one row of trees", "a row of historic cottages", and "Row Check" as an
 * OPTION LABEL. So the word is a leak only when a game-theoretic noun follows
 * it immediately, and the rule is run over the label slots as well as the
 * description precisely because "Row Check" is where a looser version would
 * have died. 0 label false positives on 9,656.
 */
const META_CAST_CONSTRUCTION =
  /\b(?:(?:row|column|col)\s+player|(?:row|column|col)[ -](?:option|choice|strategy|side|slot|pick)|(?:first|second)\s+player|the\s+players\s+are|are\s+the\s+players|players['’]\s+(?:decisions?|choices?|moves?|actions?)|either\s+player|any\s+player|each\s+of\s+the\s+players)\b/i;
/**
 * The verb list is WIDER than it was, and the lookbehind is what makes that
 * safe. Over the same 7,989 gate-passing draws the shipped list finds 0 and the
 * widened one finds 3, all hand-read, all genuine, all local-model: "A manages
 * a protected site and chooses between Patrol and Stay back", "A manages a gate
 * and chooses whether to Open Gate or Close Gate", "A manages North Ridge
 * Vineyard, while B manages South Ridge Vineyard".
 *
 * THE LOOKBEHIND IS LOAD-BEARING UNDER THE WIDENING, measured rather than
 * assumed: dropping it takes those 3 to 743, and the 740 extra are the shape
 * this file has always deliberately allowed — "Grower A chooses Early heat",
 * "Foundry A chooses between Rush Casting", "Team A chooses between an Early
 * Sweep". A capitalised noun in front of the letter makes it a designation.
 */
/**
 * THE CONJOINED SUBJECT, which the rule above cannot reach BECAUSE of the
 * lookbehind that makes it safe.
 *
 * "A and B are two small charcoal makers serving the same weekend market."
 * "A and B are the two ferry operators serving a major island link."
 * "A and B are caretakers of neighboring dune lots."
 *
 * That is the same defect as "A is a fisherman choosing between Open Fish and
 * Keep Fish" — the recorded worst-case draw this whole META family exists for —
 * with the two subjects conjoined. It walks past `META_BARE_LETTER` twice over:
 * the first letter is followed by "and" rather than a verb, and the second is
 * preceded by "d " so the designation lookbehind (written for "Operator A")
 * treats "and B" as if a noun stood in front of it.
 *
 * MEASURED over 9,656 unique scenarios (bank raw + 83 corpus files + the 2,505
 * shipped bank rows, de-duplicated on description content;
 * `_gen/blue_gate_corpus.mjs`): 18 hits, 13 of them otherwise gate-clean, and 6
 * of those SHIPPED IN THE BANK. All 13 hand-read, all 13 the same
 * "A and B are <role noun>" shape, ZERO false positives.
 *
 * WHAT IS DELIBERATELY NOT GATED, and this is the larger number of the two.
 * The APPOSITIVE form — "Two local courier companies, A and B, are bidding to
 * serve a neighborhood delivery route" — is 158 hits, 101 gate-clean, 35 of
 * them in the shipped bank, and it is NOT taken. The letters there are a
 * DESIGNATION supplied by the noun phrase they follow, which is exactly the
 * shape `personaLeak`'s own comment already rules acceptable: "'Operator A
 * chooses… while Operator B chooses…' is ordinary English for two otherwise
 * indistinguishable parties, exactly like Team A and Team B, and it does not
 * break the fiction." Moving the noun from in front of the letter to behind it
 * does not change what the letter is doing. Gating it would drop 35 rows from
 * the bank for a shape this project has already decided is fine, and would
 * contradict the lookbehind three lines above rather than complete it.
 *
 * The distinction is therefore: the letter is a NAME when a noun supplies its
 * reference (either side of it), and the prompt's VARIABLE when it stands as a
 * bare subject. Only the second is gated, in both its single and conjoined
 * forms.
 */
const META_CONJOINED_LETTERS =
  /(?<![\p{L}\p{N}][ \t]|[\p{L}\p{N}])\b(?:A\s+and\s+B|B\s+and\s+A)\b\s+(?:chooses?|choosing|picks?|decides?|selects?|plays?|prefers?|is|are|will|must|can|has|have|books?|takes?|runs?|schedules?|sets?|opts?|holds?|weighs?|operates?|faces?|uses?|goes?|plans?|manages?|serves?|considers?|share|shares|depend|depends|rely|relies|each)\b/u;
const META_BARE_LETTER =
  /(?<![\p{L}\p{N}][ \t]|[\p{L}\p{N}])\b[AB]\b\s+(?:chooses?|choosing|picks?|decides?|selects?|plays?|prefers?|is|are|will|must|can|has|have|books?|takes?|runs?|schedules?|sets?|opts?|holds?|weighs?|operates?|faces?|uses?|goes?|plans?|manages?|serves?|considers?)\b/u;
/**
 * THE BARE LETTER AS SUBJECT WITH ITS ROLE DEMOTED TO AN APPOSITIVE. Whatever
 * verb list `META_BARE_LETTER` carries, this walks past it, because the letter
 * is followed by a COMMA and the verb never sits where that rule looks:
 *
 *   "A volunteer ecologist chooses whether to conduct the bat survey during an
 *    early or late evening window. B, THE PARK COORDINATOR, chooses whether to
 *    assign a quiet route or a busy route for that night's survey."
 *
 * 21 of 8,194 unique gate-passing draws (0.256%), hand-read, 21/21 genuine,
 * zero false positives. Found by RED-CLOUD; re-measured here rather than taken
 * on report. The sources are cloud throughout, the production model included.
 *
 * WHY THIS IS THE BAD CLASS AND "Operator A chooses" IS NOT. In all 21 the
 * asymmetry is total: the first party gets a real character ("A satellite
 * operator", "A hospital charge nurse", "A local beekeeper") and the second IS
 * the letter, with its role pushed into an aside. That is a party with no
 * character at all, not the convention where a noun is primary and the letter
 * only disambiguates. The lookbehind is what keeps the two apart, and it is
 * measured: it excludes exactly ONE row on the same pool, "For Farmer A, the
 * choices are to harvest now or wait another season", which is the good shape
 * and is pinned as the control.
 *
 * TWO INDEPENDENT RE-MEASUREMENTS, and the broader form is the one shipped.
 * ORACLE proposed a narrower shape that also requires the appositive to CLOSE
 * with a comma and be followed by a verb, and measured it at 23/12,819. That
 * form misses "B, a partner consortium sharing the telescope allocation, is
 * choosing…", whose appositive runs past its 40-character window; the form here
 * catches it, and all 21 of its matches were hand-read as genuine. Both teams
 * observed the same regularity independently and it is the reason to believe
 * the class: every single match is the letter B, never A. The first party is
 * fully charactered and the second is demoted, which is precisely what the
 * symmetric "Agency A / Operator B" convention cannot look like, since that
 * convention necessarily uses both letters.
 *
 * HONEST NOTE ON THE LOOKBEHIND HERE. On ORACLE's pool the guard changes
 * nothing at all — with and without it the rule returns the same rows — so
 * unlike `META_BARE_LETTER`, where dropping it admits 740 good draws, here the
 * guard is a SHAPE argument plus one real row on this pool, not a broadly
 * measured one. It is kept on the D4 precedent this file already argues: a zero
 * rate is not grounds for dropping a guard whose shape collides.
 *
 * DELIBERATELY NOT GATED: the PAIR form, "Two courier firms, A and B, are
 * bidding…", 82 draws on the same pool. It is the same appositive naming
 * introduced symmetrically, both parties equally charactered, and if "Firm A
 * chooses X while Firm B chooses Y" is good output then so is this. RED-CLOUD
 * declined to propose a rule for it and flagged its own uncertainty; the number
 * is recorded so the refusal is on file with evidence rather than as an omission.
 */
const META_LETTER_IN_APPOSITION = /(?<![\p{L}\p{N}][ \t]|[\p{L}\p{N}])\b[AB],\s+(?:the|a|an)\s+\w/u;
const GAME_THEORY_VOCAB = /\b(?:payoffs?|equilibri\w+|strateg\w+|players?|matrix|matrices|dominant|zero[\s-]sum|simultaneous\w*|normal[\s-]form|best\s+response|moves?)\b/i;
const GAME_PRODUCT_VOCAB = /\b(?:video\s?games?|game\s+studio|game\s+developer|gaming|console|arcade|board\s+games?|playtest\w*|publisher|storefront|featured\s+slot|download\w*|app\s+store|steam)\b/i;

/** TRAP A, per sentence: the game as the OBJECT, never the game as a product. */
function namesTheGameItself(text: string): boolean {
  for (const s of text.split(/(?<=[.;•])\s+/)) {
    if (!/\bthe\s+game\b(?![-\w])/i.test(s)) continue;
    if (GAME_PRODUCT_VOCAB.test(s)) continue;
    if (GAME_THEORY_VOCAB.test(s)) return true;
  }
  return false;
}

/**
 * TWO DISTINCT CHOOSERS — the cast analysis behind three of the structural
 * rules in scenarioIsClaimFree.
 *
 * Every game this app models has exactly two players, each holding exactly one
 * pair of options. A description that hands both pairs to one actor, or hands
 * the second pair to nobody, shows the reader a game the product cannot model —
 * and it is the most user-visible defect class left, because the whole subject
 * of the app is two players choosing simultaneously.
 *
 * These are FUNCTIONS rather than entries in the CLAIMY regex table because
 * every one of them is conditioned on the description's OWN CAST, not on a
 * word. That distinction is the entire design: the first draft of each rule was
 * a vocabulary match, and each produced a false positive on real output that
 * only the cast could rule out.
 */
const CAST_AUX = /^(?:is|are|was|were|will|must|can|could|would|should|may|might|has|have|had|been|be|also|then)$/i;
const CAST_STOP = new Set(['the', 'a', 'an', 'its', 'their', 'his', 'her', 'this', 'that', 'these', 'those',
  'same', 'each', 'both', 'either', 'neither', 'must', 'will', 'also', 'then', 'and', 'or',
  'independently', 'simultaneously']);
// Clause boundaries: sentence ends, and the connectives that introduce a second
// actor's clause. "X chooses A, WHILE Y chooses B" is two choosers in one
// sentence, and a splitter that missed that would see one.
const castClauses = (d: string) => d.split(/(?<=[.;!?])\s+|\s*,?\s+(?=while\b|whereas\b)/i).filter((c) => c.trim());
// Actor-introducing verbs, deliberately broader than the choosing verbs. An
// actor is often introduced with "is planning" or "operates" and only chooses
// in a later clause; counting only choosing verbs made "A regional airline is
// PLANNING a series of flights… It chooses… while the glacier manager
// chooses…" look like a one-actor description. It has two.
const CAST_VERB = String.raw`(?:chooses|choose|choosing|picks|pick|picking|decides|decide|deciding|selects|select|selecting|opts|opt|books|book|plans|plan|planning|operates|operate|operating|runs|run|running|schedules|schedule|scheduling|weighs|weigh|weighing|considers|consider|considering|manages|manage|managing|faces|face|facing|serves|serve|serving|sets|set|setting|holds|hold|holding|must|is|are)`;

function describedCast(desc: string): { nouns: Set<string>; pronouns: string[] } {
  const nouns = new Set<string>();
  const pronouns: string[] = [];
  for (const clause of castClauses(desc)) {
    const m = new RegExp(String.raw`^(.*?)\b(?:will\s+|must\s+|then\s+|also\s+|independently\s+|simultaneously\s+)*${CAST_VERB}\b`, 'i').exec(clause);
    if (!m) continue;
    const subj = m[1].trim().replace(/\s+(?:will|must|also|then|independently|simultaneously)\s*$/i, '');
    if (!subj) continue;
    const words = subj.split(/\s+/).filter(Boolean);
    const last = (words[words.length - 1] ?? '').replace(/[^A-Za-z'’-]/g, '');
    if (/^(?:it|he|she|they)$/i.test(last) && words.length <= 2) { pronouns.push(last.toLowerCase()); continue; }
    if (!last || CAST_AUX.test(last) || CAST_STOP.has(last.toLowerCase())) continue;
    nouns.add(last.toLowerCase().replace(/s$/, ''));
  }
  return { nouns, pronouns };
}

/**
 * One actor taking a SECOND decision: "The airport will ALSO choose between…"
 * when the airport already chose. Found in the wild (rt1#71, and rt2 stakes
 * pilot's "Each manager also chooses between Deep Irrigation and Surface
 * Irrigation" — each manager holding both pairs).
 *
 * The subject test is the whole rule. "A smaller independent distributor is
 * ALSO choosing between an open slot and a crowded slot" is CORRECT output:
 * there "also" means "likewise", and the subject is the second actor, newly
 * introduced. Same word, opposite meaning. The first draft captured the
 * auxiliary "is" as the subject and flagged it.
 */
function oneActorTakesASecondDecision(desc: string): boolean {
  const re = /\b([A-Za-z][\w'’-]*)\s+(?:is|are|will|must|can|would|should|may)?\s*also\s+(?:choose|chooses|choosing|decide|decides|deciding|pick|picks|picking|select|selects|selecting)\b/gi;
  for (const m of desc.matchAll(re)) {
    const w = m[1];
    if (CAST_AUX.test(w) || CAST_STOP.has(w.toLowerCase())) continue;
    const head = w.toLowerCase();
    // Singular/plural tolerated ("managers" earlier, "manager also chooses"
    // later). Only stemmed when the word is long enough that the trailing s is
    // plausibly a plural — stripping it from "is" produced "i", which matched
    // everything, and that was the first draft's false positive.
    const sing = head.length > 3 ? head.replace(/s$/, '') : head;
    if (new RegExp(String.raw`\b${sing}s?\b`, 'i').test(desc.slice(0, m.index))) return true;
  }
  return false;
}

/**
 * The second option pair handed to a SINGULAR pronoun when no second player was
 * ever named: "A dairy co-op is deciding between Premium Pricing and Cost-Plus
 * Pricing… IT chooses either Local Sales or Online Sales." Two draws in the
 * wild. "They" is excluded on purpose — a plural pronoun refers to both players
 * and is the correct way to say they choose simultaneously.
 */
function secondPairHandedToAPronoun(desc: string): boolean {
  const { nouns, pronouns } = describedCast(desc);
  return pronouns.some((p) => /^(?:it|he|she)$/.test(p)) && nouns.size < 2;
}

/**
 * The second option pair handed back to the ONE NAMED ACTOR by repeating its
 * noun. Same defect as `secondPairHandedToAPronoun`, and it walks straight
 * through that rule because "the same director" is a noun, not a pronoun:
 *
 *   "A university library director chooses between Full Expansion and Steady
 *    Release for a new book series. THE SAME DIRECTOR chooses between Open
 *    Review and Group Review for evaluating the same publishing deal."
 *
 * 3 gate-passing draws in the pooled corpora, hand-read, all defects; the other
 * two are "The same grocer chooses…" and "The same operator chooses…".
 *
 * THE CLAUSE ANCHOR IS LOAD-BEARING, measured both ways. Without the
 * `(?:^|[.;!?]\s+)` prefix the rule finds 5, and the 2 extra are the shape where
 * "the same" modifies a SCENE noun and the subject is a genuine second party:
 * "A second team surveying THE SAME HABITAT chooses between Early Survey and
 * Late Survey", "A coffee importer arranging THE SAME SUPPLY chooses between
 * Reserve Contract and Spot Contract". Both are correct output and both are
 * pinned as negative fixtures.
 */
const SAME_ACTOR_SECOND_PAIR =
  /(?:^|[.;!?]\s+)the\s+same\s+[a-z][\w'’-]{2,}\s+(?:chooses|picks|decides|selects|takes|books|opts)\b/i;
function theSameActorTakesTheSecondPair(desc: string): boolean {
  return SAME_ACTOR_SECOND_PAIR.test(desc);
}

/**
 * THE SAME SINGLE PAIR HANDED TO BOTH PLAYERS COLLECTIVELY, with the other pair
 * never appearing in the story at all.
 *
 *   "Two neighbouring beekeepers are choosing winter apiary sited near their
 *    homes. THE BEEKEEPERS must choose either Roof Shed or Garden Shed."
 *        labels: Roof Shed / Garden Shed / Drainage Line / Open Corridor
 *
 *   "Two neighbouring salt-marsh graziers are arranging their seasonal grazing
 *    rights… EACH chooses between Limited Rotation and Open Rotation."
 *        labels: Limited Rotation / Open Rotation / Early Access / Late Access
 *
 * Same family as `secondPairHandedToAPronoun` and found the same way: that rule
 * catches the second pair going to a SINGULAR pronoun ("it chooses either…"),
 * and the retrained local model produces the identical defect with a COLLECTIVE
 * subject instead, which walked straight through it. The reader is shown a game
 * with one player's options in it, and the app's whole subject is two players
 * choosing at once.
 *
 * THREE CONDITIONS, AND EVERY ONE OF THEM IS LOAD-BEARING — measured, not
 * assumed, over 3,208 draws that currently reach the user:
 *
 *  (a) ONE PAIR ONLY. Both of one player's labels appear in the description and
 *      NEITHER of the other's does. Alone this fires on 160 draws, and a
 *      hand-read says most are ordinary PARAPHRASE — "deciding whether to plant
 *      cranberries early or late" for Early Planting / Late Planting is good
 *      prose, not a defect. Never gate on this alone.
 *  (b) A COLLECTIVE SUBJECT does the choosing. Alone this fires on 114 draws,
 *      because "both choose at the same time" is the CORRECT way to say the
 *      moves are simultaneous. `they` is included here where the pronoun rule
 *      above deliberately excludes it, and (a) is what makes that safe.
 *  (c) NO SECOND, SPECIFIC CHOOSER ANYWHERE IN THE DESCRIPTION. This is the
 *      guard against the shape (a) and (b) cannot separate on their own: "Two
 *      yards EACH choose between Early Slot and Late Slot, while THE BOARD
 *      decides whether to open or hold the window" is correct output whose
 *      second pair is merely paraphrased. No draw in any corpus has that shape
 *      yet, so the guard is justified on SHAPE rather than on a rate — the D4
 *      precedent, and the reason the campaign's over-firing predicates all
 *      over-fired.
 *
 *      Its FIRST draft reused `describedCast` and counted named nouns, and the
 *      negative fixture above caught it firing anyway: `describedCast` treats
 *      "each" as a stop word, so "Two yards each choose…" contributed no noun
 *      at all and the sentence with the second, perfectly specific chooser left
 *      the count at one. The guard has to classify the SUBJECT OF EVERY
 *      CHOOSING CLAUSE, not count nouns.
 *
 * WHAT THE RULE REALLY SEPARATES: A SYMMETRIC STORY FROM ASYMMETRIC LABELS.
 * "Each cooperative chooses either Raise Quota or Hold Quota" is not a defect
 * on its own — it is the model's normal, correct way to describe a SYMMETRIC
 * game, and every draw of that shape in every corpus here (ferry timetable
 * slots, courier bids, dairy prices, fishing quotas, textile dye shifts) turns
 * out to carry the SAME pair on both sides. Condition (a) spares all of them
 * for free, because a symmetric game's column labels do appear in the story.
 * The rule fires only where the STORY is symmetric and the LABEL SLOTS are not,
 * which is a disagreement inside one response and never a stylistic choice.
 *
 * This also settles a boundary the repo already decided: exact cross-player
 * label collision is deliberately NOT gated in production, because symmetric
 * games legitimately name both sides the same way. Nothing here changes that —
 * a genuinely symmetric scenario passes.
 *
 * Reach: 6 of 3,297 draws that reach the user (0.18%), every one hand-read,
 * every one a genuine defect, all six from the retrained local model. Zero on
 * cloud, zero on the previous local model, so this is a NEW shape rather than a
 * standing one — which is exactly why the acceptance sweep re-runs every rule
 * against every model instead of trusting the corpus a rule was written on.
 */
const CHOOSE_VERB = String.raw`(?:choose|chooses|choosing|pick|picks|picking|decide|decides|deciding|select|selects|selecting|opt|opts|use|uses)`;
/**
 * The subject of every clause that does the choosing, split into the ones that
 * speak for BOTH players at once and the ones that name a particular party.
 * The rule fires only when there is at least one of the former and none of the
 * latter — one specific chooser anywhere means the story does have two sides.
 */
function choosingSubjects(desc: string): { collective: number; specific: number } {
  let collective = 0, specific = 0;
  // A plural the description has already introduced as BOTH parties — "TWO
  // NEIGHBOURING BEEKEEPERS are choosing… THE BEEKEEPERS must choose…".
  const introduced = new Set<string>();
  for (const m of desc.matchAll(/\b(?:two|both)\s+(?:\w+[\s-]+){0,3}?([a-z][\w'’-]{3,}s)\b/gi)) introduced.add(m[1].toLowerCase());
  for (const clause of castClauses(desc)) {
    const m = new RegExp(String.raw`^(.*?)\b(?:will\s+|must\s+|then\s+|also\s+|independently\s+|simultaneously\s+)*${CHOOSE_VERB}\b`, 'i').exec(clause);
    if (!m) continue;
    const subj = m[1].replace(/^\s*(?:and|but|while|whereas|with|so|then)\b/i, '').trim().toLowerCase();
    if (!subj) continue;
    const last = (subj.split(/\s+/).pop() ?? '').replace(/[^a-z'’-]/g, '');
    const isCollective =
      /^(?:each|both|they|either\s+party)\b/.test(subj)
      || /\b(?:each|both)\b/.test(subj) && !/\bthe\s+(?:first|second|other)\b/.test(subj)
      || /^(?:the\s+)?(?:two|both)\b/.test(subj)
      || introduced.has(last);
    if (isCollective) collective++; else specific++;
  }
  return { collective, specific };
}
/**
 * "chooses first" / "moves second" — a MOVE ORDER the game does not have, or an
 * OPTION LABEL that happens to be called "First Slot".
 *
 * THE PREDICATE WAS 8/8 FALSE POSITIVE AND EVERY MATCH WAS A LABEL. Measured
 * over 9,551 unique scenarios (bank raw + 82 corpus files + the shipped bank,
 * de-duplicated on description content; `_gen/blue_gate_corpus.mjs`), the
 * alternation `\b(?:goes?|moves?|chooses?|…)\s+(?:first|second)\b` fired 8
 * times, every one of them the ONLY claim rule rejecting the row, and every one
 * of them the word "First"/"Second" inside one of that scenario's own option
 * names:
 *
 *   "the relay-station scheduler chooses First Slot or Second Slot"
 *   "Aurora chooses First Window or Second Window … and Kepler INDEPENDENTLY
 *    chooses First Window or Second Window"
 *   "The gardener chooses First Slot or Second Slot, while the boat keeper
 *    chooses Open Early or Open Late."
 *
 * The second one is the tell: the same sentence says "independently". These are
 * ordinary scenarios whose options are named after slots, and the rule was
 * deleting them for it. On the report path there is no reroll (measured by
 * RED-PIPELINE against a mock provider: one draw, `invented` stays null,
 * `suggestedScenario: undefined`), so each of those was a report that shipped
 * with no story and told nobody.
 *
 * THE GUARD WAS AVAILABLE IN THE OBJECT ALL ALONG, which is why this moved out
 * of the description-only CLAIMY table: the scenario carries its own label
 * slots. A match is skipped when the ordinal HEADS one of this scenario's
 * labels and the text continues into that label.
 *
 * KEYING ON THE LABEL RATHER THAN ON ITS MERE PRESENCE IS THE WHOLE POINT. A
 * scenario with "First Slot" among its options can still assert a move order —
 * "the gardener chooses first, then the boat keeper" — and a blanket "this
 * scenario has an ordinal label, stand down" guard would go blind to exactly
 * that. Here "first, then the boat keeper" does not continue into "first slot",
 * so it still fires. Both directions are fixtures.
 */
function assertsOrdinalMoveOrder(sc: SuggestedScenario, desc: string): boolean {
  const labels = [sc.row1, sc.row2, sc.col1, sc.col2]
    .map((l) => (typeof l === 'string' ? l.trim().toLowerCase().replace(/\s+/g, ' ') : ''))
    .filter((l) => /^(?:first|second)\b/.test(l));
  const re = /\b(?:goes?|moves?|chooses?|choosing|picks?|acts?|plays?)\s+(first|second)\b([^.;]{0,30})/gi;
  for (const m of desc.matchAll(re)) {
    const tail = `${m[1]}${m[2]}`.toLowerCase().replace(/\s+/g, ' ');
    if (labels.some((l) => tail.startsWith(l))) continue;
    return true;
  }
  return false;
}

/**
 * "Each X chooses <A's pair>, while THE OTHER chooses <B's pair>" — a sentence
 * that cannot be true of a two-player game.
 *
 * With exactly two parties a distributive "each" already covers both of them.
 * If EACH of the two picks from the first pair, no third party is left to own
 * the second — and the matrix printed beside the story gives that second pair to
 * player B. The reader can check it against the axis labels.
 *
 *   "Each chooses whether to submit a Fine Retouch or Full Retouch bid for the
 *    work, WHILE THE OTHER chooses between a Quick Quote and Detailed Quote."
 *   "Each bank chooses whether to release surplus seed or hold reserves, WHILE
 *    THE OTHER chooses whether to share its samples or withhold them."
 *
 * The `while also choosing` variant states the same defect more plainly still —
 * it gives BOTH pairs to every player, i.e. four strategies each:
 *
 *   "Each grower chooses between Selective Cutting and Full Cutting, WHILE ALSO
 *    CHOOSING between Early Cutting and Late Cutting."
 *
 * THE LABEL-SET GUARD IS WHAT MAKES IT SAFE. When both players carry the SAME
 * two option names — 19.5% of the shipped bank, and the Prisoner's Dilemma does
 * it — "each chooses between X and Y, while the other chooses between X and Y"
 * is correct English for a symmetric game and asserts nothing wrong. So the rule
 * fires only when the two pairs DIFFER as sets, which is exactly the case where
 * the sentence hands one player the other's options.
 *
 * MEASURED over 9,656 unique scenarios from every corpus held: 17 hits, 7 of
 * them in the shipped bank, all 17 hand-read, ZERO false positives. Inside the
 * shipped bank the candidate set (any `Each` + a choosing verb + differing label
 * sets) is 14 rows and this shape selects 7, all defective — so the narrowing
 * from candidate to rule is doing real work rather than counting.
 *
 * NOT GATED, and named so it is not rediscovered as new: the variant that
 * attributes the second pair to nobody at all — "Each chief chooses between a
 * broad crew and a selective rotation, while THE SWEEP TIMING OPTIONS determine
 * when patrol teams work". One instance, a different predicate, and any rule for
 * it would have to decide whether an inanimate subject is a party — the
 * open-noun-slot shape that has over-fired nineteen times in this campaign.
 */
function eachHoldsBothPairs(sc: SuggestedScenario, desc: string): boolean {
  const norm = (x?: string) => (typeof x === 'string' ? x.trim().toLowerCase() : '');
  const a = new Set([norm(sc.row1), norm(sc.row2)].filter(Boolean));
  const b = new Set([norm(sc.col1), norm(sc.col2)].filter(Boolean));
  if (a.size !== 2 || b.size !== 2) return false;
  // Symmetric naming is legitimate; only DIFFERING pairs can be misassigned.
  if ([...a].every((x) => b.has(x))) return false;
  return /\bEach\b[^.]{0,160}?\bchoos\w+[^.]{0,160}?\bwhile\s+(?:the\s+other|also\s+choos)/i.test(desc);
}

function onlyPairHeldCollectively(sc: SuggestedScenario): boolean {
  const raw = sc.description ?? '';
  const desc = raw.toLowerCase();
  if (!desc) return false;
  const has = (l?: string) => !!l && desc.includes(l.trim().toLowerCase());
  const rowPair = [sc.row1, sc.row2].filter((l): l is string => typeof l === 'string' && !!l.trim());
  const colPair = [sc.col1, sc.col2].filter((l): l is string => typeof l === 'string' && !!l.trim());
  if (rowPair.length < 2 || colPair.length < 2) return false;
  const rowsIn = rowPair.filter(has).length, colsIn = colPair.filter(has).length;
  if (!((rowsIn === 2 && colsIn === 0) || (colsIn === 2 && rowsIn === 0))) return false;
  const { collective, specific } = choosingSubjects(raw);
  return collective > 0 && specific === 0;
}

/**
 * A claim that one player's move IS the other's: "…while the coordinator
 * chooses THE SAME TIMING." The players move independently, so their moves
 * cannot be asserted equal.
 *
 * The discriminator is that the shared noun is NOT already in the scene. "The
 * co-op chooses one, while the market buyer chooses THE SAME PRODUCT" shares a
 * thing that was named earlier — scene-setting, not a claim about the move.
 * "The same timing" names nothing earlier, so "the same" can only be anaphoric
 * to the other player's choice. Decision-nouns are excluded outright, because
 * "makes the same scheduling CHOICE" is the ordinary "faces the same kind of
 * decision" reading, and "makes" is excluded for the same reason.
 */
function assertsTheSameMove(desc: string): boolean {
  const re = /\b(?:chooses?|choosing|picks?|picking|selects?|selecting)\s+(?:exactly\s+)?the\s+same\s+((?:[a-z'’-]+\s+){0,2}?)([a-z'’-]+)\b/gi;
  for (const m of desc.matchAll(re)) {
    const noun = m[2].toLowerCase();
    if (/^(?:choices?|options?|decisions?|kinds?|types?|calls?|sorts?|ones?|way|ways)$/.test(noun)) continue;
    const before = desc.slice(0, m.index);
    const stem = noun.length > 4 ? noun.replace(/(?:ing|s)$/, '') : noun;
    if (new RegExp(String.raw`\b${stem}`, 'i').test(before)) continue;
    const mods = (m[1] || '').trim().split(/\s+/).filter(Boolean);
    if (mods.some((w) => new RegExp(String.raw`\b${w.slice(0, Math.max(4, w.length - 3))}`, 'i').test(before))) continue;
    return true;
  }
  return false;
}

/**
 * CLAIM-FREE screen for the rung-3 configuration.
 *
 * When the solver renders the mathematics, the model's only job is to invent a
 * world — and round T1 measured that a model asked ONLY for a scenario puts MORE
 * assertions into it (11.4% false, higher than the free-prose build's 0-of-43).
 * Every one of those four defects passed validateScenario and the direction
 * checks, because they are not payoff claims: they are claims about who responds
 * to whom, who the players are, and what the options mean.
 *
 * Checking such claims is the hard problem this whole campaign has been chasing.
 * Requiring their ABSENCE is easy, and it is exactly the form the local model
 * already produces naturally (storyClaims null on every story, zero story
 * defects across four rounds). So: a description may set a scene and name the
 * options, and may not assert anything decidable about the game.
 *
 * WHY THE NAME AND THE OPTION LABELS ARE SCREENED HERE AND NOT IN
 * validateScenario. The no-numbers rule is a RUNG-3 rule: it is true only
 * because the solver states every number, which is only so when the template
 * renders the mathematics. validateScenario runs at every rung, and at rung 0
 * the model writes the numbers itself — "Gate 12 / Gate 7" is an ordinary pair
 * of option names there, and a numeral screen living in validateScenario would
 * reject it. This function is called on the rung-3 paths and nowhere else, so
 * it is the only place the justification actually holds. The matrix-checked
 * parenthetical-annotation rule stays in validateScenario, where it belongs:
 * that one is decidable at any rung because the matrix settles it.
 */
/**
 * THE TEXT A CLAIM RULE READS. Never the text anyone is served — nothing here
 * rewrites model output, the folded string exists only so a comparison happens
 * on the characters a READER sees rather than the code points a model happened
 * to emit.
 *
 * The numeral rule in this function was already hardened for exactly this
 * ("`\p{N}` rather than `\d` ... a fullwidth numeral walks straight through");
 * the WORD rules below it were not, so "Hold Quota is \uFF42etter against Open
 * Season" — one fullwidth Latin b, which renders as an ordinary wide "better" —
 * passed `scenarioIsClaimFree` while the identical ASCII sentence was refused
 * (STRUCT-CLOUD-19 red pass 3, `_gen/cloud19_unicode.ts`). NFKC folds the
 * fullwidth, halfwidth, circled and ligature forms onto the letters the list is
 * written in, so a rule cannot be evaded by spelling a word in a second Unicode
 * alphabet. A second comparison-only phase canonically decomposes the NFKC
 * result and removes combining marks. That makes `b\u0301etter` and `bétter`
 * readable to the rule as `better` without changing a byte of the authored
 * text that can be served.
 *
 * A HOLE, NOT A DEFECT, and recorded as one: 0 of 2,442 shipped bank rows and 0
 * of 156 live draws contain a single NFKC-unstable field, so this changes no
 * verdict on any real output measured so far. It is here because the neighbouring
 * subsystem already folds (`colorTermKey` NFKC-folds every colour term, after
 * four rounds of fold-family findings) and a word list that does not is the same
 * hole waiting for a different model. The zero-width and bidi family needs no
 * folding here: `validateScenario`'s script check refuses U+00AD, U+200B-200D and
 * U+2060 outright, one screen earlier (measured in the same probe).
 */
const foldForClaims = (s: string): string => normalizeProseMinus(
  s.normalize('NFKC').normalize('NFD').replace(/\p{Mark}/gu, ''),
);

export function scenarioIsClaimFree(sc: SuggestedScenario): { ok: boolean; reason?: string } {
  // A NUMBER, OR AN EXPLICIT MULTIPLE, IN THE NAME OR AN OPTION LABEL.
  //
  // validateScenario treats a number in a label as a claim that has to match
  // the matrix — but only INSIDE PARENTHESES. Drop the brackets and the
  // identical assertion is examined by nothing. The C11 draw that rule cites as
  // its motivation, rows "Signal (−1/−1)" / "Signal (+1/+1)", is one keystroke
  // from being invisible to it: written "Signal −1/−1" / "Signal +1/+1" the two
  // labels are distinct, no parenthetical exists, and the whole gate passes.
  // RED 2 walked the same channel from the other end — "Commit 1000 Units /
  // Commit 1 Unit" on a game whose every swing is one thousandth of a unit, and
  // "The 100000x Decision" in the NAME, a field no screen read at all.
  //
  // NO EXEMPTION for a parenthetical the matrix verifies. One was written and
  // then removed as dead code: across 890 stored draws, 4,450 authored fields,
  // not one name or option label contains a numeral OR a parenthetical of any
  // kind. Under rung 3 a correct payoff annotation in a label is redundant
  // anyway, because the rendered paragraph beside it states the same number.
  //
  // WHAT IS DELIBERATELY NOT GATED, and why this is not a word list.
  // Magnitude-BEARING label pairs — "Full Support / Lean Support", "Premium
  // Price / Discount Price", "Reduce Catch / Maintain Catch" — occur in 32.16%
  // of gate-passing real draws (284 of 883; _gen/blue_w3_reach.mjs), and the
  // rate does not track the payoff spread. Gating "these labels sound dramatic"
  // would reject a third of all good output to catch something no instrument
  // can decide. Even the far narrower total-vs-nothing pair fires on real
  // output ("Full Monitoring / No Monitoring", a perfectly good pair of
  // options) and is excluded for that reason alone. Two of RED 2's six
  // adversarial cases — "Full Evacuation / No Evacuation" and "Full Shutdown /
  // No Shutdown" — are in that undecidable class and REMAIN OPEN on purpose.
  //
  // REACH, honestly stated: 0 of 890 stored draws, and 0 across RED 1's 30
  // deliberately magnitude-provoking matrix families (±100, "huge stakes",
  // "epsilon", "asym magnitude", "huge vs tiny mix"). So this is CONTAINMENT,
  // not detection — it costs the current two models nothing and catches them
  // nothing. It earns its place because the channel is demonstrably walkable
  // (6 of 6 hand-built claims reached the user through the shipping gate) and
  // the distribution is not fixed: the local model is being retrained, and
  // REPORT_MODEL is an env var that has already changed under this product
  // twice without anyone noticing.
  for (const key of ['name', 'row1', 'row2', 'col1', 'col2'] as const) {
    const raw = typeof sc[key] === 'string' ? (sc[key] as string).trim() : '';
    if (!raw) continue;
    const where = key === 'name' ? 'the scenario name' : `the option label "${raw}"`;
    // FOLDED FOR THE RULES, RAW FOR THE MESSAGE. The reason string quotes what
    // the author wrote; the rules read `foldForClaims(...)`. See its own comment
    // for why a word rule that reads unfolded text is a hole.
    const folded = foldForClaims(raw);
    // `\p{N}` rather than `\d`: `\d` is ASCII-only in JavaScript, so a fullwidth
    // or Arabic-Indic numeral walks straight through a rule that exists to stop
    // numerals. Same class of hole as the U+2212 minus this file normalizes,
    // which has bitten the repo three times.
    if (/\p{N}/u.test(folded)) return { ok: false, reason: `${where} cites a number` };
    if (MULTIPLIER_CLAIM.test(folded)) return { ok: false, reason: `${where} asserts a multiple` };
    // The numeral written as a WORD. See BIG_SPELLED_QUANTITY above: name and
    // labels only, and narrower than the predicate RED 1 scored, because three
    // of theirs collide with ordinary scene vocabulary.
    if (BIG_SPELLED_QUANTITY.test(folded)) return { ok: false, reason: `${where} cites a large quantity` };
  }
  const desc = foldForClaims((sc.description ?? '').trim());
  if (!desc) return { ok: true };
  // `\p{N}`, for the reason given on the label screen above: `\d` is ASCII-only
  // in JavaScript. This rule shipped as `/\d/` and a fullwidth numeral walked
  // straight through the rule that exists to stop numerals.
  if (/\p{N}/u.test(desc)) return { ok: false, reason: 'the description cites a number' };
  // The spelled-out multiple contains no numeral, so the rule above cannot see
  // it, and none of the comparative rules below reach it either: "worth a
  // hundred thousand times more than the other party's" uses no payoff word and
  // no comparative from their vocabulary. Measured reaching the user through
  // the full shipping gate (RED 2, case L5).
  if (MULTIPLIER_CLAIM.test(desc)) return { ok: false, reason: 'the description asserts a multiple' };
  const CLAIMY: [RegExp, string][] = [
    // "payoffs" as a bare NOUN asserts nothing FALSE — "the matrix records
    // their strategic payoffs" is true of any matrix — so this rule, which is a
    // FALSEHOOD rule, deliberately does not fire on it. Rule 1b below drops it
    // once it is ATTACHED to a comparison, which is where the assertion is.
    //
    // THE BARE NOUN IS NOW DROPPED ANYWAY, by the META screen further down, on
    // a different ground: it is the mathematical object appearing in
    // user-facing fiction. True and out of register are independent, and a draw
    // can be both. Kept as two separate rules rather than merged, because the
    // question each answers is worth being able to ask on its own.
    //
    // A SUPERSEDED NUMBER, RETIRED HERE. This comment used to justify allowing
    // the bare noun with "dropping on the word alone cost 1,269 of 4,462 GOLD
    // scenarios (28.4%)". That figure governed a DIFFERENT corpus — an earlier
    // training set generated under a prompt that asked the model to describe
    // payoffs — and it is not the cost on the surface this gate actually runs
    // on. Measured on production output, 3,363 gate-passing draws: the word
    // appears in 2.2% of local draws and 0.0% of cloud draws, and it is the
    // ONLY meta marker in 1.2% of local draws. The old number is recorded as
    // retired rather than deleted, because a stale figure left in a comment is
    // how the next person inherits a decision without its evidence.
    // `equilibrium` stays claimy on sight: naming where the equilibrium is IS
    // an assertion, and a scenario has no business making it.
    [/\b(?:better|worse|best|worst|prefers?|favou?rs?|dominant|dominates?|optimal|advantage|equilibri(?:um|a)|indifferent|gains?\s+more|loses?\s+more)\b/i, 'a comparative or payoff word'],
    // The same assertion without the listed words: "earns more with X than Y",
    // "more profitable", "outperforms", "superior to" all served, false ones
    // included (sweep 3, constructed; 0 real). Needs a "than"/"to" object, so
    // "makes more trips", "beat the rush", "a superior officer" stay legal.
    // 0 fires on 2,442 bank rows, 3,104 raw bank rows, 4,418 corpus stories.
    [/\b(?:earns?|makes?|nets?|wins?|collects?|pockets?|brings?\s+in|yields?|pays?|costs?)\b[^.;]{0,40}?\b(?:more|less|fewer)\b[^.;]{0,60}?\bthan\b|\b(?:more|less)\s+(?:profit|money|income|revenue|earnings?|profitable|lucrative)\b|\b(?:outperforms?|superior\s+to|inferior\s+to)\b/i, 'a comparative or payoff word'],
    [/\b(?:payoffs?|returns?|rewards?)\b[^.;]{0,40}?\b(?:higher|lower|greater|larger|smaller|bigger|more|less|equal|same|highest|lowest|maximis\w*|maximiz\w*|minimis\w*|minimiz\w*|exceed\w*|outweigh\w*)\b|\b(?:higher|lower|greater|larger|smaller|bigger|highest|lowest|equal|same)\b[^.;]{0,40}?\b(?:payoffs?|returns?|rewards?)\b/i, 'a payoff word attached to a comparison'],
    // A CLAIM ABOUT ANSWERING — and three of its members were pure cost.
    //
    // The rule's target is a description asserting that one player's move comes
    // as an ANSWER to the other's. Measured over 9,551 unique scenarios (bank
    // raw 3,104 + 3,942 from 82 corpus files + the 2,505 shipped bank rows,
    // de-duplicated on description content, adversarial pools excluded by name;
    // `_gen/blue_gate_corpus.mjs`), it fired 73 times, 70 of them as the ONLY
    // claim rule rejecting the row. Every one of the 70 was hand-read.
    //
    // `depend(s|ing) on`, `hinges on` and `based on` are GONE. `depends on`
    // alone was 63 of the 73 hits, 61 of them sole, and 61 of 61 were false in
    // three shapes: two parties depending on a SHARED RESOURCE ("depend on a
    // shared osier bed", "depend on the same evaporation basin", "depend on one
    // cider press"); the exposure framing `stakesHint` deliberately asks the
    // model for ("a mill whose annual budget depends on this contract"); and
    // joint-outcome statements TRUE OF EVERY 2x2 MATRIX ("their payoffs depend
    // on the combination of these two choices"). One of those last says
    // "without knowing the other's decision" in the same sentence, so the rule
    // was rejecting a description for asserting a response structure inside a
    // sentence asserting simultaneity.
    //   The genuinely false version of that claim — "each player's best response
    // depends on what the other does", said of a game where somebody HAS a
    // dominant strategy — is caught by the dependence-framing rule in
    // `validateScenario`, which consults the MATRIX and so fires only when the
    // sentence is actually false. C3 was rejecting the true version too, on
    // vocabulary alone. `hinges on` and `based on` had zero reach and are
    // dropped with it: they are the same construction and keeping them would
    // leave the identical claim gated in one wording and not the other.
    //   Deleting them costs no detection anyone can demonstrate: 0 of the 63
    // hits was a genuine answering claim.
    //
    // `afterwards?` is NARROWED, not deleted. All 6 sole hits were false, and
    // all 6 had the same shape — the adverb glossing the option's OWN meaning,
    // with a participle in front: "Late Flight, launching afterward", "a Late
    // rota, taking its turn afterward", "Late Setup, bringing it on afterward",
    // "Late loading, waiting to use the clamp afterward", "Late Relief, in which
    // it arrives afterward", "Late Setup, preparing it afterward". Deleting the
    // member would open a hole nothing else covers: "A picks a slot. B decides
    // afterward." is a real sequence claim, and `\bafter\b` does not match
    // inside "afterward", so the before/after rule below cannot reach it. So the
    // adverb now requires a FINITE choosing verb close in front of it, which
    // every false positive lacks and the real shape has.
    //
    // `respond`/`react` is NARROWED for the same reason and on a DISAGREEMENT
    // that resolved into a distinction. On this corpus all 3 sole hits are
    // false — "how their shared grid will RESPOND to a coordinated demand
    // period", "decide how to RESPOND to an approaching frost", "when
    // RESPONDING to the trust's procurement": a grid, a weather event, a
    // procurement. On RED-GATE's corpus all 4 hits are genuine — "A masonry firm
    // RESPONDS BY CHOOSING between a Premium bid and a Lean bid", "The
    // ground-station network RESPONDS BY PREPARING either a Wide Relay…".
    // Neither read was wrong, and the discriminator is the OBJECT rather than
    // the verb: `by <V-ing>` is always the sequence claim, while `to <X>` splits
    // on what X is — a DEMONSTRATIVE or a POSSESSIVE OF A PARTY points at the
    // other player's move ("responding to that schedule", "responding to the
    // trust's procurement"), an indefinite or bare definite points at the world
    // ("respond to an approaching frost", "responding to the same situation").
    //
    // That object test is RED-GATE's, and it is strictly better than the verb
    // list I wrote first: enumerated over the union of both pools, `respond` or
    // `react` occurs in exactly EIGHT rows of 9,497, and the object test fires
    // on 4/4 genuine and spares 4/4 false. A verb list would have MISSED
    // "responds by preparing" and "responding to that schedule" — two of the
    // four genuine ones — because it keys on the wrong half of the construction.
    //
    // ONE MEMBER IS ARGUABLE AND IS RECORDED AS SUCH RATHER THAN SETTLED.
    // "A small masonry contractor chooses between Lean Quote and Full Quote when
    // responding to the trust's procurement" fires. I first read "procurement"
    // as a process; RED-GATE read the trust as player A and its procurement as
    // A's own Open Bid / Reserve Bid move, which places B's quote after it, and
    // checking the label slots says they are right. Keeping it costs at most one
    // false positive to hold three true ones, which is the correct trade while
    // the report path takes ONE draw with no reroll.
    //
    // WHAT IS DELIBERATELY LEFT WIDE. `in response|in reaction`, `in turn`,
    // `after seeing`, `having seen`, `once A has chosen`, `best move` and
    // `should choose` have ZERO hits on all 9,551 draws. `in response to` shares
    // the event/actor ambiguity that forced the `respond` narrowing, so
    // narrowing it would be the coherent-looking move — and it would be an
    // UNMEASURED change to a rule with no observed behaviour, which can only
    // reduce reach and cannot be shown to reduce cost. Left as containment,
    // with the risk named rather than engineered around.
    [/\b(?:respond|react)(?:s|ing|ed)?\s+by\s+\w+ing\b|\b(?:respond|react)(?:s|ing|ed)?\s+to\s+(?:that|those|this|these|its|their|his|her|the\s+[\w\u2019'-]+[\u2019']s)\b|\b(?:in\s+(?:response|reaction)(?:\s+to)?|in\s+turn|after\s+seeing|having\s+seen|once\s+(?:A|B|the\s+\w+)\s+(?:has\s+)?(?:chosen|picked|played|moved)|best\s+move|should\s+(?:choose|pick|play))\b|\b(?:chooses?|choosing|decides?|deciding|picks?|picking|selects?|selecting|moves?|acts?|plays?|commits?)\b[^.;]{0,30}?\bafterwards?\b/i, 'a claim about how one player answers the other'],
    [/\b(?:if|when|whenever|unless|whichever|whatever|regardless\s+of|no\s+matter)\b[^.;]{0,60}?\b(?:then\s+)?(?:gains?|loses?|wins?|earns?|is\s+better|does\s+better|pays?\s+off)\b/i, 'a conditional outcome claim'],
    // MOVE ORDER. "A chooses X before B chooses Y" asserts a sequence the game
    // does not have — found in adversarial round 2 (#48, and #6 which then
    // contradicted itself with "simultaneously"). The distinction is decidable
    // and must be kept: "before the inspection" names an EVENT and is fine;
    // "before a port manager chooses" names the OTHER PLAYER'S MOVE and is not.
    // So the trigger is before/after followed closely by a CHOOSING verb.
    // THE RULE NOW IMPLEMENTS THE DISTINCTION ITS OWN COMMENT ALWAYS CLAIMED.
    // The paragraph above says "'before the inspection' names an EVENT and is
    // fine; 'before a port manager chooses' names the OTHER PLAYER'S MOVE and is
    // not" — and the implementation contained no event/actor test whatever. It
    // fired whenever before/after sat within 45 characters of a choosing verb.
    // Measured over the same 9,551 scenarios: 4 hits, all 4 the sole reason the
    // row was rejected, and all 4 the EVENT reading the comment promised to
    // spare — "Before the event, each operator chooses", "Before harvest, each
    // cooperative chooses", "before winter: the first farmer decides", and
    // "is preparing the hut's lifeline before a severe winter AND CHOOSES".
    //
    // The decidable difference is a CLAUSE BOUNDARY. In the actor reading the
    // noun after before/after IS the subject of the choosing verb, so nothing
    // separates them; in the event reading a comma, colon or a coordinating
    // conjunction always does. So the span may no longer cross one. The fourth
    // example is why a comma test alone is not enough — "and" joins two verbs
    // of the SAME subject and there is no punctuation at all.
    //
    // Both target shapes survive: "before a port manager chooses" (nothing
    // between), and "Before the shipper commits, the mill chooses" — the lazy
    // quantifier lands on `commits` and the span is just " the shipper ", so the
    // later comma is never inside the match. What this gives up, priced rather
    // than hidden: an actor reading with an interposed aside, "before B, who
    // runs the mill, chooses". No instance occurs in 9,551 draws.
    [/\b(?:before|after)\b(?:(?!\b(?:and|or|but|then|while|whereas|although|since|because)\b)[^.;:,]){0,45}?\b(?:chooses?|choosing|picks?|picking|decides?|deciding|selects?|selecting|plays?|playing|moves?|commits?)\b/i, 'a claim about who moves first'],
    // The rule above keys on the WORDS before/after. A red team found five other
    // ways to assert the same sequence, all of which passed — captured in the
    // wild as "…with the row hospital choosing FIRST and the column hospital
    // choosing SECOND", which self-contradicts "independently choose" in the
    // same sentence. Ordinal, observation and follow phrasings are the same claim.
    // The leading `<verb> first|second` member USED to live here and now lives in
    // `assertsOrdinalMoveOrder`, because deciding it needs the option LABELS and
    // this table only sees the description. See that function for the 8/8
    // false-positive measurement that moved it.
    [/\b(?:first|second)\s+(?:mover|player\s+to\s+(?:move|choose|act))\b|\bobserv\w+\b[^.;]{0,40}?\b(?:then|before)\b|\b(?:then|and)\s+(?:B|A|the\s+\w+)\s+(?:follows?|responds?|replies|counters?)\b|\bcommits?\s+(?:first|initially)\b|\b(?:follows?|replies|responds?)\s+(?:to\s+)?the\s+(?:first|other)\b/i, 'a claim about who moves first'],

    // NEGOTIATION — a PROTOCOL the game does not have. RED 1's largest oracle
    // hole: "The two yards negotiate over the rack calendar. One side offers an
    // Early Slot or a Late Slot and the other accepts a Shared Window or a
    // Separate Window in exchange." An offer answered by an acceptance asserts
    // a sequence and a reciprocal trade; a one-shot simultaneous normal-form
    // game has neither. Same defect class as the two rules above, in vocabulary
    // they do not share — which is why it walked through both.
    //
    // THE WORD "NEGOTIATE" IS NOT THE CLAIM, and that is the whole design here.
    // It appears in 10 of 890 real draws (1.12%), always as scene-setting with
    // a correct sentence after it — "Two fishing cooperatives are negotiating
    // how to manage a shared seasonal catch quota. The North Fleet chooses
    // between Firm quota and Flexible quota, while the South Fleet
    // INDEPENDENTLY chooses…" Two parties in a negotiation who each pick a
    // stance simultaneously is exactly what this app models. Gating the word
    // would reject those ten, most of them from the cloud production path.
    // The pieces are no better on their own: bare "offer" is 1.12% of real
    // draws (a supplier "chooses between offering Bulk Flour or Specialty
    // Flour"), bare "accept" 0.22% ("chooses whether to Accept Bid or Reject
    // Bid"), and contract/deal/terms 6.18% — ordinary scenario nouns, all.
    //
    // So the rule is a CONJUNCTION, not a list: one side OFFERS *and* another
    // ACCEPTS or REJECTS. Acceptance is acceptance OF the offer, so it places
    // B's move after A's — the sequence claim, arrived at from the other side.
    // Written with lookaheads to keep it in this table with every other claim
    // rule instead of becoming a special case above the loop.
    // Measured: 0 of 890 stored draws, cloud and local.
    // The offer side covers SUBMITTING a bid and PROPOSING as well as offering,
    // because those are the same speech act and the model uses them
    // interchangeably. r2cloud#11 is the draw that forced it: "A courier company
    // chooses whether to SUBMIT a Premium Route or a Budget Route BID for a
    // delivery contract. A logistics platform chooses whether to ACCEPT BID or
    // REJECT BID." B's options are answers to A's move, which is the sequence
    // claim in the vocabulary the narrow rule did not cover. Cost of the
    // widening, measured over 1,808 draws across every corpus: that one draw.
    [/^(?=[\s\S]*\b(?:offer|propose|tender|submit)(?:s|ed|ing)?\b|[\s\S]*\bbids?\b)(?=[\s\S]*\b(?:accept|reject|decline|approve)(?:s|ed|ing)?\b)/i,
      'a claim that one player offers and the other accepts'],

    // The second half of the same claim: that this game ENDS IN AN AGREEMENT.
    // Bargaining to a binding deal is a cooperative solution concept, and the
    // app models a non-cooperative game — nothing here can bind anyone.
    // Deliberately NOT the bare noun: "a licensing agreement", "a Premium
    // Contract" name a thing in the world and are common, good output. Only
    // REACHING one, or the reciprocity that implies one, is the assertion.
    // Measured: 0 of 890. `agree on/to` and `in exchange|in return` are the
    // least certain members — both are ordinary English that could in
    // principle set a scene ("the two firms agreed on a shared calendar last
    // year"), and 890 draws of two models on one prompt cannot rule that out.
    // They are kept because a prior binding agreement between these two players
    // is itself a claim about this game, and dropped at the first real draw
    // either one costs.
    [/\b(?:reach(?:es|ed)?|strikes?|struck|settles?\s+on|settled\s+on|comes?\s+to|came\s+to)\s+(?:an?\s+)?(?:agreement|deal|terms|accord)\b|\bcome\s+to\s+terms\b|\bagree(?:s|d)?\s+(?:on|to|upon)\b|\bbinding\b|\benforceabl\w*\b|\bin\s+(?:exchange|return)\b/i,
      'a claim that the game ends in a binding agreement'],
  ];
  for (const [re, why] of CLAIMY) if (re.test(desc)) return { ok: false, reason: why };
  // The superlative form of the payoff claim: "Open Window pays the most",
  // "the most profitable choice", "maximizes her income", "nothing beats Open
  // Window", "the smart move" — false or true, a claim (sweep 7, constructed;
  // 0 real). "makes the most of", "always wins praise", "nothing beats a calm
  // sea" stay legal: "nothing beats" / "always wins" need an OPTION LABEL.
  // 0 fires on 2,796 unique known-good descriptions (bank, corpora, live).
  const labels = [sc.row1, sc.row2, sc.col1, sc.col2].map((l) => foldForClaims(l ?? '').trim().toLowerCase()).filter(Boolean);
  const esc = (l: string) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const onLabel = labels.length ? new RegExp(`\\bnothing\\s+beats\\s+(?:${labels.map(esc).join('|')})\\b|\\b(?:${labels.map(esc).join('|')})\\s+always\\s+wins?\\b`, 'i') : null;
  if (/\b(?:the\s+)?most\s+(?:gain|profit|money|income|revenue|earnings?|profitable|lucrative|rewarding)\b|\b(?:earns?|makes?|nets?|wins?|collects?|pockets?|brings?\s+in|yields?|pays?|gains?)\b[^.;]{0,30}?\bthe\s+most\b(?!\s+of\b)|\bmaximi[sz]\w*\b|\btop\s+earner\b|\bahead\s+(?:whatever|no\s+matter|regardless)\b|\b(?:smart|smartest|wise|wisest|obvious)\s+(?:move|choice|option|play|bet|call)\b|\bthe\s+right\s+(?:move|choice|option|play|bet|call)\b/i.test(desc)
    || onLabel?.test(desc)) {
    return { ok: false, reason: 'a superlative payoff claim' };
  }

  // TWO DISTINCT CHOOSERS. Unlike everything else in this function, these three
  // have REACH on observed output: 5 defects across 1,808 gate-passing draws
  // from every corpus this campaign holds, RED 1's newest 928 included, with
  // zero false positives (_gen/blue_w4_refine.mjs). They are the first checks
  // here that catch what the models are actually doing rather than containing a
  // channel nobody has walked.
  // META VOCABULARY. Screened over EVERY authored field, not just the
  // description: "Player A" is exactly as much a leak in the scenario name or
  // an option label, and the name is a field no screen read at all before this
  // campaign. See the block comment on META_PROMPT_CAST for the per-surface
  // rates and for the two traps this predicate is shaped around.
  const authored = ['name', 'row1', 'row2', 'col1', 'col2'] as const;
  const metaText = normalizeProseMinus([...authored.map((k) => (typeof sc[k] === 'string' ? sc[k] as string : '')), desc].join(' • '));
  const META: [RegExp | ((t: string) => boolean), string][] = [
    [META_PROMPT_CAST, "the prompt's own cast names (\"Player A\") in the story"],
    [META_BARE_LETTER, 'a bare letter standing in for a character'],
    [META_CONJOINED_LETTERS, 'the two bare letters standing in for the characters ("A and B are two ferry operators")'],
    [META_LETTER_IN_APPOSITION, 'a bare letter as a character with its role demoted to an aside ("B, the park coordinator, chooses…")'],
    [META_GAME_CAST, 'the game\'s cast ("the two players") named in the story'],
    [META_CAST_CONSTRUCTION, 'the game\'s cast noun in a game-theoretic construction ("the row player", "the players are…")'],
    [namesTheGameItself, 'the game itself named as an object in the story'],
    [META_PAYOFF, 'the payoff, the mathematical object, named in the story'],
  ];
  for (const [test, why] of META) {
    if (typeof test === 'function' ? test(metaText) : test.test(metaText)) return { ok: false, reason: why };
  }

  const STRUCTURAL: [(t: string) => boolean, string][] = [
    [oneActorTakesASecondDecision, 'a second decision given to a player who already made one'],
    [secondPairHandedToAPronoun, "a second set of options given to a pronoun when only one player is named"],
    [theSameActorTakesTheSecondPair, "a second set of options given back to the same named actor"],
    [assertsTheSameMove, "a claim that one player's move is the same as the other's"],
  ];
  for (const [fires, why] of STRUCTURAL) if (fires(desc)) return { ok: false, reason: why };
  // Takes the whole scenario rather than the description alone: the defect is a
  // disagreement between the story and the LABEL SLOTS, so it cannot be decided
  // from the prose by itself.
  if (onlyPairHeldCollectively(sc)) {
    return { ok: false, reason: 'the only option pair in the story is held by both players at once' };
  }
  // Needs the label slots, so it cannot live in the description-only CLAIMY
  // table above. Same claim ("a claim about who moves first"), same wording, so
  // the drop tables and the server's warn line do not learn a new reason string.
  if (assertsOrdinalMoveOrder(sc, desc)) {
    return { ok: false, reason: 'a claim about who moves first' };
  }
  // Needs the label SETS, so like the ordinal rule it cannot live in the
  // description-only table above.
  if (eachHoldsBothPairs(sc, desc)) {
    return { ok: false, reason: 'the story gives every player both option pairs ("each … while the other …")' };
  }

  return { ok: true };
}

/**
 * MODEL-INTERNAL DEBRIS in user-facing text.
 *
 * Not a claim about the game and not a register problem — it is the generator's
 * own machinery arriving in the story. FIVE distinct real instances, all CLOUD,
 * all accepted by every shipped gate before this — four of them in the scenario
 * BANK the desktop is about to ship, and one only in the report corpora:
 *
 *   name "Regional Triage Staffing", description ending
 *     '...or "Core Roster." \u05DC\u05D4}} ...}}'          <- Hebrew + CJK SEO spam + JSON braces
 *   labels "Thin coat" / "\u539A coat"                     <- CJK inside an English label
 *   '..."Careful Review."<BOM-as-latin1>}} jing? wait invalid.
 *    Need clean JSON. I accidentally weird. Must include
 *    only object. Let’s formulate.'                     <- the model talking to itself
 *
 * WHY HERE AND NOT IN `scenarioIsClaimFree`. The claim-free screen is
 * rung-3-only by deliberate placement: its no-numbers rule is true only because
 * the solver states every number, and at rung 0 the model writes them itself,
 * so "Gate 12 / Gate 7" is an ordinary label there. Debris has no such
 * dependence — a CJK character inside an English label is wrong at every rung.
 *
 * AND THE PROPERTY THAT MAKES A SCRIPT RULE SAFE AT ALL: `validateScenario` is
 * only ever applied to MODEL OUTPUT. Checked call site by call site — all four
 * in server.ts run on an invented scenario, and the game-save endpoints
 * (POST/PATCH /api/games) call neither this nor the claim-free screen. If it
 * ever ran on user-supplied text, a non-Latin screen would reject a user's own
 * Chinese- or Hebrew-titled game, which is an internationalisation regression
 * rather than a defect fix. That property is load-bearing, so it is asserted by
 * a test rather than left as a comment.
 */
const DEBRIS_FIELDS = ['name', 'row1', 'row2', 'col1', 'col2', 'description'] as const;
/**
 * A codepoint outside the expected set. EXACT — a codepoint is in the set or it
 * is not — which is why this rule carries none of the collision risk that has
 * broken eleven vocabulary predicates in this campaign.
 *
 * Latin, Number, Punctuation, White_Space, Symbol and Mark all pass, and the
 * boundary was re-verified rather than inherited: U+2212 MINUS (which has bitten
 * this repo three times), accented Latin ("Café Réservation", "Zürich"), curly
 * quotes, en/em dashes, the ellipsis, degree and currency signs, combining
 * marks, non-breaking spaces and emoji ALL PASS; Hebrew, CJK, Cyrillic, Greek,
 * Arabic, Devanagari, Hiragana and Hangul are all flagged. 20 boundary cases,
 * every one a fixture below.
 */
const FOREIGN_SCRIPT = /[^\p{Script=Latin}\p{Number}\p{Punctuation}\p{White_Space}\p{Symbol}\p{Mark}]/u;
/**
 * A curly brace anywhere in authored text. JSON syntax, never English.
 *
 *
 * IT EARNS ITS PLACE ON ROBUSTNESS, NOT ON UNIQUE REACH, and the first version
 * of this comment got that wrong. It claimed the brace rule was the only one
 * that reaches the mis-decoded-BOM row, on the correct observation that
 * `\u00EF\u00BB\u00BF` is entirely Latin (U+00EF Ll, U+00BB Pf, U+00BF Po) so
 * the script rule cannot see it. The inference did not follow: that same row is
 * ALSO the self-talk row, so the original two-rule brief already covered it.
 * Measured per row over 4,088 draws that reach the user — 1,804 scannable bank
 * rows plus 67 other corpora, deduplicated on CONTENT because three of the
 * debris rows sit in more than one file and a source-keyed count reported eight
 * where there are five. Foreign-only 4/5, brace-only 3/5, self-talk-only 1/5,
 * foreign+self-talk 5/5, all three 5/5.
 *
 * The real argument is durability. SELF_TALK is a phrase ENUMERATION and is
 * inherently evadable — the next model that narrates its difficulty will phrase
 * it some way the list does not hold. This rule is STRUCTURAL: it catches JSON
 * leakage by shape, independently of wording, at 3 of 4 observed rows and 0
 * false positives across every corpus either team holds. So brace is the
 * durable cover for the BOM row and self-talk is the fragile one, which is the
 * reverse of what the first draft implied.
 *
 * Reach on its own: 3 of the 5 observed rows, 0 false positives across every
 * corpus either team holds.
 *
 * Scoped to CURLY braces only — parentheses are legitimate (the
 * label-annotation rule above expects them) and square brackets are ordinary
 * punctuation. Justified on SHAPE as well as on the rate: there is no English
 * use of `{}` in a scenario name, an option label or a sentence.
 */
const BRACE_DEBRIS = /[{}]/;
/**
 * The model narrating its own difficulty. DESCRIPTION ONLY, and multi-word
 * phrases only.
 *
 * A single-word tell is guilty until measured here: a bare `\bwait\b` flags 13
 * of 7,684 held draws and a hand-read kills all 13 — "Board Now" / "Wait
 * Briefly", "Cross Now" / "Wait Ashore", "harvest early or wait for the later
 * window". Every one is a legitimate option label or ordinary English.
 *
 * The curly apostrophe is not optional. The observed instance writes "Let’s
 * formulate" with U+2019, and a list matching only the ASCII quote missed it —
 * caught by testing the predicate against the captured text rather than against
 * a paraphrase of it.
 *
 * TREAT THIS RULE AS THE FRAGILE ONE. It is an enumeration of phrases a model
 * happened to emit, so it holds only until a model narrates itself differently.
 * It is kept because it is the second signal on the BOM row and costs nothing
 * (0 false positives across ~6,700 draws), not because it can be relied on to
 * catch the next instance. The structural rules above are what carry this class.
 *
 * THAT IS NOW OBSERVED RATHER THAN PREDICTED. A real debris row in
 * scenario_raw_v2 narrates itself as "Wait malformed due accidental. Need final
 * clean. Need no extra. Ensure JSON valid." — self-talk by any reading, and NOT
 * ONE CLAUSE of it matches this list ("Need final clean" is not "need clean
 * JSON"). The row is still caught, but by BRACE_DEBRIS and the foreign-script
 * rule, both of which fire on it. A second model narrating itself a second way
 * is exactly the failure this paragraph warned about, arriving one corpus later.
 *
 * The positive is FIRST-HAND: bank row "Side-Table Touch-Up" carries "Need clean
 * JSON" in its description. It was second-hand when the rule was written — the
 * row existed only in a corpus this team could not read — and is recorded as
 * confirmed rather than quietly upgraded.
 */
const SELF_TALK = /\bneed clean json\b|\bmust include only\b|\blet['\u2019]?s formulate\b|\bi accidentally\b|\bas an ai\b/i;

// RED-CLOUD-9/001: a process-lifetime tally of how often the actor-noun
// strip-not-reject branch below fires, logged on every increment so it shows
// up in server logs without a separate metrics pipeline. Exported read/reset
// so `src/nashvalidator.test.ts` can assert on it without depending on
// console output.
let actorNounsStrippedCount = 0;
export function getActorNounsStrippedCount(): number {
  return actorNounsStrippedCount;
}
export function _resetActorNounsStrippedCountForTest(): void {
  actorNounsStrippedCount = 0;
}

export function validateScenario(
  sc: SuggestedScenario,
  g: GamePayoffs,
  options: { actorNouns?: boolean } = {},
): ScenarioValidation {
  const issues: string[] = [];

  // MODEL-INTERNAL DEBRIS. First, because a description carrying a decoder's
  // leftovers should be reported as that rather than as whatever downstream
  // rule happens to trip on the wreckage.
  {
    const authored = DEBRIS_FIELDS.map((k) => (typeof sc[k] === 'string' ? (sc[k] as string) : '')).join(' \u2022 ');
    const foreign = FOREIGN_SCRIPT.exec(authored);
    if (foreign) {
      const cp = foreign[0].codePointAt(0) ?? 0;
      issues.push(`text contains a character outside the expected script: ${JSON.stringify(foreign[0])} (U+${cp.toString(16).toUpperCase().padStart(4, '0')})`);
    }
    if (BRACE_DEBRIS.test(authored)) issues.push('text contains a curly brace — JSON structure leaked into the story');
    const talk = SELF_TALK.exec(sc.description ?? '');
    if (talk) issues.push(`description contains the model talking to itself: ${JSON.stringify(talk[0])}`);
  }
  // Same tolerance shape as checkProse: tight, the citation restates a matrix
  // number the model was handed verbatim.
  const near = (v: number, a: number) => Math.abs(a - v) <= Math.max(0.01, Math.abs(a) * 0.005);

  // Label hygiene (C11 draw 15: rows "Signal (−1/−1)" / "Signal (+1/+1)"):
  // a player's two options must be distinct once parentheticals are
  // stripped, and a payoff pair annotated inside a label must be a pair the
  // matrix actually holds for that option (its payoffs across the opponent's
  // two options, or a cell's (a, b)). "(Row 1)"-style tags carry one number
  // and are ignored.
  {
    const base = (l?: string) => (l ?? '').replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    // PRESENCE BEFORE DISTINCTNESS. Every check below asks whether two labels
    // DIFFER, and each one short-circuits on a falsy label — so a player with an
    // option that has no name at all was examined by nothing. Caught in the wild
    // (RED 1 F11): the model emitted col1 plus invented keys day1/day2, leaving
    // col2 ABSENT, and the whole gate passed it. The suggestion card then renders
    // "B: Night Work / ", and useSuggestedScenario (App.tsx) interpolates the
    // hole into what the user SAVES — "B chooses between Night Work and
    // undefined."
    //
    // The test must be falsy, not `=== ''`: the observed defect had col2
    // MISSING rather than empty, and a check written against the empty string
    // would have reported clean on the exact draw it was written for.
    //
    // OFFLINE-ONLY in practice — the cloud path sends strict structured outputs
    // with additionalProperties:false, which rejects both the missing key and
    // the invented ones. The local llama-server honours no schema, so `required`
    // is advisory there and this is the only thing standing in the way.
    for (const key of ['row1', 'row2', 'col1', 'col2'] as const) {
      const v = sc[key];
      if (typeof v !== 'string' || !v.trim()) {
        issues.push(`option label ${key} is missing — every option must be named`);
      }
    }
    /**
     * DISTINCT UNDER BOTH COMPARATORS, because two of them answer this one
     * question. `base` above is this file's own: parentheticals out, whitespace
     * collapsed, lower-cased. `colorTermKey` is the RENDERER's, and it also
     * folds quote/dash/apostrophe glyphs, NFKC and invisibles — so "Fire Early"
     * and "Fire Early." are two options to the validator and ONE term to the
     * highlighter, which paints the player's two rows as the same phrase. Same
     * class as RED-REGEN-4/5 (one equality, two comparators); the remedy on
     * record is the shared key function, used by every comparison.
     *
     * The two are UNIONED, never swapped: `base` strips parentheticals and
     * `colorTermKey` does not, so "Ship (fast)" / "Ship (slow)" is rejected
     * today and must stay rejected. A pair is distinct only if BOTH agree.
     *
     * RED-CLOUD-20/006: identical labels whose every character folds away —
     * "(!)" / "(!)" — strip to the empty string under BOTH comparators, so
     * both truthiness guards refused to fire and the pair passed as distinct.
     * The first arm is literal equality on the trimmed label: it never fires
     * on the pair #192 protected ("!!" vs "??" are different literals) and
     * reach on real output is unchanged at 0 of 2,442 bank rows (`_gen/
     * red20_empty_key_bypass.ts` — run against the bank itself, not a copy).
     */
    const sameLabel = (x?: string, y?: string) => {
      const xTrim = (x ?? '').trim();
      const yTrim = (y ?? '').trim();
      if (!!xTrim && xTrim === yTrim) return true;
      const xColorKey = colorTermKey(x ?? '');
      return (!!base(x) && base(x) === base(y))
        || (!!xColorKey && xColorKey === colorTermKey(y ?? ''));
    };
    if (sameLabel(sc.row1, sc.row2)) issues.push(`row labels are not distinct ("${sc.row1}" / "${sc.row2}")`);
    if (sameLabel(sc.col1, sc.col2)) issues.push(`column labels are not distinct ("${sc.col1}" / "${sc.col2}")`);
    const cells = [[g.a11, g.b11], [g.a12, g.b12], [g.a21, g.b21], [g.a22, g.b22]];
    const pairsFor = {
      row1: [...cells, [g.a11, g.a12], [g.b11, g.b12]],
      row2: [...cells, [g.a21, g.a22], [g.b21, g.b22]],
      col1: [...cells, [g.b11, g.b21], [g.a11, g.a21]],
      col2: [...cells, [g.b12, g.b22], [g.a12, g.a22]],
    } as const;
    for (const key of ['row1', 'row2', 'col1', 'col2'] as const) {
      const par = /\(([^)]*)\)/.exec(sc[key] ?? '');
      if (!par) continue;
      const nums = par[1].replace(/[−–]/g, '-').match(/[-+]?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      if (nums.length !== 2) continue;
      if (!pairsFor[key].some(([p, q]) => near(nums[0], p) && near(nums[1], q))) {
        issues.push(`label "${sc[key]}" annotates a payoff pair the matrix does not hold for that option`);
      }
    }

  }

  // A provider without strict structured outputs can hand actorA/actorB back as
  // a bare string, a number, or an array with non-string members. `?? []` guards
  // only null/undefined, so DeepSeek-V4-Flash's non-array actorA threw
  // "(list ?? []).map is not a function" and took down the WHOLE gate mid-battery
  // (row 12 of 40) — the exact failure mode the storyClaims guards below exist to
  // prevent, surviving one field over. A malformed shape must fail the scenario,
  // never throw.
  const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const actorShapeBad = (v: unknown) => v != null && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'));
  if (actorShapeBad(sc.actorA) || actorShapeBad(sc.actorB)) {
    issues.push('actorA/actorB is not an array of strings — malformed declaration shape');
  }

  // FEATURE-REGEN's schema explicitly asks for actor nouns, unlike the full
  // report's deliberately frozen schema. Only this opt-in path therefore
  // re-enables the useful, decidable declaration checks: literal occurrence in
  // the description and exclusive ownership (plus the shared bank safety
  // bars — `actorNounsOk`, hardened by the literal-substring guard, RED-REGEN-2/001,
  // #115 — remains the one thing that decides whether a noun pair is safe).
  // A semantic role-noun/misattribution classifier remains retired: its
  // 8,069-scenario measurement found no target defect and the old rule could
  // not identify the one letter-form defect the existing check already catches.
  //
  // RED-CLOUD-9/001: this used to `issues.push(...)`, which fails the WHOLE
  // scenario's `.ok` over one mis-copied article in one noun's phrase (e.g.
  // "An orchard grower" on first mention, "the grower" on later reference —
  // never verbatim as "the orchard grower" anywhere in one sentence) — an
  // otherwise good, claim-free, on-topic, non-colliding story, discarded and
  // rerolled for an unrelated reason. `scenarioActorNouns.ts`'s own doc
  // comment states the intended policy: "the bank's policy is 'no nouns'
  // rather than partly repairing model prose" — i.e. drop the NOUNS, not the
  // STORY. That policy already exists in `cleanScenarioActorNouns`, but ran
  // one gate too late to ever apply to THIS failure, because this check
  // failed the whole scenario first. Strip the nouns here instead and let the
  // rest of the story stand; `actorNounsOk` is unchanged and still the sole
  // authority on whether a declared pair is safe to keep.
  if (options.actorNouns && !actorNounsOk(sc)) {
    delete sc.actorA;
    delete sc.actorB;
    actorNounsStrippedCount += 1;
    // eslint-disable-next-line no-console -- observability counter, not a debug leftover; see getActorNounsStrippedCount.
    console.warn(`[nashValidator] actor nouns stripped, story kept (count=${actorNounsStrippedCount})`);
  }

  const claims = sc.storyClaims ?? null;
  // Same shape guards as validateProseClaims: a provider without strict
  // structured outputs can hand these back as non-arrays, and the gate must
  // fail, not throw.
  const citationList = Array.isArray(claims?.cellCitations) ? claims.cellCitations : null;
  const storyReplyList = Array.isArray(claims?.bestReplies) ? claims.bestReplies : null;
  if (claims && (citationList === null || storyReplyList === null)) {
    issues.push('storyClaims fields are not arrays — malformed declaration shape');
  }
  if (claims) {
    for (const c of citationList ?? []) {
      if (!isOpt12(c.row) || !isOpt12(c.col)) {
        issues.push(`citation names cell (Row ${c.row}, Col ${c.col}), which does not exist`);
        continue;
      }
      if (!Number.isFinite(c.a) || !Number.isFinite(c.b) || !near(c.a, cellAOf(g, c.row, c.col)) || !near(c.b, cellBOf(g, c.row, c.col))) {
        issues.push(
          `story says cell (Row ${c.row}, Col ${c.col}) pays (${c.a}, ${c.b}); the matrix says (${cellAOf(g, c.row, c.col)}, ${cellBOf(g, c.row, c.col)})`,
        );
      }
    }
    issues.push(...bestReplyIssues(storyReplyList ?? [], g, 'story'));
  }

  // Undeclared-citation guard: any payoff-anchored number in the description
  // ("A=9", "E[B]≈3") must be covered by a declared citation, otherwise the
  // declaration rule was skipped and nothing above ever looked at that claim.
  const declared = (citationList ?? []).flatMap((c) => [c.a, c.b]);
  const desc = normalizeProseMinus(sc.description ?? '');

  /**
   * THE SEMANTIC ROLE-NOUN MISATTRIBUTION CHECK IS STILL GONE. The narrow,
   * structural verbatim/disjoint declaration check above is deliberately
   * enabled for regenerate only; this retired check was a different attempt
   * to infer which player's option a role phrase meant.
   *
   * IT COULD NOT FIRE. It was gated on `sc.actorA`/`sc.actorB` being declared.
   * `SCENARIO_SCHEMA` references `REPORT_SCHEMA.properties.suggestedScenario`,
   * which declares name/row1/row2/col1/col2/description/storyClaims and nothing
   * else; `providers.ts` grafts `additionalProperties:false` onto every object
   * node and sends `strict:true`. So a cloud draw CANNOT carry those fields, and
   * the local llama-server — which honours no schema — has never emitted them.
   * 0 of 6,741 gate-passing draws could reach it, while its own comment called
   * the defect "the most common remaining error in this report". That is a
   * guarantee we believed we had and did not.
   *
   * AND THE DEFECT IS NOT THERE. Absence of a rule is not evidence of absence of
   * a defect, so the class was measured directly, without the actor mapping, in
   * the two forms that are decidable from the scenario alone:
   *   - two DIFFERENT named subjects each said to choose an option, both options
   *     from the SAME player's pair (so the other pair is unowned);
   *   - ONE subject said to choose from BOTH pairs.
   * Over 8,069 scannable scenarios from every corpus on this box — bank raw, 83
   * corpus files, the shipped bank, de-duplicated on description content, rows
   * with colliding label pairs excluded because an option in both pairs has no
   * owner to be wrong about — both forms return ZERO.
   * `_gen/blue_gate_misattr.mjs`, and it carries the controls that make a zero
   * mean something: a planted "both subjects on A" must fire, a planted "one
   * subject on both pairs" must fire, and a correct row must not. The first
   * version of that harness reported the same zero through a BUG — it keyed
   * subjects on the raw capture, so "the gatekeeper" and "while the gatekeeper"
   * were two different actors and the one-subject form could never fire. The
   * control caught it; the corpus had not.
   *
   * WHAT IS NOW UNGUARDED, stated plainly rather than left to be discovered: the
   * SWAP — "the gatekeeper chooses Ford River" where the gatekeeper happens to
   * be B. That is undecidable without knowing which player each role noun is,
   * which is exactly why the rule wanted the declaration. Reviving it by adding
   * actorA/actorB to the schema was tested in an earlier round and does NOT pay:
   * the one real cross-attribution instance ever captured ("Player A chooses
   * when to release water", where Release Water is B's pair) passes both with
   * and without actors declared, because it attacks through the LETTER form. The
   * letter form is screened below, needs no declaration, and is the check that
   * actually caught it.
   *
   * The malformed-shape guard on actorA/actorB above STAYS. It exists to stop a
   * non-array field throwing inside the gate — DeepSeek-V4-Flash took down a
   * whole 40-row battery that way — and that is true whether or not any path
   * ever populates the field.
   */

  // THE LETTER FORM of the same misattribution (RED 1 F12).
  //
  // The check above only ever fires on ROLE NOUNS, by construction — it exists
  // for descriptions that name the players as "the gatekeeper" INSTEAD of as A
  // and B, and it is gated on actorA/actorB being declared. The letter form was
  // left unscreened because it was assumed unambiguous, and that assumption was
  // measured rather than argued ("when the model names the letters it gets the
  // mapping right") until a counterexample turned up: "Player A chooses when to
  // release water", where Release Water is B's column.
  //
  // Two reasons this is worth screening where the role-noun version struggles.
  // "Player A" is an unambiguous token, so there is no actor mapping and no
  // dependence on actorA/actorB — fields the cloud schema forbids, which is why
  // the check above has never executed on a model-invented scenario. And the
  // lookup is the same shape the file already trusts elsewhere: does the option
  // named next belong to the other player?
  //
  // ANCHORING IS THE WHOLE DIFFICULTY. "An orchard manager, Player A, chooses
  // between Early Harvest and Late Harvest" is CORRECT prose and appears in most
  // letter-using draws, so the screen must key on a letter ADJACENT to a
  // choosing verb and then on the option actually named — never on the letters
  // appearing somewhere in the sentence. The enumerating form ("chooses between
  // X and Y") is skipped outright: it names both of that player's own options
  // and is the shape correct prose takes.
  {
    const LETTER_VERB = String.raw`(?:choos\w*|us\w*|play\w*|pick\w*|select\w*|takes?|opts?\s+for|goes?\s+(?:with|for))`;
    const ownLabels = { A: [sc.row1, sc.row2], B: [sc.col1, sc.col2] } as const;
    const re = new RegExp(
      String.raw`\b(?:player\s+)?([AB])\b\s+${LETTER_VERB}\s+(?:when\s+to\s+|whether\s+to\s+|how\s+to\s+|to\s+)?(?:the\s+|an?\s+)?([\w' -]{2,40}?)\s*(?=[,.;]|\band\b|\bwhile\b|\bwith\b|$)`,
      'g',
    );
    for (const m of desc.matchAll(re)) {
      const who = m[1] as 'A' | 'B';
      const named = m[2].trim();
      // "between X and Y" enumerates that player's OWN pair — the correct form.
      if (/^between\b/i.test(named)) continue;
      const theirs = ownLabels[who === 'A' ? 'B' : 'A'];
      const isTheirs = theirs.some((l) => l && new RegExp(`^(?:${labelPattern(l)})$`, 'i').test(named));
      const isMine = ownLabels[who].some((l) => l && new RegExp(`^(?:${labelPattern(l)})$`, 'i').test(named));
      if (isTheirs && !isMine) {
        issues.push(`description has Player ${who} choosing "${named}", which is player ${who === 'A' ? 'B' : 'A'}'s option`);
      }
    }
  }

  // Wordless outcome talk: a CONDITIONAL sentence attributing gain/loss to a
  // specific action combination, in a digit-free description with no declared
  // best-reply claims, is invisible to every check above — the live "the
  // quitter loses and the cooperator gains" inversion (a moral prior imported
  // over the actual numbers) rode exactly this shape. Unverifiable is treated
  // as unshowable; the server's retry usually lands a compliant draw. Kept
  // deliberately narrow — conditional frame AND outcome verb AND no digits
  // AND empty bestReplies — so zero-sum framing sentences ("what hurts A
  // helps B") and any story that quantifies itself never trip it.
  const OUTCOME_TALK = /\b(?:if|when|while|unless|whenever)\b[^.!?]{0,140}?\b(?:pays? off|loses?|gains?|wins?|profits?|suffers?|is (?:punished|rewarded|costly|cheap|expensive|harmful|beneficial|wasted|worthwhile))\b|\b(?:is|are)\s+(?:costly|cheap|expensive|harmful|beneficial|wasted|worthwhile)\s+(?:unless|if|when|whenever)\b/i;
  // Outcome ATTRIBUTION screen (C1 draw 17 "mismatches hurt both", C1 draw 53
  // "advertising is costly unless B inspects", C3 draw 4 "both receive the
  // smaller mutual payoff", C3 draw 53 "if both align, one side gains while
  // the other loses"): a sentence that attributes an outcome to a specific
  // action combination in words, with no number in it, is unverifiable by any
  // declaration — declarations carry numbers and best replies, not adjectives.
  // Withheld regardless of storyClaims. Option-label words are not outcome
  // words ("Lower Pass"); a sentence with a digit quantifies itself.
  {
    const ATTR_FRAME = /\b(?:if|when|whenever|unless|once|should|mismatch\w*|match\w*|coordinat\w*|align\w*|both\s+(?:choose|pick|play|go|opt|select)|(?:the\s+)?(?:same|opposite|different)\s+(?:choice|option|move|action|route|plan)s?)\b/i;
    const ATTR_OUT = /\b(?:gains?|loses?|losing|hurts?|harms?|suffers?|is\s+(?:costly|cheap|expensive|punished|rewarded|wasted)|costly|favou?rable|unfavou?rable|better\s+off|worse\s+off|the\s+(?:smaller|larger|lower|higher|bigger|biggest|smallest|best|worst)\s+(?:mutual\s+)?(?:payoffs?|outcomes?|returns?|rewards?)|pays?\s+off|wins?|zero\s+for)\b/i;
    const labelWords = new Set([sc.row1, sc.row2, sc.col1, sc.col2].flatMap((l) => (l ?? '').toLowerCase().split(/\s+/)));
    for (const sentence of desc.split(/(?<=[.!?])\s+|;\s+/)) {
      if (/\d/.test(sentence) || !ATTR_FRAME.test(sentence)) continue;
      const m = ATTR_OUT.exec(sentence);
      if (!m || labelWords.has(m[0].toLowerCase().split(/\s+/)[0])) continue;
      issues.push(`description attributes an outcome in words ("${sentence.trim().slice(0, 80)}…") without numbers — unverifiable`);
      break;
    }
  }
  if (OUTCOME_TALK.test(desc) && !/\d/.test(desc) && (storyReplyList ?? []).length === 0) {
    issues.push(
      'description attributes gains/losses to an action combination without numbers or declared best-reply claims — unverifiable',
    );
  }
  // Dependence framing: "how B should respond depends on A" / "each player's
  // better response depends on what the other does" is false for a player
  // with a dominant strategy (C4 draws 14/44 on qual-punish and the PD).
  {
    const domA = (g.a11 > g.a21 && g.a12 > g.a22) || (g.a21 > g.a11 && g.a22 > g.a12);
    const domB = (g.b11 > g.b12 && g.b21 > g.b22) || (g.b12 > g.b11 && g.b22 > g.b21);
    const DEP = String.raw`(?:depends|hinges|turns|responds|reacts|adapts)\s+(?:on|to|with)|(?:shifts?|changes?|varies|flips?)\s+(?:with|depending)`;
    const EACH = new RegExp(String.raw`\b(?:each|both|either)\s+(?:player|side|firm|party|agent)['’]?s?\s+["“”']?(?:best|better|optimal|preferred)\s+(?:response|reply|choice|move|option|action)["“”']?\s+(?:${DEP})\b`, 'i');
    // "A's best choice responds to what B does" / "which grain the miller should prefer shifts with…" — per player.
    // Stories name roles, not letters ("the analyst's best response depends on
    // what the manager does" — C12 draw 52). actorA/actorB are the nouns the
    // model declared for this scenario; a noun claimed by both sides is dropped.
    // The story usually introduces its own roles ("Player A is a junior analyst
    // choosing whether to …"); scenarioOnly draws carry no actor arrays at all
    // (C12 draw 52), so the mapping is read out of the description as well.
    const introduced: Record<'A' | 'B', string[]> = { A: [], B: [] };
    for (const m of desc.matchAll(/\b(?:player\s+)?([AB])\b\s+(?:is|plays|acts\s+as|represents)\s+(?:an?|the)\s+([A-Za-z][A-Za-z' -]{2,40}?)(?=[,.;:]|\s+(?:who|whose|which|that|choosing|deciding|selecting|and|with|in|at|for|weighing)\b)/g)) {
      const words = m[2].trim().toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      if (words.length) introduced[m[1] as 'A' | 'B'].push(words[words.length - 1], m[2].trim().toLowerCase());
    }
    const nounsA = [...strList(sc.actorA), ...introduced.A].map((x) => x.trim().toLowerCase()).filter((x) => x.length > 2);
    const nounsB = [...strList(sc.actorB), ...introduced.B].map((x) => x.trim().toLowerCase()).filter((x) => x.length > 2);
    const who = (p: 'A' | 'B') => {
      const own = p === 'A' ? nounsA : nounsB, other = p === 'A' ? nounsB : nounsA;
      return [p, ...own.filter((n) => !other.includes(n))].map(escapeRe).join('|');
    };
    const PL = (p: 'A' | 'B') => new RegExp(String.raw`\b(?:player\s+|the\s+)?(?:${who(p)})['’]s\s+["“”']?(?:best|better|optimal|preferred)\s+(?:response|reply|choice|move|option|action)["“”']?\s+(?:${DEP})\b|\b(?:how|what|whether|which)\b[^.;]{0,40}?\b(?:player\s+|the\s+)?(?:${who(p)})\s+(?:should\s+)?(?:respond|reply|choose|play|prefer|do)\b|\b(?:shifts?|changes?|alters?|determines?)\s+which\b[^.;]{0,40}?\b(?:player\s+|the\s+)?(?:${who(p)})\b|\bwhich\s+of\s+(?:player\s+|the\s+)?(?:${who(p)})['’]s\s+(?:actions?|options?|moves?|choices?)\s+(?:is|are)\s+(?:best|better|optimal)\b`, 'i');
    const NEG = /\b(?:does\s+not|doesn['’]t|never|regardless|no\s+matter|whatever|independent|dominant)\b/i;
    const sentencesD = desc.split(/(?<=[.!?])\s+|;\s+/);
    for (const sent of sentencesD) {
      if (NEG.test(sent)) continue;
      if (EACH.test(sent) && (domA || domB)) { issues.push(`description says each player's best response depends on the other, but ${domA ? 'A' : 'B'} has a dominant strategy`); break; }
      if (domB && PL('B').test(sent) && /\b(?:affects?|changes?|determines?|shapes?|depends|responds|shifts?|reacts)\b/i.test(sent)) { issues.push("description says B's response depends on A's choice, but B has a dominant strategy"); break; }
      if (domA && PL('A').test(sent) && /\b(?:affects?|changes?|determines?|shapes?|depends|responds|shifts?|reacts)\b/i.test(sent)) { issues.push("description says A's response depends on B's choice, but A has a dominant strategy"); break; }
    }
  }
  // Game-shape framing: a description that casts the game as COORDINATION
  // ("incentive to match the opponent's choice", "both want to coordinate")
  // must describe a game whose pure equilibria actually sit on matching or
  // mismatching pairs (two pure NE, both diagonal or both anti-diagonal). C2
  // draw 5 put a coordination template on the Prisoner's Dilemma.
  {
    const pure = computeAllNE(g).filter((t) => t.type === 'pure');
    const diag = pure.filter((t) => (t.x === 1 && t.y === 1) || (t.x === 0 && t.y === 0)).length;
    const anti = pure.filter((t) => (t.x === 1 && t.y === 0) || (t.x === 0 && t.y === 1)).length;
    // THE OR WAS THE HOLE (RED 1 F1). This read `diag === pure.length || anti
    // === pure.length`, which conflates two different questions: "does this game
    // have a matching-or-mismatching structure?" and "is MATCHING language true
    // here?". On a game whose every pure equilibrium is a MISMATCH the first is
    // yes and the second is no — and the `||` made the screen skip exactly those
    // games. "Both cooperatives want to match the opponent's choice" passed the
    // gate clean on A=[[0,3],[2,0]] B=[[0,2],[3,0]].
    //
    // Matching language is warranted only when the matching diagonal IS the
    // whole pure equilibrium set, which is the precise mirror of the
    // anti-coordination screen below — that one already fires only when
    // `diag === pure.length`. Restoring the symmetry is the entire fix.
    //
    // This can only WIDEN the screen onto all-mismatch games, where matching
    // language is false by construction, so it adds no false positive: every
    // other game reaches the same verdict it did before.
    const matchingShape = pure.length >= 2 && diag === pure.length;
    const COORD_TALK = /\b(?:(?:incentive|reason|want|wants|try|tries|aim|aims|prefer|prefers)\s+to\s+(?:match|coordinate|mirror|align\s+with|copy|imitate)|coordinat(?:e|ion)\s+(?:game|problem)|match(?:ing)?\s+(?:the\s+)?(?:opponent|other)['’]?s?\s+(?:likely\s+)?(?:choice|move|action|pick))\b/i;
    const NEGATED = /\b(?:no|not|never|little|without|rather\s+than)\s+(?:\w+\s+){0,2}(?:incentive|reason|want|need)/i;
    // THE ABSTRACT-PLAYER FORM of the same false claim.
    //
    // COORD_TALK's vocabulary requires "want/incentive to coordinate",
    // "coordination game/problem", or "matching the opponent's choice". The
    // local model writes none of those — RED 1 measured COORD_TALK against 341
    // real gate-passing draws and it matched ZERO. What the model actually
    // writes is "the two players coordinate their choices", which asserts the
    // same thing and was entirely unscreened.
    //
    // THE DISCRIMINATOR IS THE SUBJECT, NOT THE VERB, and that distinction is
    // the whole reason this is shippable. Gating on "coordinate" itself has
    // 11.9% precision — eight correct scenarios rejected per defect caught, and
    // 7.6% of local draws rejected merely for containing the JOB TITLE
    // "coordinator". Now that rewriting model output is closed and gates are the
    // only instrument left, a blunt gate is the one way to make the product
    // worse while trying to improve it.
    //
    // Measured on the corpus: every genuine claim carries an ABSTRACT-PLAYER
    // subject ("the two players", "the two institutions"); not one of the 38
    // vacuous uses does — those name real actors or use "coordinating" as a
    // purpose adjunct. So the rule keys on a game-theoretic subject noun, never
    // on a story noun: "cooperatives", "firms" and "operators" are deliberately
    // NOT in the list, because those are what a scenario legitimately calls its
    // characters.
    //
    // THE SUBJECT MUST GOVERN THE VERB, not merely precede it. A proximity
    // window ("subject … within 80 characters … coordinat") reads the flat
    // ACTIVITY form as a claim whenever an abstract subject happens to sit in
    // front of it: measured false positive rt2#129, "The two players are
    // choosing how their shared grid will respond to a COORDINATED demand
    // period" — the players' verb there is "are choosing", and "coordinated"
    // modifies a noun in the world. So the bridge between subject and verb is
    // a CLOSED GRAMMATICAL CLASS (auxiliaries, modals, adverbs, and verbs of
    // intention), never arbitrary text. Any bridge with its own clause breaks
    // subject-hood and the screen stays silent.
    //
    // Three licensed forms, and nothing else:
    //   1  the two players (aux)* coordinate | are coordinating
    //   2  the two players (aux)* PLAN/AGREE/WANT (to|how|on)* coordinate
    //   3  the two players (aux)* PLAN a|their COORDINATED <noun>
    // Form 3 needs a verb of intention before the determiner precisely so that
    // "the two players are THE COORDINATING body" cannot reach it.
    //
    // "coordinator"/"coordinators" is unreachable by construction: the verb
    // alternation ends at (e|es|ing) and the participle at "coordinated", so
    // the job title matches nothing. That is what keeps the 7.6% job-title
    // rejection rate off this check.
    const ABSTRACT_PLAYER = String.raw`(?:the\s+two|both)\s+(?:players?|parties|sides|institutions?|participants?|agents?|actors?)`;
    const AUX = String.raw`(?:will|would|shall|should|must|can|could|may|might|are|is|were|was|also|then|now|still|already|simply|jointly|closely|each|both)`;
    const INTENT = String.raw`(?:plans?|planning|try|tries|trying|aims?|aiming|seeks?|seeking|agrees?|agreeing|wants?|needs?|hopes?|hoping|intends?|attempts?|attempting|prepares?|preparing|arranges?|arranging|decides?|deciding|chooses?|choosing|works?|working)`;
    const CO_VERB = String.raw`coordinat(?:e|es|ing)\b`;
    const CO_PART = String.raw`coordinated\b`;
    const ABSTRACT_COORD = new RegExp(
      String.raw`\b${ABSTRACT_PLAYER}(?:\s+${AUX})*(?:\s+${CO_VERB}|(?:\s+${INTENT})(?:\s+(?:to|how|on|whether))*(?:\s+${CO_VERB}|\s+(?:a|an|the|their)\s+${CO_PART}))`, 'i');
    // A WEAKER CLAIM FALSIFIED BY A WEAKER CONDITION. "Both want to coordinate"
    // (COORD_TALK, below) asserts the game IS a coordination game, which needs
    // two matching equilibria to be true. "The two players coordinate their
    // choices" asserts only that agreeing is what equilibrium play produces —
    // true as soon as ANY pure equilibrium sits on a matching pair. So this
    // screen fires only when NONE does, which is strictly narrower than
    // `!matchingShape` and keeps the issue string literally true of the game.
    // Deliberately narrower: on the 635-draw corpus `!matchingShape` would also
    // have rejected three scenarios whose single pure equilibrium IS a matching
    // pair, under an issue string that was false about those games.
    if (diag === 0 && ABSTRACT_COORD.test(desc) && !NEGATED.test(desc)) {
      issues.push('description says the two players coordinate their choices, but no pure equilibrium of this game sits on a matching pair');
    }
    if (!matchingShape && COORD_TALK.test(desc) && !NEGATED.test(desc)) {
      // The wording had to change with the predicate. It used to read "do not
      // sit on matching OR MISMATCHING pairs", which was true of the old
      // `||` condition and is now false of the commonest case this screen
      // catches — an all-MISMATCH game, whose equilibria do sit on mismatching
      // pairs. An issue string is a claim about the game like any other.
      //
      // "its pure equilibria do not all sit on matching pairs" is ALSO false
      // of a game with exactly ONE pure equilibrium that IS on the matching
      // diagonal (Prisoner's Dilemma's unique NE happens to land there by an
      // accident of option ordering) — "all" of one thing that matches is
      // vacuously true, so the old string denied something true. The real
      // reason COORD_TALK is rejected there is the one this file's own comment
      // above states: "asserts the game IS a coordination game, which needs
      // TWO matching equilibria to be true" — a lone equilibrium is dominant-
      // strategy convergence, not a coordination problem with a shape to pick
      // between. Phrased on that requirement, the string is true whether
      // `matchingShape` is false for having too few equilibria or for having
      // the wrong ones.
      issues.push('description frames the game as coordination (matching the opponent), but this game does not have multiple pure equilibria that all sit on matching pairs');
    }
    // The mirror case (C13 draw 25): a pure COORDINATION game — every pure
    // equilibrium on the matching diagonal — described as one where you want
    // to counter or avoid the opponent's choice. The original screen exits as
    // soon as the game is coordination-shaped, so this framing had no check at
    // all. Only fired when the matching diagonal is the WHOLE equilibrium set,
    // so games that genuinely reward mismatching somewhere are untouched.
    const ANTI_TALK = /\b(?:(?:incentive|reason|want|wants|need|needs|try|tries|prefer|prefers|better|best)\s+to\s+(?:counter|mismatch|differ|avoid\s+match\w*|do\s+the\s+opposite|choose\s+the\s+opposite|go\s+the\s+other\s+way|pick\s+differently)|anti[- ]coordination|(?:want|wants|prefer|prefers)\s+(?:to\s+)?(?:the\s+)?opposite\b|avoid\s+(?:matching|the\s+same)\b)/i;
    if (pure.length >= 2 && diag === pure.length && ANTI_TALK.test(desc) && !NEGATED.test(desc)) {
      issues.push('description frames the game as anti-coordination (countering the opponent), but every pure equilibrium sits on a matching pair');
    }
  }

  // INTEREST ALIGNMENT, which is a different question from equilibrium shape.
  // The rules above ask where the equilibria SIT; these ask whether the two
  // players' interests are aligned or opposed, and the matrix answers that
  // EXACTLY — no tolerance, no equilibrium computation, nothing to tune:
  //
  //   constant-sum   a+b is the same in all four cells: one side's gain is
  //                  precisely the other's loss, in every outcome.
  //   common interest a == b in every cell: the two never disagree about
  //                  anything, so there is nothing to compete over.
  //   flat           a player's payoff does not move with the opponent's
  //                  column at all, so that opponent cannot affect it.
  //
  // That exactness is what makes these shippable: the screens CANNOT fire on an
  // ordinary matrix however the sentence is worded, so the false-positive risk
  // is bounded by the matrix rather than by the vocabulary. Measured reach on
  // 890 stored draws: 0 for all three. (The corpus is if anything pessimistic —
  // 382 of its 890 games are constant-sum, because the adversarial stakes
  // corpora are matching-pennies-shaped. Real user matrices are far less often
  // exactly constant-sum, so these fire even less in production.)
  {
    const near0 = (x: number, y: number) => Math.abs(x - y) < 1e-9;
    // Negation guard. The NEGATED constant above is scoped to
    // incentive/reason/want/need and does not reach this vocabulary, so these
    // rules carry their own.
    //
    // Scoped to the phrase's OWN CLAUSE, not the paragraph and not a fixed
    // character window. A blanket scan switches the rule off whenever any "not"
    // appears anywhere; a fixed window reaches back across the full stop into
    // the previous sentence, which is the same bug in miniature — the unit test
    // caught exactly that, on "The display is not yet booked. A store and a
    // restorer work together toward the same goal." Negation binds inside its
    // clause, so the lookback stops at the last sentence or clause break.
    //
    // EVERY OCCURRENCE, NOT THE FIRST. This read `re.exec(desc)` and computed the
    // lookback from match 1 alone, so ONE negated early mention switched the whole
    // rule off and a later genuine assertion walked through. All three rules below
    // share this helper, so the defect was never specific to the shared-goal arm:
    //
    //   "They do NOT work together on scheduling. Two hauliers pick a lane, and
    //    the firms work together toward the same goal."     <- passed, constant-sum
    //
    // A rule that under-fires on a shape a model can produce is not a gate, so this
    // is fixed rather than priced away.
    //
    // PRICED BEFORE IT WAS TAKEN, because the change can only ever fire MORE and
    // every rule in this campaign that got more eager over-fired on ordinary
    // English. Cost across every corpus held: 0 of 5,432 unique descriptions, each
    // run through the REAL validateScenario against matrices satisfying each rule's
    // precondition by construction (constant-sum, common-interest, flat) so the
    // matrix gate could not mask the text. 41 of those descriptions fire under a
    // forced matrix, and DELETING this guard outright moves none of them — which is
    // the real finding: no description in any corpus contains a NEGATED occurrence
    // of this vocabulary at all, so the first-match-only bug was pure latent
    // under-fire and the guard has never been load-bearing on real output.
    //
    // Measuring on the corpora AS STORED would have proved nothing: no draw there
    // pairs the vocabulary with a qualifying matrix, so an over-eager control also
    // showed a zero delta. Forcing the matrix is what made the instrument able to
    // move at all.
    //
    // TWO ADVERSARIAL SHAPES DO FLIP, and both are a PRE-EXISTING false positive
    // losing an accidental shield rather than a new class: "The two firms do not
    // work together toward the same goal; they work together only on the loading
    // rota." That second mention is cooperation on an ACTIVITY, which the
    // SHARED_GOAL comment below deliberately tolerates — and the shipped rule
    // ALREADY fires on that sentence when no negation precedes it (verified both
    // ways). The leading negation was never the reason it was safe.
    const NEGATION_MARKER = /\b(?:no|not|never|neither|nor|without|rather\s+than|far\s+from|cannot)\b|n['\u2019]t\b/i;
    const negatedBefore = (re: RegExp) => {
      const all = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      for (const m of desc.matchAll(all)) {
        const before = desc.slice(0, m.index);
        const cut = Math.max(before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf('!'), before.lastIndexOf('?'));
        const clause = before.slice(cut + 1).slice(-60);
        // One unnegated occurrence is an assertion; later negated ones cannot
        // take it back. Callers guard with `RE.test(desc)`, so the no-match case
        // never reaches here.
        if (!NEGATION_MARKER.test(clause)) return false;
      }
      return true;
    };
    const k = g.a11 + g.b11;
    const constantSum = near0(g.a12 + g.b12, k) && near0(g.a21 + g.b21, k) && near0(g.a22 + g.b22, k);
    const commonInterest = near0(g.a11, g.b11) && near0(g.a12, g.b12)
      && near0(g.a21, g.b21) && near0(g.a22, g.b22);
    const aFlat = near0(g.a11, g.a12) && near0(g.a21, g.a22);
    const bFlat = near0(g.b11, g.b21) && near0(g.b12, g.b22);

    // A SHARED GOAL, asserted on a game where the payoffs are exactly opposed.
    // Deliberately NOT the word "coordinating", which is the trap here: 103 of
    // 890 real draws pair some form of "coordinat*" with a constant-sum matrix
    // (38 with the tight "are coordinating" form), and they read as perfectly
    // good output — "An antique store and a restoration company are
    // coordinating a new display", then two independent choices. Parties who
    // cooperate on an activity while competing over its terms are ordinary, and
    // the corpus cannot separate them from RED 1's probe, which has the same
    // shape. So that arm is LEFT OPEN, priced, rather than shipped at a 4-12%
    // cost. What is gated is only the assertion of a shared PAYOFF interest,
    // which constant-sum refutes outright.
    const SHARED_GOAL = /\b(?:work(?:s|ing)?\s+together|the\s+same\s+goal|an?\s+shared\s+goal|common\s+goal|mutual\s+benefit|both\s+benefit|jointly\s+benefit|shared\s+interests?|same\s+interests?|for\s+their\s+mutual\b)/i;
    if (constantSum && !commonInterest && SHARED_GOAL.test(desc) && !negatedBefore(SHARED_GOAL)) {
      issues.push('description says the two players share a goal, but the matrix is constant-sum: one player gains exactly what the other loses in every outcome');
    }

    // The mirror: rivalry asserted where the two players' payoffs are IDENTICAL
    // in every cell, so they never disagree about anything and there is nothing
    // to win from each other. `competing/rival/contest` alone is 1.57% of real
    // draws and legitimate almost everywhere — it is the common-interest matrix
    // that makes it false, and that matrix holds in 76 of 890.
    // `rivals` only as a PREDICATE NOUN ("the two are rivals"), never
    // attributively. The first version had a bare `rivals?\b` and RED 1's newer
    // corpus caught it rejecting two real draws — "B is a RIVAL fisherman
    // choosing between Open Fish and Keep Fish" and "A RIVAL event
    // coordinator…". There the word names WHO THE ACTOR IS, exactly the
    // job-title-is-not-a-claim lesson the F1 screen above is built on, and
    // which this file's own comment warned about two rules earlier. Two rival
    // firms can face a decision where their interests happen to align
    // perfectly; that is a coherent scene, not a false statement about the
    // game. Every other member already requires a preposition or an object for
    // the same reason ("competing FOR", "fight OVER"), so only this one leaked.
    const RIVALRY = /\b(?:fight(?:s|ing)?\s+(?:for|over)|compet(?:e|es|ing)\s+(?:for|over|against)|are\s+rivals\b|\brivalry\b|battl(?:e|es|ing)\s+(?:for|over)|outbid|beat\s+the\s+other|at\s+odds\b|opposed\s+interests|conflicting\s+interests)/i;
    if (commonInterest && RIVALRY.test(desc) && !negatedBefore(RIVALRY)) {
      issues.push('description frames the two players as rivals, but their payoffs are identical in every cell: they never disagree about any outcome');
    }

    // "B's decision determines A's outcome" where A's payoff is the same in
    // both of B's columns. The dominant-strategy rules above catch a related
    // claim, but only when a player HAS a dominant strategy; a flat payoff row
    // is a different and stronger fact.
    //
    // THE OLD COMMENT HERE CLAIMED A SAFEGUARD THIS RULE DID NOT HAVE, and the
    // correction is the point. It said the corpus's constant "their choices
    // determine the payoffs" closer was "untouched, and asserted as a control".
    // It was untouched by ACCIDENT: `payoffs` is in the outcome-noun list, but
    // the recorded control sentence used `returns`, which was not — swap one
    // synonym and the control fails. Measured, the JOINT form is rejected today:
    //
    //   REJECT  "Their choices determine the outcome for the season."
    //   REJECT  "Together their decisions determine the result of the season."
    //   REJECT  "the two decisions determine the outcome of the season."
    //
    // All three are TRUE OF EVERY 2x2 GAME by construction. The predicate tested
    // was "a determining verb within 40 characters of an outcome noun"; the
    // claim the issue string attributes is "ONE PLAYER'S choice determines the
    // outcome". Those are different sentences, and the gap between them is the
    // defect — a rule that punishes a true statement while describing it as a
    // false one. 4 of 9,496 gate-passing descriptions carry the vocabulary and
    // THREE of the four are the joint form.
    //
    // The fix is a real safeguard rather than a lucky word list: the determining
    // subject must not be JOINT. "Their", "both", "the two", "these", "jointly",
    // "together", "the combination" and "the pair of" all mark a statement about
    // the PAIR, which is exactly the sentence that is true of any matrix. What
    // remains is the singular attribution the rule was written for.
    //
    // `who` names the player whose payoff is FLAT — the fact that makes the
    // sentence false — not whoever the sentence happens to name, and the wording
    // now says so instead of implying the two are the same player.
    const DETERMINES = /\b(?:determines?|dictates?|drives?|controls?|sets?)\b[^.;]{0,40}?\b(?:outcome|payoff|return|result|position)\b|\b(?:outcome|payoff|return|result)\b[^.;]{0,30}?\b(?:is|are)\s+determined\s+by\b/i;
    /** A subject that names the PAIR: the claim is then true of any matrix. */
    const JOINT_SUBJECT = /\b(?:their|both|the\s+two|these|jointly|together|combination|combined|the\s+pair\s+of|each\s+other)\b/i;
    const detSentences = desc.split(/(?<=[.!?])\s+|;\s+/).filter((x) => DETERMINES.test(x));
    // One singular, UNNEGATED attribution is a claim; an earlier joint sentence
    // cannot excuse it, and a later negated one is not the claim at all — reusing
    // the whole-description `negatedBefore(DETERMINES)` here would ask "is EVERY
    // DETERMINES occurrence negated", which a truthful, unnegated joint opener
    // sentence always fails, wrongly rejecting a later singular sentence that IS
    // properly negated ("...determine the outcome. B's decision does not
    // determine the result."). Negation is checked per sentence instead.
    const singularDet = detSentences.some((x) => {
      if (JOINT_SUBJECT.test(x)) return false;
      const m = DETERMINES.exec(x);
      return !!m && !NEGATION_MARKER.test(x.slice(0, m.index).slice(-60));
    });
    if ((aFlat || bFlat) && singularDet) {
      const who = aFlat ? 'A' : 'B';
      issues.push(`description says one player's choice determines the outcome, but player ${who}'s payoff is flat — it is the same whichever option the opponent takes`);
    }
  }
  for (const m of desc.matchAll(/(?:\bE\[[AB]\]|\b[AB])\s*[=≈≃~]\s*(-?\d+(?:\.\d+)?)/g)) {
    const v = Number(m[1]);
    if (!Number.isFinite(v)) continue;
    if (!declared.some((a) => Math.abs(a - v) <= Math.max(0.05, Math.abs(a) * 0.02))) {
      issues.push(`description cites ${m[0].replace(/\s+/g, ' ')} but no declared cellCitation covers it`);
    }
  }
  // Payoff-like numbers attached to an outcome verb ("gets only 2", "receives
  // 7", "earns -3") are citations too — C2 draw 18 said "B gets … only 2 when
  // Inspect meets Publicize" (cell pays 0) with storyClaims null. Probabilities
  // and dimensions ("2x2", "0.5") are not payoffs and are skipped.
  //
  // THE LOOKAHEAD USED TO EXCLUDE A FULL STOP, which made a payoff number at the
  // END OF A SENTENCE invisible to the rule that exists to catch payoff numbers.
  // Measured through this function on an ANTI matrix with storyClaims null:
  //   "…and earns 9."                -> NOT SEEN
  //   "…and earns 9 for the season." -> caught
  //   "…and earns 9, then leaves."   -> caught
  //   "…and earns 9"                 -> caught
  // One keystroke, and it is the keystroke a model puts at the end of every
  // sentence. What the exclusion was actually protecting is decimals and
  // dimensions, so it now says exactly that: not a longer number, not a decimal
  // or thousands separator, not a dimension or a percentage. "earns 2.5 per run"
  // and "earns 100%" stay skipped; "earns 9." and "earns 12 tokens" are caught.
  //
  // LATENT AT RUNG 3, NOT DEAD. `scenarioIsClaimFree` rejects any description
  // containing a numeral before this rule can be the reason a draw is blocked,
  // so today the numeral screen carries it. The bug is reachable at rungs 0/1/2,
  // where the model writes the numbers itself — which is where the rung-3 exit
  // criterion points — and on that day nothing would have reported it, because a
  // rule that cannot see the defect simply returns clean. Found by ORACLE while
  // proving this rule unreachable at rung 3, not by looking for it.
  for (const m of desc.matchAll(/\b(?:gets?|receives?|earns?|pays?|scores?|collects?|nets?|loses?)\b[^.;\d−–-]{0,25}?([-−–]?\d+)(?!\d)(?![.,]\d)(?![×x%])/gi)) {
    const v = Number(m[1]);   // already normalised at the entry point
    if (!Number.isFinite(v)) continue;
    const allCells = [g.a11, g.a12, g.a21, g.a22, g.b11, g.b12, g.b21, g.b22];
    if (!declared.some((a) => Math.abs(a - v) <= 1e-9) && !(declared.length === 0 && allCells.some((a) => Math.abs(a - v) <= 1e-9) && false)) {
      issues.push(`description says a player ${m[0].trim().split(/\s+/)[0]} ${v} but no declared cellCitation covers ${v}`);
    }
  }

  return { ok: issues.length === 0, issues };
}

/**
 * Checks the PROSE's declared action-level claims against the solver.
 *
 * Closes the F2 finding: prose whose every number validated could still name
 * the wrong action beside a correct coordinate ("B plays Silent with
 * probability 1 (y=0)" when y=0 is the other column, observed live). Which
 * label a sentence names is a semantic judgement, so — as with storyClaims
 * and geometryClaims — the model declares the option INDEX it means and the
 * check is a lookup: an equilibriumAction (player, option) is true iff some
 * equilibrium gives that option positive probability (x is A's probability
 * of Row 1, y is B's of Col 1), and bestReplies use the same shared
 * comparison as the scenario gate.
 *
 * Kept OUTSIDE validateReport for the same reasons as validateScenario: the
 * eval's consistency metric must not shift, and the server decides the
 * consequence (retry once, then withhold the prose). Skipped on degenerate
 * games, where the continuum makes "the equilibrium action" ill-posed —
 * mirroring checkProse's coordinate skip.
 *
 * Residual (stated honestly): the gate catches a model that consistently
 * BELIEVES the wrong mapping (it declares what it wrote, the lookup fails —
 * the observed failure mode). A model that declares correctly while wording
 * the prose wrongly slips through; that mismatch is the semantic gap no
 * declared-claims design can close.
 */
export function validateProseClaims(
  claims: ProseActionClaims | null,
  rawProse: string,
  g: GamePayoffs,
  truth: NashEquilibrium[],
  degenerate: boolean,
  labels?: OptionLabels | null,
): ScenarioValidation {
  // ONE normalisation, here, for every check below. Deciding this per regex gave
  // seven sites seven different ideas of what a minus is, and the validators
  // failed in BOTH directions: three checks missed 100% of false claims written
  // with any unicode minus (measured 400/400 across 5 spellings), while the
  // comparative check, whose class omits U+2014/U+FF0D/U+2010, read "\u20144" as 4
  // and flagged 35% of TRUE claims as false. normalizeProseMinus explains why the
  // prose rule is deliberately narrower than the numeric-field one.
  const prose = normalizeProseMinus(rawProse);
  const issues: string[] = [];

  // Shape guards, not just null guards: a provider without strict structured
  // outputs (probed live with Phi-4) can return these fields as non-arrays,
  // and a crashed validator would 500 the route instead of failing the gate.
  const actionList = Array.isArray(claims?.equilibriumActions) ? claims.equilibriumActions : null;
  const replyList = Array.isArray(claims?.bestReplies) ? claims.bestReplies : null;
  if (claims && (actionList === null || replyList === null)) {
    issues.push('proseClaims fields are not arrays — malformed declaration shape');
  }

  // Undeclared-comparison screen — the dual of the scenario's wordless-
  // outcome screen, and the missing-declaration half of the declaration-
  // fidelity pair: a plain-BoS draw was SHOWN saying "B wants Tone 2 against
  // A's Talk" (both directions inverted) because proseClaims was null and a
  // null declaration passes vacuously. A sentence that pairs a preference
  // verb with an opponent frame IS a better-against claim; with no declared
  // bestReplies at all there is nothing to check it against, so it is
  // withheld as unverifiable (server retry as recovery). Exemption is any
  // non-empty bestReplies — partial coverage can't be mapped sentence-to-
  // entry, and the declared-set path is where compliance already lives.
  // With option labels available, a comparison the direction check can parse
  // and verify is no longer "unverifiable" — the screen only fires when the
  // label-aware parser found nothing to check (C6 draw 26: four true
  // conditional preferences withheld because bestReplies was empty).
  // With labels the label-aware parser is the judge of comparisons; the
  // screen is the pre-parser stopgap and only applies when labels are absent
  // (C7 draw 22: a true "tradeoff … depending on how much weight B puts on
  // Col 1" sentence withheld by the screen with nothing for the parser to read).
  if (labels && prose) issues.push(...validateProseDirections(prose, labels, g));
  if ((replyList ?? []).length === 0 && prose && !labels) {
    const VERB = /\b(?:prefers?|wants?|favou?rs?|does\s+(?:best|better)|works\s+(?:best|better)|best\s+(?:response|reply|move|option)|best\s+off|better\s+off)\b/i;
    const FRAME = /\b(?:against|versus|vs\.?|when\s+(?:the\s+opponent|[AB])\b|if\s+(?:the\s+opponent|[AB])\b|no\s+matter\s+(?:what|whether|which))\b/i;
    for (const sentence of prose.split(/(?<=[.!?])\s+/)) {
      if (VERB.test(sentence) && FRAME.test(sentence)) {
        issues.push(
          `prose makes a better-against claim ("${sentence.trim().slice(0, 90)}…") but declares no bestReplies — unverifiable`,
        );
        break;
      }
    }
  }

  // Statements the declared claims cannot carry, read from the prose itself.
  if (prose) {
    // S28: read what the prose asserts ("It is not true that there is no pure equilibrium" asserts one; "One might think…" nothing).
    const sent = sentential(prose, labels, g), said = sent.text;
    if (!labels) issues.push(...sent.issues, ...equilibriumPredicates(said, g).issues, ...pureNounPredicates(said, g).issues);
    const pureCount = truth.filter((t) => t.type === 'pure').length;
    for (const m of said.matchAll(/\b(?:there\s+(?:is|are)(?:\s+not|n['’]t)?|(?:the\s+)?game\s+(?:has|does(?:\s+not|n['’]t)?\s+have))\s+(?:(exactly|only|at\s+least|at\s+most|(?:no\s+)?more\s+than|(?:no\s+)?fewer\s+than)\s+)?(zero|one|two|three|four|five|\d+)\s+pure(?:-strategy)?\s+(?:nash\s+)?equilibri(?:um|a)\b(?:\s+here|\s+in\s+this\s+game)?(?=\s*(?:[.;:!?]|$)|\s*,\s*(?:and|but|so)\b)/gi)) {
      const count = /\d/.test(m[2]) ? Number(m[2]) : ['zero', 'one', 'two', 'three', 'four', 'five'].indexOf(m[2].toLowerCase()), bound = m[1]?.toLowerCase().replace(/\s+/g, ' ');
      const denied = /\bnot\b|n['’]t\b/i.test(m[0]), yes = bound === 'at least' || bound === 'no fewer than' ? pureCount >= count : bound === 'at most' || bound === 'no more than' ? pureCount <= count : bound === 'more than' ? pureCount > count : bound === 'fewer than' ? pureCount < count : pureCount === count;
      if (yes === denied) issues.push(`prose ${denied ? 'denies' : 'asserts'} ${bound ?? 'exactly'} ${count} pure equilibria, but the solver lists ${pureCount}`);
    }
    // "gives both A and B a payoff of 1" — a joint payoff statement must name
    // a cell where both players actually receive that value (L2 case 9).
    // TWO false-positive sources, both measured: this check flagged 21 of the
    // 4,462 training golds and produced L15's only correct-withheld.
    //  (a) "both" often binds the ACTION, not the payoff, and the sentence then
    //      goes on to give the two payoffs SEPARATELY: "the corner where A and B
    //      both choose Automate, giving payoffs 3 and 9" was read as "both
    //      receive 3". So if a DIFFERENT figure follows in the same clause, the
    //      sentence is stating a pair, not a joint value — not this check's business.
    //  (b) the unicode minus again: "giving payoffs of −1 and −5" (L15) captured
    //      1 rather than −1, because U+2212 is not the ASCII hyphen the pattern
    //      expects and passes straight through the gap class. Normalise first.
    const flat = said.replace(/[\u2212\u2013\u2012\u2014]/g, '-');
    for (const m of flat.matchAll(/\b(?:both|each)\b[^.;]{0,60}?\b(?:payoffs?|receives?|gets?|earns?)\b[^.;\d-]{0,20}?(-?\d+(?:\.\d+)?)/gi)) {
      const v = Number(m[1]);
      if (!Number.isFinite(v)) continue;
      //  (d) the figure belongs to an OPTION NAME, not to a payoff: "for both of
      //      B's possible columns, A gets a higher payoff by choosing Row 2 over
      //      Row 1" and "A and B both get pinned to Row 2 and Col 2" both had
      //      the 2 of "Row 2" read as a joint payoff (2 of nano's 213 rows —
      //      a 0.94% correct-withheld). Guard (a) cannot see these: in the
      //      second, BOTH figures are 2, so no differing figure follows.
      const before = flat.slice(0, (m.index ?? 0) + m[0].length - m[1].length);
      if (/\b(?:row|col|column|option|strategy|action|choice|player|profile)\s+$/i.test(before)) continue;
      const tail = flat.slice((m.index ?? 0) + m[0].length).split(/[.;]/)[0].slice(0, 60);
      const next = tail.match(/(?:\band\b|,|\/|\bversus\b|\bvs\.?\b)[^\d-]{0,25}(-?\d+(?:\.\d+)?)/i);
      if (next && Math.abs(Number(next[1]) - v) > 1e-9) continue;   // a PAIR was stated, not a joint value
      //  (c) "both" can range over ONE PLAYER'S TWO OPTIONS rather than over the
      //      two players — "both processes give the factory the same payoff of
      //      -1", "Broadcast and Stay Silent both give the controller a payoff
      //      of 0". Those are TIE sentences, and true ones (3 more golds). The
      //      tell is grammatical and decidable: "both" is the GIVER, with a
      //      single named recipient after the verb, so it is not the receiver.
      //      A real joint claim puts the verb first — "gives both A and B a
      //      payoff of 1" — leaving no giving verb between "both" and the figure.
      // G3: "Both players get 0 at X and Y? No: …" asks the figure and denies it.
      if (/^[^.;!?]*\?\s*no\b/i.test(flat.slice((m.index ?? 0) + m[0].length))) continue;
      if (/\b(?:both|each)\b[^.;]{0,60}?\b(?:gives?|giving|yields?|pays?|leaves?)\b[^.;]{0,30}?\b(?:payoffs?|receives?|gets?|earns?)\b/i.test(m[0])) continue;
      // N9: "at that mix both options earn 0.727" is one player's tie as well, with the option as the earner.
      if (/^(?:both|each)\s+(?:options?|choices?|actions?|strateg(?:y|ies)|rows?|columns?|routes?)\b/i.test(m[0])) continue;
      // P1: "with both choosing Wait and Hold, A earns 1" pays A alone; "with both on North, A earns 1" is held to A's payoff there.
      const solo = /,\s+(?:(?:player\s+)?([AB])(?:['’]s)?\s+(?:\w+\s+)?(?:payoff|receives|gets|earns)|it\s+(?:receives|gets|earns))\b/i.exec(m[0]);
      if (solo) {
        const o = labels?.row1?.trim().toLowerCase() !== labels?.col1?.trim().toLowerCase() || labels?.row2?.trim().toLowerCase() !== labels?.col2?.trim().toLowerCase() || /^\s*(?:less|more|fewer|higher|lower|points?)\b/i.test(tail) ? []
          : ([[labels?.row1, labels?.row2], [labels?.row2, labels?.row1]] as const).flatMap(([l, x], i) => (l?.trim() && new RegExp(String.raw`^both\s+(?:choosing|choose|playing|play|on|at|in|using|use|picking|pick|taking|take)\s+(?:the\s+)?(?:${briefPattern(l, x)}),`, 'i').test(m[0]) ? [(i + 1) as 1 | 2] : []));
        const pay = solo[1] ? [solo[1].toUpperCase() === 'A' ? cellAOf : cellBOf] : [cellAOf, cellBOf], paid = (q: 1 | 2, c: 1 | 2) => pay.some((f) => Math.abs(f(g, q, c) - v) < 1e-9);
        if (o.length === 1 ? !paid(o[0], o[0]) : !solo[1] && !([1, 2] as const).some((q) => paid(q, 1) || paid(q, 2))) issues.push(`prose pays ${solo[1] ?? 'one player'} ${v} where both choose ${o.length ? `option ${o[0]}` : 'their options'}, but no such cell does`);
        continue;
      }
      const cells = [[g.a11, g.b11], [g.a12, g.b12], [g.a21, g.b21], [g.a22, g.b22]];
      if (!cells.some(([a, b]) => Math.abs(a - v) < 1e-9 && Math.abs(b - v) < 1e-9)) {
        issues.push(`prose says both players receive ${v}, but no cell pays (${v}, ${v})`);
      }
    }
  }

  // Degenerate games used to take a separate "best reply at either end of the indifferent axis" rule. It assumes
  // FULL indifference; `degenerate` also covers partial ties, where it admitted options no equilibrium plays
  // (int[-9,9]: 787 of 15,000 games). equilibriumSet below is exact on every shape, so it decides every game.
  if (claims) {
    for (const a of actionList ?? []) {
      if ((a.player !== 'A' && a.player !== 'B') || !isOpt12(a.option)) {
        issues.push(`equilibrium-action claim is malformed (player=${a.player}, option=${a.option})`);
        continue;
      }
      // Valid iff SOME equilibrium gives this option positive probability.
      // The calibration pilot showed the model declares entries for
      // mixed-probability statements too ("A plays Row 1 with probability
      // 0.8" → declares (A, 1)); a pure-NE-only rule demoted every mixed
      // game — 100% false positives. Positive-probability semantics keep
      // full power where it matters (a pure NE at x=0 still refuses (A, 1),
      // which is the live Silent/Broadcast catch) and never punish a true
      // statement about a mixed equilibrium, where both options are played.
      // Read positive probability off the EXACT equilibrium set, not off
      // `truth`. `computeAllNE` enumerates corners and is documented incomplete
      // on tie games, and the `degenerate` flag above only catches FULL
      // indifference — so a PARTIAL tie (weak dominance) produces a continuum
      // that neither sees. On {a11:1,a12:0,a21:0,a22:1,b11:0,b12:1,b21:0,b22:0}
      // the set is the segment x=0, y in [0,0.5]: B's option 1 really is played
      // with probability up to 0.5, while `computeAllNE` reports only the point
      // (0,0) and the claim was withheld. 2,624 such withholdings in a 53,512-
      // rendering sweep of the deterministic renderer's own true output.
      // Identical to the old test wherever the set is points (x0 === x1), so
      // the live Silent/Broadcast catch is preserved: a pure NE at x=0 gives
      // rect x1 = 0 and still refuses (A, 1).
      const rects = equilibriumSet(g);
      const matches = rects.some((r) => {
        const [lo, hi] = a.player === 'A' ? [r.x0, r.x1] : [r.y0, r.y1];
        // Exactly positive: the rects are exact, and `> 1e-3` refused true claims at x* = 2e-5 with
        // "every equilibrium gives that option probability 0".
        return (a.option === 1 ? hi : 1 - lo) > 0;
      });
      if (!matches) {
        issues.push(
          `prose says ${a.player} plays option ${a.option} at an equilibrium, but every equilibrium gives that option probability 0`,
        );
      }
    }
  }
  issues.push(...bestReplyIssues(replyList ?? [], g, 'prose'));
  return { ok: issues.length === 0, issues };
}

export function validateReport(rawReport: LlmReport, g: GamePayoffs): ValidationResult {
  // ONE normalisation, here, for every check below. Deciding this per regex gave
  // seven sites seven different ideas of what a minus is, and the validators
  // failed in BOTH directions: three checks missed 100% of false claims written
  // with any unicode minus (measured 400/400 across 5 spellings), while the
  // comparative check, whose class omits U+2014/U+FF0D/U+2010, read "\u20144" as 4
  // and flagged 35% of TRUE claims as false. normalizeProseMinus explains why the
  // prose rule is deliberately narrower than the numeric-field one.
  const report: LlmReport = typeof rawReport?.prose === 'string'
    ? { ...rawReport, prose: normalizeProseMinus(rawReport.prose) }
    : rawReport;
  const checks: string[] = [];
  const mismatches: Mismatch[] = [];

  // Shape guard: a provider that ignores the schema (probed live with
  // Phi-4-mini — suggestedScenario as a bare string, no claimedEquilibria at
  // all) must fail validation, not crash the route. Everything below assumes
  // claimedEquilibria is an array and prose a string.
  if (!Array.isArray(report.claimedEquilibria) || typeof (report.prose ?? '') !== 'string') {
    return {
      ok: false,
      checks: ['FAIL: report shape is malformed (claimedEquilibria missing or not an array)'],
      mismatches: [{
        kind: 'omitted',
        claimed: null,
        expected: null,
        detail: 'report shape is malformed — no claim list to validate',
      }],
    };
  }

  const truth = computeAllNE(g);
  const indifference = computeIndifference(g);
  // Mixed-equilibrium template beside pure-only claims (C7 draw 18: "each
  // player picks a strategy that makes the other indifferent", then two pure
  // corners at which nobody is indifferent). Judged against what the report
  // itself claims, not against the solver: the game may have a mixed
  // equilibrium the report never mentions.
  if (typeof report.prose === 'string'
    && /\b(?:makes?|making|leaves?|leaving|keeps?|keeping|holds?|holding|renders?)\s+(?:the\s+)?(?:other|opponent|rival)(?:\s+(?:player|side|firm|party))?\s+(?:exactly\s+|precisely\s+)?indifferent\b/i.test(report.prose)
    && !report.claimedEquilibria.some((c) => c.type === 'mixed' || c.type === 'continuum') && !indifference.any) {
    mismatches.push({ kind: 'prose-bad-coordinate', claimed: null, expected: null, detail: 'prose says a player mixes to make the other indifferent, but the report claims only pure equilibria' });
    checks.push('FAIL prose: mixing-to-indifference template beside pure-only equilibria');
  }
  // A player with flat payoffs is indifferent between their own actions, so a
  // whole line (or the entire square) is in equilibrium. computeAllNE only
  // enumerates the CORNERS of that set, never its interior — so for these games
  // the solver's list is incomplete by construction, and each claim is checked
  // by the regret oracle alone instead of against that list.
  //
  // The trigger is indifference itself, NOT an empty solver list: an indifferent
  // player always yields at least one corner NE, so `truth.length === 0` here is
  // a dead condition (verified over millions of games). computeAllNE is normally
  // non-empty for a degenerate game; its corners are simply subsumed by the
  // continuum and ignored below.
  //
  // RED-MATH-8/002: this used to be `indifference.any` — TRUE only for FULL
  // indifference — while report.ts's `buildGroundingPayload` (RED-MATH-7/001,
  // #101) already used the wider `hasEquilibriumContinuum` test for the exact
  // same question. On the 14.20% of small-integer games that are a PARTIAL
  // tie (a continuum exists but neither player is indifferent everywhere),
  // the two files disagreed: report.ts told the model to emit a single
  // `'continuum'` claim, and this flag being false meant every such claim
  // failed here as `wrong-type` (should have been the corner's own
  // pure/mixed type, which no `'continuum'`-typed claim can ever match) PLUS
  // every corner as `omitted` — a compliant report had no way to pass,
  // 100% of 56,805 predicate hits in a 400k-game sweep. Both files now share
  // one function.
  const degenerate = hasEquilibriumContinuum(g);
  // RED-MATH-8/001: a continuum and a DISJOINT isolated equilibrium can
  // coexist on the same game — `continuumComps` is what the per-claim and
  // completeness checks below use to tell "this exact coordinate is really
  // on the continuum" from "this is a separate, isolated point that must be
  // validated against the solver's corner list like any non-degenerate
  // claim," per COORDINATE rather than per game.
  const continuumComps = continuumComponents(g);
  let claimedContinuum = false;

  // Per-game regret tolerances (see REGRET_COORD_SLACK above): each scales with
  // the payoff swing that turns a rounded coordinate into nonzero regret.
  const tolA = regretTol(g.a11 - g.a12 - g.a21 + g.a22);
  const tolB = regretTol(g.b11 - g.b21 - g.b12 + g.b22);

  checks.push(
    degenerate
      ? `solver: continuum of equilibria (degenerate; ${truth.length} corner${truth.length === 1 ? '' : 's'} enumerated)`
      : `solver: ${truth.length} equilibri${truth.length === 1 ? 'um' : 'a'}`,
  );

  const matchedTruth = new Set<number>();

  for (const claim of report.claimedEquilibria) {
    // --- range ---------------------------------------------------------
    if (!inUnitSquare(claim)) {
      mismatches.push({
        kind: 'out-of-range',
        claimed: claim,
        expected: null,
        detail: `${fmt(claim)} is outside the unit square`,
      });
      checks.push(`FAIL ${fmt(claim)}: out of range`);
      continue;
    }

    // --- key 1: independent regret oracle -------------------------------
    const rA = regretA(claim.x, claim.y, g);
    const rB = regretB(claim.x, claim.y, g);
    if (Math.abs(rA) > tolA || Math.abs(rB) > tolB) {
      mismatches.push({
        kind: 'nonzero-regret',
        claimed: claim,
        expected: null,
        detail: `${fmt(claim)} has regret A=${rA.toPrecision(3)}, B=${rB.toPrecision(3)}; not an equilibrium`,
      });
      checks.push(`FAIL ${fmt(claim)}: nonzero regret`);
      continue;
    }

    // --- key 2: the solver lists it -------------------------------------
    // RED-MATH-8/001 + RED-MATH-8/002: whether THIS coordinate is "on the
    // continuum" is decided per CLAIM, not per game — a game can have a
    // continuum component and a separate, disjoint isolated equilibrium at
    // the same time, and report.ts now instructs the model to claim the
    // isolated point separately (typed 'pure'/'mixed', validated against
    // the solver's corner list exactly like a non-degenerate claim) rather
    // than folding it into the continuum's single "pick any of these"
    // claim. A non-degenerate game has `continuumComps.length === 0`, so
    // this always falls through to the corner-matching logic below,
    // unchanged from before.
    const onContinuum = claimOnContinuum(continuumComps, claim.x, claim.y);
    if (onContinuum) {
      if (claim.type !== 'continuum') {
        mismatches.push({
          kind: 'wrong-type',
          claimed: claim,
          expected: null,
          detail: `${fmt(claim)} sits on a continuum of equilibria but was labelled '${claim.type}'`,
        });
        checks.push(`FAIL ${fmt(claim)}: should be 'continuum'`);
      } else {
        checks.push(`ok ${fmt(claim)}: on the equilibrium continuum`);
        claimedContinuum = true;
      }
      continue;
    }

    // A mixed NE can sit within COORD_TOL of a pure corner (payload "more than 0.999"): first-match bound the
    // mixed claim to the corner, failing a correct report as wrong-type + omitted. Prefer the same-type candidate.
    // Pure corners are 1 apart and there is one mixed NE, so a cluster holds at most one of each type.
    const near = truth.flatMap((t, i) => (coordsMatch(t, claim) ? [i] : []));
    const idx = near.find((i) => truth[i].type === claim.type) ?? near[0] ?? -1;
    if (idx === -1) {
      mismatches.push({
        kind: 'not-in-solver',
        claimed: claim,
        expected: null,
        detail: `${fmt(claim)} has zero regret but the solver does not list it`,
      });
      checks.push(`FAIL ${fmt(claim)}: not in solver output`);
      continue;
    }

    matchedTruth.add(idx);
    if (truth[idx].type !== claim.type) {
      mismatches.push({
        kind: 'wrong-type',
        claimed: claim,
        expected: truth[idx],
        detail: `${fmt(claim)} is '${truth[idx].type}' but was labelled '${claim.type}'`,
      });
      checks.push(`FAIL ${fmt(claim)}: wrong type`);
    } else {
      checks.push(`ok ${fmt(claim)}: ${claim.type}, verified by solver and regret`);
    }
  }

  // --- completeness -----------------------------------------------------
  // A report that silently drops an equilibrium is wrong in the way that
  // matters most for a teaching tool, so omissions fail the report.
  //
  // RED-MATH-8/001: this generalises the old degenerate/non-degenerate split
  // into one rule that handles a continuum coexisting with disjoint isolated
  // points — the continuum itself must be claimed (once, correctly), and
  // every solver corner NOT covered by the continuum must be individually
  // claimed and matched, exactly like a non-degenerate game. On a game with
  // no continuum at all (`continuumComps` empty), no truth entry is ever
  // "covered by the continuum", so this is byte-identical to the old
  // `!degenerate` branch.
  if (continuumComps.length > 0 && !claimedContinuum) {
    mismatches.push({
      kind: 'omitted',
      claimed: null,
      expected: null,
      detail: 'game has a continuum of equilibria; the report claims none',
    });
    checks.push('FAIL: omitted the equilibrium continuum');
  }
  truth.forEach((t, i) => {
    if (continuumComps.some((r) => pointInRect(r, t.x, t.y))) return; // the continuum claim above covers this one
    if (!matchedTruth.has(i)) {
      mismatches.push({
        kind: 'omitted',
        claimed: null,
        expected: t,
        detail: `solver found ${t.type} equilibrium ${fmt(t)}; the report omits it`,
      });
      checks.push(`FAIL: omitted ${fmt(t)}`);
    }
  });

  // Prose checks run last and are opt-out (NASH_PROSE_CHECKS=0) so their effect
  // on the consistency metric can be measured in isolation — a new check that
  // silently changes the number it reports is indistinguishable from a model
  // regression, which is the failure this harness exists to avoid.
  if (process.env.NASH_PROSE_CHECKS !== '0') {
    const proseIssues = checkProse(report.prose, g, truth, continuumComps);
    for (const issue of proseIssues) {
      mismatches.push(issue);
      checks.push(`FAIL prose: ${issue.detail}`);
    }
    if (proseIssues.length === 0) checks.push('ok prose: no invented values or false claims');
  }

  // Same opt-out treatment as the prose checks, and for the same reason: these
  // are new, they feed the consistency metric, and a metric that shifts for an
  // unknown reason is worth less than one that can be measured with the new
  // checks held out.
  if (process.env.NASH_GEOMETRY_CHECKS !== '0') {
    const geoIssues = checkGeometry(report.geometryClaims, g);
    for (const issue of geoIssues) {
      mismatches.push(issue);
      checks.push(`FAIL geometry: ${issue.detail}`);
    }
    if (geoIssues.length === 0) {
      checks.push(
        report.geometryClaims
          ? 'ok geometry: declared shape matches the computed surfaces'
          : 'ok geometry: no geometric claims declared',
      );
    }
  }

  return { ok: mismatches.length === 0, checks, mismatches };
}

// ── Label-aware direction check ──────────────────────────────────────────────
//
// The semantic gap, closed as far as regexes honestly can: a sentence that
// states a preference or indifference in the game's OWN option words is
// parsed into (player, chosen option, opponent option[s]) and checked against
// the matrix — direction AND strictness. Found live on both paths: the cloud
// model wrote "If A delays, B prefers to Go (5 rather than 3)" on the
// Prisoner's Dilemma with a TRUE declaration (Hold), and the local model
// writes "better"/"prefers" on payoff ties while declaring the tie correctly.
// Declarations are checked elsewhere; this reads the words.
//
// Conservative by construction: a clause is only judged when the chosen
// option and at least one opponent option (or a both-ways cue: "whether",
// "regardless", "no matter", "dominant") are unambiguous. Overlapping label
// sets (both players use "Downtown") are skipped. Callers opt in
// (NASH_DIRECTION_CHECKS) so the production route is byte-identical until
// the battery has measured its false-positive rate.

export interface OptionLabels { row1?: string; row2?: string; col1?: string; col2?: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Regex for one option label: optional articles, and a simple inflection on any word ("Opening the gate"). */
function labelPattern(label: string): string {
  const words = label.trim().split(/\s+/).map(escapeRe).map((w) => {
    const stem = w.replace(/e$/i, '');
    // NOTE: a doubled-final-consonant form ("Price-chop" -> "price-chopping")
    // was tried and REVERTED: matching one option's paraphrase while the other
    // option's paraphrase stays unmatched makes the parser attach a later
    // clause to the wrong frame, which flagged a CORRECT prose (C11 draw 7).
    // Partial paraphrase coverage is worse than none.
    // A label is often given in an inflected form ("Warning") while the prose
    // uses the base ("when B warns" — C16 draw 25), so the base is recovered
    // and re-inflected. Applied to every label alike, never to one side only.
    const base = w.replace(/(?:ing|ed|s)$/i, '');
    const fromBase = base.length >= 3 && base !== w && base !== stem ? `|${base}(?:e?s|e?d|ing)?` : '';
    return `(?:${w}|${stem}(?:e?s|e?d|ing)${fromBase})`;
  });
  return `\\b(?:the\\s+|an?\\s+)?${words.join('[\\s-]+(?:the\\s+|an?\\s+)?')}\\b`;
}

/** One of a player's two options as prose names it: the label, or its first word when that word tells the two apart ("South" for "South Route"). */
function briefPattern(label: string | undefined, other: string | undefined): string {
  const [l, o] = [label?.trim() ?? '', other?.trim() ?? ''], [w, v] = [l.split(/\s+/)[0], o.split(/\s+/)[0]];
  return !l || l.toLowerCase() === o.toLowerCase() ? '' : labelPattern(l) + (/\s/.test(l) && w.toLowerCase() !== v.toLowerCase() ? `|\\b(?:the\\s+|an?\\s+)?${escapeRe(w)}\\b` : '');
}

interface LabelHit { player: 'A' | 'B'; option: 1 | 2; index: number; length: number }

/** Index after the last clause stop before `at`; a decimal point ("probability 0.5") is not a stop (S17c). */
const clauseStart = (t: string, at: number, stops = '.;'): number => {
  for (let i = at - 1; i >= 0; i--) if (stops.includes(t[i]) && !(t[i] === '.' && /\d/.test(t[i + 1] ?? ''))) return i + 1;
  return 0;
};
const clauseEnd = (t: string, at: number, stops = '.;'): number => {
  for (let i = at; i < t.length; i++) if (stops.includes(t[i]) && !(t[i] === '.' && /\d/.test(t[i + 1] ?? ''))) return i;
  return t.length;
};
/** S19a: a stated mix on a frame label ("Advance 50% of the time", "puts 90% on Advance", "Advance with probability 0.5",
 *  "more than half the time"): [lo, hi] of that option's probability at its stated precision, whether it is a bound, and
 *  the range a strict claim is held to (the figure itself unless hedged: at exactly 75% nobody strictly prefers). */
// One qualifier vocabulary for stated mixes and equilibrium figures alike (S20a: "upwards of", "a maximum of", "some",
// "60% and above", "75% or so" were each read as a point or not at all). qDir sorts a suffix: hedge, at most, at least.
const Q_INT = String.raw`(?:(?:well|slightly|somewhat|far|much|a\s+(?:bit|little))\s+)?`;
const Q_GT = String.raw`(?:more|greater|higher)\s+than|over|above|exceeding|in\s+excess\s+of|north\s+of|upwards?\s+of|beyond`;
const Q_GE = String.raw`at\s+least|(?:no|not)\s+(?:less|fewer|lower)\s+than|a\s+minimum\s+of`;
const Q_LT = String.raw`(?:less|fewer|lower)\s+than|under|below|south\s+of`;
const Q_LE = String.raw`at\s+most|(?:no|not)\s+(?:more|greater|higher)\s+than|not\s+(?:over|above|exceeding)|(?:only\s+)?up\s+to|a\s+maximum\s+of`;
const Q_HD = String.raw`an?\s+(?:rough|approximate)|barely|perhaps|maybe|possibly|probably|on\s+average|an?\s+average\s+of|about|roughly|around|nearly|almost|approximately|some|circa|close\s+to|near|virtually|essentially|practically|just\s+about|more\s+or\s+less|something\s+like|on\s+the\s+order\s+of|in\s+the\s+(?:region|neighbou?rhood|vicinity)\s+of|(?:an\s+)?estimated`;
const Q_SFX = String.raw`(?:(?:or\s+(?:(?:more|less)(?:\s+(?:often|frequently))?|above|over|higher|greater|fewer|below|under|lower|so|thereabouts)|at\s+(?:the\s+(?:very\s+)?)?(?:least|most)|at\s+(?:a\s+)?(?:minimum|maximum)|give\s+or\s+take|more\s+or\s+less|-?ish)\b|(?:and\s+(?:above|up(?:wards?)?|over|higher|below|under|down|lower)|plus|tops)\b(?=\s*(?:[,.;:)!?]|$)|\s+of\s)|\+)`;
const qDir = (s?: string) => (!s ? undefined : /^(?:or\s+(?:so|thereabouts)|give|more\s+or|-?ish)/i.test(s) ? 'hd' : /less|fewer|below|under|lower|down|most|max|tops/i.test(s) ? 'le' : 'ge');
const MIX_B = String.raw`(?:(?:(?<gt>${Q_INT}(?:${Q_GT}))|(?<ge>${Q_GE})|(?<lt>${Q_INT}(?:${Q_LT}))|(?<le>${Q_LE}))(?:\s+(?<hb>${Q_HD}))?|(?<hd>(?:some(?:where|thing)\s+)?(?:${Q_HD})))\s+`;
// S19e: also "fifty percent", "1/2", "1 time in 2", "one in two"; a decimal or a/b needs the word or "of the time".
const MIX_N = '(?:\\d{1,2}|one|two|three|four|five|six|ten)', MIX_WN: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const MIX_F = String.raw`(?:(?<pc>\d{1,3}(?:\.\d+)?)\s*(?:%|per\s?cent\b)|(?<wp>(?:ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\s](?:one|two|three|four|five|six|seven|eight|nine))?)\s+per\s?cent\b|(?<fr>\d{1,2}\s*\/\s*\d{1,2})(?![\d%\/]|\.\d)|(?<tn>${MIX_N})\s+(?:times?\s+)?(?:in|out\s+of)\s+(?:every\s+)?(?<td>${MIX_N})\b|(?<d>0?\.\d+|1(?:\.0+)?|0)(?![\d%\/]|\.\d)|(?:(?<fn>an?|one|two|three|four)[-\s]+)?(?<fw>half|third|quarter|fifth)s?\b)`;
const MIX_X = String.raw`(?:(?:exactly|precisely|just|only|merely|fully|a\s+(?:mere|full))\s+)?`;
const MIX_PW = String.raw`(?:probability|chance|odds|likelihood|rate|frequency|weight)`;
const MIX_TM = String.raw`(?<tm>\s+(?:of\s+)?(?:the\s+|all\s+|(?:all\s+)?(?:its|their|his|her)\s+)?(?:time|rounds|games|plays|cases|turns|periods|encounters|trials|matches|occasions)\b)?`;
const MIX_AFTER = new RegExp(String.raw`^\s+(?:(?:is\s+|being\s+)?(?:played|chosen|used|picked|selected)\s+)?(?:in\s+)?(?:(?<pr>(?:(?:with|at)\s+(?:an?\s+)?)?${MIX_PW}\s+(?:of\s+)?)|(?<wa>(?:with|at)\s+(?:an?\s+)?)(?=[\d.]|[a-z]+(?:[-\s][a-z]+)?\s+per\s?cent))?(?<bw>(?:between|(?:anywhere\s+)?from)\s+)?${MIX_X}(?:${MIX_B})?(?:(?<lo>\d{1,3}(?:\.\d+)?)\s*(?:-|–|—|to)\s*(?=\d{1,3}(?:\.\d+)?\s*(?:%|per\s?cent)|\d{1,2}\s+times?\s+(?:in|out\s+of)\b))?${MIX_F}(?:\s*(?<sf1>${Q_SFX}))?(?<pr2>\s+(?:probability|chance|likelihood))?${MIX_TM}(?:\s*(?<sf2>${Q_SFX}))?`, 'i');
// A figure of the time a few words on that no form parses ("Advance as little as 70% of the time") is still a mix:
// judged only where every mix agrees, never as the pure option (S20a).
const MIX_LOOSE = new RegExp(String.raw`^\s+(?:(?!(?:and|or|but|nor|while|whereas|if|when|so|then|than|which|who|that|this|the|its|their|his|her|it|they|he|she|there|where|each|every|both|against|versus|vs|facing|with|without|to|on|in|into|by|for|from|at|of|over|under|toward|towards|after|before|while|plays?|chooses?|picks?|uses?)\b)[a-z’'-]+\s+){1,3}(?:\d{1,3}(?:\.\d+)?\s*(?:%|per\s?cent)|(?:(?:an?|one|two|three|four)[-\s]+)?(?:half|third|quarter|fifth)s?)\s+(?:of\s+(?:the|its|their|all)\s+)?(?:time|rounds|games|plays)\b`);
// The high end of a range ("50% to 60% of the time", "between a third and a half of the time").
const MIX_RANGE = new RegExp(String.raw`^\s*(?:-|–|—|to|or|and)\s*(?:(?:about|roughly|around|nearly|approximately)\s+)?${MIX_F}${MIX_TM}`, 'i');
const MIX_BEFORE = new RegExp(String.raw`${MIX_X}(?:${MIX_B})?(?<pr>(?:probability|weight|chance)\s+(?:of\s+)?)?${MIX_F}(?<pr2>\s+(?:probability|weight|chance))?\s+(?:of\s+(?:its|their|the)\s+(?:weight|time|play)\s+)?(?:on|to)\s+(?:the\s+)?$`, 'i');
// "a 50% chance that B plays X"; "the probability that B plays X is 0.5" (the word before, the figure after).
const MIX_THAT = new RegExp(String.raw`${MIX_X}(?:${MIX_B}(?:an?\s+)?)?${MIX_F}\s+(?<pr2>chance|probability|likelihood)\s+(?:that|of)\s+(?:(?:(?:[Pp]layer\s+)?[AB]\s+|the\s+\w+\s+)?(?:will\s+|would\s+)?(?:play|choos|pick|us|select|go|opt)\w*\s+(?:(?:with|for)\s+)?)?(?:the\s+)?$`, 'i');
const MIX_OF = /\b(?:probability|chance|likelihood|frequency|share|rate|weight|odds|proportion|fraction)\s+(?:of|that|for|on)\b[^,;.]{0,30}$/i;
const MIX_IS = new RegExp(String.raw`^\s+(?:is|equals|=|stands\s+at|comes\s+to|would\s+be|will\s+be|was)\s+${MIX_X}(?:${MIX_B})?${MIX_F}`, 'i');
// An even split names both options at one half ("evenly between X and Y", "X as often as Y", "an even mix of X and Y").
const EVEN = String.raw`(?:fifty[-\s]fifty|half[-\s]and[-\s]half|50\s*[-–\/]\s*50|with\s+(?:an?\s+)?equal\s+(?:probabilit(?:y|ies)|odds|chances?|frequency|weights?)|in\s+equal\s+(?:proportions?|measure|shares?)|equally\s+(?:often|frequently|likely))`;
const HALF_AFTER = new RegExp(String.raw`^\s+(?:(?:exactly\s+)?as\s+(?:often|frequently)\s+as\b|(?:and|or)\s+(?:the\s+)?[^,;.]{1,40}?\s+${EVEN}(?![\w-]))`, 'i');
const HALF_BEFORE = new RegExp(String.raw`(?:(?:${EVEN}|\bevenly|\bequally|\b(?:fair\s+)?coin)\s+(?:between|over|across)|\b(?:even|equal|fifty[-\s]fifty|half[-\s]and[-\s]half|50\s*[-–\/]\s*50)\s+(?:mix|split|blend|randomi[sz]ation|lottery)\s+(?:of|between|over))\s+(?:the\s+)?(?:[^,;.]{1,40}?\s+(?:and|or)\s+(?:the\s+)?)?$`, 'i');
// "unless / except / other than / away from X" names everything BUT X (as "when B does not play X" does): a claim framed
// so is never judged at X or its mix (S19j; "A is never indifferent unless B plays X 75% of the time" is true).
// S28: a universal over the opponent's options in other words ("in every case", "for each choice of B", "against all of B's
// options", "every time", "at all times", "without exception"). ANY_UNIV ("in either column", "for any choice of B") is one under
// a negation too: "not … in either column" denies at each option, never "not all". "In any case" (anyway) is neither.
const UNIV_NOUN = String.raw`(?:of\s+)?(?:the\s+|(?:player\s+)?[AB]['’]s\s+|(?:its|their|his|her)\s+(?:(?:opponent|rival)['’]s\s+)?)?(?:(?:two|possible|available|single)\s+)?(?:cases?|columns?|rows?|scenarios?|situations?|circumstances?|contingenc(?:y|ies)|instances?|choices?|options?|moves?|actions?|strateg(?:y|ies)|plays?|responses?|replies)\b(?:\s+(?:of|by)\s+(?:player\s+)?[AB]\b(?!['’])|\s+(?:that\s+)?(?:player\s+)?[AB]\s+(?:makes?|picks?|chooses?|plays?|takes?|has|might\s+make))?`;
const OPP_UNIV = String.raw`\b(?:in|for|under|across|at|against|facing|versus)\s+(?:every|each|all|both)\s+${UNIV_NOUN}(?!\s+(?:but|except|save|bar|barring|other\s+than|apart\s+from|aside\s+from)\b)|\bevery\s+(?:single\s+)?time(?=\s*(?:[,.;:!?)]|$))|\bat\s+all\s+times\b|\bwithout\s+(?:any\s+)?exception\b|\bunconditionally\b|\bacross\s+the\s+board\b|\bcome\s+what\s+may\b`;
const ANY_UNIV = String.raw`\b(?!in\s+any\s+(?:case|event)\b)(?:in|for|under|across|at|against|facing|versus)\s+(?:either|any)\s+${UNIV_NOUN}`;
const COMPL = /\b(?:unless|except|excluding|other\s+than|apart\s+from|aside\s+from|anything\s+but|besides|save\s+(?:for|when|if|against)|barring|outside\s+of|avoid(?:s|ed|ing)?|away\s+from|elsewhere|otherwise|(?:any|every|all)\s+other)\b/i;
// S24: ONE complement test for every judge, on text with labels blanked ("Skip Inspection", "Avoid" are names). With two
// options a complemented label ("when B shuns X", "unless B plays X", "barring X", "B leaves X aside") names the OTHER
// option; a negated complement ("unless B avoids X", "when B doesn't stop playing X") names X itself.
const CSUBJ = String.raw`(?:(?:player\s+)?[AB]|it|they|the\s+[\w’'-]+)`, PLAYV = String.raw`(?:play|choos|pick|us|select|tak)(?:e|es|s|ed|ing)?`;
const CMPVB = String.raw`(?:avoid(?:s|ed|ing)?|(?:refrain|abstain)(?:s|ed|ing)?\s+from|steer(?:s|ed|ing)?\s+clear\s+of|shun(?:s|ned|ning)?|eschew(?:s|ed|ing)?|dodg(?:e|es|ed|ing)|forg?o(?:es|ing)?|forg?went|forg?one|reject(?:s|ed|ing)?|abandon(?:s|ed|ing)?|deviat(?:e|es|ed|ing)\s+from|mov(?:e|es|ed|ing)\s+off(?:\s+of)?|(?:giv(?:e|es|ing)|gave)\s+up(?:\s+on)?|stop(?:s|ped|ping)?\s+${PLAYV}|refus(?:e|es|ed|ing)(?:\s+to\s+${PLAYV})?|(?:declin|fail)(?:s|es|ed|ing|e)?\s+to\s+${PLAYV}|rul(?:e|es|ed|ing)\s+out|skip(?:s|ped|ping)?)`;
const CMPV = String.raw`(?:other\s+than|(?:any|every|some)thing\s+(?:but|except|other\s+than)|apart\s+from|aside\s+from|excluding|save\s+for|barring|outside\s+of|away\s+from|${CMPVB})`;
const CMPT = String.raw`\s+(?:(?:against|versus|facing|(?:when|if)\s+${CSUBJ}\s+\w+)\s+|(?:playing|choosing|picking|using)\s+)?(?:the\s+|an?\s+)?$`;   // right before X
const NEGP = String.raw`(?:(?:never|(?:does|do|did|will|would|is|are|was|were)(?:\s+not|n['’]t)|won['’]t|can(?:not|\s+not|['’]t))\s+(?:(?:ever|again)\s+)?${PLAYV}\s+(?:the\s+|an?\s+)?|${PLAYV}\s+no\s+)$`;
// S25b: ONE list of exceptive heads for the counter, the opener and the frame test ("excepting when", "with the exception
// of when", "in all cases but when", "except for/where/once/at", "unless and until"); "but" excepts only after a universal.
const UNIV = String.raw`(?:(?:any|every|some|no)thing|everywhere|anywhere|always|(?:all|any|every|each)\s+(?:of\s+)?(?:the\s+)?(?:other\s+)?(?:times?|cases?|situations?|circumstances?))`;
const EXC = String.raw`(?:${UNIV}\s+(?:but|except|other\s+than)|except(?:ing)?|save|with\s+the\s+exception\s+of|other\s+than|apart\s+from|aside\s+from|excluding|barring|outside\s+of)`;
const FLIP_AT = new RegExp(String.raw`\b(?:(?:when|whenever|if|once|while|as\s+long\s+as)\s+${CSUBJ}\s+(?:does|do|did|will|would|is|are)(?:\s+not|n['’]t)|unless(?:\s+and\s+until)?(?:\s+${CSUBJ})?|${EXC}(?:\s+for)?(?:\s+in\s+(?:the\s+)?cases?)?\s+(?:against|when|whenever|where|wherever|if|once|while|at|that|facing|versus|as\s+long\s+as|so\s+long\s+as)(?:\s+${CSUBJ})?)\s+(?:\w+\s+){0,3}?(?:the\s+|an?\s+)?$|\b${CMPV}${CMPT}|\b${NEGP}|\bwithout\s+(?:${CSUBJ}\s+)?(?:ever\s+)?${PLAYV}\s+(?:the\s+|an?\s+)?$`, 'i');
// S25: complements compose. Counted from the frame's opener ("when", "if", "unless", "except when"; else the clause start), an
// odd number of complement words (unless, except, not/never/n't, "plays no", avoid…, other than, barring, "leaves X aside")
// names the OTHER option, an even one X itself ("unless B doesn't play X", "except when B avoids X", "unless B never avoids X").
const CNEG = new RegExp(String.raw`\b(?:${UNIV}\s+(?:but|except|other\s+than)|with\s+the\s+exception\s+of|excepting|other\s+than|apart\s+from|aside\s+from|outside\s+of|away\s+from|excluding|barring|unless|except|save(?=\s+(?:for|when|if|against))|without(?=\s+(?:\w+\s+){0,2}?\w+ing\b)|not|never|cannot|${PLAYV}\s+no|${CMPVB})\b|n['’]t\b`, 'gi');
const COPEN = new RegExp(String.raw`\b(?:(?:${EXC}|unless(?:\s+and)?)(?:\s+for)?(?:\s+in\s+(?:the\s+)?cases?)?\s+)?(?:when|whenever|where|wherever|if|once|while|whilst|as\s+long\s+as|so\s+long\s+as|provided|until|after|given|since|because|whether|against|versus|facing|that)\b|\b(?:except(?:ing)?|save|barring|with\s+the\s+exception\s+of|unless|without)\b`, 'gi');   // not "other than": nested in a frame
const complN = (w: string) => {
  const s = w.slice(Math.max(0, ...[...w.matchAll(new RegExp(String.raw`[,;:.!?()—–]|(?<!\bunless\s)\band\b|\b(?:or|so|then|yet|whereas)\b|(?<!${UNIV}\s)\bbut\b`, 'gi'))].map((x) => (x.index ?? 0) + x[0].length)));
  return [...s.slice([...s.matchAll(COPEN)].pop()?.index ?? 0).matchAll(CNEG)].length;
};
const LEAVE_AT = /\b(?:leav(?:e|es|ing)|left|set(?:s|ting)?|put(?:s|ting)?)\s+(?:the\s+|an?\s+)?$/i, ASIDE = /^\s+(?:aside|out|alone|behind)\b/i;
/** A complement frame on h (single or double); `complDbl`: a double one, scanning for its negator from `from` on. */
const complAt = (bare: string, h: LabelHit) => { const w = bare.slice(Math.max(0, h.index - 60), h.index); return FLIP_AT.test(w) || (LEAVE_AT.test(w) && ASIDE.test(bare.slice(h.index + h.length))); };
const complDbl = (bare: string, h: LabelHit, from = 0) => (complN(bare.slice(Math.max(from, h.index - 90), h.index))
  + +(LEAVE_AT.test(bare.slice(Math.max(0, h.index - 30), h.index)) && ASIDE.test(bare.slice(h.index + h.length)))) % 2 === 0;
const blank = (t: string, hits: LabelHit[]) => hits.reduce((s, h) => s.slice(0, h.index) + '_'.repeat(h.length) + s.slice(h.index + h.length), t);
/** Each label as the option it names: a complemented one flipped (its negator scanned from the previous label on), unless a
 *  relative clause hangs on it ("B avoids Advance, which pays 0" is about Advance). */
const complHits = (t: string, hits: LabelHit[]): LabelHit[] => {
  const bare = blank(t, hits);
  return hits.map((h, i) => (complAt(bare, h) && !complDbl(bare, h, i ? hits[i - 1].index + hits[i - 1].length : 0)
    && !/^\s*,?\s*(?:which|that)\b/i.test(t.slice(h.index + h.length)) ? { ...h, option: (3 - h.option) as 1 | 2 } : h));
};
// A vague frequency ("rarely", "most of the time") is a range read existentially: a claim fails only if false across it.
const MIX_END = /^(?:\s*(?:[,.;:)!?—–-]|$)|\s+(?:and|or|but|while|whereas|yet|so|then|each|apiece|respectively|occurs|when|whenever|if|once|until|because|since|though|although|against|versus|vs|instead|rather|in|at|on|over|across|throughout|overall|only|the|its|his|her|their|this|that|which|who|it|he|she|they|is|are|was|were|would|will|can|could|might|may|does|do|leaves?|makes?|keeps?|holds?|gives?|means?)\b)/i;
const VAGUE = String.raw`(?<hi>mostly|usually|mainly|largely|predominantly|generally|typically|chiefly|primarily|(?:almost|nearly)\s+always|more\s+often\s+than\s+not|most\s+of\s+the\s+time|(?:a|the)\s+majority\s+of\s+the\s+time|(?:with|at)\s+(?:a\s+)?(?:high|large|great)\s+(?:probability|chance|likelihood|odds))|(?<lo>rarely|seldom|hardly\s+ever|(?:almost|nearly)\s+never|occasionally|(?:a|the)\s+minority\s+of\s+the\s+time|(?:with|at)\s+(?:a\s+)?(?:low|small|slight)\s+(?:probability|chance|likelihood|odds))|(?<any>sometimes|often|frequently|at\s+times|now\s+and\s+then|(?:some|part)\s+of\s+the\s+time|(?:with|at)\s+(?:some|(?:a\s+)?(?:positive|nonzero|non-zero))\s+(?:probability|chance|likelihood|odds))`;
const VAGUE_AFTER = new RegExp(String.raw`^\s+(?:only\s+)?(?:${VAGUE})\b`, 'i');
// Not "tilts/leans toward": in real prose that is a surface's slope or a deviation's direction, never a stated mix.
const VAGUE_BEFORE = new RegExp(String.raw`\b(?:${VAGUE})\s+(?:\w+\s+)?(?:play|pick|choos|us|select|go|opt)\w*(?:\s+(?:with|for))?\s+(?:the\s+)?$`, 'i');
const frameMix = (t: string, h: { index: number; length: number }): [number, number, boolean, number, number] | undefined => {
  const after = t.slice(h.index + h.length), before = t.slice(Math.max(0, h.index - 60), h.index);
  if (HALF_AFTER.test(after) || HALF_BEFORE.test(before)) return [0.5, 0.5, false, 0.5, 0.5];
  const v = (VAGUE_AFTER.exec(after) ?? VAGUE_BEFORE.exec(before.slice(-50)))?.groups;
  if (v) { const r = v.hi ? [0.5 + 1e-6, 1] : v.lo ? [0, 0.5 - 1e-6] : [1e-6, 1 - 1e-6]; return [r[0], r[1], false, r[0], r[1]]; }
  let m = MIX_AFTER.exec(after), word = false, onAfter = !!m;
  m ??= MIX_BEFORE.exec(before) ?? MIX_THAT.exec(before);
  if (!m && MIX_OF.test(before)) { m = MIX_IS.exec(after); word = onAfter = true; }
  const G = m?.groups, some: [number, number, boolean, number, number] = [1e-6, 1 - 1e-6, false, 1e-6, 1 - 1e-6];
  if (!G) return MIX_LOOSE.test(after) ? some : undefined;
  const sd = qDir(G.sf1 ?? G.sf2), hd = !!(G.hd || G.hb) || sd === 'hd';
  const rg = onAfter && !G.tm && !sd ? MIX_RANGE.exec(after.slice(m!.index + m![0].length)) : null, rest = after.slice(m!.index + m![0].length + (rg?.[0].length ?? 0));
  // ponytail: a range whose far end does not parse ("from 60% of the time down to 50%") is any mix; judging its near
  // end needs a denial slot of its own (a strict claim must hold there, a denial need not). Zero real instances.
  if (G.bw && !rg) return some;
  word ||= !!(G.pr || G.pr2 || G.tm || rg?.groups?.tm);
  // A bare figure after the label ends the phrase: "Advance with 50% more effort", "at 50% higher cost", "50% of the
  // payoff" qualify something else (18 497 real reads go on only with and , . ; each while occurs).
  if (onAfter && !word && !MIX_END.test(rest) && !/^\s+(?:[AB]|[Pp]layer)\b/.test(rest)) return;
  // A decimal or a/b is a probability only beside the word; a fraction word after the label only as "(of) the time".
  // "Steady with 0.167" is a probability (302 of 302 real reads); a bare "Retreat 0.1 is …" is not.
  if (((G.d !== undefined || G.fr) && !word && !(G.wa && /^0?\.\d+$/.test(G.d ?? ''))) || (G.fw && m!.index === 0 && /^\s/.test(m![0]) && !word && !/(?:on|to)\s+(?:the\s+)?$/i.test(m![0]))) return;
  const n = (s: string) => (/^\d/.test(s) ? Number(s) : MIX_WN[s.toLowerCase()]);
  const val = (G: Record<string, string | undefined>) => G.pc ? Number(G.pc) / 100 : G.wp ? G.wp.split(/[-\s]/).reduce((a, w) => a + n(w), 0) / 100 : G.fr ? n(G.fr.split('/')[0].trim()) / n(G.fr.split('/')[1].trim())
    : G.tn ? n(G.tn) / n(G.td) : G.d !== undefined ? Number(G.d)
    : ({ one: 1, two: 2, three: 3, four: 4 }[(G.fn ?? '').toLowerCase()] ?? 1) * ({ half: 0.5, third: 1 / 3, quarter: 0.25, fifth: 0.2 }[G.fw!.toLowerCase()] ?? NaN);
  const p = val(G), p2 = rg ? val(rg.groups!) : p;
  if (!(p >= 0 && p <= 1 && p2 >= 0 && p2 <= 1)) return;
  // A range is a bound over both ends: the claim must hold throughout (linear in q, so the ends decide).
  const lo = G.lo === undefined ? undefined : Number(G.lo) / (G.tn ? n(G.td!) : 100);
  if (rg || lo !== undefined) { const [a, b] = [Math.min(p, p2, lo ?? p), Math.max(p, p2, lo ?? p)]; return [a, b, true, a, b]; }
  const tol = (G.pc ? 0.005 * 10 ** -(G.pc.split('.')[1]?.length ?? 0) : G.wp ? 0.005 : G.d?.includes('.') ? 0.5 * 10 ** -G.d.split('.')[1].length : 0) + (hd ? 0.02 : 0);
  const s = hd ? 0.02 : 0;
  // A hedged bound is read at its most favourable end: it must hold throughout, so that is the narrower one.
  // S6: "above 0.133" is a true strict bound for 2/15: it is known to the three decimals the app prints. S6H: "below 0.438" also when the root sits exactly on the half (0.4375).
  const gb = Math.min(1, p + s + (G.gt ? 5e-4 : 0)), lb = Math.max(0, p - s - (G.lt ? 5.01e-4 : 0));
  return G.gt || G.ge || sd === 'ge' ? [gb, 1, true, gb, 1] : G.lt || G.le || sd === 'le' ? [0, lb, true, 0, lb]
    : [Math.max(0, p - tol), Math.min(1, p + tol), false, Math.max(0, p - s), Math.min(1, p + s)];
};
// A shelf/level/indifference clause locates the OPPONENT's flat shelf at this player's mix (S17d), not an equilibrium.
const SHELF_WORD = /\b(?:shel(?:f|ves)|level\w*|flat|indifferen\w*)\b/i;

function findLabels(clause: string, sets: { player: 'A' | 'B'; option: 1 | 2; re: RegExp }[]): LabelHit[] {
  const hits: LabelHit[] = [];
  for (const s of sets) {
    for (const m of clause.matchAll(s.re)) hits.push({ player: s.player, option: s.option, index: m.index ?? 0, length: m[0].length });
  }
  hits.sort((a, b) => a.index - b.index || b.length - a.length);
  // A label that is a substring of another ("Audit" inside "Skip Audit"): the longer span wins.
  const kept = hits.filter((h, i) => !hits.some((o, j) => j !== i && o.index <= h.index && o.index + o.length >= h.index + h.length && o.length > h.length));
  // Two players' labels that PARTIALLY overlap the same words ("the interceptor
  // covers the River Road" is both B's "Cover River" and A's "River Road"):
  // neither reading can be preferred, so both hits are dropped and the sentence
  // goes unjudged rather than misjudged (training-gold rows 2790/3070).
  const overlaps = (a: LabelHit, b: LabelHit) => a.index < b.index + b.length && b.index < a.index + a.length;
  return kept.filter((h) => !kept.some((o) => o !== h && o.player !== h.player && overlaps(h, o)));
}

// G1: the mix judges read "X with probability V". Every other wording that states an option's own mix is rewritten to that one form
// first ("with a frequency of V", "the chance that A plays X is V", "a V chance of playing X", "assigns X a weight of V"), so no
// judge keeps a list of its own. The noun may carry only an adjective that leaves it the option's: "a success rate of 70%" is not a mix.
const MASS = String.raw`(?:(?:equilibrium|mixing|mixed|overall|total|combined|exact)\s+)?(?:probability|frequency|chance|likelihood|rate|weight|odds)`;
const MASS_FIG = String.raw`(?:(?:${Q_GT}|${Q_GE}|${Q_LT}|${Q_LE}|${Q_HD}|between|from|exactly|precisely|just|only|merely|fully|well|slightly|somewhere|anywhere)\s+){0,3}(?:\d{1,3}(?:\.\d+)?\s*%|(?:0?\.\d+|\d\s*\/\s*\d{1,2}|[01](?:\.0+)?)(?![\d%\/]|\.\d)|\d{1,3}\s*(?:-|–|to|and)\s*\d{1,3}\s*%|(?:(?:an?|one|two|three|four|five|six|seven|eight|nine)[-\s])?(?:half|third|quarter|fifth|sixth|eighth|tenth)s?\b)`;
const MASS_OWN = String.raw`(?!\s+(?:of|that|to|for|on)\b)`;   // "a 70% chance of rain" is the rain's
const MASS_SUBJ = String.raw`(?:(?:${CSUBJ}\s+)?(?:(?:will|would|should)\s+)?${PLAYV}\s+)`;
const MASS_IS = String.raw`(?:is|was|equals|=|stands\s+at|comes\s+to|(?:must|should|would|will)\s+be)\s+(?<not>not\s+)?`;
const MASS_WITH = new RegExp(String.raw`^(?<far>\s*,)?\s*(?:(?:and\s+)?(?:does|doing)\s+so\s+)?(?<psv>(?:(?:is|was|being)\s+)?(?:played|chosen|used|picked|selected)\s+(?:by\s+(?:player\s+)?[AB]\s+)?)?(?:\(\s*(?:with\s+)?(?:an?\s+)?${MASS}\s*(?:of\s+|[=:]\s*)?(?=${MASS_FIG})|(?:with|at)\s+(?:(?:an?|the)\s+)?(?:${MASS}\s+(?:(?:of|equal\s+to|=)\s+)?(?=${MASS_FIG})|(?<fig>${MASS_FIG})\s+${MASS}\b${MASS_OWN}))`, 'i');
const MASS_HAS = String.raw`(?:an?\s+|the\s+)?(?:${MASS}\s+of\s+(?<f1>${MASS_FIG})${MASS_OWN}|(?<f2>${MASS_FIG})\s+${MASS}\b${MASS_OWN})`;
const MASS_GETS = new RegExp(String.raw`^\s+(?:has|gets|receives)\s+${MASS_HAS}`, 'i'), MASS_GIVEN = new RegExp(String.raw`^\s+${MASS_HAS}`, 'i');
const MASS_ITS = new RegExp(String.raw`^['’]s\s+${MASS}\s+${MASS_IS}(?=${MASS_FIG})`, 'i'), MASS_EQ = new RegExp(String.raw`^\s+${MASS_IS}(?=${MASS_FIG})`, 'i');
const MASS_OF = new RegExp(String.raw`(?:\b(?:the|an?|its|their|(?:player\s+)?[AB]['’]s)\s+)?\b${MASS}\s+(?:of|that|on|for)\s+(?<subj>${MASS_SUBJ}?)$`, 'i');
const MASS_TO = new RegExp(String.raw`(?:(?<!\bno\s+|[\d.])(?<f1>${MASS_FIG})\s+${MASS}\s+(?:(?:that|of|for)\s+${MASS_SUBJ}?|(?:on|to)\s+)|\b${MASS}\s+(?:of\s+)?(?<f2>${MASS_FIG})\s+(?:on|to)\s+)$`, 'i');
const MASS_LEAD = new RegExp(String.raw`(?<lead>(?:^|[.;:!?]|\b(?:and|while|but|so))\s*)with\s+(?:an?\s+)?(?:${MASS}\s+(?:of\s+)?(?<f1>${MASS_FIG})|(?<f2>${MASS_FIG})\s+${MASS})\s*,?\s+(?<subj>${MASS_SUBJ})$|(?<lead3>(?:^|[.;:!?]|\b(?:in|at)\s+equilibrium\s*,|(?<!(?:%|\d)\s*)\b(?:and|while|but|so))\s*)(?<f3>${MASS_FIG})\s+(?:of\s+)?the\s+time\s*,?\s+(?<subj3>${MASS_SUBJ})$`, 'i');
const MOST_LEAD = new RegExp(String.raw`((?:^|[.;:!?]|\b(?:in|at)\s+equilibrium\s*,)\s*)(most\s+of\s+the\s+time|more\s+often\s+than\s+not)\s*,?\s+(${MASS_SUBJ})$`, 'i');
const RATIO_OF = new RegExp(String.raw`^\s+(?:(?:in|with|at)\s+(?:the\s+|an?\s+)?(?:ratio|proportions?|odds)\s+(?:of\s+)?(?<a>\d+)\s*(?::|to|-to-)\s*(?<b>\d+)|(?:(?:in|with|at)\s+(?:the\s+|an?\s+)?)?(?<c>\d+)\s*(?::|to|-to-)\s*(?<d>\d+)(?:\s+(?:ratio|proportions?|odds))?)(?=\s*(?:[.,;:!?)]|$)|\s+(?:and|but|so|while|when|if|in|at)\b)`, 'i');
const MASS_A = new RegExp(String.raw`(\b(?:${Q_GT}|${Q_GE}|${Q_LT}|${Q_LE}|${Q_HD})\s+)an?\s+$`, 'i');   // "upwards of a 70% chance"
// G2: a comparison of a player's two options is a figure too: "X more often than Y" is more than one half, "X twice as often as Y" is 2/3.
const RATIO_N = String.raw`(?:about|roughly|around|nearly|almost|approximately|exactly|just|only)`;
const RATIO = String.raw`(?:(?<dir>more|less)|(?<hedge>${RATIO_N}\s+)?(?<times>twice|(?:\d+(?:\.\d+)?|two|three|four|five|six|seven|eight|nine|ten)\s+times|half|(?:an?|one|two|three)[-\s](?:third|quarter|fifth)s?)\s+as)`;
const RATIO_MID = new RegExp(String.raw`^\s+(?<psv>(?:is|was)\s+(?<not>not\s+)?(?:played|chosen|used|picked|selected)\s+)?${RATIO}\s+(?:often|frequently)\s+(?:than|as)\s+(?:(?:(?:player\s+)?[AB]|it|he|she|they)\s+(?:does\s+|do\s+|${PLAYV}\s+)|playing\s+)?$`, 'i');
const RATIO_LIKELY = new RegExp(String.raw`\b(?:is|are)\s+(?<not>not\s+)?${RATIO}\s+likely\s+to\s+${PLAYV}\s+$`, 'i'), THAN = new RegExp(String.raw`^\s+(?:than|as)\s+(?:to\s+${PLAYV}\s+|(?:it\s+(?:does|puts)\s+)?(?:on|to)\s+)?$`, 'i');
const RATIO_PUTS = new RegExp(String.raw`\b(?:(?<not>(?:does|do)(?:\s+not|n['’]t)\s+)?(?:put|place|assign|give)s?)\s+${RATIO}\s+(?:much\s+)?(?:weight|probability|mass)\s+(?:on|to)\s+$`, 'i');
const RATES = new RegExp(String.raw`\b(?<not>(?:does|do)(?:\s+not|n['’]t)\s+)?(?:value|rate|rank)s?\s+$`, 'i');
// H2: a count of rounds ("one out of four times", "in one of every four rounds", "once every four rounds", "a one-in-four chance") and a
// share of them ("in 25% of rounds", "1/4 of the time") become "V% of the time"; "one of two routes", "wins one out of four audits" do not.
const TMS = '(?:times?|rounds?|games?|plays|turns?|periods?|encounters?|trials?|matches|occasions?)', CNT = '(?:\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)';
const COUNT = new RegExp(String.raw`(?<!\.)(?<!(?:[-–/]|\bto|\band|\bor)\s*)(?<!\d)(?<in>\b(?:in|on)\s+)?\b(?:(?<tw>once|twice)|(?<a>${CNT})(?<t1>\s+${TMS})?)[-\s]+(?:(?:in|out[-\s]of|of)(?:[-\s]+(?:every|each))?|(?<per>every|each))[-\s]+(?<b>${CNT})\b(?:(?<t2>\s+(?:of\s+the\s+time|${TMS})\b)|(?<ch>\s+(?=${MASS}\b)))?`, 'gi');
const SHARE = new RegExp(String.raw`(?:\b(?:in|on|for)\s+)?(?<f>${MASS_FIG})\s+of\s+(?:(?:the|all|its|their)\s+){0,2}${TMS}\b`, 'gi'), ORD: Record<string, number> = { other: 2, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
const PCT = (v: number) => `${Number((100 * v).toFixed(2))}%`, QUAL = new RegExp(String.raw`^\s+(?:(?:${Q_GT}|${Q_GE}|${Q_LT}|${Q_LE}|${Q_HD}|exactly|precisely|just|only|merely)\s+){0,2}$`, 'i');
const canonMix = (text: string, sets: Parameters<typeof findLabels>[1]): string => {
  const num = (w: string) => (/^\d/.test(w) ? Number(w) : MIX_WN[w.toLowerCase()]);
  let t = text.replace(/(\d)\s*per\s?cent\b/gi, '$1%').replace(/\b(ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\s](one|two|three|four|five|six|seven|eight|nine))?\s+per\s?cent\b/gi, (_, a: string, b?: string) => `${num(a) + (b ? num(b) : 0)}%`);
  const named = findLabels(t, sets), inName = (at: number, n: number) => named.some((h) => h.index < at + n && at < h.index + h.length);
  t = t.replace(COUNT, (m: string, ...x) => {
    const G = x.pop() as Record<string, string | undefined>, at = x[x.length - 2] as number, src = x[x.length - 1] as string, a = G.tw ? (/^once$/i.test(G.tw) ? 1 : 2) : num(G.a!), b = num(G.b!), pre = src.slice(0, at), post = src.slice(at + m.length), timed = G.tw || G.t1 || G.t2;
    if (!(a <= b && b > 0) || inName(at, m.length) || (G.per && !G.tw && !G.t1)) return m;
    if (G.ch) return `${G.in ?? ''}${PCT(a / b)} `;
    if (!G.t2 && !MIX_END.test(post) && !/^\s+(?:[AB]|[Pp]layer)\b/.test(post)) return m;   // "one round in two minutes", "one out of four audits"
    if (new RegExp(String.raw`\b${MASS}\s+(?:of\s+)?$`, 'i').test(pre)) return PCT(a / b);
    return timed || named.some((h) => h.index < at && QUAL.test(src.slice(h.index + h.length, at))) ? `${PCT(a / b)} of the time` : m;
  }).replace(new RegExp(String.raw`(?:\b(?:in|on)\s+)?\bevery\s+(other|second|third|fourth|fifth)\s+${TMS}\b`, 'gi'), (_, o: string) => `${PCT(1 / ORD[o.toLowerCase()])} of the time`)
    .replace(/\b(an?|one|two|three)([-\s])fourth(s?)\b/gi, '$1$2quarter$3').replace(SHARE, (m: string, ...x) => {
      const f = (x.pop() as Record<string, string>).f, q = /(0?\.\d+|\d\s*\/\s*\d{1,2})$|(an?|one|two|three|four|five|six|seven|eight|nine)[-\s](sixth|seventh|eighth|ninth|tenth)s?$/i.exec(f);
      const v = !q ? 0 : q[1] ? (q[1].includes('/') ? Number(q[1].split('/')[0]) / Number(q[1].split('/')[1]) : Number(q[1])) : (/^an?$/i.test(q[2]) ? 1 : num(q[2])) / ORD[q[3].toLowerCase()];
      return inName(x[x.length - 2] as number, m.length) ? m : `${q && v <= 1 ? f.slice(0, q.index) + PCT(v) : f} of the time`;
    });
  const hs = findLabels(t, sets);
  for (let i = hs.length - 2; i >= 0; i--) {
    const h = hs[i], k = hs[i + 1]; if (h.player !== k.player || h.option === k.option) continue;
    const gap = t.slice(h.index + h.length, k.index), lead = t.slice(0, h.index), rest = t.slice(k.index + k.length), lk = THAN.test(gap) ? RATIO_LIKELY.exec(lead) ?? RATIO_PUTS.exec(lead) : null, G = (lk ?? RATIO_MID.exec(gap))?.groups;
    // "X and Y in the ratio 3:1 / with odds 3 to 1 / 3:1" states X's share.
    const rt = /^\s+and\s+(?:the\s+)?$/i.test(gap) ? RATIO_OF.exec(rest) : null, ra = Number(rt?.groups!.a ?? rt?.groups!.c), rb = Number(rt?.groups!.b ?? rt?.groups!.d);
    if (rt && ra + rb > 0) { t = `${lead}${t.slice(h.index, h.index + h.length)} with probability ${PCT(ra / (ra + rb))}${rest.slice(rt[0].length)}`; continue; }
    const eq = /^\s+and\s+$/i.test(gap) && /^\s+equally\b(?!\s+(?:often|frequently|likely))/i.test(rest) ? RATES.exec(lead) : null;
    if (eq) t = `${lead.slice(0, eq.index)}is ${eq.groups!.not ? 'not ' : ''}indifferent between ${t.slice(h.index, k.index + k.length)}${rest.replace(/^\s+equally/i, '')}`;
    if (!G) continue;
    const f = /^(\S+?)[-\s]+(third|quarter|fifth)/i.exec(G.times ?? ''), r = !G.times ? 1 : /^twice/i.test(G.times) ? 2 : /^half/i.test(G.times) ? 0.5
      : f ? (/^an?$/i.test(f[1]) ? 1 : num(f[1])) / { third: 3, quarter: 4, fifth: 5 }[f[2].toLowerCase()]! : num(G.times.split(/\s/)[0]);
    const fig = G.dir ? `${G.dir} than 50%` : `${G.hedge ?? ''}${Number(((100 * r) / (1 + r)).toFixed(2))}%`;
    t = `${lk ? `${lead.slice(0, lk.index)}${G.not ? 'does not play' : 'plays'} ` : `${lead}${G.not ? 'not ' : ''}`}${t.slice(h.index, h.index + h.length)} ${fig} of the time${rest}`;
  }
  // Odds of ONE option do not say which way they run: its mix is some mix, never "probability 1" of "1 to 3".
  t = t.replace(/\b(with|at)\s+(?:odds\s+(?:of\s+)?\d+\s*(?::|to|-to-)\s*\d+|\d+\s*(?::|to|-to-)\s*\d+\s+odds)\b/gi, '$1 some probability');
  for (const h of findLabels(t, sets).reverse()) {
    const pre = t.slice(0, h.index), lab = t.slice(h.index, h.index + h.length), post = t.slice(h.index + h.length);
    const played = new RegExp(String.raw`\b${PLAYV}\s+$`, 'i').test(pre), w = MASS_WITH.exec(post);
    const put = (a: string, m: RegExpExecArray, fig = '') => { t = `${a}${m.groups?.not ? 'not ' : ''}${lab}${m.groups?.psv && /\b(?:against|versus|facing)\s+$/i.test(a) ? ' played' : ''} with probability ${fig}${post.slice(m[0].length)}`; };
    // Across a comma, or for a "rate" (a price's word too: "lends X at a rate of 5%"), only a played option carries the figure.
    if (w && (played || w.groups!.psv || !(w.groups!.far || /\brate\b/i.test(w[0])))) { put(pre, w, w.groups!.fig); continue; }
    const has = MASS_GETS.exec(post) ?? (/\b(?:assign|giv|gave|attach|allocat)\w*\s+$/i.test(pre) ? MASS_GIVEN.exec(post) : null), its = MASS_ITS.exec(post), of = MASS_OF.exec(pre), eq = of && MASS_EQ.exec(post);
    if (has) { put(pre, has, has.groups!.f1 ?? has.groups!.f2); continue; }
    if (its) { put(pre, its); continue; }
    if (eq) { put(pre.slice(0, of!.index) + of!.groups!.subj, eq); continue; }
    const to = MASS_TO.exec(pre), lead = MASS_LEAD.exec(pre), most = MOST_LEAD.exec(pre);
    if (most) { t = `${pre.slice(0, most.index)}${most[1]}${most[3]}${lab} ${most[2]}${post}`; continue; }
    if (to) t = `${pre.slice(0, to.index).replace(MASS_A, '$1')}${to.groups!.f1 ?? to.groups!.f2} probability on ${lab}${post}`;
    else if (lead) { const G = lead.groups!; t = `${pre.slice(0, lead.index)}${G.lead ?? G.lead3}${G.subj ?? G.subj3}${lab} with probability ${G.f1 ?? G.f2 ?? G.f3}${post}`; }
  }
  return t;
};
// H1: "cares whether it plays X or Y", "has a (strict) preference between X and Y", "prefers one option to the other" and "it matters to B
// whether it plays X or Y" all say B is not indifferent; "never" of one is "always" of the other, so one judge reads them all.
const OPT_N = String.raw`(?:options?|actions?|moves?|choices?|strateg(?:y|ies))`;
const CARE_OBJ = String.raw`(?:whether\s+(?:(?:it|they|he|she)\s+|to\s+)${PLAYV}\s+|(?<w>which\s+(?:(?:of\s+(?:its|the)\s+(?:two\s+)?)?${OPT_N}|one|of\s+(?:them|the\s+two))\s+(?:(?:it|they|he|she)\s+|to\s+)${PLAYV}\b))`;
const CARES = new RegExp(String.raw`(?<!\b(?:almost|nearly|hardly)\s+)\b(?:(?<q>always|never)\s+|(?<n>(?:does|do)(?:\s+not|n['’]t))\s+(?:always\s+)?(?:(?:really|actually|ever)\s+)?)?(?:(?<v>cares?|minds?)\s+(?:about\s+)?${CARE_OBJ}|(?:has|have)\s+(?:(?<no>no)|an?|any)\s+(?:(?:strict|clear|definite|real|genuine|strong|firm)\s+)?preference(?=\s+between\b|\s*(?:[.,;:!?]|$))|(?:strictly\s+)?prefers?\s+one(?:\s+of\s+(?:its|the)(?:\s+two)?)?(?:\s+${OPT_N})?(?<o>\s+(?:to|over)\s+(?:the\s+)?other\b))`, 'gi');
const MATTERS = new RegExp(String.raw`\bit\s+(?:(?<q>always|never)\s+|(?<n>does(?:\s+not|n['’]t))\s+(?:always\s+)?)?(?:matters?|makes?\s+(?:a|any|(?<no>no))\s+difference)\s+(?:to|for)\s+(?<p>(?:player\s+)?[AB])\s+(?<v>)${CARE_OBJ}`, 'gi');
const canonTie = (text: string): string => [CARES, MATTERS].reduce((t, re) => t.replace(re, (...a) => {
  const G = a[a.length - 1] as Record<string, string | undefined>, no = !!G.no !== !!G.n, q = G.q?.toLowerCase();   // the plain sense is "not indifferent"
  return `${G.p ? `${G.p} ` : ''}is ${q ? ((q === 'never') !== no ? 'always ' : 'never ') : no ? '' : 'not '}indifferent${G.w || G.o ? ' between its two options' : G.v !== undefined ? ' between ' : ''}`;
}), text).replace(/(\bindifferent between (?:the )?(?:(?!\b(?:whether|if|when|against|versus|facing|under)\b)[^,;:.!?]){1,60}?) or (?=[^,;:.!?]{1,60}\s*(?:[,;:.!?]|$))/g, '$1 and ');   // R12: the pair's own \"or\", not a frame's (\"whether B chooses P or Q\")
/** Test seam: the stated-mix reader, for its reach probe and its unit checks. */
export const __frameMixForTest = (t: string, h: { index: number; length: number }) => frameMix(t, h);

const optionVerbPatterns = (labels: OptionLabels | null | undefined) => ([['A', 1, labels?.row1], ['A', 2, labels?.row2], ['B', 1, labels?.col1], ['B', 2, labels?.col2]] as const)
  .filter(([, , label]) => !!label && /^[a-z]{3,}$/i.test(label) && !/^(?:row|col|column|mixed|pure)$/i.test(label))
  .filter(([player, option, label], _, all) => !all.some(([p, o, l]) => p === player && o !== option && new RegExp(`^(?:${labelPattern(l!)})$`, 'i').test(label!)))
  .map(([player, option, label]) => ({ player, option, re: new RegExp(String.raw`\b((?:player\s+)?${player})\s+(?:(does(?:\s+not|n['’]t)?(?:\s+(?:always|never))?|never|always)\s+)?(${labelPattern(label!)})\b`, 'gi') }));

const optionActionHolds = (g: GamePayoffs, player: 'A' | 'B', option: 1 | 2, mode?: string) => {
  const ranges = equilibriumSet(g).map((r) => player === 'A' ? [r.x0, r.x1] : [r.y0, r.y1]).map(([lo, hi]) => option === 1 ? [lo, hi] : [1 - hi, 1 - lo]), denied = /\bnot\b|n['’]t\b/i.test(mode ?? '');
  return /\bnever\b/i.test(mode ?? '') ? ranges.every(([, hi]) => hi === 0) !== denied : /\balways\b/i.test(mode ?? '') ? ranges.every(([lo]) => lo === 1) !== denied : denied ? ranges.some(([lo]) => lo === 0) : ranges.some(([, hi]) => hi > 0);
};

const matchOptionAction = (x: string, labels: OptionLabels | null | undefined) => {
  for (const { player, option, re } of optionVerbPatterns(labels)) {
    const m = new RegExp(`^${re.source}$`, 'i').exec(x);
    if (m && /[AB]$/.test(m[1])) return { player, option, mode: m[2] };
  }
  return null;
};

function optionActionProposition(p: string, labels: OptionLabels | null | undefined, g: GamePayoffs): boolean | null {
  const groups = p.replace(/^either\s+/i, '').split(/\s*,?\s+or\s+/i).map((s) => s.split(/\s*,?\s+and\s+/i).map((x) => matchOptionAction(x, labels)));
  if (groups.flat().length < 2 || !groups.every((actions) => actions.every((m) => m !== null))) return null;
  const universal = (mode?: string) => /\b(?:always|never)\b/i.test(mode ?? '');
  return groups.some((actions) => actions.filter((m) => universal(m.mode)).every((m) => optionActionHolds(g, m.player, m.option, m.mode)) && equilibriumSet(g).some((r) => (['A', 'B'] as const).every((player) => {
    const own = actions.filter((m) => m.player === player && !universal(m.mode)), [lo, hi] = player === 'A' ? [r.x0, r.x1] : [r.y0, r.y1];
    const denied = (mode?: string) => /\bnot\b|n['’]t\b/i.test(mode ?? '');
    const absent1 = own.some((m) => m.option === 1 && denied(m.mode)), absent2 = own.some((m) => m.option === 2 && denied(m.mode));
    const plays1 = own.some((m) => m.option === 1 && !denied(m.mode)), plays2 = own.some((m) => m.option === 2 && !denied(m.mode));
    return absent1 ? !absent2 && !plays1 && lo === 0 : absent2 ? !plays2 && hi === 1 : (!plays1 || hi > 0) && (!plays2 || lo < 1);
  })));
}

const PURE_NOUN = String.raw`pure(?:-strategy)?\s+(?:nash\s+)?equilibri(?:um|a)(?:\s+here)?`;
const PURE_PRED = String.raw`(?:(?:is|remains|stays)\s+(?:not\s+)?(?:an?\s+)?(?:strict|unique|absent)(?:\s+equilibrium)?|(?:(?:does\s+not|never)\s+)?(?:pays?|gives?|yields?|earns?|receives?)\s+(?:player\s+)?[AB]\s+(?:(?:more\s+than|less\s+than|at\s+least|at\s+most)\s+)?[-−]?\d+(?:\.\d+)?|(?:does\s+not\s+)?exists?(?:\s+here|\s+in\s+this\s+game)?)`;
const PURE_NP = new RegExp(String.raw`\b(no|some|an?|every|each)\s+(${PURE_NOUN})\s+(${PURE_PRED})(?=\s*(?:[.!?,;:]|$))`, 'gi');

function equilibriumPredicates(text: string, g: GamePayoffs): { text: string; issues: string[]; claims: number } {
  const issues: string[] = [];
  let claims = 0;
  if (!/\b(?:equilibri(?:um|a)|dominant\s+strategy|mix(?:es)?|randomi[sz](?:e|es))\b/i.test(text)) return { text, issues, claims };
  const rects = equilibriumSet(g), mixed = rects.some((r) => (r.x1 > 0 && r.x0 < 1) || (r.y1 > 0 && r.y0 < 1));
  const pure = [1, 2].some((r) => [1, 2].some((c) => cellAOf(g, r as 1 | 2, c as 1 | 2) >= cellAOf(g, (3 - r) as 1 | 2, c as 1 | 2) && cellBOf(g, r as 1 | 2, c as 1 | 2) >= cellBOf(g, r as 1 | 2, (3 - c) as 1 | 2)));
  const end = String.raw`(?:\s+here|\s+in\s+this\s+game|\s+at\s+equilibrium|\s+at\s+all)?(?=\s*(?:[.!?,;:]|$)|\s*,?\s+(?:and|but|so|because)\b)`, noun = String.raw`(pure|mixed)(?:-strategy)?\s+(?:nash\s+)?equilibri(?:um|a)\b`;
  const existenceEnds = new Set<number>();
  const conditional = (at: number) => /\b(?:if|when(?:ever)?|unless|suppos\w*|assuming|provided)\b[^,;:.!?]*$/i.test(text.slice(0, at));
  const judge = (span: string, yes: boolean, denied: boolean) => {
    claims++;
    if (yes === denied) issues.push(`prose ${denied ? 'denies' : 'asserts'} "${span}", but the game contradicts it`);
    return span;
  };
  text = text.replace(new RegExp(String.raw`\b(?:(?:there\s+(?:is|are)(?:\s+not|n['’]t)?|(?:the\s+)?game\s+(?:(?:therefore|thus|hence|still|also|actually|indeed)\s+)?(?:has(?:\s+not)?|does(?:\s+not|n['’]t)?\s+have))\s+(?:an?|any|no|some)\s+${noun}|(?:an?|no|some)\s+${noun}\s+(?:exists?|does(?:\s+not|n['’]t)?\s+exist))${end}`, 'gi'), (span: string, kind: string | undefined, kind2: string | undefined, at: number) => {
    if (conditional(at) || /^pure$/i.test(kind2 ?? '')) return span;   // pure noun quantifiers belong to PURE_NP
    existenceEnds.add(at + span.length);
    return judge(span, /^pure$/i.test(kind ?? kind2!) ? pure : mixed, /\b(?:not|no)\b|n['’]t\b/i.test(span));
  });
  text = text.replace(new RegExp(String.raw`\b(?:the\s+)?(?:only|sole|unique)\s+(?:nash\s+)?equilibrium\s+(?:is|isn['’]t)\s+(?:not\s+)?(pure|mixed)\b${end}`, 'gi'), (span: string, kind: string, at: number) => {
    if (conditional(at)) return span;
    const unique = rects.length === 1 && rects[0].x0 === rects[0].x1 && rects[0].y0 === rects[0].y1;
    return judge(span, unique && (/^pure$/i.test(kind) ? pure : mixed), /\bnot\b|n['’]t\b/i.test(span));
  });
  const dominant = (player: string, degree: string | undefined) => {
    const d = player === 'A' ? [g.a11 - g.a21, g.a12 - g.a22] : [g.b11 - g.b12, g.b21 - g.b22];
    return [-1, 1].some((sign) => /^weakly$/i.test(degree ?? '') ? d.every((v) => sign * v >= 0) && d.some((v) => sign * v > 0) : d.every((v) => sign * v > 0));
  };
  text = text.replace(new RegExp(String.raw`\b(neither|both|either)\s+(?:player\s+)?([AB])\s+(?:nor|and|or)\s+(?:player\s+)?([AB])\s+(?:has|have)\s+(no|an?|any)\s+(?:(strictly|weakly)\s+)?dominant\s+strategy\b${end}`, 'gi'), (span: string, quant: string, a: string, b: string, det: string, degree: string | undefined, at: number) => {
    if (!/^[AB]$/.test(a) || !/^[AB]$/.test(b) || conditional(at)) return span;
    const yes = [a, b].map((p) => dominant(p, degree) !== /^no$/i.test(det));
    judge(span, /^neither$/i.test(quant) ? yes.every((v) => !v) : /^both$/i.test(quant) ? yes.every(Boolean) : yes.some(Boolean), false);
    return ' '.repeat(span.length);   // consumed subject scope must not become a positive claim about B
  });
  text = text.replace(new RegExp(String.raw`\b(?:player\s+)?([AB])\s+(?:has(?:\s+not)?|does(?:\s+not|n['’]t)?\s+have)\s+(?:an?|any|no)\s+(?:(strictly|weakly)\s+)?dominant\s+strategy\b${end}`, 'gi'), (span: string, player: string, degree: string | undefined, at: number) => {
    if (!/^[AB]$/.test(player) || conditional(at)) return span;
    return judge(span, dominant(player, degree), /\b(?:not|no)\b|n['’]t\b/i.test(span));
  });
  text = text.replace(new RegExp(String.raw`\b(?:without\s+(?:an?|any)\s+|no\s+)(pure|mixed)(?:-strategy)?\s+(?:nash\s+)?equilibri(?:um|a)\b(?:\s+(?:exists?|is\s+(?:available|present)|can\s+(?:exist|be\s+found)|at\s+all))?${end}`, 'gi'), (span: string, kind: string, at: number) => conditional(at) || existenceEnds.has(at + span.length) ? span : judge(span, /^pure$/i.test(kind) ? pure : mixed, true));
  // A bare negative mix claim can name a pure equilibrium; a sentential denial excludes every matching equilibrium.
  text = text.replace(new RegExp(String.raw`\b(?:player\s+)?([AB])\s+(?:(does(?:\s+not|n['’]t)?|never|always)\s+)?(?:mix(?:es)?|randomi[sz](?:e|es))\b${end}`, 'gi'), (span: string, player: string, mode: string | undefined, at: number) => {
    if (!/^[AB]$/.test(player) || conditional(at) || /\bhow(?:ever)?\s+$/i.test(text.slice(0, at))) return span;   // "however A mixes" asserts no mix
    const mixes = rects.some((r) => player === 'A' ? r.x1 > 0 && r.x0 < 1 : r.y1 > 0 && r.y0 < 1);
    const playsPure = rects.some((r) => player === 'A' ? r.x0 === 0 || r.x1 === 1 : r.y0 === 0 || r.y1 === 1);
    const yes = /^never$/i.test(mode ?? '') ? !mixes : /^always$/i.test(mode ?? '') ? !playsPure : /\bnot\b|n['’]t\b/i.test(mode ?? '') ? playsPure : mixes;
    return judge(span, yes, false);
  });
  return { text, issues, claims };
}

function pureNounPredicates(text: string, g: GamePayoffs): { text: string; issues: string[]; claims: number } {
  const pure = computeAllNE(g).filter((n) => n.type === 'pure'), issues: string[] = [];
  let claims = 0;
  text = text.replace(PURE_NP, (span: string, quant: string, _: string, pred: string) => {
    const figure = /\b(?:pays?|gives?|yields?|earns?|receives?)\s+(?:player\s+)?([AB])\s+(?:(more\s+than|less\s+than|at\s+least|at\s+most)\s+)?([-−]?\d+(?:\.\d+)?)/i.exec(pred);
    const denied = /\b(?:not|never)\b/i.test(pred);
    const matches = pure.filter((n) => {
      const r = (n.x === 1 ? 1 : 2) as 1 | 2, c = (n.y === 1 ? 1 : 2) as 1 | 2;
      let yes: boolean;
      if (figure) {
        const v = figure[1].toUpperCase() === 'A' ? cellAOf(g, r, c) : cellBOf(g, r, c), num = Number(figure[3].replace('−', '-')), cmp = figure[2]?.toLowerCase();
        yes = cmp === 'more than' ? v > num : cmp === 'less than' ? v < num : cmp === 'at least' ? v >= num : cmp === 'at most' ? v <= num : v === num;
      } else yes = /\bstrict\b/i.test(pred) ? cellAOf(g, r, c) > cellAOf(g, (3 - r) as 1 | 2, c) && cellBOf(g, r, c) > cellBOf(g, r, (3 - c) as 1 | 2)
        : /\bunique\b/i.test(pred) ? pure.length === 1 : /\bexists?\b/i.test(pred);
      return denied ? !yes : yes;
    });
    const ok = /^an?$/i.test(quant) && /\bexists?\b/i.test(pred) ? (pure.length > 0) !== denied : /^no$/i.test(quant) ? !matches.length : /^(?:every|each)$/i.test(quant) ? matches.length === pure.length : matches.length > 0;
    claims++;
    if (!ok) issues.push(`prose says "${span}", but ${matches.length} of ${pure.length} pure equilibria satisfy that predicate`);
    return ' '.repeat(span.length);   // consumed scope must not become a positive figure in another judge
  });
  return { text, issues, claims };
}

const matchJointPayoff = (p: string, g: GamePayoffs) => {
  const m = /^\s*(?:the\s+outcome\s+gives\s+both\s+[AB]\s+and\s+[AB]\s+a\s+payoff\s+of|(?:both(?:\s+players|\s+[AB]\s+and\s+[AB])?|[AB]\s+and\s+[AB]\s+each|each\s+player)\s+(?:receives?|gets?|earns?))\s+(-?\d+(?:\.\d+)?)\s*$/i.exec(p);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const cells = [[g.a11, g.b11], [g.a12, g.b12], [g.a21, g.b21], [g.a22, g.b22]];
  const holds = cells.some(([a, b]) => Math.abs(a - v) < 1e-9 && Math.abs(b - v) < 1e-9);
  return { v, holds };
};

/** S28: sentential operators, read before any judge. A denial ("It is not true that P", "That P is false", "Nor does A prefer
 *  X", "Does A prefer X? No.") becomes P with its one verb negated, for the direct-negation judges; "…? Yes." and a negative
 *  question ("Isn't X better?") become P. An opaque frame ("One might think that P", a bare "Suppose P.") and any other
 *  question assert nothing and are cut, as is a denial no single verb carries; "not (P and Q)" is judged here. */
// R9 (8 real records): players who share a label ("North route" for both) lost every sentence written in it, though its owner is often
// named: "A prefers the South route to the North route", "against B's South route", "is better for A". Those become Row/Col names, always read.
// A sentence with a figure or a mix is left alone unless every label in it gets an owner: the judges of figures bind one to the nearest label.
const pats = (ls: (string | undefined)[]) => ls.filter((x): x is string => !!x?.trim()).map(labelPattern).join('|') || '(?!)';
const sharedLabels = (labels: OptionLabels | null | undefined) => [labels?.row1, labels?.row2].filter((l) => l?.trim() && [labels?.col1, labels?.col2].some((k) => k?.trim().toLowerCase() === l.trim().toLowerCase()));
const ownLabels = (text: string, labels: OptionLabels | null | undefined): string => !sharedLabels(labels).length ? text : text.split(/((?<=[.!?;])\s+)/).map((sen) => {
  let out = sen;
  for (const [p, one, two, gen] of [['A', labels?.row1, labels?.row2, 'Row'], ['B', labels?.col1, labels?.col2, 'Col']] as const) {
    if (!one?.trim() || !two?.trim() || one.trim().toLowerCase() === two.trim().toLowerCase()) continue;
    const lab = String.raw`(?:(?:the|an?)\s+)?(?:${labelPattern(one)}|${labelPattern(two)})\b`, nm = (t: string) => `${gen} ${new RegExp(`^(?:(?:the|an?)\\s+)?(?:${labelPattern(one)})$`, 'i').test(t.trim()) ? 1 : 2}`;
    const own = String.raw`(?<![\w'’-])${p}(?:\s+(?:likewise|also|similarly|always|still|instead|then|strictly))?\s+(?:prefers?|favou?rs?|chooses?|uses?|plays?|picks?|takes?|selects?|does\s+(?:better|best|worse|worst)\s+with)\s+`;
    const re = new RegExp(String.raw`(${own})(${lab})|(?<![\w'’-])${p}['’]s\s+(${lab})|(${lab})(?=\s+(?:is|does)\s+(?:(?:likewise|also|strictly|always)\s+)?(?:better|best|worse|worst)\s+for\s+${p}\b)`, 'gi');
    out = out.replace(re, (_, v: string | undefined, x: string | undefined, poss: string | undefined, subj: string | undefined) => (v ?? '') + nm((x ?? poss ?? subj)!))
      // "A plays X a third as often as Y": Y is A's too.
      .replace(new RegExp(String.raw`(\b${gen} [12]\s[^,;:.]{0,40}?\b(?:often|frequently)\s+(?:as|than)\s+)(${lab})`, 'gi'), (_, v: string, x: string) => v + nm(x));
  }
  // Nor under "once / unless / as long as B plays X with probability V": the mix judge takes that supposed mix for a stated one.
  return /(?<!\b(?:Row|Col)\s)\d|\b(?:probabilit|mix|odds|random|percent|half|third|quarter|fifth|time|split|often|frequently)/i.test(out) && (/\b(?:once|after|unless|until|provided|as\s+(?:soon|long)\s+as)\b/i.test(out) || new RegExp(String.raw`\b(?:${pats([labels?.row1, labels?.row2, labels?.col1, labels?.col2])})\b`, 'i').test(out)) ? sen : out;
}).join('');
// S4: "A prefers X once / as long as B plays Y with probability V" supposes B's mix, as "when" does; only a preference is then judged at that mix.
const SUPPOSES = /\b(?:prefers?|better|best)\b[^,;]*\b(?:once|after|provided(?:\s+that)?|as\s+(?:soon|long)\s+as)\s+(?:player\s+)?[AB]\s+[^,;]*$/i;
function sentential(text: string, labels: OptionLabels | null | undefined, g: GamePayoffs): { text: string; issues: string[]; claims: number } {
  // Tuple positions name the players even when labels collide; protect label punctuation before aside parsing.
  for (const [r, row] of [[1, labels?.row1], [2, labels?.row2]] as const) for (const [c, col] of [[1, labels?.col1], [2, labels?.col2]] as const) {
    if (!row?.trim() || !col?.trim() || labels?.row1?.trim().toLowerCase() === labels?.row2?.trim().toLowerCase() || labels?.col1?.trim().toLowerCase() === labels?.col2?.trim().toLowerCase()) continue;
    const names = (s: string) => escapeRe(s.trim()).replace(/\s+/g, '\\s+');
    text = text.replace(new RegExp(`\\(\\s*${names(row)}\\s*,\\s*${names(col)}\\s*\\)`, 'gi'), `(Row ${r}, Col ${c})`);
  }
  const issues: string[] = [];
  let claims = 0;
  const LAB = [labels?.row1, labels?.row2, labels?.col1, labels?.col2].filter((x): x is string => !!x?.trim()).map(labelPattern)
    .concat(String.raw`\b(?:row|col(?:umn)?)\s+[12]\b`).join('|');
  const PAIR_SUBJ = String.raw`(?:${LAB})\s+(?:with|and|paired\s+with|alongside)\s+(?:${LAB})`;
  const AUX = String.raw`is|are|was|were|would|will|could|can|should|might|must|may|does|do|did|has|have`;
  // A subject one verb can negate: a player, an option, a profile, an equilibrium, "it"/"there"; never a quantifier.
  const SUBJ = String.raw`(?:player\s+)?[AB](?![\w'’])|(?:player\s+)?[AB]['’]s\s+(?:\w+\s+){0,2}?(?:strategy|payoff|best\s+(?:response|reply)|choice)|it|there|(?:the\s+)?game|(?:(?:the|a|an|some|any|every|each)\s+)?(?:(?:unique|only|mixed|pure|nash)\s+)*equilibri(?:um|a)|(?:the\s+)?(?:profile\s+|outcome\s+|cell\s+|pair\s+)?\([^()]{1,60}\)|${LAB}`;
  const ADVB = String.raw`(?:(?:always|still|also|then|thus|clearly|certainly|strictly|weakly|only|really|actually)\s+)?`;
  const SAYV = String.raw`(?:say|think|claim|suggest|conclude|assume|believe|suppose|argue|expect|guess|imagine)`;
  const DENY = String.raw`(?:(?:it\s+(?:is|was|would\s+be)\s+|it['’]s\s+)(?:simply\s+|plainly\s+|just\s+)?(?:not\s+(?:true|the\s+case|so|correct|right|accurate)|false|untrue|incorrect|inaccurate|wrong|by\s+no\s+means\s+(?:true|the\s+case)|an?\s+(?:mistake|error|myth|misconception|fallacy))|it\s+isn['’]t\s+(?:true|the\s+case|so|correct|right)|(?:nor|neither)\s+is\s+it\s+(?:true|the\s+case|so))(?:\s+to\s+${SAYV})?\s+that\s*,?\s+`;
  // Opaque: a belief held by someone else or under a modal ("we might think"), never the writer's own "we conclude that".
  const OPAQUE = String.raw`(?:it\s+(?:is|was|may\s+be|might\s+be)\s+|it['’]s\s+)(?:not\s+(?:obvious|clear|evident|certain|immediately\s+(?:obvious|clear)|a\s+given)|unclear|uncertain|doubtful|tempting\s+to\s+${SAYV}|natural\s+to\s+${SAYV}|easy\s+to\s+${SAYV})\s+that\s+|(?:(?:one|you|someone|people|many|some|(?:a|the)\s+(?:\w+\s+)?(?:reader|player|observer|student|newcomer|novice|beginner))\s+(?:(?:might|may|could|would|will|often|sometimes|initially|naively|first)\s+)*|we\s+(?:might|may|could|would)\s+(?:(?:initially|naively|first)\s+)?)${SAYV}s?\s+(?:that\s+)?`;
  const SUPPOSE = String.raw`(?:suppose|supposing|imagine|assume|assuming|pretend)\s+(?:that\s+)?`;
  const FALSEP = String.raw`(?:is|was)\s+(?:simply\s+|plainly\s+)?(?:false|untrue|wrong|mistaken|incorrect|inaccurate|not\s+(?:true|the\s+case|so|correct)|a\s+myth)`;
  const LEAD = String.raw`(^|[;:]\s*|,\s*(?:(?:and|but|yet|so|while|whereas|though|although|since|because)\s+)?|\b(?:and|but|yet)\s+|\b(?=(?:it|nor|neither)\b))((?:(?:however|moreover|indeed|still|also|yet|but|and|so|thus|hence|again|of\s+course|in\s+fact|in\s+truth)\s*,?\s+)*)`;
  // Groups: 1 lead, 2 its adverbs, 3 denial, 4 opaque, 5 supposition, 6 "nor", 7 "that" of "That P is false", 8 its P.
  const OP = new RegExp(String.raw`${LEAD}(?:(${DENY})|(${OPAQUE})|(${SUPPOSE})|((?:nor|neither)\s+)(?=(?:${AUX})\s+(?:${SUBJ})\s)|((?:the\s+(?:claim|idea|notion|belief|view|assertion|suggestion|statement)\s+)?that\s+)(?=(.+?)\s+${FALSEP}(?=\s*(?:$|[.;:!?]|,\s*(?:but|and|since|because|as|so)\b))))`, 'gi');
  const END = /\s*(?:[;:]|,\s*(?:but|and|yet|so|while|whereas|though|although|since|because|given|nor)\b|[.!?]+\s*$|$)/i;
  const FRAME = String.raw`(?:(?:when(?:ever)?|if|once|against|versus|facing|given|under)\b[^,]*,\s*)?`;
  const VERB = new RegExp(String.raw`^(${FRAME}(?:${SUBJ})\s+)(${ADVB})(?:(${AUX})\b|([a-z]+?)(e?s)\b)`, 'i');
  const NEGW = /\b(?:not|never|no(?!\s+(?:worse|less|lower|smaller|better|more|higher|greater|larger)\b)|none|neither|nor|nothing|cannot)\b|n['’]t\b/i;
  const UNIV_TAIL = new RegExp(String.raw`\s*,?\s*(?:(?:regardless|irrespective)\s+of\b|no\s+matter\b|whatever\b|whichever\b|either\s+way\b|${ANY_UNIV})[^,;]*$`, 'i');
  const negate = (p: string): string | null => {
    const dn = new RegExp(`^(?:${DENY})(.+)$`, 'i').exec(p);
    if (dn) return dn[1];   // "it is not true that it is not true that P" is P
    const np = new RegExp(String.raw`^(no|some|an?|every|each)\s+(${PURE_NOUN})\s+(${PURE_PRED})\s*$`, 'i').exec(p);
    if (np) {
      if (/^(?:does\s+not\s+)?exists?\b/i.test(np[3]) && /^an?$/i.test(np[1])) return `${np[1]} ${np[2]} ${/^does\s+not/i.test(np[3]) ? np[3].replace(/^does\s+not\s+/i, '') : `does not ${np[3].replace(/^exists\b/i, 'exist')}`}`;
      let pred = np[3];
      if (/^(?:every|each)$/i.test(np[1])) pred = /\b(?:not|never)\b/i.test(pred) ? pred.replace(/\b(?:does\s+not|not|never)\s+/i, '')
        : /^(?:is|remains|stays)\b/i.test(pred) ? pred.replace(/^(is|remains|stays)\s+/i, '$1 not ') : `never ${pred}`;
      return `${/^no$/i.test(np[1]) || /^(?:every|each)$/i.test(np[1]) ? 'Some' : 'No'} ${np[2]} ${pred}`;
    }
    const dom = /^(neither|both|either)\s+(?:player\s+)?([AB])\s+(?:nor|and|or)\s+(?:player\s+)?([AB])\s+(?:has|have)\s+(no|an?|any)\s+((?:(?:strictly|weakly)\s+)?dominant\s+strategy)$/i.exec(p);
    if (dom && /^[AB]$/.test(dom[2]) && /^[AB]$/.test(dom[3])) {
      const quant = /^neither$/i.test(dom[1]) ? 'Either' : /^both$/i.test(dom[1]) ? 'Either' : 'Both', no = /^neither$/i.test(dom[1]) ? /^no$/i.test(dom[4]) : !/^no$/i.test(dom[4]);
      return `${quant} ${dom[2]} ${quant === 'Either' ? 'or' : 'and'} ${dom[3]} have ${no ? 'no' : 'a'} ${dom[5]}`;
    }
    const joint = matchJointPayoff(p, g);
    if (joint !== null) {
      claims++;
      if (joint.holds) issues.push(`prose denies that both players receive ${joint.v}, but a cell pays (${joint.v}, ${joint.v})`);
      return '';
    }
    const gn = /^(?:player\s+)?([AB])\s+gains?\s+nothing\s+by\s+(?:switching\s+to|playing)\s+(.+)$/i.exec(p);
    if (gn && /^[AB]$/.test(gn[1])) return `${gn[1]} gains by switching to ${gn[2]}`;
    const action = optionActionProposition(p, labels, g);
    if (action !== null) {
      claims++;
      if (action) issues.push(`prose denies "${p}", but that equilibrium action proposition holds`);
      return '';
    }
    const single = matchOptionAction(p, labels);
    if (single && !/\b(?:never|always)\b/i.test(single.mode ?? '')) {
      claims++;
      if (optionActionHolds(g, single.player, single.option, /\bnot\b|n['’]t\b/i.test(single.mode ?? '') ? 'does not' : undefined)) issues.push(`prose denies "${p}", but that equilibrium action holds`);
      return '';
    }
    const mix = /^(?:player\s+)?([AB])\s+(?:(does(?:\s+not|n['’]t)?|never|always)\s+)?(mix(?:es)?|randomi[sz](?:e|es))$/i.exec(p);
    if (mix && /^[AB]$/.test(mix[1])) return `${mix[1]} ${/^never$/i.test(mix[2] ?? '') ? '' : /^always$/i.test(mix[2] ?? '') ? 'does not ' : /\bnot\b|n['’]t\b/i.test(mix[2] ?? '') ? 'always ' : 'never '}${/^mix/i.test(mix[3]) ? 'mixes' : 'randomizes'}`;
    // A leading universal ("whatever B does, P", "no matter what B plays P") is in the denial's scope: it moves after P's
    // negated verb ("P' whatever B does"), where the judges read "not (for all)". Over a negated P, not (for all, not P) is
    // "for some, P": the universal goes and the unframed claim reads existentially.
    const uf = new RegExp(String.raw`^((?:(?:regardless|irrespective)\s+of\s+|no\s+matter\s+)?(?:what(?:ever)?|which(?:ever)?)\s+(?:\w+\s+)?(?:player\s+)?[AB]\s+(?:\w+\s+)?(?:does|do|did|plays?|chooses?|picks?|selects?|uses?|takes?)|(?:regardless|irrespective)\s+of\s+(?:player\s+)?[AB](?:['’]s\s+(?:choice|move|play|option|strategy|action)|(?![\w'’]))|either\s+way|${OPP_UNIV}|${ANY_UNIV})(?:\s*,\s*|\s+(?=(?:${SUBJ})\s))`, 'i').exec(p);
    if (uf) { const q = p.slice(uf[0].length), n = negate(q); return n && (NEGW.test(q) ? n : `${n} ${new RegExp(`^(?:${ANY_UNIV})$`, 'i').test(uf[1]) ? 'in every case' : uf[1]}`); }
    const pair = new RegExp(String.raw`^(${PAIR_SUBJ}|\([^()]{1,60}\))\s+(is|are|remains|stays|isn['’]t|aren['’]t)\s+(not\s+)?((?:an?\s+)?(?:pure\s+)?(?:nash\s+)?equilibri(?:um|a))\s*$`, 'i').exec(p);
    if (pair) return `${pair[1]} ${/^are/i.test(pair[2]) ? 'are' : 'is'} ${pair[3] || /n['’]t$/i.test(pair[2]) ? '' : 'not '}${pair[4]}`;
    const countBound = /^(there\s+(?:is|are)|(?:the\s+)?game\s+has)\s+no\s+(more|fewer)\s+than\s+((?:\w+|\d+)\s+pure(?:-strategy)?\s+(?:nash\s+)?equilibri(?:um|a)(?:\s+here|\s+in\s+this\s+game)?)$/i.exec(p);
    if (countBound) return `${countBound[1]} ${countBound[2]} than ${countBound[3]}`;
    const fr = new RegExp(`^${FRAME}`, 'i').exec(p)![0].length;
    const core = p.slice(fr).replace(/\([^()]*\)/g, '()').replace(/\bbetween\s+[^,;]+?\s+and\s+/gi, 'between ');
    if (/\b(?:and|or|but|while|whereas|so|because|since|although|though|unless|which)\b|[,;:]/i.test(core)) return null;
    // Only the main clause's negation is denied: "not (A prefers X when B does not play Y)" keeps "does not play Y".
    const sub = p.slice(fr).search(/\s(?:when(?:ever)?|if|once|against|versus|facing|given|under|after|regardless|irrespective|whatever|whichever|no\s+matter|either\s+way)\b/i);
    const main = sub < 0 ? p.slice(fr) : p.slice(fr, fr + sub);
    // The leftmost negation scopes over the rest: only it is removed ("not (A does not never X)" is "A does never X").
    const mm = main.replace(/\([^()]*\)/g, (x) => '_'.repeat(x.length)), n = NEGW.exec(mm);
    if (n) {
      const r = new RegExp(String.raw`\b(?:(${AUX})\s+not|(is|are|was|were|has|have|does|do|did|would|could|should)n['’]t|(is|are|has|have|exists?)\s+no|(can)(?:not|['’]t)|(wo)n['’]t|(never))\s+`, 'i').exec(mm);
      if (!r || n.index < r.index || n.index >= r.index + r[0].length) return null;
      const w = r[1] ?? r[2] ?? (r[3] ? `${r[3]} a` : r[4] ?? (r[5] ? 'will' : 'sometimes'));   // "not never" is "sometimes"
      return `${p.slice(0, fr)}${main.slice(0, r.index)}${w} ${p.slice(fr + r.index + r[0].length).replace(UNIV_TAIL, '')}`;
    }
    // "not (A sometimes / ever prefers X)" is "A never prefers X", the universal denial.
    const so = new RegExp(String.raw`^(${FRAME}(?:${SUBJ})\s+(?:(?:${AUX})\s+)?)(?:sometimes|occasionally|at\s+times|ever)\s+`, 'i').exec(p);
    if (so && !/^[ab]\s/.test(so[1].slice(fr))) return `${so[1]}never ${p.slice(so[0].length)}`;
    const v = VERB.exec(p);
    if (!v || /^[ab]\s/.test(v[1].slice(fr))) return null;   // "a mixed …" is the article
    const rest = p.slice(v[0].length);
    if (v[3]) return /^ha(?:s|ve)$/i.test(v[3]) ? `${v[1]}${/^has$/i.test(v[3]) ? 'does' : 'do'} not ${v[2]}have${rest}` : `${v[1]}${v[3]} not ${v[2]}${rest.replace(/^\s+/, '')}`;
    const base = v[5] === 'es' && /(?:x|ch|sh|ss|o)$/i.test(v[4]) ? v[4] : v[4] + (v[5] === 'es' ? 'e' : '');
    return `${v[1]}does not ${v[2]}${base}${rest}`;
  };
  // D1: excluded middle. A P the judges refute makes "not P" true: nothing is left to judge. These stay as they were: "or" (its false half refutes nothing), "not never", "any" ("not
  // better in either column", S28q denies each) and a presupposition ("the unique equilibrium is …", false either way with two).
  const refuted = (p: string) => !new RegExp(ANY_UNIV, 'i').test(p) && !/\bor\b|\bnot\s+never\b|\b(?:unique|only|sole)\b[^.]*\bequilibri/i.test(p) && validateProseClaims(null, `${p}.`, g, computeAllNE(g), false, labels).issues.length > 0;
  const deny = (p: string) => { if (!refuted(p)) return negate(p); claims++; return ''; };
  // A clause that denies a payoff figure or "X is B's dominant option" itself: the judges of those read no "not".
  const DENIED = /(?:\b(?:not|never|cannot)|n['’]t)\s+(?:\w+\s+){0,2}?(?:(?:pay|get|earn|receive|give|yield|net|score|bring|return)s?\b[^%]{0,50}?(?<![\w.])[-−]?\d+(?:\.\d+)?(?![\d%]|\s*(?:%|per\s?cent|times?\b))|(?:player\s+)?[AB]['’]s\s+(?:\w+\s+)?dominant\s+(?:option|strategy|choice|action|move)\b)/i;
  const deniedClause = (c: string): string => {
    if (!DENIED.test(c) || /\b(?:probabilit\w*|chance|of\s+the\s+time)\b/i.test(c)) return c;
    const p = negate(c.trim())?.replace(/\bsometimes\s+/i, '');   // the figure judge reads a bare "A gets 3" as "in some cell"
    if (!p || DENIED.test(p)) return c; // a second denial inside would recurse
    if (refuted(p)) { claims++; return ''; }
    // "does not get 5" with no single cell named may mean "not everywhere"; "never" and a named cell are judged.
    // A label both players have names a cell only with its owner ("A's X against B's Y"); without one, the figure judge reads any cell.
    const oc = ownLabels(c, labels), bare = new RegExp(pats(sharedLabels(labels)), 'i').test(oc);
    const cell = !bare && ([[labels?.row1, labels?.row2, 'Row'], [labels?.col1, labels?.col2, 'Col']] as const).every(([x, y, gen]) => new RegExp(`${pats([x, y])}|\\b${gen} [12]\\b`, 'i').test(oc));
    if ((cell || (bare ? /\bdominant\b/i : /\bnever\b|\bdominant\b/i).test(c)) && validateProseDirectionsDetailed(`${p}.`, labels, g).claims > 0) {
      claims++;
      issues.push(`prose denies "${p}", but it holds`);
      return '';
    }
    return c;
  };
  // "not (P and Q)" is false iff P and Q each hold (each part's denial flags); "not (either P or Q)", iff either does.
  const denyAll = (p: string): void => {
    const or = new RegExp(String.raw`\s+or\s+(?=(?:${SUBJ})\s)`, 'i').test(p);
    const parts = p.replace(/^either\s+/i, '').split(new RegExp(String.raw`\s*,?\s+${or ? 'or' : 'and'}\s+(?=(?:${SUBJ})\s)`, 'i'));
    if (parts.length < 2) return;
    // A consumed action returns '' with its verdict; keep that verdict scoped to its part until aggregation.
    const r = parts.map((part) => {
      const start = issues.length, before = claims, n = negate(part), own = issues.splice(start), count = claims - before;
      claims = before;
      return n === null ? null : n === '' ? { issues: own, claims: count } : validateProseDirectionsDetailed(`${n}.`, labels, g);
    });
    if (!r.every((x) => x !== null)) return;
    if (r.every((x) => x.claims > 0)) claims++;
    if (or ? r.some((x) => x.issues.length > 0) : r.every((x) => x.issues.length > 0))
      issues.push(`prose denies "${p}", but ${or ? 'a part' : 'each part'} of it holds: ${r.flatMap((x) => x.issues.slice(0, 1)).join('; ')}`);
  };
  // Yes/no questions ("Does A prefer X?", "When B plays Y, is X better for A?"), set straight; an answer decides them.
  const Q = new RegExp(String.raw`^((?:(?:so|but|and|then|now|well|yet|still)\s*,?\s+)?)((?:(?:when(?:ever)?|if|once|against|versus|facing)\s+[^,?]{0,60}?(?:${LAB})\s*,?\s+)?)(${AUX})(n['’]t|\s+not)?\s+(${SUBJ})\s+([^?]+?)\s*\?$`, 'i');
  const WHQ = new RegExp(String.raw`^(?:(?:so|but|and|then|now|well|yet|still)\s*,?\s+)?(?:(?:when(?:ever)?|if|once|against|versus|facing)\s+[^,?]{0,60}?,\s+)?(?:why|how|what|which|who|whom|whose|where|whether|(?:${AUX})(?:n['’]t)?)\b`, 'i');
  const ANS = new RegExp(String.raw`^(?:(no|yes|not\s+(?:so|really|quite|here|at\s+all))\s*[.!,;:—–-]|(?:it|they|he|she|that)\s+(?:${AUX})(n['’]t|\s+not)?\s*[.!])\s*`, 'i');
  const sents = text.split(/(?<=[.!?])(\s+)/);
  for (let k = 0; k < sents.length; k += 2) {
    let s = sents[k];
    // Resolve a tuple's noun reference before a consumed pure-noun predicate removes its antecedent.
    s = s.replace(new RegExp(String.raw`((?:\b${PURE_NOUN}\s+${PURE_PRED}|\b(?:there\s+(?:is|are)(?:\s+not|n['’]t)?|(?:the\s+)?game\s+(?:has|does(?:\s+not|n['’]t)?\s+have))\s+(?:an?|any|no|some|(?:(?:exactly|only|at\s+least|at\s+most|(?:no\s+)?more\s+than|(?:no\s+)?fewer\s+than)\s+)?(?:zero|one|two|three|four|five|\d+))\s+${PURE_NOUN}(?:\s+in\s+this\s+game)?)\s*,?\s+(?:and|but|yet)\s+(?:the\s+)?(?:profile\s+)?\([^()]{1,60}\)\s+(?:is|isn['’]t|remains|stays)\s+(?:not\s+)?)(one)(?=\s*(?:[.!?,;:]|$)|\s+(?:(?:is|was)\s+(?:false|untrue|wrong|mistaken|incorrect|inaccurate|not\s+(?:true|the\s+case|so|correct)|a\s+myth)|if|provided|assuming|only\s+if)\b)`, 'gi'), '$1a pure equilibrium');
    // "Suppose P. Then Q." is "If P, then Q": the frame judges read it.
    const sup = new RegExp(String.raw`^${SUPPOSE}([^,;:]+?)\.$`, 'i').exec(s);
    if (sup && /^then\b/i.test(sents[k + 2] ?? '')) [s, sents[k + 1], sents[k + 2]] = [`If ${sup[1]}, ${sents[k + 2]}`, '', ''];
    // Only interrogative syntax is a question: "A gains nothing by X when B is at Y?" (real, false) is still a claim.
    const npQuestion = /\?\s*$/.test(s) && new RegExp(String.raw`^(?:no|some|an?|every|each)\s+${PURE_NOUN}\s+${PURE_PRED}\s*\?$`, 'i').test(s.trim());
    if (npQuestion && ANS.test(sents[k + 2] ?? '')) {
      const ans = ANS.exec(sents[k + 2])!, body = s.replace(/\?\s*$/, '');
      sents[k + 2] = sents[k + 2].slice(ans[0].length);
      s = `${ans[1] && /^yes$/i.test(ans[1]) ? body : deny(body) ?? ''}.`;
    }
    if (/\?\s*$/.test(s) && (Q.test(s.trim()) || WHQ.test(s.trim()))) {
      const q = Q.exec(s.trim()), ans = ANS.exec(sents[k + 2] ?? '');
      const p = q && !/^[ab]$/.test(q[5]) ? `${q[1]}${q[2] ? `${q[2].replace(/\s*,?\s*$/, '')}, ` : ''}${q[5]} ${q[3].toLowerCase()} ${q[6]}` : null;
      if (p && ans) sents[k + 2] = sents[k + 2].slice(ans[0].length);
      const no = ans && (ans[1] ? !/^yes$/i.test(ans[1]) : !!ans[2]);
      s = p && ans ? (no ? deny(p) ?? '' : p) : p && q![4] ? p : '';
      if (s) s = `${s[0].toUpperCase()}${s.slice(1)}.`;
    }
    for (let m: RegExpExecArray | null, from = 0; s && ((OP.lastIndex = from), (m = OP.exec(s))); ) {
      const opEnd = m.index + m[0].length;
      let pEnd: number, p: string | null;
      if (m[7] !== undefined) {   // "That P is false": the predicate goes with it
        pEnd = opEnd + m[8].length + new RegExp(String.raw`^\s+${FALSEP}`, 'i').exec(s.slice(opEnd + m[8].length))![0].length;
        p = deny(m[8]);
        if (p === null) denyAll(m[8]);
      } else {
        const tail = s.slice(opEnd);
        pEnd = opEnd + END.exec(tail)!.index;
        // "Suppose P; then Q" frames Q: the frame judges read it.
        if (m[5] !== undefined && (m.index > 0 || /[;:]|,\s*(?:then|so)\b|\bthen\b/i.test(tail))) { from = opEnd; continue; }
        const body = m[6] !== undefined ? s.slice(opEnd, pEnd).replace(new RegExp(String.raw`^(${AUX})\s+(${SUBJ})\s+`, 'i'), '$2 $1 ') : s.slice(opEnd, pEnd);
        p = m[3] !== undefined || m[6] !== undefined ? deny(body) : null;
        if (p === null && m[4] === undefined && m[5] === undefined) denyAll(body);
      }
      const head = s.slice(0, m.index), rest = s.slice(pEnd);
      if (p && !head && !m[1]) p = `${p[0].toUpperCase()}${p.slice(1)}`;
      s = p ? `${head}${m[1]}${p}${rest}` : head ? `${head}${rest}` : rest.replace(/^\s*[;:,]?\s*(?:(?:but|and|yet|so)\s+)?/i, '');
      from = p ? m.index + m[1].length + p.length : head.length;
    }
    sents[k] = DENIED.test(s) ? s.replace(/[.!]\s*$/, '').split(/(\s*[;:]\s*|,?\s+(?:so|and|but|while|whereas|because|since|yet|though|although)\s+)/i).map((c, i) => (i % 2 ? c : deniedClause(c))).join('') + (/[.!]\s*$/.exec(s)?.[0] ?? '') : s;
  }
  return { text: sents.join(''), issues, claims };
}

export function validateProseDirections(text: string, labels: OptionLabels | null | undefined, g: GamePayoffs): string[] {
  return validateProseDirectionsDetailed(text, labels, g).issues;
}

/** Same check, also reporting how many preference claims were parsed (0 = nothing verifiable). */
/** G4: an option's name carries no claim, so its words ("Hold Firm", "Even Split", the 1 of "Col 1") must not be read as one. Every
 *  name is swapped for a neutral word before any judge reads the text.
 *  shortcut: all or nothing. A text that also shortens or inflects a name ("Coastal is better") is read as written; upgrade by
 *  resolving short names first. */
const NEUTRAL = ['Zorvex', 'Quilmar', 'Brantol', 'Dwimble'];
/** Both players may have the same option ("Swerve"): one name, one word. */
const neutralFor = (names: string[], i: number) => NEUTRAL[names.findIndex((n) => n.toLowerCase() === names[i].toLowerCase())];
function neutralNames(text: string, names: string[]): string | null {
  if (names.some((n) => !n)) return null;
  for (const i of [0, 1, 2, 3].sort((x, y) => names[y].length - names[x].length)) text = text.replace(new RegExp(String.raw`(?<![\w’'-])${escapeRe(names[i])}(?![\w-])`, 'g'), neutralFor(names, i));
  const loose = [...names.map(labelPattern), ...names.flatMap((n) => n.split(/[\s-]+/)).filter((w) => w.length > 2 && !/^(?:the|and|for|not|all|always|never)$/i.test(w)).map((w) => String.raw`\b${escapeRe(w.replace(/(?:ing|ed|e?s|e)$/, ''))}(?:e|d|e?s|\w?ed|\w?ing)?\b`)]   // \"better\" is no form of \"Bet\";
  return loose.some((l) => new RegExp(l, 'i').test(text)) ? null : text;
}

export function validateProseDirectionsDetailed(rawText: string, labels: OptionLabels | null | undefined, g: GamePayoffs): { issues: string[]; claims: number } {
  const names = [labels?.row1, labels?.row2, labels?.col1, labels?.col2].map((n) => (n ?? '').trim()), text = neutralNames(rawText ?? '', names);
  if (text === null) return judgeDirections(rawText, labels, g);
  const [row1, row2, col1, col2] = names.map((_, i) => neutralFor(names, i)), r = judgeDirections(text, { ...labels, row1, row2, col1, col2 }, g);
  return { ...r, issues: r.issues.map((m) => names.reduce((t, n, i) => t.replaceAll(NEUTRAL[i], () => n), m)) };
}

function judgeDirections(rawText: string, labels: OptionLabels | null | undefined, g: GamePayoffs): { issues: string[]; claims: number } {
  // ONE normalisation, here, for every check below. Deciding this per regex gave
  // seven sites seven different ideas of what a minus is, and the validators
  // failed in BOTH directions: three checks missed 100% of false claims written
  // with any unicode minus (measured 400/400 across 5 spellings), while the
  // comparative check, whose class omits U+2014/U+FF0D/U+2010, read "\u20144" as 4
  // and flagged 35% of TRUE claims as false. normalizeProseMinus explains why the
  // prose rule is deliberately narrower than the numeric-field one.
  let text = normalizeProseMinus(rawText);
  const issues: string[] = [];
  let claimCount = 0;
  if (!text) return { issues, claims: 0 };
  const sent = sentential(canonTie(text), labels, g);   // S28: denials set straight, opaque frames and open questions cut
  text = sent.text; issues.push(...sent.issues); claimCount += sent.claims;
  const ep = equilibriumPredicates(text, g);
  text = ep.text; issues.push(...ep.issues); claimCount += ep.claims;
  const np = pureNounPredicates(text, g);
  text = np.text; issues.push(...np.issues); claimCount += np.claims;
  text = text.replace(/(^|[.!?;:]\s*)([^.!?;:]+)(?=[.!?;:]|$)/g, (span: string, lead: string, body: string) => {
    const yes = optionActionProposition(body.trim(), labels, g);
    if (yes === null) return span;
    claimCount++;
    if (!yes) issues.push(`prose asserts "${body.trim()}", but no equilibrium satisfies that action proposition`);
    return lead + ' '.repeat(body.length);
  });
  for (const { player, option, re } of optionVerbPatterns(labels)) {
    text = text.replace(re, (span: string, subject: string, mode: string | undefined, _: string, at: number) => {
      if (!/[AB]$/.test(subject) || !/^\s*(?:[.!?,;:]|$)/.test(text.slice(at + span.length)) || /\b(?:if|when(?:ever)?|once|with|whether|against|unless|given|suppos\w*|assuming|provided)\b[^,;:.!?]*$/i.test(text.slice(0, at))) return span;
      claimCount++;
      if (!optionActionHolds(g, player, option, mode)) issues.push(`prose says "${span}", but no matching equilibrium action holds`);
      return span;
    });
  }
  if (!text.trim()) return { issues, claims: claimCount };
  // "for sure" / "for certain" are empty intensifiers that carry no referent,
  // but they sit between a label and its frame and break the adjacency the
  // claim parser measures ("If B chooses Col 2 for sure, A's best response is
  // Row 1 for sure" parsed as a claim about the wrong column — C17 draw 4).
  // Deleting them can only remove text, never invent an anchor.
  const sureText = text;   // S27b: the 0/1 judge still reads "A plays X for sure" as probability 1
  text = text.replace(/\s+for\s+(?:sure|certain)\b/gi, '').replace(/\bapprox\.(?=\s*\d)/gi, 'approximately');
  // S26a: a degree or hedge before a comparative carries no direction ("is a bit / far / noticeably / no doubt better"): dropped
  // (never after a negation: "not much better"); a denying one ("rarely / in no way better") reads "not"; "hardly / scarcely
  // better" (barely? not?) is left unread. A hedge aside KEEP would hold (", not surprisingly,", ", more likely,") reads ", surely,".
  const NLAB = [labels?.row1, labels?.row2, labels?.col1, labels?.col2].filter((x): x is string => !!x?.trim()).map(labelPattern).join('|') || '(?!)';
  // R2 (real record): "the Standard Contract does better with Review" has an OPTION as subject and the other player's option as object: it
  // does better against it. Only a player chooses ("B does better with Review"); "B facing X does better with Y" keeps B as the subject.
  const [RL, CL] = [pats([labels?.row1, labels?.row2]), pats([labels?.col1, labels?.col2])];
  // S4: "unless / until B plays Y with probability above V" is "when … below V".
  text = text.replace(/(\b(?:prefers?|better|best)\b[^,;:.]*)\b(?:unless|until)(\s+(?:player\s+)?[AB]\s+[^,;:.]{1,60}?\bprobability\s+)(above|below)\b/gi, (_, c: string, m: string, d: string) => `${c}when${m}${/above/i.test(d) ? 'below' : 'above'}`);
  // J7 (invented wording): "B plays X when / once A plays Y with probability V" says X is B's reply to that mix, so it is judged as "B prefers X …";
  // where the two options tie at V, either may be played.
  for (const [p, q, L1, L2, K1, K2] of [['A', 'B', labels?.row1, labels?.row2, labels?.col1, labels?.col2], ['B', 'A', labels?.col1, labels?.col2, labels?.row1, labels?.row2]] as const) {
    if (!L1?.trim() || !L2?.trim() || !K1?.trim() || !K2?.trim()) continue;
    const does = String.raw`(?:plays?|chooses?|picks?|uses?|takes?)\s+`, own = (r: 1 | 2, c: 1 | 2) => (p === 'A' ? cellAOf(g, r, c) : cellBOf(g, c, r));
    text = text.replace(new RegExp(String.raw`(?<![\w'’])((?:player\s+)?${p})\s+${does}(${labelPattern(L1)}|${labelPattern(L2)})(\s+(?:once|when|whenever|if)\s+(?:player\s+)?${q}\s+${does}(${labelPattern(K1)}|${labelPattern(K2)})\s+with\s+probability\s+)(?:(0?\.\d+|0|1(?:\.0+)?)(?![\d/]|\.\d)|(?=(?:above|below|over|under|more|less|at\s+(?:least|most))\b))`, 'gi'), (m: string, who: string, x: string, mid: string, k: string, v: string | undefined) => {
      const one = new RegExp(`^(?:${labelPattern(K1)})$`, 'i').test(k), w = one ? Number(v) : 1 - Number(v), d = w * (own(1, 1) - own(2, 1)) + (1 - w) * (own(1, 2) - own(2, 2));
      return v && Math.abs(d) <= 0.0051 * Math.abs(own(1, 1) - own(2, 1) - own(1, 2) + own(2, 2)) + 1e-9 ? m : `${who} prefers ${x}${mid}${v ?? ''}`;
    });
  }
  // J9 (1 real record): "At Express/Economy against Morning, the courier is indifferent" names both options, so only the frame matters.
  for (const [x, y] of [[labels?.row1, labels?.row2], [labels?.col1, labels?.col2]]) if (x?.trim() && y?.trim())
    text = text.replace(new RegExp(String.raw`\bat\s+(?:(?:${labelPattern(x)})\s*/\s*(?:${labelPattern(y)})|(?:${labelPattern(y)})\s*/\s*(?:${labelPattern(x)}))\s+(?=against\b)`, 'gi'), '');
  text = ownLabels(text, labels);
  // J2R: "At the first equilibrium A earns 3 rather than 1" compares two outcomes, not two options in one column: where the second figure is what
  // the opposite cell pays, it is true and goes, for every contrast judge below. The first figure stays, held to the cell the sentence names.
  text = text.replace(/(?<![\d.])(-?\d+(?:\.\d+)?)\s*,?\s+(?:rather\s+than|instead\s+of)\s+(?:the\s+)?(-?\d+(?:\.\d+)?)(?=\s*(?:[,;:)!?]|\.(?!\d)|$))/gi, (m: string, n: string, w: string, at: number) => {
    const s = text.slice(clauseStart(text, at, '.;:!?'), at), who = s.match(/(?<![\w'’])[AB](?![\w'’])/g)?.pop();
    if (!/\b(?:equilibrium|outcome)\b/i.test(s) || /\b(?:against|facing|versus|when|if|once|whether|unless|stay\w*|switch\w*|mov\w+|deviat\w*|mix\w*)\b/i.test(s)) return m;
    const named = (x?: string, y?: string) => { const [p, q] = [x, y].map((l) => new RegExp(pats([l]), 'i').test(s)); return p === q ? [1, 2] : p ? [1] : [2]; };
    return named(labels?.row1, labels?.row2).some((r) => named(labels?.col1, labels?.col2).some((c) => (/\boutcome\b/i.test(s) || computeAllNE(g).some((e) => e.x === 2 - r && e.y === 2 - c))
      && [cellAOf, cellBOf].some((pay, k) => who !== 'BA'[k] && pay(g, r, c) === Number(n) && pay(g, 3 - r, 3 - c) === Number(w)))) ? n : m;
  });
  // R8 (real record): "Launch now option is better" is "Launch now is better"; the noun hid the claim.
  text = text.replace(new RegExp(String.raw`\b(${RL}|${CL})\s+(?:option|choice|strategy|action|move)\s+(?=(?:(?:also|still|always|clearly|likewise)\s+)?(?:is|does|pays|gives|earns|yields|beats|performs|fares|works)\b)`, 'gi'), '$1 ');
  if (![labels?.row1, labels?.row2].some((l) => l && [labels?.col1, labels?.col2].some((k) => k?.trim().toLowerCase() === l.trim().toLowerCase())))
    for (const [own, opp] of [[RL, CL], [CL, RL]]) text = text.replace(new RegExp(String.raw`(?<!\b(?:against|facing|versus|vs\.?|to|under|with|given|by|play\w*|cho\w+|pick\w*|us(?:e|es|ing)|tak\w+|select\w*|adopt\w*)\s+(?:(?:the|an?)\s+|[AB]['’]s\s+)?)\b(${own})\s+(does|performs|fares|works)\s+(better|best|worse|worst)\s+with\s+(?=(?:(?:the|an?)\s+)?(?:${opp})\b)`, 'gi'), '$1 $2 $3 against ');
  const NEVER_LEAD = String.raw`never|nowhere|not\s+once|at\s+no\s+(?:point|time)|under\s+no\s+circumstances?|on\s+no\s+occasion|in\s+no\s+(?:case|column|row|situation|scenario)|in\s+neither\s+(?:column|row|case)`;
  const CMPW = String.raw`(?=(?:the\s+)?(?:better|worse|best|worst|higher|lower|greater|larger|bigger|smaller|more|less|preferable|superior|inferior)\b)`;
  const HEDGE = String.raw`(?:not\s+(?:surprisingly|unexpectedly|unusually)|no\s+(?:doubt|wonder|question)|without\s+(?:a\s+)?(?:doubt|question)|of\s+course)`;
  // S28: a universal inside the verb phrase is "always", an any-universal "ever" ("A does not in every case prefer X" is "does not
  // always prefer X", "is not in either column better" "is not ever better"); fronted, "Not always / Not in every case does A
  // prefer X" is "A does not always prefer X", "Not always is X better" "X is not always better".
  const MID_AUX = String.raw`is|are|was|were|would|will|could|can|should|might|may|must|does|do|did`;
  text = text.replace(new RegExp(String.raw`\b(${MID_AUX})((?:\s+not|n['’]t)?)\s+(?:(${OPP_UNIV})|${ANY_UNIV})\s+(?=[a-z])`, 'gi'), (_, aux: string, n: string, u: string | undefined) => `${aux}${n} ${u ? 'always' : 'ever'} `)
    .replace(new RegExp(String.raw`\b((?:player\s+)?[AB]|${NLAB})\s+(?:${OPP_UNIV})\s+(?=[a-z]+s\b)`, 'g'), '$1 always ')
    .replace(new RegExp(String.raw`(^|[.!;:]\s+)not\s+(?:always|${OPP_UNIV})\s+(?:(${MID_AUX})\s+((?:player\s+)?[AB]|${NLAB})|(is|are|would\s+be)\s+(?!(?:no|not|there)\b)([^,;.!?]{1,40}?))\s+(?=[a-z])`, 'gi'),
      (_, l: string, aux?: string, subj?: string, cop?: string, x?: string) => (aux ? `${l}${subj} ${aux} not always ` : `${l}${x} ${cop} not always `));
  text = text.replace(/\bnever\s+(?:once|ever)\b/gi, 'never').replace(new RegExp(String.raw`(?<!\b(?:not|no|never)\s+|n['’]t\s+)\b(?:noticeably|considerably|significantly|substantially|markedly|marginally|slightly|somewhat|barely|even|far|much|vastly|predictably|unsurprisingly|understandably|naturally|typically|often|a\s+(?:bit|little|lot)|by\s+far|${HEDGE})\s+${CMPW}`, 'gi'), '')
    .replace(new RegExp(String.raw`(?:\s*,\s*)?\b(hardly|scarcely)(?:\s*,)?\s+${CMPW}`, 'gi'), ' $1_')
    .replace(new RegExp(String.raw`\b(?:rarely|seldom|in\s+no\s+way|by\s+no\s+means)\s+${CMPW}`, 'gi'), 'not ')
    .replace(new RegExp(String.raw`\s*,\s*(?:in\s+no\s+way|by\s+no\s+means|not\s+at\s+all|rarely|seldom)\s*,\s*${CMPW}`, 'gi'), ' not ')
    // "In no way is X better …" is "X is not better …"; "Never / At no point is X better", "Never does A prefer X" keep the
    // universal: "X is never better", "A does never prefer X" ("Rarely does A …" is "A does rarely …"; an aside, "Never, whatever B
    // does, does A …", leads). "(Only) against Q is X better" is "against Q, X is better".
    .replace(new RegExp(String.raw`(^|[.!;:]\s+)(?:(${NEVER_LEAD})|in\s+no\s+way|by\s+no\s+means|rarely|seldom|hardly\s+ever)\s+(is|are|would\s+be)\s+(?!(?:no|not|there)\b)([^,;.!?]{1,40}?)\s+${CMPW}(?=[^?]*(?:[.!;]|$))`, 'gi'),
      (_, l: string, nv: string | undefined, aux: string, x: string) => `${l}${x} ${nv && /^would/i.test(aux) ? 'would never be' : `${aux} ${nv ? 'never' : 'not'}`} `)
    .replace(new RegExp(String.raw`(^|[.!;:]\s+)(?:(${NEVER_LEAD})|(rarely|seldom|(?:hardly|scarcely)\s+ever))(?:\s*,\s*([^,;.!?]{1,40}?)\s*,)?\s+(does|do|did|would|will|could|can|should|might|may|must)\s+((?:player\s+)?[AB]|${NLAB})\s+(?=[a-z])(?=[^?]*(?:[.!;]|$))`, 'gi'),
      (_, l: string, nv: string | undefined, adv: string | undefined, aside: string | undefined, aux: string, subj: string) => `${l}${aside ? `${aside}, ` : ''}${subj} ${aux} ${nv ? 'never' : adv} `)
    .replace(new RegExp(String.raw`(^|[.!;:]\s+)(?:only\s+)?((?:against|versus|facing|when|if)\s+[^,;.!?]{1,40}?)\s+(is|are|would\s+be)\s+(?!(?:no|not|there)\b)([^,;.!?]{1,40}?)\s+${CMPW}(?=[^?]*(?:[.!;]|$))`, 'gi'), '$1$2, $4 $3 ')
    .replace(new RegExp(String.raw`,\s*(?:${HEDGE}|(?:more|less)\s+(?:likely|clearly|obviously|surprisingly|plainly|evidently|certainly)|all\s+the\s+more|more\s+often\s+than\s+not)\s*,`, 'gi'), ', surely,');
  const named = [
    { player: 'A' as const, option: 1 as const, names: [labels?.row1, 'Row 1'] },
    { player: 'A' as const, option: 2 as const, names: [labels?.row2, 'Row 2'] },
    { player: 'B' as const, option: 1 as const, names: [labels?.col1, 'Col 1', 'Column 1'] },
    { player: 'B' as const, option: 2 as const, names: [labels?.col2, 'Col 2', 'Column 2'] },
  ];
  // Label attribution (C12 draw 34, the Penalty Kick preset): a scenario label
  // is usable unless it is AMBIGUOUS — identical to one of the other player's
  // labels, or matching one of them outright ("Left" against "Kick Left").
  // Sharing a mere word is not ambiguity: "Kick Left" and "Dive Left" are
  // distinct phrases, and the old vocabulary-overlap rule silently dropped BOTH
  // preset labels, so every directional sentence written in them went unread.
  // A player whose own two labels are identical loses both (nothing to tell
  // them apart); the generic Row/Col names are always kept, so statements in
  // those terms are judged either way (C9 draw 33).
  const norm = (s?: string) => (s ?? '').trim().toLowerCase();
  const full = (pat: string, text: string) => new RegExp(`^(?:${pat})$`, 'i').test(text.trim());
  const labelOf = { A: [labels?.row1, labels?.row2], B: [labels?.col1, labels?.col2] } as const;
  const ambiguous = (player: 'A' | 'B', label?: string): boolean => {
    const me = norm(label);
    if (!me) return true;
    const mine = labelOf[player].map(norm).filter(Boolean);
    if (mine[0] && mine[0] === mine[1]) return true;
    const theirs = labelOf[player === 'A' ? 'B' : 'A'].map(norm).filter(Boolean) as string[];
    // Containment counts too: "Campus" inside "Promote Campus" cannot be
    // attributed on its own once the story elides the verb ("B promotes
    // Downtown … and Campus" — training-gold row 2790).
    const inside = (pat: string, text: string) => new RegExp(pat, 'i').test(text);
    // "No warning" vs "Warning" reads as containment, but the pair is a
    // NEGATION, not an ambiguity: findLabels already prefers the longer span,
    // so the negated form wins wherever its words appear and a bare mention
    // belongs to the affirmative label (C16 draw 25).
    const NEGATION = /^(?:no|not|non-?|never|without|skip|avoid|refrain\s+from|don'?t|do\s+not)\s+/i;
    const negatedPair = (a: string, b: string) => NEGATION.test(a) && full(labelPattern(b), a.replace(NEGATION, '').trim());
    return theirs.some((t) => {
      if (negatedPair(t, me) || negatedPair(me, t)) return false;
      return t === me || full(labelPattern(label!), t) || full(labelPattern(t), me)
        || inside(labelPattern(label!), t) || inside(labelPattern(t), me);
    });
  };
  // SHORT-LABEL ALIASES WERE TRIED AND REVERTED. Prose shortens "Hunt Stag"/
  // "Hunt Hare" to "Stag"/"Hare" (L10 draw 40), and adding the distinguishing
  // remainder as an alias does catch it — but the alias then matched inside the
  // other player's labels ("Review" inside "Manual Review"), flagged 2 training
  // golds, and broke the C4 draw-20 parenthetical test. Two rounds of collision
  // guards did not clear both. The class stays open rather than ship a rule that
  // suppresses correct prose; the explicit-player parse below already covers the
  // same sentences whenever the labels are written out in full.
  // S20c: a pair sharing its last word ("North route"/"South route") is also read by its capitalised head ("South"),
  // case-sensitively, unless that word occurs in any other label (the collision that sank the tail alias above).
  const words = (s?: string) => (s ?? '').trim().split(/\s+/);
  const head = (p: 'A' | 'B', o: 1 | 2): string | undefined => {
    const [x, y] = labelOf[p].map(words), w = (o === 1 ? x : y)[0];
    const others = [...labelOf[p === 'A' ? 'B' : 'A'], labelOf[p][2 - o]].flatMap(words).map((t) => t.toLowerCase());
    return x.length === 2 && y.length === 2 && x[1].toLowerCase() === y[1].toLowerCase() && /^[A-Z][a-z]{2,}$/.test(w)
      && !others.includes(w.toLowerCase()) ? w : undefined;
  };
  const sets = named.flatMap((n) => {
    const scenarioName = ambiguous(n.player, n.names[0]) ? undefined : n.names[0], hd = scenarioName && head(n.player, n.option);
    return [...new Map([scenarioName, ...n.names.slice(1)].filter((x): x is string => !!x && x.trim().length > 0).map((x) => [norm(x), x])).values()]
      .map((x) => ({ player: n.player, option: n.option, re: new RegExp(labelPattern(x), 'gi') }))
      // In lower case only as the subject of a comparison ("changes with the route: morning is better against …"): elsewhere it is a plain word.
      .concat(hd ? [{ player: n.player, option: n.option, re: new RegExp(`\\b${hd}\\b|(?<=(?:^|[:;,.]\\s|\\b(?:while|whereas|and|but|so|that)\\s)\\s*(?:the\\s+)?)${hd.toLowerCase()}(?=\\s+(?:is|does)\\s+(?:strictly\\s+)?(?:better|best|worse|worst)\\b)`, 'g') }] : []);
  });
  text = canonMix(text, sets);
  // S25c: an aside with no label, figure or claim word (", of course,", "(the bold move)", "— in short —") is dropped where it
  // cannot join two clauses: before a predicate, between a verb and its object label, or before a one-label frame that ends the
  // sentence (no connective there: ", however, against Q." is elliptical). A hedge (", it seems,") is dropped too: the lead form
  // ("It seems X is better") was always judged. KEEP words (a frame, negation, contrast, recipient, claim) leave it as written.
  const KEEP = /\b(?:when\w*|if|unless|once|whether|what\w*|whichever|regardless|irrespective|either|neither|both|against|versus|vs|facing|except|but|not|never|no|nor|none|nothing|than|rather|instead|only|unlike|while|whereas|where|so|and|or|(?:for|from|to)\s+(?:the|each|both|either|player)|tie[sd]?|equal\w*|indifferent|same|better|worse|best|worst|prefer\w*|favou?r\w*|dominan\w*|pays?|earns?|gives?|yields?|beats?|wins?|loses?|more|less|higher|lower)\b|n['’]t\b|\b(?:player\s+)?[AB]\b(?!['’])/i;
  const AS_OK = { test: (x: string) => x.length <= 40 && x.split(/\s+/).length <= 6 && !/\d/.test(x) && !KEEP.test(x) && !findLabels(x, sets).length };
  const CONN = /^(?:however|though|yet|still|then|meanwhile|conversely|by\s+contrast|in\s+contrast|on\s+the\s+other\s+hand|in\s+turn|likewise|similarly|again|also|otherwise|alternatively|equally|in\s+return)$/i;
  const NEXT_PRED = /^\s*(?:(?:always|still|also|clearly|strictly|then|now|again|likewise|simply)\s+)?(?:is|are|was|were|would|will|could|might|does|do|did|remains?|stays?|pays?|earns?|gives?|yields?|beats?|wins|dominates?|prefers?|favou?rs?|better|worse|best|preferable|rather|instead|than|over|more|less)\b/i;
  const asideAt = (x: string, before: string, after: string): boolean => {
    if (x && !AS_OK.test(x)) return false;
    const h = findLabels(after.slice(0, 160), sets)[0], pre = h ? after.slice(0, h.index) : '';
    if (x && NEXT_PRED.test(after)) return true;
    if (x && h && /\b(?:prefers?|favou?rs?|picks?|chooses?|plays?|selects?|uses?|takes?|is|are|was|were|be|becomes?|remains?|answers?|counters?|meets?)\s*$/i.test(before)
      && /^\s*(?:(?:player\s+)?[AB]['’]s\s+)?(?:the\s+|an?\s+)?$/i.test(pre) && !NEXT_PRED.test(after.slice(h.index + h.length))) return true;
    const bl = findLabels(before, sets).pop();   // "B answers Cooperate, of course, with Advance": the reply's object
    if (x && h && bl && /^\s*$/.test(before.slice(bl.index + bl.length)) && /\b(?:answers?|counters?|meets?|(?:responds?|repl(?:y|ies))\s+to)\s+(?:(?:player\s+)?[AB]['’]s\s+)?(?:the\s+|an?\s+)?$/i.test(before.slice(0, bl.index))
      && /^\s*with\s+(?:the\s+|an?\s+)?$/i.test(pre)) return true;
    if (!x && /\b(?:against|versus|vs|facing|when\w*|if|once|unless|whether|with)\b[^;:.!?—(]*$/i.test(before)) return false;   // a frame already: a list
    return !!h && !CONN.test(x.trim()) && /^\s*(?:against|versus|vs\.?|facing|(?:when|whenever|if|once)\s+(?:player\s+)?[AB]\s+(?:plays|chooses|picks|uses|takes|selects))\s+(?:(?:player\s+)?[AB]['’]s\s+)?(?:the\s+|an?\s+)?$/i.test(pre)
      && /^\s*(?:[.;!?](?=\s|$)|$)/.test(after.slice(h.index + h.length));
  };
  // Parentheses and dashes pair unambiguously; commas go segment by segment, so a kept ", Advance," still lets the
  // aside after it close ("If A plays Cooperate, Advance, the bold move, is better").
  text = text.replace(/\s*\(\s*([^()]{1,60}?)\s*\)(?=[\s,])|\s*(?:—|\s–)\s*([^—–]{1,60}?)\s*(?:—|–\s)/g,
    (m, b: string | undefined, d: string | undefined, at: number, s: string) => (asideAt((b ?? d ?? '').trim(), s.slice(0, at), s.slice(at + m.length)) ? (b !== undefined ? '' : ' ') : m));
  // At a comma, a lone label X: "A's safer option, X, is worse" drops the description; "B's best reply (to Q), X, pays/whether …"
  // reads "… is X, which pays/whether …"; "Against Q, X, is better" and "B prefers, X" drop the stray comma.
  const BEST_HEAD = /(?:\b((?:player\s+)?[AB]|the\s+[\w’'-]+(?:\s+[\w’'-]+)?)['’]s|\b((?:player\s+)?[AB]|the\s+[\w’'-]+(?:\s+[\w’'-]+)?)\s+has\s+(?:a|an|one|the)|\b(its|their))\s+((?:(?:only|single|unique|clear)\s+)?(?:best|better|optimal|preferred|(?:strictly\s+)?dominant|smartest|right)\s+(?:option|choice|move|action|plan|strategy|route|pick|play|reply|response|answer|bet)(?:\s+(?:to|against)\s+[^,;]{1,40}?)?)\s*$/i;
  const DESC_HEAD = /(?:^|\s)(?:(?:player\s+)?[AB]['’]s|its|their)\s+(?:(?:safe|safer|risky|riskier|bold|bolder|cautious|aggressive|other|first|second|default|usual|cheap|cheaper|costly|alternative)\s+)?(?:option|choice|move|action|plan|strategy|alternative|pick|play)\s*$/i;
  const FRAME0 = /^\s*(?:(?:both\s+)?whether|regardless|irrespective|no\s+matter|whatever|whichever|either\s+way|against|versus|vs\.?|facing|when|whenever|if|once)\b/i;
  const sg = text.split(/(\s*,\s*)/);
  for (let k = 2; k < sg.length; k += 2) {
    const prev = sg[k - 2], x = sg[k], nx = k + 2 < sg.length ? sg[k + 2] : null, lh = findLabels(x, sets), l0 = lh[0];
    const lone = nx !== null && lh.length === 1 && /^\s*(?:the\s+|an?\s+)?$/i.test(x.slice(0, l0.index)) && /^\s*$/.test(x.slice(l0.index + l0.length));
    const ph = findLabels(prev, sets).pop(), best = lone ? BEST_HEAD.exec(prev) : null, desc = lone ? DESC_HEAD.exec(prev) : null;
    if (nx !== null && x.trim() && asideAt(x.trim(), sg.slice(0, k - 1).join(''), ' ' + sg.slice(k + 2).join(''))) { sg.splice(k - 2, 5, `${prev} ${nx.trimStart()}`); k -= 2; }
    else if (best && (NEXT_PRED.test(nx!) || FRAME0.test(nx!))) {
      sg.splice(k - 2, 5, `${prev.slice(0, best.index)}${best[3] ?? `${best[1] ?? best[2]}'s`} ${best[4]} is ${x.trim()}${NEXT_PRED.test(nx!) ? ', which' : ''} ${nx!.trimStart()}`); k -= 2;
    } else if (lone && desc && NEXT_PRED.test(nx!)) { sg.splice(k - 2, 5, `${prev.slice(0, desc.index)}${desc.index ? ' ' : ''}${x.trim()} ${nx!.trimStart()}`); k -= 2; }
    else if (lone && ph && ph.player !== l0.player && /^\s*$/.test(prev.slice(ph.index + ph.length)) && /\b(?:against|versus|vs\.?|facing|when|whenever|if|once)\b[^;:.!?]*$/i.test(prev.slice(0, ph.index))
      && NEXT_PRED.test(nx!)) sg.splice(k, 3, `${x.trimEnd()} ${nx!.trimStart()}`);
    // "X, not Y, is better": the subject's contrast names its own other option; "X is better" already says it.
    else if (nx !== null && lh.length === 1 && ph && ph.player === l0.player && ph.option !== l0.option && /^\s*$/.test(prev.slice(ph.index + ph.length))
      && /^(?:not|rather\s+than|instead\s+of)\s+(?:the\s+|an?\s+)?$/i.test(x.slice(0, l0.index)) && /^\s*$/.test(x.slice(l0.index + l0.length)) && NEXT_PRED.test(nx)) { sg.splice(k - 2, 5, `${prev} ${nx!.trimStart()}`); k -= 2; }
    // a bare comma before a sentence-ending one-label frame, when it is the clause's first comma ("X, not Y, against Q" keeps it)
    else if ((k === 2 || /[.!?;:]\s|—/.test(prev)) && /^(?:against|versus|vs\.?|facing|when|whenever|if|once)\b/i.test(x)
      && asideAt('', sg.slice(0, k - 1).join(''), ' ' + sg.slice(k).join(''))) { sg.splice(k - 2, 3, `${prev} ${x}`); k -= 2; }
    else if (l0 && /^\s*(?:the\s+|an?\s+)?$/i.test(x.slice(0, l0.index)) && /\b(?:prefers?|favou?rs?|picks|chooses|plays|selects)$/i.test(prev)) { sg.splice(k - 2, 3, `${prev} ${x.trimStart()}`); k -= 2; }
  }
  text = sg.join('');

  const payoff = (player: 'A' | 'B', own: 1 | 2, opp: 1 | 2) =>
    player === 'A' ? cellAOf(g, own, opp) : cellBOf(g, opp, own);
  const describe = (player: 'A' | 'B', own: 1 | 2, opp: 1 | 2) => {
    const alt = (3 - own) as 1 | 2;
    return `${player}'s option ${own} vs option ${alt} against opponent option ${opp} pays ${payoff(player, own, opp)} vs ${payoff(player, alt, opp)}`;
  };

  // Desirability wording carries the same claim as "better" ("Offer bribe is
  // very tempting when B runs a light inspection" — C13 draw 20) and was
  // simply outside the vocabulary; it still needs a label and a frame, so the
  // anchoring is unchanged.
  const STRICT_AFTER_DESIRE = /^\s*(?:is|are|looks?|seems?|becomes?)\s+(?:(?:very|quite|highly|especially|particularly|really|rather|more|most|clearly|strictly)\s+)*(?:tempting|attractive|appealing|preferable|advantageous|worthwhile|worth\s+it)\b|^\s*(?:(?:always|also|still|clearly)\s+)?(?:(?:would|will|does|do)(?:\s+not|n['’]t)?\s+pay\s+off|pays\s+off)\b/i;
  // S22: a leading adverb ("Defect always does better"), evaluative synonyms ("A's optimal choice", "the way to go") and more
  // "beats" verbs. A recipient named after the verb ("… is better for B") is checked at the anchor.
  const STRICT_AFTER = /^\s*(?:(?:always|never|also|likewise|still|clearly|strictly|then|thus|therefore|now|instead|again|similarly|consistently|probably|perhaps|surely|certainly|obviously|indeed|actually|apparently|arguably|presumably|evidently|definitely|really|supposedly|seemingly|undoubtedly|plainly|likely)\s+)?(?:is|are|does|works|do|doing|being|(?:would|will|might|may|could|can|should|must|does|do|did)(?:\s+(?:not|never)|n['’]t)?(?:\s+(?:probably|perhaps|surely|certainly|obviously|indeed|actually|apparently|arguably|presumably|evidently|definitely|really|supposedly|seemingly|undoubtedly|plainly|likely|also|still|always|clearly|then))?\s+(?:be|do)|(?:seems?|appears?|looks?)(?:\s+to\s+(?:be|do))?)\s+(?:(?:strictly|clearly|always|sometimes|occasionally|ever|likewise|also|again|still|therefore|thus|only|usually|generally|simply|just|probably|perhaps|surely|certainly|obviously|indeed|actually|apparently|arguably|presumably|evidently|definitely|really|supposedly|seemingly|undoubtedly|plainly|likely)\s+)?(?:(?:(?:the\s+)?[\w’'-]+['’]s|the|its|their)\s+)?(?:better|best|optimal|preferred|smarter|wiser|stronger|right\s+(?:choice|move|option|reply|response)|way\s+to\s+go)\b|^\s*(?:(?:always|also|likewise|still|clearly|strictly)\s+)?(?:beats|dominates|outperforms|outscores|outearns|outdoes|tops|trumps|wins)\b|^\s*(?:gives|yields|earns|pays)\s+(?:(?:player\s+)?[AB]|\w+)\s+(?:a\s+(?:payoff|return)\s+of\s+)?-?\d+(?:\.\d+)?\s*(?:rather\s+than|instead\s+of|vs\.?|versus|compared|over)\b/i;
  // "A's best response is Row 1" / "A's best reply is Inspect" states a strict
  // preference as a noun phrase; the vocabulary only had verbs (C17 draw 4,
  // which was written in generic Row/Col names the screen always keeps).
  // S21: also "B's best response to Open Plaza is X", "the distributor’s best reply …", "the best B can do against Y is X".
  // S22: "its/their/the best reply", "A's optimal/preferred/better/worst option", "A's reply to X is", "best for A against X is".
  const STRICT_BEST = /(?:\b(?:(?:(?:player\s+)?[AB]|the\s+[\w’'-]+(?:\s+[\w’'-]+)?)['’]s|its|their|the)\s+(?:unique\s+|only\s+|single\s+)?(?:(?:best|better|optimal|preferred|smartest|wisest|strongest|worst|weakest|right)\s+(?:response|reply|choice|move|option|action|bet|strategy|play|answer|course)|(?:response|reply|answer)(?=\s+(?:to|against|(?:here\s+|then\s+)?(?:is|becomes|remains|would\s+be))\b))|\bthe\s+best\s+(?:player\s+)?[AB]\s+can\s+do|\b(?:best|optimal)\s+for\s+(?:player\s+)?[AB])\s*,?\s+(?:(?:to|against|versus|facing|when|if|unless|(?:except|save)\s+(?:when|if|against))\s+[^,;:]{1,40}?\s*,?\s+)?(?:here\s+|then\s+)?(?:is|becomes|remains|would\s+be)\s+(?:(?:always|still|clearly|simply|plainly|then|now|again|instead|also|likewise|therefore|thus|obviously|certainly)\s+)?(?:not\s+|never\s+)?(?:to\s+(?:choose|play|pick|use)\s+)?$/i;
  const STRICT_BEFORE = new RegExp(/\b(?:(?:weakly\s+)?(?:prefers?|favou?rs?)|wants?|opts?\s+for|should\s+(?:choose|pick|play)|pinned\s+to|locked\s+into|settles?\s+on|commits?\s+to|(?:does|do)\s+(?:\w+\s+)?(?:better|best)\s+(?:off\s+)?(?:with|at|by(?:\s+GER)?|GER)|(?:is|are|be|being)\s+(?:\w+\s+)?(?:better|best)\s+(?:off|served)\s+(?:with|by(?:\s+GER)?|GER)|(?:ends?|ended|ending)\s+up\s+(?:better|worse)\s+off\s+with|comes?\s+out\s+(?:ahead|behind|on\s+top)\s+(?:with|by(?:\s+GER)?)|(?:is|are)\s+happier\s+with|go(?:es)?\s+(?:for|with)|leans?\s+(?:toward|towards|to)|(?:is|are)\s+(?:drawn|pushed|pulled)\s+(?:toward|towards|to)|gravitates?\s+(?:to|toward|towards)|stick(?:s|ing)?\s+(?:with|to)|(?:responds?|repl(?:y|ies)|answers?|counters?|meets?)\s+(?:(?:to\s+)?(?:(?!\b(?:is|are|was|were|becomes|remains|be)\b)[^,;:]){1,30}?\s+)?with|(?:would|will|wants?\s+to|(?:want|prefer|like)\s+to|tempted\s+to)(?:\s+(?:not|never))?\s+(?:switch|move|deviate|change)\s+to)\s+(?:to\s+)?$/i.source.replace(/GER/g, "(?!(?:facing|during|following|regarding|including|considering|assuming|nothing|something|being|according)\\b)\\w+ing(?:\\s+(?:to|with|for|on|at)|\\s+(?:(?!(?:against|versus|vs|facing|when|if|under|whether|than|rather|the|an?)\\b)[\\w’'-]+\\s+){0,2}?(?:through|via|into|to|at|on|in|with|by))?"), 'i');
  // S20b: comparative wording ("X gives A a higher payoff", "A gets more from X", "A does worse with X") and denials
  // ("A does not favor X", "X is no better for A") are preference claims too. inv: the named option is the worse one;
  // neg: the preference is denied. GIVES is case-sensitive so the article "a" is never read as player A.
  // S28: a reason phrase ("a good reason", "no real incentive", "lacks reason"); RSN_TO also takes its "to".
  const RNOUN = String.raw`(?:reason|incentive|need|motive|cause|grounds?|temptation|motivation)(?:\s+at\s+all)?`;
  const RDET = String.raw`(?:no|an?|any|every|much|little|real|strict|good|clear|strong|positive|compelling|great|particular|obvious|single|further)`;
  const RNP = String.raw`(?:(?:${RDET}\s+)+|(?<=\b(?:has|have|had|lacks?|lacked|lacking|without|got|sees?|finds?)\s+))${RNOUN}`;
  const RSN_TO = String.raw`(?:${RDET}\s+)*${RNOUN}\s+to`;
  const WCMP = String.raw`(?:at\s+least\s+as\s+(?:good|well|much|high|great|large|profitable|lucrative|rewarding|valuable)|no\s+(?:worse|less|lower|smaller|better|more|higher|greater|larger)(?:\s+(?:profitable|lucrative|rewarding|valuable|costly))?|weakly\s+(?:better|worse|superior|inferior|more|less)(?:\s+(?:profitable|lucrative|rewarding|valuable|costly))?|better\s+than\s+or\s+as\s+good)`;
  const GETS = new RegExp(/\b(?:(?:gets?|earns?|receives?|makes?|nets?|collects?|scores?|obtains?|ha(?:s|ve))\s+(?:(?:strictly|clearly|always|even|much|far|slightly)\s+)?(?:(?:a|an|the|its|their|his|her)\s+)?(?:higher|greater|larger|bigger|better|more|lower|smaller|worse|less)\b(?:\s+(?!(?:from|with|by)\b)[\w’'-]+){0,4}?|(?:does|do|did|fares?|is|are)\s+(?:\w+\s+)?worse(?:\s+off)?|loses?(?:\s+out)?)\s+(?:from|with|by\s+(?:not\s+)?(?:choosing|playing|picking|using|taking|offering|selecting|switching\s+to|going\s+with))\s+(?:the\s+|an?\s+|its\s+|their\s+)?$|\b(?:RNP\s+(?:for\s+(?:player\s+)?[AB]\s+)?to\s+(?:choose|pick|play|use|select|take|adopt)|(?:gains?\s+nothing\s+(?:by\s+playing|(?:by\s+(?:switching|moving|deviating)\s+)?to)|RNP\s+(?:for\s+(?:player\s+)?[AB]\s+)?to\s+(?:switch|move|deviate)\s+(?:by\s+(?:switching|moving|deviating)\s+)?to)|(?:gains?|benefits?|profits?)\s+(?:by|from)\s+(?:switching|moving|deviating|changing)\s+to|ha(?:s|ve)\s+(?:(?:an?\s+)?profitable\s+deviation\s+to|more\s+to\s+gain\s+from|(?:an?\s+)?strict\s+preference\s+for|to\s+(?:play|choose|pick|use)|(?:an?\s+)?(?:strictly\s+)?dominant\s+strategy\s+in|(?:its|their|the)\s+best\s+payoff\s+at|(?:an?\s+advantage|the\s+upper\s+hand|an?\s+edge)\s+(?:with|from))|(?:(?:(?:player\s+)?[AB]|its|their|his|her)['’]?s?\s+)payoff\s+(?:is\s+|would\s+be\s+)?(?:(?:strictly|clearly|always|much)\s+)?(?:higher|greater|larger|bigger|better|lower|smaller|worse)\s+(?:under|with|from|for|by\s+(?:choosing|playing|picking|using))|(?:(?:(?:player\s+)?[AB]|its|their|his|her)['’]?s?\s+)payoff\s+(?:rises|increases|goes\s+up|improves|grows|falls|drops|decreases|goes\s+down|shrinks)\s+(?:if|when|once)\s+(?:it|they|he|she|(?:player\s+)?[AB])\s+(?:switch(?:es)?|moves?|deviates?|changes?)\s+to)\s+(?:the\s+|an?\s+|its\s+|their\s+)?$/i.source.replace(/RNP/g, RNP), 'i');
  const GIVES = new RegExp(/^\s*(?:(?:always|also|still|strictly|clearly|then|thus|therefore|likewise|now|instead|probably|perhaps|surely|certainly|obviously|indeed|actually|apparently|arguably|presumably|evidently|definitely|really|supposedly|seemingly|undoubtedly|plainly|likely)\s+)?(?:gives|yields|pays|earns|nets|brings|returns|offers|provides|secures|delivers|leaves|serves|(?:(?:would|will|might|may|could|can|should|must)|(?:seems?|appears?)\s+to)\s+(?:give|yield|pay|earn|net|bring|return|offer|provide|secure|deliver|leave|serve)|(?:does|do)(?:n['’]t|\s+not)\s+(?:give|yield|pay|earn|net|bring|return|offer|provide|secure|deliver|leave|serve))\s+(?:(?<rcp>(?:[Pp]layer\s+)?[AB]|it|them|him|her|(?:the|its|their|this|that|each)\s+[\w’'-]+(?:\s+[\w’'-]+)?|[A-Z][\w’'-]+(?:\s+[A-Z][\w’'-]+)?)\s+)?(?:(?:a|an|the|its|their|his|her)\s+)?(?:(?:strictly|clearly|much|far|slightly)\s+)?(?:WCMP|higher|greater|larger|bigger|better|more|lower|smaller|worse|less)\b/.source.replace(/WCMP/g, WCMP));
  const AFTER_CMP = /^\s*(?:(?:always|never|also|likewise|still|clearly|strictly|probably|perhaps|surely|certainly|obviously|indeed|actually|apparently|arguably|presumably|evidently|definitely|really|supposedly|seemingly|undoubtedly|plainly|likely)\s+)?(?:(?:fares?|performs?|is|are|does|works|do|doing|being|(?:would|will|might|may|could|can|should|must|does|do|did)(?:\s+(?:not|never)|n['’]t)?(?:\s+(?:probably|perhaps|surely|certainly|obviously|indeed|actually|apparently|arguably|presumably|evidently|definitely|really|supposedly|seemingly|undoubtedly|plainly|likely|also|still|always|clearly|then))?\s+(?:be|do)|(?:seems?|appears?|looks?)(?:\s+to\s+(?:be|do))?)\s+(?:(?:strictly|clearly|always|sometimes|occasionally|ever|also|still|even|much|far|probably|perhaps|surely|certainly|obviously|indeed|actually|apparently|arguably|presumably|evidently|definitely|really|supposedly|seemingly|undoubtedly|plainly|likely)\s+)?(?:(?:the|its|their|(?:the\s+)?[\w’'-]+['’]s)\s+)?(?:worse|worst|weaker)|(?:is|are)\s+(?:(?:strictly|clearly|always|also|still|even|much|far)\s+)?(?:the\s+)?(?:superior|inferior)|(?:is|are)\s+(?:(?:strictly|clearly|always|also|still|even|much|far)\s+)?(?:more|less)\s+(?:profitable|lucrative|rewarding|valuable|costly)|(?:is|are|does|do)(?:n['’]t|\s+(?:not|no|never))\s+(?:(?:always|necessarily|strictly|clearly|really|actually|even|ever)\s+)?(?:(?:a|the|any|(?:the\s+)?[\w’'-]+['’]s)\s+)?(?:better|best|preferable|superior|inferior|worse|weaker|(?:any\s+)?(?:more|less)\s+(?:profitable|lucrative|rewarding|valuable|costly)))\b/i;
  // S28w: >= comparisons keep ties. "No worse / no less" is positive weak preference, not a denied universal strict one.
  const WEAK_AFTER = new RegExp(String.raw`^\s*(?:(?:always|also|still|clearly|strictly)\s+)?(?:is|are|does|do|doing|being|fares?|performs?|(?:would|will|could|can|should|must)(?:\s+(?:not|never)|n['’]t)?\s+(?:be|do))(?:(?:n['’]t|\s+(?:not|never)))?\s+(?:(?:always|necessarily|clearly|really|actually|even|ever|also|still)\s+)?${WCMP}\b(?!\s+than\s+[\d.])`, 'i');
  const NARM = /^\s*(?:(?:always|also|likewise|still|clearly|strictly)\s+)?(?:gives|yields|earns|pays)\s+(?:(?:player\s+)?([AB])\s+|\w+\s+)?(?:a\s+(?:payoff|return)\s+of\s+)?(-?\d+(?:\.\d+)?)\s*(?:rather\s+than|instead\s+of|vs\.?|versus|compared\s+(?:to|with)|over)\s*(-?\d+(?:\.\d+)?)?/i;
  // S23: "it pays N [rather than M]" / "X against Q would pay only N": a figure (pair) for one option in one frame.
  const FIG = /^\s*(?:(?:would|will|could|might|can)\s+)?(?:(?:also|still|only|then|always|again)\s+)?(?:pays?|earns?|gives?|yields?|nets?|returns?)\s+(?:(?:player\s+)?([AB])\s+)?(?:only\s+|just\s+)?(?:a\s+payoff\s+of\s+)?(-?\d+(?:\.\d+)?)(?:\s*(?:rather\s+than|instead\s+of|vs\.?|versus|compared\s+(?:to|with)|over)\s*(-?\d+(?:\.\d+)?))?(?!\d|\.\d|\s*%)(?=\s*(?:[,;.)!?]|$)|\s+(?:against|when|if|there|here|either|both|whether|regardless|and|but|while|whereas|so|because)\b)/i;
  // "does better by 3", "by a wide margin" is a margin, never the "does better with/by X" choice (the margin itself is unread).
  const MARGIN = /^\s*(?:with|by)\s+(?:[-−]?\d|(?:a|an|the)\s+(?:\w+\s+)?(?:margin|points?|amount|lot|mile)\b|far\b|much\b|(?:a\s+)?(?:wide|large|small|narrow|clear)\b)/i;
  const BYX = { test: (t: string) => /^\s*(?:with|by)\b/i.test(t) && !MARGIN.test(t) };
  // S28: a negated possession ("does not have / lacks / never has an incentive to play X", "has no good reason to prefer X")
  // denies the claim it carries. So do a modal need ("does not need / have / want to favor X") and a nor/neither with any subject
  // ("Nor does the clerk favor X", "the firm neither prefers X"); "rarely / seldom prefers X" is "does not", as S26a's "rarely better".
  const NEG_GAP = new RegExp(String.raw`(?:\b(?:not|never|no\s+longer|cannot|rarely|seldom|(?:hardly|scarcely)\s+ever|nothing\s+(?:quite\s+)?like|(?:has|have|had|sees?|finds?)\s+no)|n['’]t|(?:\b(?:(?:not|never|no\s+longer|cannot)\s+(?:\w+\s+)?(?:have|has|had)|(?:has|have|had)\s+not\s+got|lack(?:s|ed|ing)?|(?:is|are|was|were)\s+without)|n['’]t\s+(?:\w+\s+)?(?:have|got))(?:\s+${RSN_TO})?|\bneither(?:\s+\w+)?|\b(?:nor|neither)\s+(?:does|do|did|would|will|could|can|should|must)\s+(?:(?:the|its|their|this|that|each|either|any)\s+)?(?:[\w’'-]+\s+)?[\w’'-]+|\b(?:no|little|nothing\s+like\s+an?)\s+${RSN_TO}|\bnothing\s+(?:at\s+all\s+)?to)(?:\s+(?:(?:needs?|ha(?:ve|s)|wants?|ought)\s+)?to(?=\s))?\s+(?:(?:always|really|necessarily|strictly|weakly|actually|then|also|even|clearly|ever)\s+)?$`, 'i');
  // S28: nev, "never"/"not ever" on a comparison ("A never prefers X", "X isn't ever better"): X loses or ties at EVERY opponent option. Not
  // on a choice or a move ("A never plays X", "would never switch to X"): those are equilibrium play, not preference.
  const polar = (v: string, gap: string) => {
    const no = /\bno\s+(?:worse|less|lower|smaller|better|more|higher|greater|larger)\b/i.test(v), weak = no || /\b(?:at\s+least\s+as|weakly|better\s+than\s+or\s+as\s+good)\b/i.test(v);
    const neg = /\b(?:not|no|never|nothing)\b|n['’]t\b|(?<!\ba\s+)\blittle\s+(?:\w+\s+)?(?:reason|incentive|need|motive|cause|grounds?|temptation|motivation)\b/i.test(no ? v.replace(/\bno\b/i, '') : v) || NEG_GAP.test(gap);
    return { neg, weak, nev: neg && (/\bnever\b|(?:\bnot|n['’]t)\s+ever\b/i.test(v) || /(?:\bnever|(?:\bnot|n['’]t)\s+ever)\s+(?:(?:really|actually|strictly|clearly|even|then|also)\s+)?$/i.test(gap))
      && /\b(?:prefers?|favou?rs?|better|best|worse|worst|superior|inferior|preferable|optimal|beats|dominates|outperforms|more|higher|greater|larger|less|lower|smaller|good|well|much)\b/i.test(v),
    inv: (/\b(?:worse|worst|weakest|weaker|lower|smaller|loses?|inferior|behind|falls|drops|decreases|down|shrinks)\b/i.test(v) || /\bless\b/i.test(v) !== /\bcostly\b/i.test(v)) !== no }; };
  const BOTH_WAYS = new RegExp(String.raw`\b(?:whether|regardless|irrespective|no\s+matter|either|dominant|in\s+both|both\s+(?:columns|rows|cases)|always|whatever|whichever)\b|${OPP_UNIV}|${ANY_UNIV}`, 'i');
  // G7, H1: an "always" tie holds against both columns (1), a "never" one at no mix (-1); pinned to a frame or an equilibrium
  // ("in equilibrium B is always …"), denied or hedged it is neither (0).
  const PINNED = /\b(?:equilibri\w*|against|versus|facing|at|in|on|under|with|when\w*|if|once|given|where|there|here|then|unless|until|while|except\w*|after|whether|what\w*|which\w*|regardless|irrespective|matter|either|each|both|pure)\b/i;
  const everTie = (lead: string, rest: string): 1 | -1 | 0 => {
    const m = /\b(?:(?<!\b(?:not|never|no|almost|nearly|hardly|practically|virtually|\w+n['’]t)\s+(?:\w+\s+){0,2})(?:always|constantly|invariably|everywhere|(never))\s+(?:\w+\s+)?|(never)\s+is\s+(?:player\s+)?[AB]\s+)$/i.exec(lead);
    return !m || PINNED.test(lead) || PINNED.test(rest) || !/^\s*(?:[.!?,;:—–]|$)/.test(rest) ? 0 : m[1] || m[2] ? -1 : 1;
  };
  const everBad = (q: 1 | -1, d: number[]) => (q === 1 ? d.some((x) => x !== 0) : !(d.every((x) => x > 0) || d.every((x) => x < 0)));
  // "No mix of A makes B indifferent", "there is no mix at which …", "nothing A does makes …"; "at every mix", "whatever mix A uses".
  const P_IND = (k: string) => String.raw`(?:player\s+)?(?<${k}>[AB])\s+(?:(?:is|becomes|would\s+be)\s+)?(?:\w+\s+)?indifferent\b`, IND_END = String.raw`(?=\s*(?:between\s[^,;:.!?]{1,80})?(?:[,;:.!?]|$))`;
  const OF_P = String.raw`(?:\s+(?:of|by|for)\s+(?:player\s+)?[AB])?`, MAKE = '(?:makes?|leaves?|keeps?|renders?)', NO_PT = String.raw`(?:at|under|for)\s+no\s+(?:possible\s+)?(?:mix\w*|point)${OF_P}`;
  const NO_MIX = new RegExp(String.raw`\bno\s+mix\w*\b[^,;]*?\b${MAKE}\s+${P_IND('p1')}|\b(?:there\s+(?:is|exists)\s+no\s+(?:\w+\s+)?(?:mix\w*|point|shelf|probability)${OF_P}\s+(?:where|(?:at|for|on|under)\s+which|(?:that|which)\s+${MAKE})|${NO_PT}\s+is)\s+${P_IND('p2')}|(?<![\w’'])(?<p3>[AB])\s+is\s+(?:indifferent\b(?:\s+between\s[^,;:.!?]{1,80}?)?\s+${NO_PT}|${NO_PT}\s+indifferent\b)|(?:\bnothing\s+(?:that\s+)?(?:player\s+)?[AB]\s+(?:does|can\s+do)\s+(?:can\s+)?|(?<![\w’'])[AB](?:['’]s\s+(?:own\s+)?mix\w*)?\s+(?:can(?:not|\s+not|['’]t)|can\s+never)\s+(?:ever\s+)?)${MAKE}\s+${P_IND('p4')}${IND_END}`, 'gi');
  const EACH_MIX = String.raw`(?:(?:at|under|against|for)\s+(?:every|each|any|all)\s+(?:possible\s+)?mix\w*|(?:whatever|whichever|no\s+matter\s+(?:what|which))\s+mix\w*|(?:however|(?:no\s+matter|regardless\s+of)\s+how)\s+(?:player\s+)?[AB]\s+(?:mixes|randomi[sz]es)|(?:regardless|irrespective)\s+of\s+(?:(?:player\s+)?[AB]['’]s|the)\s+mix\w*)`;
  const ANY_MIX = new RegExp(String.raw`(?<![\w’'])(?<p1>[AB])\s+is(?<neg>n['’]t|\s+not|\s+never)?\s+(?:\w+\s+)?indifferent\b[^,;]*?\b${EACH_MIX}|\b${EACH_MIX}[^,;]{0,30},\s+${P_IND('p2')}${IND_END}`, 'gi');
  const INDIFF = /\bindifferent\s+between\b/i;
  const SEP = /,|;|\bbut\b|\band\b|\bwhile\b|\bwhereas\b/i;

  interface Claim { own: LabelHit; start: number; end: number; kind: 'strict' | 'indiff'; neg?: boolean; nev?: boolean; inv?: boolean; weak?: boolean; ell?: boolean; rcp?: boolean; fig?: number; fr?: (1 | 2)[] }

  const isPureNE = (r: 1 | 2, c: 1 | 2) =>
    cellAOf(g, r, c) >= cellAOf(g, (3 - r) as 1 | 2, c) - 1e-9 && cellBOf(g, r, c) >= cellBOf(g, r, (3 - c) as 1 | 2) - 1e-9;

  // "A=3 with Echo" / "B = -7 against Counter": a payoff tagged with an opponent
  // option must belong to that column/row (C4 draw 28 tagged every value with
  // the wrong opponent option). If an own-side label sits earlier in the same
  // sentence the exact cell is checked; otherwise the value must appear in that
  // opponent option's column/row for the named player.
  {
    const allHitsC = findLabels(text, sets);
    for (const m of text.matchAll(/\b([AB])\s*[=≈]\s*([-−–]?\d+(?:\.\d+)?)\s+(?:with|against|versus|vs\.?|facing|under)\s+(?:the\s+|an?\s+|[AB]['’]s\s+)?/gi)) {
      const player = m[1].toUpperCase() as 'A' | 'B';
      const v = Number(m[2]);   // already normalised at the entry point
      const at = (m.index ?? 0) + m[0].length;
      const opp = allHitsC.find((h) => h.index >= at && h.index <= at + 2);
      if (!opp || opp.player === player || !Number.isFinite(v)) continue;
      const sentStart = clauseStart(text, m.index ?? 0);
      const own = allHitsC.filter((h) => h.player === player && h.index >= sentStart && h.index < (m.index ?? 0)).pop();
      const cellsInOpp = [1, 2].map((o) => (player === 'A' ? cellAOf(g, o as 1 | 2, opp.option) : cellBOf(g, opp.option, o as 1 | 2)));
      const ok = own ? Math.abs((player === 'A' ? cellAOf(g, own.option, opp.option) : cellBOf(g, opp.option, own.option)) - v) < 1e-9
        : cellsInOpp.some((x) => Math.abs(x - v) < 1e-9);
      claimCount++;
      if (!ok) issues.push(`prose tags ${player}=${v} with opponent option ${opp.option}, but that ${opp.player === 'B' ? 'column' : 'row'} pays ${player} ${cellsInOpp.join(' / ')}`);
    }
  }

  // Mix stated in words or percent attached to a label: "two-fifths on Stick",
  // "puts 60% on Advertise", "Advertise three-quarters of the time" — the
  // number must match some equilibrium probability of that option (C5 draw 23
  // said two-fifths where y* = 0.2). Extreme values are handled below.
  {
    const truthW = computeAllNE(g);
    const allHitsW = findLabels(text, sets), bareW = blank(text, allHitsW);
    const PAVOID = new RegExp(String.raw`\b(?:${CMPVB}|(?:steers?|stays?|keeps?|moves?)\s+away\s+from|(?:plays?|chooses?|picks?|uses?)\s+(?:anything|something)\s+(?:other\s+than|but|except))\s+(?:the\s+|an?\s+)?$`, 'i');
    const WORD: Record<string, number> = { half: 0.5, third: 1 / 3, quarter: 0.25, fifth: 0.2, sixth: 1 / 6, eighth: 0.125, tenth: 0.1 };
    const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
    const FW = '(?:(?:one|two|three|four|five|six|seven|eight|nine)[-\\s])?(?:half|third|quarter|fifth|sixth|eighth|tenth)s?';
    const FIG = `(?:an?\\s+)?${FW}|\\d{1,3}(?:\\.\\d+)?\\s*(?:%|per\\s?cent)?`;
    const figure = (f: string) => { const d = /^\d/.test(f), w = /([a-z]+)[-\s]+([a-z]+?)s?$/i.exec(f), u = (/(half|third|quarter|fifth|sixth|eighth|tenth)/i.exec(f) ?? [''])[0].toLowerCase(); return d ? parseFloat(f) / 100 : (w && NUM[w[1].toLowerCase()] ? NUM[w[1].toLowerCase()] : 1) * WORD[u]; };
    // S17a: a decimal or a/b is a probability only beside the word: "with probability 0.4", "probability of 2/5",
    // "0.9 probability to X", "probabilities 0.4 and 0.6", and "Y with 0.6" later in a clause that said "probability".
    // Bare decimals stay unread (payoffs, values, "interior point (0.4, 0.75)" which checkProse judges).
    const DN = String.raw`(?<![\d.,])(0?\.\d+|1\.0+|\d\s*\/\s*\d{1,2})(?![\d%]|\.\d|\s*\/)`;
    const DEC = String.raw`(?<=\bprobabilit(?:y|ies)\s+(?:of\s+)?(?:[a-z]+\s+){0,3}(?:0?\.\d+\s*(?:-|–|—|to|or)\s*)?|\bprobabilities\s+(?:of\s+)?0?\.\d+\s*,?\s*(?:and\s+)?|\bprobabilit(?:y|ies)\b(?:[^.;]|\.\d){0,100}?\bwith\s+(?:(?:about|roughly|around|approximately|nearly)\s+)?)${DN}|${DN.replace('(0?', '(?<d5>0?')}(?=\s+probability\s+(?:to|on|for)\b)`;
    // `%\b` never matched "60% of" or "60%." (no word boundary after %); the lookbehind keeps "2.5%" whole.
    // "a third" carries its article (else "more than a third" bound as the point 1/3); "a third time" is an ordinal.
    const fracRe = new RegExp(`\\b(?:an?\\s+)?(?:(one|two|three|four|five|six|seven|eight|nine)[-\\s])?(half|third|quarter|fifth|sixth|eighth|tenth)s?\\b(?!\\s+(?:time|round|turn|straight|consecutive|day|week|month|year|place|period|move|game|attempt|try|stage|phase|step)s?\\b)|(?<![\\d.,])(\\d{1,3}(?:\\.\\d+)?)\\s*(?:%|per\\s?cent\\b)|${DEC}`, 'gi');
    // A figure is a POINT only when nothing qualifies it. Bounds ("more than 60%", "60% or more") are judged as
    // inequalities, ranges ("20-30%", "between a third and half") as intervals, denials as complements: read as a
    // point, ~96% of TRUE qualified sentences were flagged once percents parsed (sweep 16).
    const PRE = new RegExp(`(?:\\b(?:(?<gt>${Q_INT}(?:${Q_GT}))|(?<ge>${Q_GE})|(?<lt>${Q_INT}(?:${Q_LT}))|(?<le>${Q_LE}))(?:\\s+(?<hb>${Q_HD}))?|\\b(?<hedge>${Q_HD})|(?:\\bfrom\\s+)?(?<![\\d.,\\w])(?<lo>${FIG})\\s*(?:-|–|—|to|or)|\\bbetween\\s+(?<lo2>${FIG})\\s*and)\\s*$`, 'i');
    const POST = new RegExp(String.raw`^\s*(?:of\s+(?:the|its|his|her|their)\s+(?:time|turns|rounds|plays|moves)\s*)?(?<sf>${Q_SFX})`, 'i');
    // The opponent is level where this player's mix zeroes its payoff difference: [0,1], one root, or nowhere.
    const levelSet = (pl: 'A' | 'B'): [number, number][] => {
      const [c1, c0] = pl === 'B' ? [g.a11 - g.a21, g.a12 - g.a22] : [g.b11 - g.b12, g.b21 - g.b22];
      if (c1 === 0 && c0 === 0) return [[0, 1]];
      const r = c0 === c1 ? NaN : c0 / (c0 - c1);
      return r >= 0 && r <= 1 ? [[r, r]] : [];
    };
    // A shelf clause locates where the OPPONENT is level (S17d): judged against that value, framed or not. Its scope
    // is the sub-clause ("…shelf at 0.57, but there is NO interior flat spot" does not deny it); "equilibrium" in that
    // sub-clause before the figure keeps the equilibrium reading (`level` false).
    const shelfAt = (at: number, end: number) => {
      const cs = clauseStart(text, at); let s0 = cs, e0 = clauseEnd(text, end);
      for (const c of text.slice(cs, e0).matchAll(/,\s*(?:but|while|whereas|yet|so|although|though)\b/gi)) { const i = cs + (c.index ?? 0); if (i < at) s0 = i; else { e0 = i; break; } }
      // A ", and" sub-clause with a figure of its own keeps its shelf word for that figure: "If B plays X 50% of the time,
      // A prefers D, and A is indifferent only when B plays X 75% of the time" says nothing level at 50% (S19i).
      const figRe = new RegExp(fracRe.source, 'i'), cuts = [s0, ...[...text.slice(s0, e0).matchAll(/,\s*and\b/gi)].map((c) => s0 + (c.index ?? 0)), e0];
      const ct = cuts.slice(1).map((e, k) => text.slice(cuts[k], e)).filter((p, k) => (cuts[k] <= at && at < cuts[k + 1]) || !figRe.test(p)).join(' ').replace(/\b(?:interior|joint)\s+(?:\w+\s+){0,2}flat\s+spots?\b/gi, ''); // denies the joint point, not this shelf
      const shelf = SHELF_WORD.test(ct) && !/\b(?:not|no|never|nor|without)\s+(?:\w+\s+){0,3}(?:shel(?:f|ves)|level\w*|flat|indifferen\w*)\b|n['’]t\s+(?:\w+\s+){0,3}(?:level|flat|indifferent)\b/i.test(ct);
      // "Facing a B who plays X half the time" is a frame too (S19e).
      // "Should B play X…" frames; "A should play X 40% of the time" is a claim (S27).
      return { shelf, framed: /\b(?:if|when|whenever|suppose|whether|were)\b|\bgiven\s+(?:an?\s+)?(?:about\s+|roughly\s+)?$|\bshould\s+(?!(?:(?:always|then|still|only|also|instead)\s+)?(?:play|choose|pick|use|select|put|mix|randomi[sz]e|assign|place)\b)|\b(?:facing|against|versus)\s+(?:an?|the)\s+[\w-]+(?:\s+[\w-]+)?\s+(?:who|that|which)\b/i.test(text.slice(cs, at)) || SUPPOSES.test(text.slice(cs, at)), level: shelf && !/\bequilibri/i.test(text.slice(s0, at).split(/\b(?:because|since)\b/i).pop()!) };
    };
    const boundIn = new Map<string, number>();
    for (const m of text.matchAll(fracRe)) {
      const at = m.index ?? 0, end = at + m[0].length;
      // "twenty-fifth", "one-and-a-half": a fraction word glued to a number the prefix does not parse is not a mix.
      if (!m[3] && !m[1] && /-$/.test(text.slice(0, at))) continue;
      const dec = m[4] ?? m[5], num = (t: string) => { const [n, d] = t.split('/').map(Number); return d === undefined ? n : n / d; };
      const p = dec ? num(dec) : m[3] ? Number(m[3]) / 100 : (m[1] ? NUM[m[1].toLowerCase()] : 1) * WORD[m[2].toLowerCase()];
      const after = text.slice(end, end + 40), before = text.slice(Math.max(0, at - 60), at);
      // The low end of a range ("20% to 30%", "a third or half") is judged with its high end. After "between" it
      // binds no label (backward stops at "between", forward at "and"), so it needs no skip.
      if (new RegExp(`^\\s*(?:-|–|—|to|or)\\s*(?:${FIG})(?![a-z])`, 'i').test(after)) continue;
      const pm0 = PRE.exec(before), lo0 = pm0?.groups?.lo ?? pm0?.groups?.lo2, li = lo0 === undefined ? -1 : at - pm0![0].length + pm0![0].indexOf(lo0);
      // A range's low end inside a label ("Row 1 – 60%") is the label's digit, not a figure.
      const pm = li >= 0 && allHitsW.some((h) => h.index <= li && li < h.index + h.length) ? null : pm0;
      const G = pm?.groups ?? {}, post = pm ? null : POST.exec(after), at0 = pm ? at - pm[0].length : at, pd = qDir(post?.groups?.sf), hedge = !!(G.hedge || G.hb) || pd === 'hd';
      // Forward binding first, and a bare adjacency counts: "two-thirds Lenient
      // inspection" names its own label with no connector at all.
      let lab = allHitsW.find((h) => h.index >= end && h.index <= end + 24 && /^\s*(?:probability\s+)?(?:on|to|for|at|toward|towards)?\s*(?:the\s+|an?\s+)?$/i.test(text.slice(end, h.index)))
        // Backward binding must NOT cross a comma ("(one-third Strict inspection, two-thirds Lenient inspection)":
        // round C19 draw 55, the campaign's only correct-withheld). A bound or range may carry a modifier.
        ?? allHitsW.filter((h) => h.index + h.length <= at0 && h.index + h.length >= at0 - 40 && /^\s*(?:\([^)]*\)\s*)?(?:(?:each|both)\s+)?(?:with|at|about|roughly|around)?\s*(?:probability\s+|weight\s+|frequency\s+)?(?:of\s+)?(?:(?:only|just|exactly|precisely|merely|fully|slightly|well|somewhere|anywhere|a\s+(?:bit|little))\s+)*$/i.test(text.slice(h.index + h.length, at0))).pop();
      if (!lab) continue;
      // S23: "B avoids X 25% of the time" is the other option's figure (S24: any complement verb, labels blanked).
      if (PAVOID.test(bareW.slice(Math.max(0, lab.index - 50), lab.index))) lab = { ...lab, option: (3 - lab.option) as 1 | 2 };
      // Bound BACKWARD, a price word right after the figure makes it a price, not a mix: "Cooperate at 20% off",
      // "Cooperate at half price" (the fraction form was flagged on true prose before percents parsed at all).
      if (lab.index < at && /^\s*(?:off|discount\w*|price\w*|cheaper|dearer|interest|mark-?ups?|tax\w*|fees?|surcharges?|rebates?|refunds?|commissions?|returns?|bonus\w*|savings?|cuts?|raises?)\b/i.test(after)) continue;
      // A same-side label joined just before the bound one: "Row 1 over Row 2 60% of the time" is Row 1's figure
      // (rebind); "Row 1 and Row 2 with two-thirds/one-third odds" is ambiguous (skip).
      const prior = (re: RegExp) => allHitsW.find((h) => h !== lab && h.player === lab!.player && h.index < lab!.index && h.index >= lab!.index - 40 && re.test(text.slice(h.index + h.length, lab!.index)));
      // K1 (real record): "X and Y with probability 0.333 each" gives BOTH options the figure, so p and 1 - p must both fit it.
      let each: LabelHit | undefined;
      if (lab.index < at) {
        const over = prior(/^\s*(?:over|rather\s+than|instead\s+of|in\s+preference\s+to)\s*(?:the\s+)?$/i);
        const first = prior(/^\s*(?:and|or|\/|,|versus|vs\.?|with)\s*(?:the\s+)?$/i);
        if (over) lab = over; else if (first) {
          each = /^\s*(?:(?:of\s+)?the\s+time\s+)?(?:each|apiece)\b(?!\s+(?:time|round|game|play|period|turn)\b)/i.test(after.slice(post?.[0].length ?? 0)) || /^\s*(?:each|both)\b/i.test(text.slice(lab.index + lab.length, at0)) ? first : undefined;
          if (!each) continue;
        }
      }
      // A second figure on an option already given one in this sentence may be the OTHER actor in shared words
      // ("A uses the air route with probability 0.414, while the inspector inspects the air route with probability
      // 0.167"): it stands if it is true of the other player's option at that index, and is judged as usual if not.
      const key = `${lab.player}${lab.option}`, sent = clauseStart(text, at, '.!?'), dup = boundIn.get(key) === sent;
      boundIn.set(key, sent);
      const { shelf, framed, level } = shelfAt(at, end);
      if (/\b(?:of\s+the\s+(?:payoff|score|gain|value)|payoff|less|more|higher|lower)\b/i.test(after.slice(post?.[0].length ?? 0).slice(0, 20)) || (framed && (!shelf || pm || post))) continue;
      // A negation on the verb ("does not play Row 1 40%", "doesn't commit to 10% on Row 1") makes it a denial. One
      // further off ("no equilibrium has Row 1 at 40%") has no known scope: judged as a claim, as before (no loosening).
      const head = Math.min(each?.index ?? lab.index, at0);
      const clause = text.slice(Math.max(0, head - 80), head).split(/[;:!?,()—–]|\.(?!\d)|\b(?:and|but|while|whereas|yet|so|then|although|though|because|since)\b/i).pop() ?? '';
      const negated = /(?:\b(?:not|never|cannot|no\s+longer)|n['’]t)\s+(?:\w+\s+){0,2}$/i.test(clause);
      // "No equilibrium has Row 1 at 40%" denies EVERY equilibrium: false if any one bears the figure out.
      const none = !negated && /\b(?:no|none\s+of\s+the)\s+(?:\w+\s+){0,2}(?:equilibri(?:um|a)|outcomes?|profiles?)\b/i.test(clause);
      // A stated figure is rounded: 0.02 either way (RED-MATH-8/002; continuum ranges count too). A bare "0%"/"100%"
      // point is exact, like "with probability 0/1" below (x* = 2e-5 is not 0%); a range end is not.
      // A denial is false only at the figure's own precision: "doesn't put half on X" is true at 0.495.
      // A decimal is rounded at its own last digit (0.7 covers 0.65..0.75); 0.0 and 1.0 are exact, like 0 and 1.
      const lo = G.lo ?? G.lo2, lp = lo === undefined ? p : dec ? num(lo) : figure(lo.replace(/^an?\s+/i, ''));
      const unit = dec?.includes('.') ? 0.5 * 10 ** -dec.split('.')[1].length : 0;
      const tol = ((/^(?:0|100)$/.test(m[3] ?? '') || (dec && (p === 0 || p === 1))) && !hedge && lo === undefined) || ((negated || none) && !m[3] && !unit) ? 1e-9
        : negated || none ? unit || 0.005 * 10 ** -(m[3].split('.')[1]?.length ?? 0) : unit ? Math.max(unit, hedge ? 0.02 : 0) + 1e-9 : 0.02 - 1e-9;
      const ge = G.ge || G.gt || pd === 'ge', le = G.le || G.lt || pd === 'le', hs = G.hb ? 0.02 : 0;
      const [oLo, oHi] = le ? [-1, p + (G.lt ? -1e-9 : 1e-9) + hs] : ge ? [p + (G.gt ? 1e-9 : -1e-9) - hs, 2] : [Math.min(p, lp) - tol, Math.max(p, lp) + tol];
      const [cLo, cHi] = each ? [Math.max(oLo, 1 - oHi), Math.min(oHi, 1 - oLo)] : [oLo, oHi];
      const sp = (a: number, b: number, o = lab.option) => (o === 1 ? [a, b] : [1 - b, 1 - a]);
      const rangesOf = (pl: 'A' | 'B', o: 1 | 2) => [...continuumComponents(g).map((r) => (pl === 'A' ? sp(r.x0, r.x1, o) : sp(r.y0, r.y1, o))), ...truthW.map((t) => (pl === 'A' ? sp(t.x, t.x, o) : sp(t.y, t.y, o)))];
      const R = rangesOf(lab.player, lab.option);
      if (level && !negated && !none) R.push(...levelSet(lab.player).map(([a, b]) => sp(a, b)));
      if (dup && !negated && !none) R.push(...rangesOf(lab.player === 'A' ? 'B' : 'A', lab.option));
      // "A audits with probability 0.762 and settles with 0.238": a list continues its own player, so the other
      // player's label there may be a shared word; the figure also stands if true of the listed player's other option.
      const cont = lab.index < at ? /(?:\bwith|\bprobability(?:\s+of)?)\s+(?:0?\.\d+|\d{1,3}(?:\.\d+)?\s*%)\s*,?\s*and\s+(?:the\s+|an?\s+)?$/i.exec(text.slice(Math.max(0, lab.index - 60), lab.index)) : null;
      const prev = cont ? allHitsW.filter((h) => h.index + h.length <= lab!.index - cont[0].length && h.index + h.length >= lab!.index - cont[0].length - 40).pop() : undefined;
      if (prev && prev.player !== lab.player && !negated && !none) R.push(...rangesOf(prev.player, (3 - prev.option) as 1 | 2));
      // Claims hold if SOME equilibrium bears them out; a denial is false only if EVERY equilibrium contradicts it.
      const meets = cLo <= cHi && R.some(([a, b]) => a <= cHi && b >= cLo);
      claimCount++;
      const bad = negated ? R.length > 0 && R.every(([a, b]) => a >= cLo && b <= cHi) : none ? meets : truthW.length > 0 && !meets;
      if (bad) issues.push(`prose ${negated || none ? 'denies' : 'puts'} ${lab.player}'s option ${lab.option} at probability ${p.toFixed(3)}, but ${negated ? 'every equilibrium does' : none ? 'an equilibrium does' : 'no equilibrium does'}`);
    }
    // S17a idioms and pairs: "splits fifty-fifty/evenly/equally between X and Y", "uses X and Y fifty-fifty", "B mixes
    // evenly", "B's even split" put 0.5 on each option; "A's 0.7/0.3 mix" and "A's 70–30 split" name both, in either
    // order. Only A/B or a label pair resolves the player: "the ring's fifty-fifty mix" stays unread.
    // S18b: IDU names a mix whatever the verb ("A schedules X and Y fifty-fifty", "with equal probability"); bare
    // evenly/equally also describe payoffs ("values X and Y equally"), so they still need a mixing verb.
    const IDU = String.raw`(?:fifty[-\s]fifty|half[-\s]and[-\s]half|50\s*[-–\/]\s*50|with\s+(?:an?\s+)?equal\s+(?:probabilit(?:y|ies)|odds|chances?|frequency|weights?)|in\s+equal\s+(?:proportions?|measure|shares?)|equally\s+(?:often|frequently))`;
    const ID = String.raw`(?:${IDU}|evenly|equally)`, MV = String.raw`\b(?:split|mix|divid|randomi[sz]|alternat|choos|chose|play|us)\w*\s+`;
    const claims: { pl: 'A' | 'B'; u: number; w: number; tol: number; at: number; end: number }[] = [];
    const half = (pl: 'A' | 'B', at: number, end: number) => claims.push({ pl, u: 0.5, w: 0.5, tol: 0.02, at, end });
    const pairAfter = (h: LabelHit | undefined) => h && allHitsW.find((k) => k.player === h.player && k.option !== h.option && k.index > h.index && /^\s*(?:and|or|&)\s+$/i.test(text.slice(h.index + h.length, k.index)));
    for (const m of text.matchAll(new RegExp(String.raw`(?:${MV}(?:(?:its|his|her|their)\s+\w+\s+)?${ID}\s+(?:between|over|across)|\bequally\s+likely\s+to\s+\w+(?:\s+either)?|\b(?:flip|toss)\w*\s+a\s+(?:fair\s+)?coin\s+(?:between|over))\s+`, 'gi'))) {
      const e = (m.index ?? 0) + m[0].length, h = allHitsW.find((x) => x.index === e), k = pairAfter(h);
      if (k) half(k.player, m.index ?? 0, k.index + k.length);
    }
    for (const m of text.matchAll(new RegExp(ID, 'gi'))) {
      const k = allHitsW.find((x) => x.index + x.length <= (m.index ?? 0) && /^\s+$/.test(text.slice(x.index + x.length, m.index))), h = k && allHitsW.find((x) => pairAfter(x) === k);
      if (h && (new RegExp(`^${IDU}$`, 'i').test(m[0]) || new RegExp(String.raw`${MV}(?:between\s+)?$`, 'i').test(text.slice(Math.max(0, h.index - 40), h.index)))) half(h.player, h.index, (m.index ?? 0) + m[0].length);
    }
    for (const h of allHitsW) { // "B chooses Day as often as Night"
      const k = allHitsW.find((x) => x.player === h.player && x.option !== h.option && x.index > h.index && /^\s+(?:exactly\s+)?as\s+(?:often|frequently)\s+as\s+$/i.test(text.slice(h.index + h.length, x.index)));
      if (k && new RegExp(`${MV}$`, 'i').test(text.slice(Math.max(0, h.index - 40), h.index))) half(h.player, h.index, k.index + k.length);
    }
    // "B mixes evenly", "A chooses North and South fifty-fifty" (the pair may be shortened, so A/B names the player).
    const NAB = String.raw`(?:(?!\b[AB]\b)[^.;:,])`;
    // "Both players split evenly", "A and B each use X or Y fifty-fifty": one half for each player.
    for (const m of text.matchAll(new RegExp(String.raw`\b(?:[Bb]oth\s+players|[Ee]ach\s+player|(?:[Pp]layer\s+)?[AB]\s+and\s+(?:[Pp]layer\s+)?[AB])\s+(?:each\s+|both\s+)?(?:(?:split|mix|divid|randomi[sz])\w*\s+(?:(?:its|his|her|their)\s+\w+\s+)?|${MV}(?:between\s+)?${NAB}{1,40}?\s(?:and|or)\s${NAB}{1,40}?\s)${ID}(?![\w-])`, 'g'))) { half('A', m.index ?? 0, (m.index ?? 0) + m[0].length); half('B', m.index ?? 0, (m.index ?? 0) + m[0].length); }
    for (const m of text.matchAll(new RegExp(String.raw`\b(?:[Pp]layer\s+)?([AB])\s+(?:(?:split|mix|divid|randomi[sz])\w*\s+(?:(?:its|his|her|their)\s+\w+\s+)?|${MV}(?:between\s+)?${NAB}{1,40}?\s(?:and|or)\s${NAB}{1,40}?\s)${ID}(?![\w-])`, 'g'))) half(m[1] as 'A' | 'B', m.index ?? 0, (m.index ?? 0) + m[0].length);
    // "A has a level shelf when the retailer mixes fifty-fifty": the mixer is the shelf owner's opponent.
    for (const m of text.matchAll(new RegExp(String.raw`\b([AB])(?:['’]s)?\b${NAB}{0,80}?\b(?:shel(?:f|ves)|level|flat)\b${NAB}{0,30}?\bwhen\s+(?:the\s+)?[\w-]+(?:\s+[\w-]+)?\s+(?:split|mix|divid|randomi[sz])\w*\s+${ID}(?![\w-])`, 'g')))
      if (!/\bwhen\s+(?:[Pp]layer\s+)?[AB]\s/.test(m[0])) half(m[1] === 'A' ? 'B' : 'A', m.index ?? 0, (m.index ?? 0) + m[0].length);
    for (const m of text.matchAll(/\b(?:[Pp]layer\s+)?([AB])['’]s\s+(?:(fifty[-\s]fifty|half[-\s]and[-\s]half|even|equal|50\s*[-–/]\s*50)|(0?\.\d+|\d{1,2})\s*(?:\/|[-–—:])\s*(0?\.\d+|\d{1,2}))\s+(?:mix\w*|split|odds|randomi\w+|strateg\w+|choice|schedule)\b/g)) {
      const pl = m[1] as 'A' | 'B', at = m.index ?? 0, end = at + m[0].length;
      if (m[2]) { half(pl, at, end); continue; }
      const pc = !m[3].includes('.') && !m[4].includes('.'), [u, w] = [m[3], m[4]].map((t) => Number(t) / (pc ? 100 : 1));
      if (pc && Number(m[3]) + Number(m[4]) !== 100) continue; // "A's 3-2 split" is a count, not a mix
      const tol = pc ? 0.02 : 0.5 * 10 ** -Math.min(...[m[3], m[4]].map((t) => t.split('.')[1].length)) + 1e-9;
      claims.push({ pl, u, w, tol, at, end }, { pl, u: w, w: u, tol, at, end });
    }
    const said = new Map<string, boolean>();
    for (const c of claims) {
      const { shelf, framed, level } = shelfAt(c.at, c.end);
      if (framed && !shelf) continue;
      const head = text.slice(Math.max(0, c.at - 80), c.at).split(/[;:!?,()—–]|\.(?!\d)|\b(?:and|but|while|whereas|yet|so|then|although|though|because|since)\b/i).pop() ?? '';
      const negated = /(?:\b(?:not|never|cannot|no\s+longer)|n['’]t)\s+(?:\w+\s+){0,2}$/i.test(head);
      const R = [...continuumComponents(g).map((r) => (c.pl === 'A' ? [r.x0, r.x1] : [r.y0, r.y1])), ...truthW.map((t) => (c.pl === 'A' ? [t.x, t.x] : [t.y, t.y]))];
      if (level && !negated) R.push(...levelSet(c.pl));
      // Option 1 near u and option 2 near w; a denial ("does not split evenly") is false only at exactly one half.
      const ok = negated ? !(R.length > 0 && R.every(([a, b]) => a === 0.5 && b === 0.5)) : truthW.length === 0 || R.some(([a, b]) => Math.max(a, c.u - c.tol, 1 - c.w - c.tol) <= Math.min(b, c.u + c.tol, 1 - c.w + c.tol));
      claimCount++;
      const k = `${c.at}`; said.set(k, (said.get(k) ?? false) || ok);
    }
    for (const c of claims) {
      const msg = `prose puts ${c.pl}'s mix at ${c.u === c.w ? 'one half each' : `${c.u}/${c.w}`}, but no equilibrium does`;
      if (said.get(`${c.at}`) === false && !issues.includes(msg)) issues.push(msg); // "A mixes evenly between X and Y" matches twice
    }
  }

  // Preference over the OPPONENT's option: "A would rather have B play Agree",
  // "A wants B to Cooperate" (C5 draw 28). Judged at A's equilibrium option
  // when a single pure equilibrium exists: A's payoff there must be at least
  // as high with the named option as with the other one.
  {
    const truthO = computeAllNE(g).filter((t) => t.type === 'pure');
    const allHitsO = findLabels(text, sets);
    for (const m of text.matchAll(/\b([AB])\s+(?:would\s+(?:rather|prefer)\s+(?:to\s+)?(?:have|see|that)|wants?|prefers?(?:\s+that)?|hopes?(?:\s+that)?)\s+(?:player\s+)?([AB])\s+(?:to\s+)?(?:play|plays|choose|chooses|pick|picks|use|uses|go|goes)\s+(?:the\s+|an?\s+)?/gi)) {
      const who = m[1].toUpperCase() as 'A' | 'B', other = m[2].toUpperCase() as 'A' | 'B';
      if (who === other || truthO.length !== 1) continue;
      const end = (m.index ?? 0) + m[0].length;
      const lab = allHitsO.find((h) => h.index >= end && h.index <= end + 2);
      if (!lab || lab.player !== other) continue;
      const t = truthO[0];
      const ownOpt = (who === 'A' ? (t.x === 1 ? 1 : 2) : (t.y === 1 ? 1 : 2)) as 1 | 2;
      const pay = (opp: 1 | 2) => (who === 'A' ? cellAOf(g, ownOpt, opp) : cellBOf(g, opp, ownOpt));
      claimCount++;
      if (pay(lab.option) < pay((3 - lab.option) as 1 | 2) - 1e-9) {
        issues.push(`prose says ${who} would rather ${other} play option ${lab.option}, but at ${who}'s equilibrium option that pays ${who} ${pay(lab.option)} vs ${pay((3 - lab.option) as 1 | 2)}`);
      }
    }
  }

  // "<label> with probability 0 / 1" (or "one"/"zero"): the label's equilibrium
  // probability must actually be that (C1 draw 13: "A plays Silence with
  // probability 0" when Silence IS the equilibrium row). Interior decimals are
  // judged in the mix block above (S17a); x=/y= citations in checkProse.
  {
    const text0 = text, truthLocal = computeAllNE(g);
    // S27b: "with certainty" / "for sure" is probability 1 (51 real sentences); "for sure" only survives in sureText.
    for (const [text, re] of [[text0, /\bwith\s+(?:a\s+)?probability\s+(?:of\s+)?(0|1|one|zero)\b(?!\.\d)(?!\s*[-–%/])(?!\s+(?:quarter|third|fifth|sixth|eighth|tenth|half|in|out|minus|plus))|\bwith\s+(?:complete\s+|full\s+|total\s+)?certainty\b/gi], [sureText, /\bfor\s+(?:sure|certain)\b/gi]] as const) {
    const allHits = findLabels(text, sets);
    for (const m of text.matchAll(re)) {
      const p = !m[1] || /^(?:1|one)$/i.test(m[1]) ? 1 : 0;
      const mEnd = (m.index ?? 0) + m[0].length;
      const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
      // "… with probability 0 for Row 1": the probability belongs to the label AFTER for/on/of.
      const after = /^\s+(?:for|on|of)\s+/i.exec(text.slice(mEnd, mEnd + 8));
      let lab: LabelHit | undefined;
      if (after) lab = allHits.find((h) => h.index >= mEnd && h.index <= mEnd + after[0].length + 1);
      else {
        // S27d: "Cooperate (Row 1) with probability 1" binds Cooperate; the alias's own hit is not adjacent.
        lab = allHits.filter((h) => h.index + h.length <= (m.index ?? 0) && h.index + h.length >= (m.index ?? 0) - 40
          && /^\s*(?:\([^)]*\)\s*)?$/.test(text.slice(h.index + h.length, m.index))).pop();
        if (!lab) continue;
      }
      if (!lab) continue;
      // S27d: a negated verb ("does not / doesn't / never play X with probability 1") denies the figure: false only when
      // every equilibrium bears it. A negation further off ("no equilibrium has …") has no known scope: skipped.
      const lead0 = text.slice(Math.max(0, Math.min(lab.index, m.index ?? 0) - 60), Math.min(lab.index, m.index ?? 0)).split(/[;:!?,()—–]|\.(?!\d)|\b(?:and|but|while|whereas|yet|so|then|although|though|because|since)\b/i).pop() ?? '';
      const denied = /(?:\b(?:not|never|cannot|no\s+longer)|n['’]t)\s+(?:\w+\s+){0,2}$/i.test(lead0);
      if (!denied && /\b(?:not|never|no)\b|n['’]t\b/i.test(before)) continue;
      // Hypotheticals ("if B uses Relay with probability 1, A prefers …") are frames, not claims.
      const segStart = clauseStart(text, lab.index, '.;:');
      // "Should B play X…" frames; "A should play X with probability 1" is a claim (S27b).
      if (/\b(?:if|when|whenever|suppose|supposing|whether|were)\b|\bshould\s+(?!(?:(?:always|then|still|only|also|instead)\s+)?(?:play|choose|pick|use|select)\b)/i.test(text.slice(segStart, lab.index)) || SUPPOSES.test(text.slice(segStart, lab.index))) continue;
      const ok = truthLocal.some((t) => {
        const p1 = lab.player === 'A' ? t.x : t.y;
        const pl = lab.option === 1 ? p1 : 1 - p1;
        // Exact (computeAllNE's own corner tolerance): `< 1e-3` let "with probability 0" stand for x* = 2e-5,
        // a mixed equilibrium the panel prints as "less than 0.001", never 0.
        return Math.abs(pl - p) < 1e-9;
      });
      claimCount++;
      if (denied) {
        const pOf = (t: { x: number; y: number }) => { const p1 = lab.player === 'A' ? t.x : t.y; return lab.option === 1 ? p1 : 1 - p1; };
        if (truthLocal.length && !continuumComponents(g).length && truthLocal.every((t) => Math.abs(pOf(t) - p) < 1e-9)) issues.push(`prose denies ${lab.player}'s option ${lab.option} probability ${p}, but every equilibrium gives it that`);
      } else if (!ok && truthLocal.length) issues.push(`prose gives ${lab.player}'s option ${lab.option} probability ${p}, but no equilibrium does`);
    }
    }
  }

  // Qualitative weight attached to a label: "a mostly Hold-Position mix",
  // "leans mainly toward Signal", "rarely Folds" (C11 draw 28: "mostly
  // hold-position" for an option played at 1/16). mostly/mainly/… claims the
  // label carries MORE than half of that player's weight at some equilibrium;
  // rarely/seldom claims LESS than half. Negated and hypothetical frames are
  // skipped; "usually" is left alone (scene-setting habit, not a claim).
  {
    const truthLocal = computeAllNE(g);
    const allHits = findLabels(text, sets);
    const QUAL = /\b(mostly|mainly|predominantly|largely|primarily|chiefly|rarely|seldom)\b(?:\s+(?:on|toward|towards|to|a|an|the|its|his|her|their|for))*[\s-]*/gi;
    for (const m of text.matchAll(QUAL)) {
      const mEnd = (m.index ?? 0) + m[0].length;
      const lab = allHits.find((h) => h.index >= mEnd && h.index <= mEnd + 1);
      if (!lab) continue;
      const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
      if (/\b(?:not|never|no|isn['’]t|aren['’]t|rather\s+than|instead\s+of)\b/i.test(before)) continue;
      const segStart = clauseStart(text, lab.index, '.;:');
      if (/\b(?:if|when|whenever|suppose|supposing|whether|should|were|would|could|might)\b/i.test(text.slice(segStart, lab.index))) continue;
      const major = !/^(?:rarely|seldom)$/i.test(m[1]);
      claimCount++;
      const ok = truthLocal.some((t) => {
        const p1 = lab.player === 'A' ? t.x : t.y;
        const pl = lab.option === 1 ? p1 : 1 - p1;
        return major ? pl > 0.5 - 1e-9 : pl < 0.5 + 1e-9;
      });
      if (!ok && truthLocal.length) issues.push(`prose says ${lab.player} ${major ? 'mostly' : 'rarely'} plays option ${lab.option}, but no equilibrium gives it ${major ? 'more' : 'less'} than half of ${lab.player}'s weight`);
    }
  }

  // S27c: own-frequency claims with a verb ("A rarely plays Defect", "A always/never/only plays X", "A plays only X", "A plays X
  // most of the time", "X is never chosen", "A plays X and never Y"), read existentially over equilibria and continua like the
  // figure judges. "Does not always play X" denies probability 1. Framed, modal, negated and best-reply clauses are skipped.
  {
    const truthF = computeAllNE(g), compsF = continuumComponents(g), hitsF = findLabels(text, sets);
    const ONE = String.raw`always|invariably|exclusively|only|all\s+(?:of\s+)?the\s+time|without\s+(?:exception|fail)|(?:in\s+)?(?:every|each)\s+(?:time|round|period|turn|play)`;
    const FREQ = String.raw`(?<!(?:almost|nearly)\s+)(?:(?<one>${ONE})|(?<zero>never|none\s+of\s+the\s+time))|${VAGUE}`;
    const VB = String.raw`(?:(?:chooses?|chose|decides?|opts?|tends?)\s+to\s+)?(?:play(?:s|ed|ing)?|pick(?:s|ed|ing)?|choos(?:e|es|ing)|chose|us(?:e|es|ed|ing)|select(?:s|ed|ing)?|opt(?:s|ed|ing)?\s+for|go(?:es|ing)?\s+(?:with|for)|stick(?:s|ing)?\s+(?:with|to)|stuck\s+(?:with|to)|adopt(?:s|ed|ing)?)`;
    const ADV = String.raw`(?:(?:ever|just|really|actually|simply|still|consistently|reliably|ends?\s+up)\s+)?`, ART = String.raw`(?:the\s+|an?\s+)?`;
    const STOP = String.raw`(?=\s*(?:[,.;:!?)]|$)|\s+(?:and|but|while|whereas|so|because|since|which|as)\b)`;
    const PASS = String.raw`(?:played|chosen|picked|used|selected)`;
    // Under a negation "any of the time" / "at all" / "ever" is "never": "A does not play X any of the time".
    const NPI = String.raw`(?<npi>any\s+of\s+the\s+time|at\s+all|ever|in\s+any\s+(?:round|period|play|game)s?|with\s+any\s+(?:frequency|probability|chance|likelihood))`;
    const FORMS: [RegExp, RegExp][] = [
      [new RegExp(String.raw`(?<neg>\bnot\s+|n['’]t\s+)?\b(?:${FREQ}|(?<npi>ever))\s+${ADV}${VB}\s+${ART}$`, 'i'), /^/],
      [new RegExp(String.raw`(?<neg>\bnot\s+|n['’]t\s+)?\b${VB}\s+(?<one>only|exclusively)\s+${ART}$`, 'i'), /^/],
      [new RegExp(String.raw`\b${VB}\s+${ART}$`, 'i'), new RegExp(String.raw`^\s+(?:only\s+)?(?:${FREQ}|${NPI})${STOP}`, 'i')],
      [/^/, new RegExp(String.raw`^\s+(?:is|are|was|were|gets?)\s+(?<neg>not\s+)?(?:${FREQ}|(?<npi>ever))\s+${PASS}\b`, 'i')],
      [/^/, new RegExp(String.raw`^\s+(?:is|are|was|were|gets?)\s+(?<neg>not\s+)?${PASS}\s+(?:only\s+)?(?:${FREQ}|${NPI})${STOP}`, 'i')],
      [new RegExp(String.raw`\b${VB}\s+(?:only\s+)?${ART}(?<other>[^,.;:!?]{1,40}?)(?:\s*,\s*|\s+(?:and|but)\s+)(?<zero>never)\s+${ART}$`, 'i'), /^/],
    ];
    const SHOULD = /\bshould\s+(?!(?:(?:always|never|only|rarely|seldom|mostly|usually|generally|typically|mainly|largely|often|sometimes|occasionally|exclusively|invariably|then|still|also|instead)\s+)?(?:play|choose|pick|use|select|go|opt|stick)\b)/i;
    for (const lab of hitsF.filter((h, i) => !hitsF.slice(0, i).some((o) => o.index === h.index && o.player === h.player && o.option === h.option))) {
      const s0 = clauseStart(text, lab.index, '.;:!?'), pre = text.slice(s0, lab.index), post = text.slice(lab.index + lab.length);
      let G: Record<string, string | undefined> | undefined, lead = pre, from = s0, rest = post;
      for (const [fi, [b, a]] of FORMS.entries()) {
        const mb = b.exec(pre), ma = mb && a.exec(post);
        if (!mb || !ma) continue;
        G = { ...mb.groups, ...ma.groups }; rest = post.slice(ma[0].length);
        if (b.source !== '^') { lead = pre.slice(0, mb.index); from = s0 + mb.index; }
        // "A does not play X most of the time": the do-support negation belongs to the claim, not to a frame.
        const dn = fi === 2 ? /\b(?:do|does|did)(?:\s+not|n['’]t)\s+$/i.exec(lead) : null;
        if (dn) { G.neg = dn[0]; lead = lead.slice(0, dn.index); }
        break;
      }
      // Not the "not only … but" idiom or a possessive ("uses only Defect's payoff"). A label both players share has no hits.
      if (!G || (G.neg && /^(?:only|exclusively)$/i.test(G.one ?? '')) || /^['’]s\b/.test(post)) continue;
      // A claim needs a subject and a finite verb: not an imperative, a question, a gerund ("a strategy of always playing X
      // fails") or an infinitive ("it is a mistake to always play X") unless a choosing verb or "is/keeps" carries it.
      const vb = new RegExp(String.raw`${VB}\s+${ART}$`, 'i').exec(pre)?.[0] ?? '';
      if ((FORMS.findIndex(([b]) => b.test(pre)) < 3 && !lead.trim()) || /^[^.;!?]*\?/.test(post)
        || (/^\w+ing\b/i.test(vb) && !/\b(?:is|are|was|were|keeps?|kept)\s+$/i.test(lead) && !/\b(?:has|with)\s+(?:player\s+)?[AB]\s+$/i.test(lead))
        || (/\bto\s+$/i.test(lead) && !/\b(?:chooses?|chose|decides?|decided|opts?|opted|tends?|tended|commits?|committed|elects?|elected|continues?|continued)\s+to\s+$/i.test(lead))) continue;
      // "A plays Cooperate and never Defect" needs the player's other option in the first half.
      if (G.other !== undefined && !hitsF.some((o) => o.player === lab.player && o.option !== lab.option && o.index >= from && o.index < lab.index)) continue;
      const own = lead.split(/[,;:()—–]|\b(?:and|but|so|while|whereas|yet|because|since|thus|therefore|hence|then)\b/i).pop() ?? '';
      const tail = post.split(/[.;!?]/)[0];
      // A conditional frames its consequent, never past "so/thus/therefore"; "whether Q or R" / "whatever B does" quantify over
      // every opponent option, so "X is better whether B plays Q or R, so A always plays X" is an unconditional claim.
      // "Against Retreat, A never plays Cooperate" is a best reply to Retreat, not A's equilibrium frequency.
      const cond = pre.split(/\b(?:so|thus|therefore|hence|consequently|accordingly)\b/i).pop() ?? '';
      if (/\b(?:if|when|whenever|suppose|supposing|assum\w*|imagine|were|unless|once|given|until|after|lest|provided|whether\s+to|against|versus|vs|facing|in\s+(?:response|reply)\s+to)\b/i.test(cond) || SHOULD.test(pre)
        || /\b(?:would|could|might|may|can|cannot|need|needs|wants?|wish\w*|tries|try|trying|best|optimal|better|respon\w*|repl\w*|answer\w*|counter\w*|incentive|reason|against|versus|vs|facing|toward|towards)\b/i.test(own)
        || /\b(?:not|no|never|neither|nor|nobody|none|nothing|without|rather\s+than|instead\s+of|fails?\s+to)\b|n['’]t\b/i.test(own)
        || /\b(?:against|versus|vs|facing|when|whenever|if|once|unless|after|until|given|in\s+(?:response|reply)|as\s+long\s+as|so\s+long\s+as|provided|otherwise)\b/i.test(tail)) continue;
      // "A only plays Cooperate or Defect" names both options: no claim.
      if (hitsF.some((o) => o.player === lab.player && o.option !== lab.option && o.index > lab.index && /^\s*(?:,|and|or|nor|\/)\s*(?:the\s+)?$/i.test(text.slice(lab.index + lab.length, o.index)))) continue;
      // Negated: "not always" denies 1; "not mostly" is at most half, "not rarely" at least half, "not often" at most half,
      // "not … with positive probability" and "not … any of the time" are 0. A bare NPI ("if A ever plays X") claims nothing.
      if (G.npi && !G.neg) continue;
      if (G.neg && !G.one) {
        if (G.npi || (G.any && /probab|chance|likelihood/i.test(G.any))) G = { zero: 'not any' };
        else if (G.hi) G = { lo: 'not mostly' };
        else if (G.lo) G = { hi: 'not rarely' };
        else if (G.any && /often|frequent/i.test(G.any)) G = { lo: 'not often' };
        else continue;
      }
      // A figure right after the option ("never plays X with probability 0", "always X 40% of the time") is the figure judges';
      // "never/always … with positive probability" keeps its reading (probability 0 / above 0).
      const fc = rest.split(/[,;:!?]|\.(?!\d)|\b(?:and|but|while|whereas|so|because|since|which)\b/i)[0];
      const fig = /\d|%|\b(?:percent\w*|half|halves|thirds?|quarters?|fifths?|tenths?|probabilit\w*|chances?|likelihood|odds|frequen\w*|rate|certain\w*|sure)\b/i.test(fc)
        ? { groups: /^\s+(?:with|at)\s+(?:an?\s+)?(?<pos>(?:any|positive|non-?zero|some|strictly\s+positive)\s+)(?:probabilit|chance|likelihood|frequenc|odds|rate)\w*\s*$/i.exec(fc)?.groups } : null;
      if (fig && !fig.groups?.pos) continue;
      if (fig && G.one) { G.one = undefined; G.any = 'positive'; }
      const [lo, hi] = G.one ? [1, 1] : G.zero ? [0, 0] : G.hi ? [0.5, 1] : G.lo ? [0, 0.5] : [1e-6, 1];
      const sp = (x: number, y: number): [number, number] => (lab.option === 1 ? [x, y] : [1 - y, 1 - x]);
      const R = [...compsF.map((r) => (lab.player === 'A' ? sp(r.x0, r.x1) : sp(r.y0, r.y1))), ...truthF.map((t) => (lab.player === 'A' ? sp(t.x, t.x) : sp(t.y, t.y)))];
      claimCount++;
      const what = /^not/.test(G.hi ?? G.lo ?? '') ? `does ${G.hi ?? G.lo} play` : `${G.one ? 'always' : G.zero ? 'never' : G.hi ? 'mostly' : G.lo ? 'rarely' : 'sometimes'} plays`;
      if (G.neg ? R.length > 0 && R.every(([x]) => x >= 1 - 1e-9) : truthF.length > 0 && !R.some(([x, y]) => x <= hi + 1e-9 && y >= lo - 1e-9))
        issues.push(G.neg ? `prose says ${lab.player} does not always play option ${lab.option}, but every equilibrium plays it with probability 1`
          : `prose says ${lab.player} ${what} option ${lab.option}, but no equilibrium gives it probability ${lo === hi ? lo : G.any ? 'above 0' : `${lo}–${hi}`}`);
    }
  }

  // Explicitly-attributed profiles ("A chooses Football while B chooses Opera"
  // — L4 draw 54, a coordination game rendered as anti-coordination). When the
  // sentence names the player, the label needs no disambiguation: it is looked
  // up in THAT player's own options. This is the only reading that works on a
  // coordination game whose two players share their option words, exactly the
  // case the ambiguity fallback drops.
  {
    const optionOf = (player: 'A' | 'B', word: string): 1 | 2 | null => {
      const cands: [1 | 2, string | undefined][] = player === 'A'
        ? [[1, labels?.row1], [2, labels?.row2], [1, 'Row 1'], [2, 'Row 2']]
        : [[1, labels?.col1], [2, labels?.col2], [1, 'Col 1'], [2, 'Col 2'], [1, 'Column 1'], [2, 'Column 2']];
      for (const [opt, lab] of cands) {
        if (lab && new RegExp(`^(?:${labelPattern(lab)})$`, 'i').test(word.trim())) return opt;
      }
      return null;
    };
    // The verb list has to cover how stories actually talk. "A hunts Hare while
    // B hunts Hare" went unchecked for want of "hunts" (L7 draw 16, and the
    // same class was 4 of C18's 6 misses) — in shared-label games this check is
    // the ONLY one that can see the profile, so a missing verb is a blind spot.
    const PICK = String.raw`(?:choos\w*|us\w*|play\w*|pick\w*|select\w*|go(?:es|ing)?\s+(?:with|for)|opt\w*\s+for|takes?|taking|running|runs?|hunts?|hunting|adopts?|backs?|favou?rs?|commits?\s+to|settles?\s+on|sides?\s+with|adopt(?:ing)?|adheres?\s+to)`;
    const NAME = String.raw`(?:player\s+)?([AB])\b`;
    const RE = new RegExp(String.raw`\b${NAME}\s+${PICK}\s+(?:the\s+|an?\s+)?([\w' -]{2,40}?)\s*(?=,|;|\.|\band\b|\bwhile\b|\bwhereas\b|\bwith\b|$)`, 'gi');
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      // A profile can be asserted as an equilibrium without the word: "neither
      // can improve by switching" IS the definition (C17 draw 69).
      const EQ_WORD = /\b(?:equilibri(?:um|a)|stable|rests?\s+at|settles?)\b/i;
      const EQ_DEF = /\bneither\s+(?:player\s+|side\s+|one\s+)?(?:can|could|would|has\s+(?:an?\s+)?(?:incentive|reason))\b[^.;]{0,40}?\b(?:improve|gain|do\s+better|benefit|deviate|switch|change)\b|\bno\s+(?:player|side|one)\s+(?:can|could|would)\b[^.;]{0,40}?\b(?:improve|gain|do\s+better|benefit|deviate|switch)\b/i;
      const assertsEq = EQ_WORD.test(sentence) || EQ_DEF.test(sentence);
      if (!assertsEq) continue;
      // The negation guard must not fire on the definition itself, which
      // necessarily contains "neither" and "switch".
      const NEG_SCOPE = EQ_DEF.test(sentence)
        ? /\b(?:not\s+an\s+equilibrium|is\s+not\s+stable|fails?\s+to\s+be)\b/i
        : /\b(?:no|not|never|isn['’]t|aren['’]t|fails?|would\s+not|cannot|can['’]t|neither|instead\s+of|rather\s+than|deviat\w*|switch\w*)\b/i;
      if (NEG_SCOPE.test(sentence)) continue;
      // A MIXED-equilibrium sentence names both players' options too ("A uses
      // Standard with probability 0.6 while B uses Monitor …") and is not a
      // claim that the pure profile is an equilibrium — the single largest
      // false-positive source when this check was first written (687 golds).
      if (/\d|\b(?:probabilit\w*|mix\w*|randomi\w*|weight\w*|percent\w*|odds|fraction\w*|half|third|quarter|fifth|of\s+the\s+time|indifferent)\b/i.test(sentence)) continue;
      const found: { player: 'A' | 'B'; option: 1 | 2; index: number; end: number }[] = [];
      for (const m of sentence.matchAll(RE)) {
        const player = m[1].toUpperCase() as 'A' | 'B';
        // "A hunts Hare" states the option "Hunt Hare" with the verb standing
        // in for the label's first word, so the object alone matches nothing
        // (L7 draw 16). Fall back to matching the label across the whole
        // verb+object span, which the lookahead already keeps short.
        const span = m[0].replace(/^\s*(?:player\s+)?[AB]\b/i, '');
        const opt = optionOf(player, m[2]) ?? (() => {
          const cands: [1 | 2, string | undefined][] = player === 'A'
            ? [[1, labels?.row1], [2, labels?.row2]]
            : [[1, labels?.col1], [2, labels?.col2]];
          for (const [o, lab] of cands) if (lab && new RegExp(labelPattern(lab), 'i').test(span)) return o;
          return null;
        })();
        if (opt) found.push({ player, option: opt, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
      }
      for (let k = 0; k + 1 < found.length; k++) {
        const a = found[k], b = found[k + 1];
        if (a.player === b.player) continue;
        // The two mentions must be joined into ONE profile ("A chooses X while
        // B chooses Y"), not merely present in the same sentence.
        const between = sentence.slice(a.end, b.index);
        if (between.length > 45 || !/^[\s,]*(?:and|while|whereas|with|&|\+|,)?[\s,]*$/i.test(between)) continue;
        const row = (a.player === 'A' ? a : b).option, col = (a.player === 'B' ? a : b).option;
        claimCount++;
        if (!isPureNE(row, col)) {
          issues.push(`prose presents (Row ${row}, Col ${col}) as an equilibrium, but it is not: A pays ${cellAOf(g, row, col)} vs ${cellAOf(g, (3 - row) as 1 | 2, col)} switching rows, B pays ${cellBOf(g, row, col)} vs ${cellBOf(g, row, (3 - col) as 1 | 2)} switching columns`);
        }
        k++;
      }
    }
  }

  // "both organizers choose morning" (L4 draw 12): a symmetric profile stated
  // once, with the shared option word belonging to both players. Only read when
  // the two players' option lists carry that word in the SAME position, which
  // is what makes the profile well defined.
  {
    const SAME = /\b(?:both|the\s+two|each|either)\s+(?:players?|sides?|firms?|parties|organiz\w+|\w+ers?|\w+ors?)\s+(?:choos\w*|us\w*|play\w*|pick\w*|select\w*|go\s+(?:with|for)|settle\s+on|take)\s+(?:the\s+|an?\s+)?([\w' -]{2,40}?)\s*(?=,|;|\.|\band\b|\bwhile\b|$)/gi;
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if (!/\b(?:equilibri(?:um|a)|stable|rests?\s+at|settles?|continuum)\b/i.test(sentence)) continue;
      if (/\b(?:no|not|never|isn['’]t|aren['’]t|fails?|cannot|can['’]t|neither|deviat\w*)\b/i.test(sentence)) continue;
      for (const m of sentence.matchAll(SAME)) {
        const word = m[1].trim();
        const hit = (lab?: string) => !!lab && new RegExp(`^(?:${labelPattern(lab)})$`, 'i').test(word);
        const row: 1 | 2 | null = hit(labels?.row1) ? 1 : hit(labels?.row2) ? 2 : null;
        const col: 1 | 2 | null = hit(labels?.col1) ? 1 : hit(labels?.col2) ? 2 : null;
        if (row === null || col === null) continue;
        claimCount++;
        if (!isPureNE(row, col)) {
          issues.push(`prose presents (Row ${row}, Col ${col}) as an equilibrium, but it is not: A pays ${cellAOf(g, row, col)} vs ${cellAOf(g, (3 - row) as 1 | 2, col)} switching rows, B pays ${cellBOf(g, row, col)} vs ${cellBOf(g, row, (3 - col) as 1 | 2)} switching columns`);
        }
      }
    }
  }

  // Equilibrium COUNT (L4 draw 7: "the sole equilibrium …" then "there is
  // another equilibrium …" on a game with two). Only the understatement
  // direction is judged: computeAllNE can under-report continua on degenerate
  // games, so "sole" is decidably wrong when the solver ALREADY holds two or
  // more, and never flagged the other way.
  // R5 (87 real records): a continuum holds infinitely many (mixed ones too), so "sole" and every finite count are wrong there. "The
  // sole mixed equilibrium" counts the mixed ones only.
  {
    const cont = hasEquilibriumContinuum(g), ne = computeAllNE(g), truthCount = cont ? Infinity : ne.length;
    const show = (k: number) => (k === Infinity ? 'a continuum of them' : String(k));
    const soleRe = /\b(?:the\s+)?(?:sole|only|single|unique|one\s+and\s+only)\s+(?:pure\s+|mixed\s+|nash\s+)*equilibrium\b/i;
    const m = soleRe.exec(text);
    const before = m ? text.slice(Math.max(0, (m.index ?? 0) - 30), m.index) : '';
    // A description that CONTRASTS with a single equilibrium ("producing a
    // continuum rather than a single equilibrium", "the single equilibrium
    // claim is a continuum") asserts the opposite of what this check reads.
    const contrast = /\b(?:rather\s+than|instead\s+of|not|than|beyond|isolat\w*)\s*(?:a|an|the)?\s*$/i.test(before)
      || /\bcontinu(?:um|a|ous)\w*\b/i.test(text);
    const kind = m && /\b(?:pure|mixed)\b/i.exec(m[0])?.[0].toLowerCase(), many = kind === 'pure' || (kind && !cont) ? ne.filter((e) => e.type === kind).length : truthCount;
    if (many > 1 && m && !contrast
      && !/\b(?:no|not|isn['’]t|besides|apart\s+from|other\s+than)\b[^.;]{0,20}\b(?:sole|only|single|unique)\b/i.test(text)) {
      issues.push(`prose calls the equilibrium the sole one, but the game has ${show(many)}`);
      claimCount++;
    }
    const ofKind = (kd: string) => (cont && kd === 'mixed' ? Infinity : ne.filter((e) => e.type === kd).length);
    // A kind or a place ("two pure equilibria", "two equilibria in pure strategies", "one equilibrium at X") counts only some of them.
    for (const c of text.matchAll(/\b(?:(?:there\s+(?:is|are)|(?:the|this)\s+game\s+(?:therefore\s+|thus\s+)?has)\s+(?:exactly\s+|only\s+|just\s+)?(one|two|three|four)\s+(?:nash\s+)?equilibri(?:um|a)\b(?=\s*[:.;]|\s*,(?!\s*(?:and|plus|with)\b)|\s*$)|(?<!\b(?:not|than)\s+)(?:(?:the|all)\s+(?:game['’]s\s+)?(?:other\s+)?(?=two|three|four)|(?=both))(two|three|four|both)\s+((?:pure|mixed)(?:-strategy)?\s+)?(?:nash\s+)?equilibria\b(?!\s+(?:in|at|on|with|where|that|which|whose|of|from|under|(?:just\s+|already\s+)?(?:reported|listed|shown|named|found|given|described|mentioned)|above|below|here)\b))(?![^.]*\b(?:another|second|other\s+equilibri\w+|plus|besides|also|both\s+pure\b[^.]*\bmixed)\b)/gi)) {
      const w = (c[1] ?? c[2]).toLowerCase(), k = ['one', 'two', 'three', 'four'].indexOf(w === 'both' ? 'two' : w) + 1, rest = text.slice(c.index + c[0].length); claimCount++;
      // M1-M3: what is counted is named by the phrase itself ("the two mixed equilibria", "both equilibria are pure") or by an EARLIER sentence.
      const own = c[3]?.slice(0, c[3].search(/\W/)).toLowerCase(), kind = own ?? /^\s+(?:therefore\s+|thus\s+)?are\s+(?:both\s+|all\s+)?(pure|mixed)\b/i.exec(rest)?.[1].toLowerCase();
      // M1P: "Two of the three equilibria are pure" counts two pure ones; the "three" is still the whole count, below.
      const part = own ? undefined : /\b(\w+)\s+of\s+$/i.exec(text.slice(0, c.index))?.[1].toLowerCase(), n = part ? ['one', 'two', 'three', 'four'].indexOf(part) + 1 : k;
      if (kind && n && n !== ofKind(kind) && (kind === 'pure' || !contrast)) { issues.push(`prose counts ${part ?? w} ${kind} equilibria, but the game has ${show(ofKind(kind))}`); continue; }
      const earlier = /\b(?:pure|reported|listed)\b/i.test(text.slice(0, c.index));
      // C1 (7 real records): "both equilibria" points back; it counts them all unless the report spoke of pure or reported ones.
      if (own || ((kind || /^(?:both|all|the\s+other)\b/i.test(c[0])) && earlier)) continue;
      // K3 (real records): "making the two equilibria X and Y". After "two pure equilibria", a later "the two equilibria lie at corners" means those.
      // C2: too few ("both equilibria are efficient" of three) is read only where nothing in the text marks which ones are meant.
      const read = c[1] || (cont || k > truthCount ? /^\s+(?:therefore\s+|thus\s+)?(?:are|have|pair)\b/i.test(rest) || !earlier : !/\b(?:pure|mix\w*|randomi[sz]\w*|third|three|other|reported|listed|corners?|coordinat\w*)\b/i.test(text) && !/\bare\s+$/i.test(text.slice(0, c.index)));
      if (k !== truthCount && read && !contrast) issues.push(`prose counts ${w} equilibri${k === 1 ? 'um' : 'a'}, but the game has ${show(truthCount)}`);
    }
    // M2 (9 real records on a continuum): "One equilibrium pairs X and Y, and the other pairs …" counts two.
    {
      const does = String.raw`(?=\s*,|\s+(?:has|pairs|puts|combines|matches|joins|involves|features|lies|sits|occurs|is\s+(?:pure|mixed|at|\(|(?:the\s+)?(?:${pats([labels?.row1, labels?.row2, labels?.col1, labels?.col2])})))(?!\w))`, eq = String.raw`((?:pure|mixed)(?:-strategy)?\s+)?(?:nash\s+)?equilibrium\b`;
      const one = new RegExp(String.raw`(?:^|[.;:,]\s+|\b(?:so|thus|therefore|and|that)\s+)(?:(?:in|at)\s+)?one\s+${eq}${does}(?=[^]*?(?:[.;:,]|\band|\bwhile|\bwhereas)\s+(?:(?:in|at)\s+)?the\s+other(?:\s+${eq}|${does}))`, 'i').exec(text);
      if (one) claimCount++;
      const has = one?.[1] ? ofKind(one[1].slice(0, one[1].search(/\W/)).toLowerCase()) : truthCount;
      if (one && !contrast && has !== 2 && (has < 2 || cont) && !/\b(?:pure|reported|listed)\b/i.test(text.slice(0, one.index))) issues.push(`prose describes one equilibrium and "the other", but the game has ${show(has)}`);
    }
    // K6 (2 real records): "the two pure equilibria are the interior joint flat spot": that is one point, so never several equilibria.
    for (const c of text.matchAll(/\b(?:both|two|three|four)\s+(?:pure(?:-strategy)?\s+)?(?:nash\s+)?equilibria\s+(?:are|form|mark|(?:lie|sit|meet)\s+(?:at|on))\s+(?:the|an)\s+(?:interior\s+(?:joint\s+)?|joint\s+(?:interior\s+)?)flat\s+spot\b(?!['’]s)/gi)) {
      claimCount++; issues.push(`prose puts several equilibria at one point: "${c[0]}"`);
    }
  }

  // J4 (6 real records): the shape a sentence gives a surface: "B's surface has a level shelf" (B is indifferent nowhere, not even along an edge), "level … at x = 0.6875"
  // (that is A's root), "they are both flat planes" (B's is warped), "always tilts" (it is level everywhere).
  {
    const geo = describeGeometry(g), edge = (v: number) => v === 0 || v === 1, shelf = { A: geo.hasFlatShelfForA || edge(geo.yStar), B: geo.hasFlatShelfForB || edge(geo.xStar) }, twist = { A: geo.twistA, B: geo.twistB }, W = String.raw`(?:(?:own|warped|flat|payoff|expected|expected-payoff)\s+)*`;
    const steady = (p: 'A' | 'B') => ([1, 2] as const).every((q) => payoff(p, 1, q) === payoff(p, 2, q));
    const asserted = (at: number) => !/\b(?:not|no|never|neither|nor|if|unless|whether|suppose|were|would|without|than|than\s+that)\b|n['’]t\b/i.test(text.slice(clauseStart(text, at, '.;:'), at).split(/,|\b(?:but|while|whereas|and|so|although|though)\b/i).pop()!);
    for (const m of text.matchAll(new RegExp(String.raw`\b([AB])['’]s\s+${W}surface\s+(?:(?:also|likewise|still|then|itself)\s+)?(?:has|develops|contains|shows|forms)\s+(?:an?|its\s+own)\s+(?:flat|level|indifference)\s+shelf\b`, 'g'))) if (asserted(m.index)) {
      const p = m[1] as 'A' | 'B'; claimCount++;
      if (!shelf[p]) issues.push(`prose gives ${p}'s surface a flat shelf, but ${p} is indifferent at no mix of the opponent`);
    }
    for (const m of text.matchAll(new RegExp(String.raw`\b([AB])['’]s\s+${W}surface\s+(?:is|becomes|goes|turns)\s+(?:also\s+)?(?:level|flat)\b[^.;,:]*?\b([xy])\s*\*?\s*[=≈]\s*(0?\.\d+|0|1(?:\.0+)?)(?![\d/]|\.\d)`, 'g'))) if (asserted(m.index)) {
      const p = m[1] as 'A' | 'B', root = p === 'A' ? geo.yStar : geo.xStar; if (m[2] !== (p === 'A' ? 'y' : 'x') || steady(p)) continue;
      claimCount++; const d = (m[3].split('.')[1] ?? '').length;
      if (!(Math.abs(root - Number(m[3])) <= Math.max(0.0051, 0.51 * 10 ** -d))) issues.push(`prose has ${p}'s surface level at ${m[2]} = ${m[3]}, but ${Number.isFinite(root) ? `that happens at ${+root.toFixed(4)}` : 'it is level at no mix'}`);
    }
    for (const m of text.matchAll(new RegExp(String.raw`\b(?:both\s+(?:payoff\s+)?surfaces\s+are|(?:both|the\s+two|the\s+players['’])\s+(?:payoff\s+)?surfaces\s+are\s+both|they\s+are\s+both|(?:\b[AB])['’]s\s+${W}surface\s+is)\s+(?:(?:an?|completely|also|simply|just)\s+)*(?:unwarped\s+)?flat\s+planes?\b`, 'gi'))) if (asserted(m.index)) {
      const who = /^([AB])['’]/.exec(m[0])?.[1]; if (/^they/i.test(m[0]) && !/\bsurfaces\b/i.test(text.slice(Math.max(0, m.index - 160), m.index))) continue;
      claimCount++;
      for (const p of (who ? [who] : ['A', 'B']) as ('A' | 'B')[]) if (twist[p] !== 0) issues.push(`prose calls ${p}'s surface a flat plane, but it is warped: its twist is ${twist[p]}`);
    }
    for (const m of text.matchAll(new RegExp(String.raw`(?:\b([AB])['’]s\s+${W}surface\b|\b(?:[Bb]oth|[Tt]he\s+two)\s+(?:players['’]\s+)?${W}surfaces\b)[^.;:]*?\balways\s+tilts?\b`, 'g'))) if (asserted(m.index)) {
      claimCount++;
      for (const p of (m[1] ? [m[1]] : ['A', 'B']) as ('A' | 'B')[]) if (steady(p)) issues.push(`prose says ${p}'s surface always tilts, but ${p} is paid the same either way everywhere`);
    }
  }

  // J6 (3 real records): "so these incentives cycle", "this cycle creates two pure equilibria": best replies cycle exactly when no cell is one for both.
  for (const m of text.matchAll(/\b(?:(?:incentives|(?:best\s+)?(?:responses|replies)|preferences)\s+(?:[^.;:,]{0,40}?\s)?(?:keep\s+)?(?:cycle|cycling|form\s+a\s+cycle)|(?:this|that)\s+(?:(?:best-)?(?:response|reply)\s+)?cycle\s+(?:creates|produces|gives|leaves|yields|means|makes))\b/gi)) {
    if (/\b(?:not|no|never|neither|nor|if|unless|whether|would|rather\s+than|than|without)\b|n['’]t\b/i.test(text.slice(clauseStart(text, m.index, '.;:,'), m.index) + m[0])) continue;
    claimCount++;
    if (([1, 2] as const).some((r) => ([1, 2] as const).some((c) => isPureNE(r, c)))) issues.push(`prose says the best replies cycle, but a pure equilibrium exists`);
  }
  // F1 (user ruling, 40 real records): a player who is level at every mix is level inside the square too, so "there is no interior joint flat
  // spot" is false wherever the other player is level at some inner mix. "The equilibrium is not an interior joint flat spot" denies no such point.
  {
    const ADJ = String.raw`(?:(?:interior|inner|joint|shared|common|mutual)[\s,-]+)+flat\s+spots?\b(?!\s+(?:at|on|other|apart|besides|beyond|outside|off|here|there)\b)`;
    const NO_SPOT = new RegExp(String.raw`\b(?:(?:no|lacks?\s+an?|without\s+an?)\s+${ADJ}|(?:no|lacks?\s+an?|without\s+an?)\s+(?:\w+\s+){0,2}shel(?:f|ves)\b[^.;:,]*?\bor\s+(?:an?\s+)?${ADJ}|(?:there\s+(?:is|are)|has|have|with)\s+neither\s+[^.;:]*?\bnor\s+(?:an?\s+)?${ADJ}|(?:not|n['’]t|never)\s+(?:have|share|form|create|produce)\s+an?\s+${ADJ}|(?:becomes?|is|goes)\s+level\b[^.;:]*?\bbut\s+(?:this|that|it)\s+is\s+not\s+an?\s+${ADJ})`, 'gi');
    for (const m of text.matchAll(NO_SPOT)) {
      if (/\b(?:if|unless|whether|suppose|were)\b[^,;:]*$/i.test(text.slice(clauseStart(text, m.index), m.index))) continue;
      claimCount++;
      if (describeGeometry(g).hasInteriorFlatSpot) issues.push(`prose denies an interior joint flat spot, but both players are indifferent at an interior point: "${m[0]}"`);
    }
    // F2 (invented wording): and the plain claim that one exists.
    for (const m of text.matchAll(new RegExp(String.raw`\b(?:there\s+(?:is|exists)|(?:surfaces|players|they)\s+(?:\w+\s+)?(?:share|have|form|create|produce|reach|meet\s+at))\s+(?:an?|the|their|one)\s+${ADJ}`, 'gi'))) {
      if (/\b(?:if|do|claims?|unless|whether|suppose|were|not|no|never|neither|nor|would|without)\b|n['’]t\b/i.test(text.slice(clauseStart(text, m.index), m.index) + m[0])) continue;
      claimCount++;
      if (!describeGeometry(g).hasInteriorFlatSpot) issues.push(`prose claims an interior joint flat spot, but no interior point leaves both players indifferent: "${m[0]}"`);
    }
  }

  // Deviation phrasing is read by the dedicated check below; the anchored
  // preference parser misreads "at <col> with <row>, X would want to …" as a
  // preference between the two named labels, so those clauses are its business
  // and not the parser's.
  const DEVIATE_RE = /\b(?:would\s+(?:want|prefer|like|rather)\s+to|would\s+(?:switch|deviate|move|flip|change)|wants?\s+to\s+(?:switch|deviate|move|flip|change)|has\s+an?\s+incentive\s+to\s+(?:switch|deviate|move|change)|gains?\s+by\s+(?:switching|deviating|moving|changing)|is\s+tempted\s+to\s+(?:switch|deviate|move)|profits?\s+by\s+(?:switching|deviating))\b/i;
  const STOPW = new Set(['option', 'strategy', 'plan', 'move', 'action', 'choice', 'player', 'route', 'gate']);
  // Deviation-shaped best-reply claims (L4 draw 43: "at Open Gate with Pay
  // Toll, the gatekeeper would want to close"). These name a CELL and assert
  // that one player wants to move away from it — a claim the anchored
  // "X is better than Y against Z" parser never sees. The deviation TARGET
  // does not have to be parsed: naming a cell and a player who wants to leave
  // it is false whenever that player is already best-replying there, which is
  // decidable from the two payoffs in that player's column/row.
  {
    const DEVIATE = DEVIATE_RE;
    for (const clause of text.split(/(?<=[.!?])\s+|;\s*|,\s*(?=while\b|whereas\b|but\b|and\b)|\bwhile\b|\bwhereas\b/i)) {
      const dev = DEVIATE.exec(clause);
      if (!dev) continue;
      // Only an IMMEDIATE negation cancels the claim ("would not want to
      // switch"); a sentence-opening "there is no pure equilibrium" does not.
      if (/\b(?:no|not|never|neither|nothing|isn['’]t|doesn['’]t|don['’]t|cannot|can['’]t|nobody)\b[^.;]{0,12}$/i.test(clause.slice(0, dev.index ?? 0))) continue;
      if (/\b(?:probabilit\w*|mix\w*|randomi\w*)\b/i.test(clause)) continue;
      // The clause must NAME a cell: one label of each player.
      const hits = findLabels(clause, sets).filter((h) => h.index < (dev.index ?? 0));
      const rowHit = hits.filter((h) => h.player === 'A');
      const colHit = hits.filter((h) => h.player === 'B');
      if (rowHit.length !== 1 || colHit.length !== 1) continue;
      const row = rowHit[0].option, col = colHit[0].option;
      // Who wants to leave: an explicit letter, else the player whose label is
      // NOT the one the deviation verb follows.
      const letter = /\b(?:player\s+)?([AB])\b/.exec(clause.slice(0, dev.index ?? 0))?.[1] as 'A' | 'B' | undefined;
      // Otherwise the deviation TARGET names the mover: "would want to close"
      // carries a content word of B's "Close Gate" and of no label of A's, so
      // the gatekeeper is the one being said to move (L4 draw 43).
      const tail = clause.slice((dev.index ?? 0) + dev[0].length, (dev.index ?? 0) + dev[0].length + 40).toLowerCase();
      const contentOf = (lab?: string) => (lab ?? '').toLowerCase().split(/\s+/)
        .map((w) => w.replace(/[^a-z]/g, '')).filter((w) => w.length > 3 && !STOPW.has(w));
      const aWordsD = new Set([...contentOf(labels?.row1), ...contentOf(labels?.row2)]);
      const bWordsD = new Set([...contentOf(labels?.col1), ...contentOf(labels?.col2)]);
      const tailWords = tail.split(/[^a-z]+/).filter(Boolean);
      const hitsA = tailWords.some((w) => aWordsD.has(w) && !bWordsD.has(w));
      const hitsB = tailWords.some((w) => bWordsD.has(w) && !aWordsD.has(w));
      const who: 'A' | 'B' | undefined = letter ?? (hitsA !== hitsB ? (hitsA ? 'A' : 'B') : undefined);
      if (!who) continue;
      claimCount++;
      const here = who === 'A' ? cellAOf(g, row, col) : cellBOf(g, row, col);
      const there = who === 'A' ? cellAOf(g, (3 - row) as 1 | 2, col) : cellBOf(g, row, (3 - col) as 1 | 2);
      if (there < here) {
        issues.push(`prose says ${who} would move away from (Row ${row}, Col ${col}), but ${who} is already best-replying there: ${here} vs ${there} after switching`);
      }
    }
  }

  // PAYOFF dependence, as distinct from PREFERENCE dependence (round C15
  // draws 7 and 56). "A's payoff doesn't depend on what B does" is a claim
  // about the numbers in A's row, and on a flat-plane game (equal twists) the
  // model verbalises "which option is better is independent" as "the payoff is
  // independent" — true of the preference, false of the payoff. The existing
  // dependence screen reads BEST-RESPONSE dependence and so never saw these.
  // The matrix decides it outright: A's payoff is independent of B iff
  // a11 = a12 and a21 = a22, and within a stated row iff that row is flat.
  {
    const DEP_NEG = /\b(?:does\s*n[o']t|do\s*n[o']t|doesn['’]t|don['’]t|never|not|no)\s+(?:really\s+|actually\s+)?(?:depend|change|affect|matter|vary|shift)|\b(?:independent\s+of|regardless\s+of|no\s+matter\s+(?:what|which|whether)|unaffected\s+by|has\s+no\s+(?:effect|bearing|impact)|the\s+same\s+(?:either\s+way|regardless)|irrespective\s+of)\b/i;
    const DEP_POS = /\b(?:depend(?:s|ing)?\s+(?:only\s+|solely\s+|entirely\s+|just\s+)?on|affect(?:s|ing)?|influenc(?:es?|ing)|chang(?:es?|ing)\s+with|var(?:ies|ying)\s+with|hing(?:es?|ing)\s+on|is\s+driven\s+by|respond(?:s|ing)?\s+to|turn(?:s|ing)?\s+on)\b/i;
    // The subject must be a PAYOFF, not a choice or a preference.
    const SUBJ = /\b(?:player\s+)?([AB])['’]s\s+(?:expected\s+|final\s+|own\s+)?(?:payoffs?|earnings?|scores?|returns?|rewards?|winnings?)|\bwhat\s+(?:player\s+)?([AB])\s+(?:earns?|gets?|receives?|makes?|scores?|takes\s+home)\b/gi;
    const BOTH = /\bboth\s+(?:player\s+)?A['’]s\s+and\s+(?:player\s+)?B['’]s\s+(?:payoffs?|earnings?|scores?|returns?)|\bboth\s+players?['’]?\s+payoffs?\b/i;
    // Whose choice is doing the driving.
    const DRIVER = /\bwhat\s+(?:player\s+)?([AB])\s+(?:does|plays|chooses|picks)\b|\b(?:player\s+)?([AB])['’]s\s+(?:\w+\s+){0,2}(?:choice|action|move|decision|strategy|option|selection|play)\b|\bon\s+(?:player\s+)?([AB])\b/gi;
    const payA = (r: 1 | 2, c: 1 | 2) => cellAOf(g, r, c);
    const payB = (r: 1 | 2, c: 1 | 2) => cellBOf(g, r, c);
    // Scope stays at the SENTENCE, because the frame that pins the claim to a
    // row often sits in a leading clause ("When A plays Aggressive tags, B's
    // choice affects …" — C15 draw 56) and splitting on commas throws it away.
    // A self-contained "depends only on its own action" claim is judged first
    // and then EXCISED, so its negation cannot colour the rest of the sentence
    // (C16 draw 27 carried one claim of each polarity in one sentence).
    for (const rawSentence of text.split(/(?<=[.!?])\s+/)) {
      let sentence = rawSentence;
      // "X's payoff depends only on X's OWN action" is a two-sided claim: X's
      // payoff must vary with X's own choice AND be invariant to the opponent.
      const OWN = /\b(?:player\s+)?([AB])['’]s\s+(?:expected\s+)?(?:payoffs?|earnings?|scores?|returns?)\s+(?:depend(?:s|ing)?|rest(?:s|ing)?|rel(?:ies|ying))\s+(?:only|solely|entirely|purely|just)\s+on\s+(?:its|their|his|her|(?:player\s+)?[AB]['’]s)?\s*own\b[^.;,]{0,30}/i;
      for (const own of [OWN.exec(sentence)].filter(Boolean) as RegExpExecArray[]) {
        const who = own[1].toUpperCase() as 'A' | 'B';
        const oppMoves = who === 'A'
          ? (cellAOf(g, 1, 1) !== cellAOf(g, 1, 2) || cellAOf(g, 2, 1) !== cellAOf(g, 2, 2))
          : (cellBOf(g, 1, 1) !== cellBOf(g, 2, 1) || cellBOf(g, 1, 2) !== cellBOf(g, 2, 2));
        claimCount++;
        if (oppMoves) {
          issues.push(`prose says ${who}'s payoff depends only on ${who}'s own action, but the opponent's choice moves it: ${who === 'A' ? `row 1 pays ${cellAOf(g, 1, 1)} vs ${cellAOf(g, 1, 2)}` : `column 1 pays ${cellBOf(g, 1, 1)} vs ${cellBOf(g, 2, 1)}`}`);
        }
        sentence = sentence.replace(own[0], ' ');       // judged; excise so it cannot colour the rest
      }
      const neg = DEP_NEG.test(sentence);
      const pos = !neg && DEP_POS.test(sentence);
      if (!neg && !pos) continue;
      const subjects = new Set<'A' | 'B'>();
      for (const m of sentence.matchAll(SUBJ)) {
        const who = (m[1] ?? m[2] ?? '').toUpperCase();
        if (who === 'A' || who === 'B') subjects.add(who);
      }
      if (BOTH.test(sentence)) { subjects.add('A'); subjects.add('B'); }
      if (!subjects.size) continue;                       // a claim about a CHOICE, not a payoff — not ours
      const drivers = new Set<'A' | 'B'>();
      for (const m of sentence.matchAll(DRIVER)) {
        const who = (m[1] ?? m[2] ?? m[3] ?? '').toUpperCase();
        if (who === 'A' || who === 'B') drivers.add(who);
      }
      if (drivers.size !== 1) continue;                   // ambiguous driver: leave it alone
      const driver = [...drivers][0];
      // An optional stated context ("when A tags aggressively, …") pins the
      // driver's opposite axis to one row or column.
      const hits = complHits(sentence, findLabels(sentence, sets));   // S24: a complemented label names the other option
      const ctx = hits.find((h) => h.player !== driver);
      for (const subject of subjects) {
        // Does the DRIVER's choice move the SUBJECT's payoff?
        const varies = (fix?: 1 | 2): boolean => {
          if (driver === 'B') {
            const rows: (1 | 2)[] = fix ? [fix] : [1, 2];
            return rows.some((r) => (subject === 'A' ? payA(r, 1) !== payA(r, 2) : payB(r, 1) !== payB(r, 2)));
          }
          const cols: (1 | 2)[] = fix ? [fix] : [1, 2];
          return cols.some((c) => (subject === 'A' ? payA(1, c) !== payA(2, c) : payB(1, c) !== payB(2, c)));
        };
        const fixed = ctx && ctx.player !== driver ? ctx.option : undefined;
        const truth = varies(fixed);
        claimCount++;
        if (pos && !truth) {
          issues.push(`prose says ${driver}'s choice affects ${subject}'s payoff${fixed ? ` when the other option is fixed` : ''}, but ${subject}'s payoff is the same either way there`);
        } else if (neg && truth) {
          issues.push(`prose says ${subject}'s payoff does not depend on ${driver}, but it does: ${driver === 'B'
            ? `A's row 1 pays ${subject === 'A' ? `${payA(1, 1)} vs ${payA(1, 2)}` : `${payB(1, 1)} vs ${payB(1, 2)}`} across B's options`
            : `column 1 pays ${subject === 'A' ? `${payA(1, 1)} vs ${payA(2, 1)}` : `${payB(1, 1)} vs ${payB(2, 1)}`} across A's options`}`);
        }
      }
    }
  }

  // R11 (real records): with the same two labels on both sides "against Beta, each firm prefers Alpha" is two claims, A's and B's: judged once each.
  const same = ([[labels?.row1, labels?.col1], [labels?.row2, labels?.col2]] as const).every(([r, c]) => r?.trim() && r.trim().toLowerCase() === c?.trim().toLowerCase());
  if (same && labels!.row1!.trim().toLowerCase() !== labels!.row2!.trim().toLowerCase()) {
    const lab = String.raw`(?:the\s+)?(?:${labelPattern(labels!.row1!)}|${labelPattern(labels!.row2!)})\b`, no = (t: string) => (new RegExp(`^(?:the\\s+)?(?:${labelPattern(labels!.row1!)})$`, 'i').test(t) ? 1 : 2);
    const each = String.raw`(?:each|both)(?:\s+(?!${lab})[a-z]+)?\s+(?:prefers?|favou?rs?|do(?:es)?\s+better\s+with)\s+(${lab})`, other = String.raw`(?:against|(?:when|if)\s+(?:its|the)\s+(?:rival|opponent|other)(?:\s+[a-z]+)?\s+(?:chooses|picks|plays|uses|takes))\s+(${lab})`;
    for (const m of text.matchAll(new RegExp(String.raw`\b${other},\s+${each}(?!\s+(?:against|when|if)\b)|\b${each}\s+${other}`, 'gi'))) {
      const own = no(m[2] ?? m[3]), opp = no(m[1] ?? m[4]); claimCount++;
      for (const p of ['A', 'B'] as const) if (payoff(p, own, opp) <= payoff(p, (3 - own) as 1 | 2, opp)) issues.push(`prose has the direction backwards: ${describe(p, own, opp)}`);
    }
    // K5 (2 real records): "Each firm …: launching early is better than launching late whether its rival launches early or late", "both …, because a
    // Full Audit is better for each regardless of the other manager's process": better for both players in both columns.
    const all = String.raw`(?:whether|regardless\s+of|no\s+matter|irrespective\s+of|whatever|whichever)\s+(?:(?:what|which|how)\s+(?:\w+\s+)?)?(?:its|the|their)\s+(?:rival|opponent|other|partner)\b`;
    for (const sentence of text.split(/(?<=[.!?])\s+/)) if (/\b(?:each|both)\b/i.test(sentence))
      for (const m of sentence.matchAll(new RegExp(String.raw`(?<!\b(?:for|against|if|when|than|neither|not)\s+(?:(?:player\s+)?[AB],?\s+)?)(${lab})\s+is\s+(?:(?:always|strictly|clearly|also)\s+)*better(?:\s+than\s+${lab})?(\s+for\s+(?:each|both|either)(?:\s+(?!whether|regardless|no|irrespective|what)[a-z]+)?)?\s+${all}`, 'gi'))) {
        // Whose claim: "better for each …", or the sentence opens with each/both and names no single owner before the claim.
        const lead = sentence.slice(0, m.index); if (!m[2] && !(/^\W*(?:for\s+)?(?:each|both)\b(?!.*\bfor\s+(?!each|both|either))/i.test(lead) && !/\b[AB]\b/.test(lead) && /(?:[:,]|\b(?:because|so|and|but|while|since|as))\s+(?:(?:an?|the)\s+)?$/i.test(lead))) continue;
        const own = no(m[1]); claimCount++;
        for (const p of ['A', 'B'] as const) for (const q of [1, 2] as const) if (payoff(p, own, q) <= payoff(p, (3 - own) as 1 | 2, q)) issues.push(`prose has the direction backwards: ${describe(p, own, q)}`);
      }
  }
  // J1 (20 real records): a best reply whose owner the sentence names, read claim by claim against its own frame: "against A's Riverside, B does
  // better at Riverside", "… but with South when B takes South", "each team prefers Routine against the other team's Full exercise". Shared
  // option words, and a short form ("South" for "South Route"), resolve once the owner is known; a person's name is false only if false for both.
  {
    const own = { A: [labels?.row1, labels?.row2, 'Row'], B: [labels?.col1, labels?.col2, 'Col'] } as const;
    const pat = (p: 'A' | 'B', o: 1 | 2) => [briefPattern(own[p][o - 1], own[p][2 - o]), `${own[p][2]} ${o}\\b`].filter(Boolean).join('|');
    const no = (p: 'A' | 'B', s: string): 1 | 2 => (new RegExp(`^(?:${pat(p, 1)})$`, 'i').test(s.trim()) ? 1 : 2);
    const ACT = String.raw`(?:chooses?|picks?|plays?|uses?|runs?|takes?|selects?|opts?\s+for|goes\s+(?:to|with|for)|parks?\s+(?:at|in)|opens?\s+(?:at|in)|launches|locates?\s+(?:at|in))\s+`;
    // N7 (1 real record): "when A moves to Station". shortcut: the verbs real reports use here, extend when a new one shows up (an open list would read "avoids").
    const AT = String.raw`(?:(?:moves|commits|switches)\s+to|settles\s+(?:on|at|in)|(?:is|stays|stages|stations)\s+(?:at|on|in|with)|focuses\s+on|schedules|submits|sends|offers|releases|searches|covers|staffs|emphasizes|posts|targets|promotes|reserves|builds|holds|keeps)`;
    const NOT = String.raw`(?!\s*,?\s*(?:against|versus|facing|when|whenever|if|once|unless|whether|regardless|no\s+matter|only|except|to|over|than|rather|instead|at|under|with|more|less|or)\b)`;
    const bad = /\b(?:not|never|neither|nor|if|unless|whether|suppose|would|false|probabilit\w*|mix\w*|percent|chance|likely|often|enough|same)\b|n['’]t\b|%/i;
    const OPENS = /(?:^|[.!?,;:—(]|\b(?:and|while|whereas|so|yet|because|since|that|though|although|thus|hence|then|(?<!\b(?:any\w*|all|cases|always)\s+)but))\s*$/i;   // not "anything but when …", "except against …"
    const judge = (who: string, opp: string, ps: readonly ('A' | 'B')[], all: boolean) => {
      const p = ps[0], q = p === 'A' ? 'B' : 'A', LP = `(?:${pat(p, 1)}|${pat(p, 2)})`, LO = `(?:${pat(q, 1)}|${pat(q, 2)})`;
      const FR = String.raw`(?:(?:against|versus|facing)\s+(?:${opp}['’]s\s+)?|(?:when|whenever|if|once|after)\s+${opp}\s+(?:${ACT}|is\s+(?:pinned|committed|locked)\s+(?:in)?to\s+|${AT}\s+)?)(${LO})`;   // J14 (1 real record): is pinned to
      const CL = String.raw`(?:${who}(?:\s+(?:likewise|also|similarly|always|still|instead|then|strictly|itself))*\s+(?:prefers?|favou?rs?|(?:do(?:es)?|is|are|fares?)\s+better)\s+(?:(?:off|by|with|at|in|on|to|choosing|using|playing|picking|taking|running|going|parking|opening|running)\s+)*|it\s+is\s+better\s+for\s+${who}\s+to\s+${ACT})(${LP})(?:\s+(?:to|over|than|rather\s+than|instead\s+of)\s+(?:with\s+)?${LP})?`;
      const fits: Record<string, ('A' | 'B')[]> = {};   // J18 (1 real record): one name is one player, for whom all its claims must hold
      const say = (at: number, end: number, o: string, f: string, name = '') => {
        const pre = text.slice(clauseStart(text, at, '.;:?!'), at), seg = pre.split(/,|\b(?:but|while|whereas|and|so)\b/i).pop()! + text.slice(at, end).replace(/^(?:if|when)\b/i, '');
        if (bad.test(seg) || /^\s+(?:than\b|(?:with|at|more|less|about|roughly|exactly|half)\s+(?:an?\s+|than\s+)?(?:probabilit|\d|least|half|often|chance)|\d|(?:more|less)\s+(?:than|often)|most|often|would\b|will\b|(?:pay|give|earn|get|yield|cost|bring|mean|leave|make)s?\b|is\b)/i.test(text.slice(end)) || /\b(?:if|when|once|unless|whether|than)\s+$/i.test(pre)) return;
        const x = no(p, o), y = no(q, f), wrong = ps.filter((r) => payoff(r, x, y) < payoff(r, (3 - x) as 1 | 2, y));   // a tie is left to the label-aware judge
        claimCount++;
        const had = fits[name] ?? ps; fits[name] = had.filter((r) => !wrong.includes(r));
        if (all && had.length && !fits[name].length && wrong.length < ps.length) issues.push(`prose gives ${name} preferences that no one player has: "${text.slice(at, end).trim()}"`);
        if (all ? wrong.length === ps.length : wrong.length) for (const r of wrong) { const s = `prose has the direction backwards: ${describe(r, x, y)}`; if (!issues.includes(s)) issues.push(s); }
      };
      const capital = (m: string | undefined) => !all || (!!m && /^[A-Z]/.test(m) && !/^(?:[AB]|The|It|Each|Both|Neither|Either|Everyone|Nobody|Row|Col)\b/.test(m) && !new RegExp(`^(?:${LP}|${LO})`, 'i').test(m));
      const more = (end: number, name?: string) => {   // "… and Y against Q", "but with South when B takes South": the same player's next claim
        for (let m; (m = new RegExp(String.raw`^,?\s+(?:but|and|while|yet)\s+(?:(?:with|at|in|by|on)\s+)?(${LP})\s+${FR}`, 'i').exec(text.slice(end))); end += m[0].length) { say(end + m[0].search(/\S/), end + m[0].length, m[1], m[2], name); }
      };
      const subj = (m: string) => new RegExp(String.raw`better\s+for\s+(\S+)|(?!it\s)(?<!\S)(\S+)\s+(?:(?:likewise|also|similarly|always|still|instead|then|strictly|itself)\s+)*(?:prefers?|favou?rs?|(?:do(?:es)?|is|are|fares?)\s+better)\b`, 'i').exec(m)?.slice(1).find(Boolean);
      for (const m of text.matchAll(new RegExp(String.raw`(?<![\w'’-])${FR},?\s+${CL}${NOT}`, 'gi'))) if (capital(subj(m[0])) && OPENS.test(text.slice(0, m.index))) say(m.index, m.index + m[0].length, m[2] ?? m[3], m[1], subj(m[0]));
      for (const m of text.matchAll(new RegExp(String.raw`(?<![\w'’-])${CL}(?:,?\s+even)?\s+${FR}`, 'gi'))) if (capital(subj(m[0]))) { say(m.index, m.index + m[0].length, m[1], m[2], subj(m[0])); more(m.index + m[0].length, subj(m[0])); }
      if (ps.length > 1) return;
      for (const m of text.matchAll(new RegExp(String.raw`(?<![\w'’-])(${LP})\s+is\s+better\s+against\s+(?:${opp}['’]s\s+(?=${LO})|(?=${own[q][2]}\s))(${LO})`, 'gi'))) say(m.index, m.index + m[0].length, m[1], m[2]);
      // "Waiving inspection is better for B whether …" holds in both columns; "choosing Delay leaves the partner indifferent" levels the other player there.
      for (const m of text.matchAll(new RegExp(String.raw`(?<![\w'’-])(${LP})(?:\s+[a-z]+)?\s+is\s+better\s+for\s+${who}\s+(?=(?:whether|regardless|no\s+matter|either\s+way)\b)`, 'gi'))) for (const y of [1, 2] as const) say(m.index, m.index + m[0].length, m[1], `${own[q][2]} ${y}`);
      for (const m of text.matchAll(new RegExp(String.raw`\b(?:choosing|playing|picking|using)\s+(${LO})\s+(?:leaves|makes|keeps)\s+(?:${who}|the\s+(?!same)[a-z]+)\s+indifferent\b`, 'gi'))) {
        const y = no(q, m[1]); if (new RegExp(`^(?:${LP})$`, 'i').test(m[1]) || bad.test(text.slice(clauseStart(text, m.index, '.;:?!'), m.index).split(/,|\b(?:but|while|and|so)\b/i).pop()! + text.slice(m.index, clauseEnd(text, m.index)))) continue;
        claimCount++; if (payoff(p, 1, y) !== payoff(p, 2, y)) issues.push(`prose says ${p} is indifferent against opponent option ${y}, but ${describe(p, 1, y)}`);
      }
    };
    for (const p of ['A', 'B'] as const) judge(`(?:player\\s+)?${p}`, `(?:player\\s+)?${p === 'A' ? 'B' : 'A'}`, [p], false);
    if (same && labels!.row1!.trim().toLowerCase() !== labels!.row2!.trim().toLowerCase()) {
      judge(String.raw`(?:each|both)(?:\s+[a-z]+)?`, String.raw`(?:its|the|their)\s+(?:rival|opponent|other)(?:\s+(?!plays|picks|uses|takes)[a-z]+)?`, ['A', 'B'], false);
      judge(String.raw`[a-z][\w-]+`, String.raw`[a-z][\w-]+`, ['A', 'B'], true);
    }
  }
  // J2 (4 real records): "Bold (-5 rather than -9)", "it pays 7 rather than -3 at North Hub and 5 rather than 5 at South Hub": the two figures are
  // one player's payoffs and one switch separates them, whoever the sentence means. "both get 3 rather than 1" moves two cells at once; a mix blends.
  {
    const near = (x: number, y: number) => (['A', 'B'] as const).some((p) => ([1, 2] as const).some((k) => ([[1, 2], [2, 1]] as const).some(([i, j]) => (payoff(p, i, k) === x && payoff(p, j, k) === y) || (payoff(p, k, i) === x && payoff(p, k, j) === y))));
    // P3 (3 real records): "B prefers X, receiving -7 rather than -5", "B has no reason to choose Y: X pays -2 rather than -6", "X gives the manager -1
    // rather than -7, so the manager is pinned to X": such a pair is one player's switch between its own two options, not the other player's move.
    const L4 = [labels?.row1, labels?.row2, labels?.col1, labels?.col2], AB = ['A', 'B'] as const, THE = String.raw`(?:the\s+|an?\s+)?`;
    const own = (x: number, y: number) => AB.some((p) => ([1, 2] as const).some((k) => ([1, 2] as const).some((i) => payoff(p, i, k) === x && payoff(p, (3 - i) as 1 | 2, k) === y)));
    const argued = (before: string, after: string) => {
      if (!L4.every((l) => l?.trim())) return false;
      if (AB.some((p, i) => new RegExp(String.raw`(?<![\w'’])${p}\s+(?:prefers?|favou?rs?|(?:does|is)\s+better\s+(?:off\s+)?with)\s+${THE}(?:${pats(L4.slice(2 * i, 2 * i + 2))})[^.;:,]*,\s+(?:which\s+)?$`, 'i').test(before))) return true;
      const to = new RegExp(String.raw`^,\s+so\s+[^.;,]*\bpinned\s+to\s+${THE}(${pats(L4)})`, 'i').exec(after)?.[1];
      return (!!to && before.toLowerCase().includes(to.toLowerCase())) || new RegExp(String.raw`\bno\s+reason\s+to\s+(?:choose|play|pick|use|take)\s+${THE}(?:${pats(L4)}):\s+${THE}(?:${pats(L4)})\s+$`, 'i').test(before);
    };
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if (/\b(?:probabilit\w*|mix\w*|expect\w*|average\w*|percent|odds|random\w*|split\w*|value|total|sum|combined|together|joint\w*|both|each|mutual\w*|they|them|times?|often|most|least|points?|if\s+not)\b|[%×=/]/i.test(sentence)) continue;
      for (const m of sentence.matchAll(/(?:\b(?:pays?|paying|earns?|earning|gets?|getting|receives?|receiving|yields?|yielding|gives?|giving|scores?|and)\s+(?:(?:[AB]|it|them|her|him|only|just|the\s+[a-z]+(?<!s))\s+)?|\()(-?\d+(?:\.\d+)?)\s+(?:rather\s+than|instead\s+of)\s+(-?\d+(?:\.\d+)?)(?!\d|\.\d|\s*(?:more|less|fewer|higher|lower|in|of|to|percent)\b)/gi)) {
        if (/\b(?:not|never|neither|nor)\b|n['’]t\b/i.test(sentence.slice(clauseStart(sentence, m.index, ',;:'), m.index))) continue;
        claimCount++;
        // J2R: "A earns 1 rather than 3 because …": a sentence that names no option may set the equilibrium against the outcome both would have to leave it for.
        if (/(?<![\w'’])[AB]\s+(?:only\s+)?$/.test(sentence.slice(0, m.index)) && !new RegExp(pats([labels?.row1, labels?.row2, labels?.col1, labels?.col2]), 'i').test(sentence) && computeAllNE(g).some((e) => e.type === 'pure' && [cellAOf, cellBOf].some((pay) => pay(g, 2 - e.x, 2 - e.y) === Number(m[1]) && pay(g, 1 + e.x, 1 + e.y) === Number(m[2])))) continue;
        if (argued(sentence.slice(0, m.index), sentence.slice(m.index + m[0].length)) && !own(Number(m[1]), Number(m[2]))) issues.push(`prose argues for an option with ${m[1]} rather than ${m[2]}, but no switch of its player's own goes from ${m[2]} to ${m[1]}`);
        else if (!near(Number(m[1]), Number(m[2])) && !/\bthe\s/i.test(m[0])) issues.push(`prose contrasts ${m[1]} with ${m[2]}, but no single switch takes either player from ${m[2]} to ${m[1]}`);
      }
    }
  }
  // J3 (14 real records): the pairs a sentence gives as pure equilibria where both players share their words: "both firms launch Early, and both launch
  // Late", "Full Deploy–Patch and Patch–Patch", "pair Launch with Wait". One pair cannot be "the two pure equilibria", and "both choose Alpha,
  // giving returns 9 and 8" is held to its cell. A dash pair is read in either order.
  const notPure = (r: 1 | 2, c: 1 | 2) => `prose presents (Row ${r}, Col ${c}) as an equilibrium, but it is not: A pays ${cellAOf(g, r, c)} vs ${cellAOf(g, (3 - r) as 1 | 2, c)} switching rows, B pays ${cellBOf(g, r, c)} vs ${cellBOf(g, r, (3 - c) as 1 | 2)} switching columns`;
  if (same && labels!.row1!.trim().toLowerCase() !== labels!.row2!.trim().toLowerCase()) {
    const L1 = briefPattern(labels!.row1, labels!.row2), LAB = String.raw`(?:${L1}|${briefPattern(labels!.row2, labels!.row1)}|\b(?:Row|Col)\s+[12]\b)`, no = (s: string): 1 | 2 => (new RegExp(`^(?:${L1}|(?:Row|Col)\\s+1)$`, 'i').test(s.trim()) ? 1 : 2);
    const BOTH = String.raw`\bboth(?:\s+(?!${LAB}|(?:prefer|would|could|want|gain|wish|do|are\s+better|better|mix|need|must|should|can|players?['’])\w*\b)[\w'’]+){0,5}?\s+(${LAB})(?!\s*(?:with\s+(?:an?\s+)?(?:probab|\d)|\d|more\b|less\b|often\b|or\b|at\s+\d|some))`;
    for (const sentence of text.split(/(?<=[.!?])\s+/)) for (const m of sentence.matchAll(/\b(?:(two|both)\s+)?(?:(?:the|sole|only|unique|single|other|remaining)\s+)*(?:(pure)(?:[\s-]strategy)?\s+)?(?:Nash\s+)?equilibri(?:um|a)\b/gi)) {
      const lead = sentence.slice(clauseStart(sentence, m.index, ';'), m.index);
      if (/\bmix(?:ed|ing)?\s*(?:-strategy\s*)?$/i.test(lead) || /\b(?:no|not|neither|never|if|unless|were|would|than)\b|n['’]t\b/i.test(lead)) continue;
      const from = m.index + m[0].length, rest = sentence.slice(from), cut = rest.search(/[;.](?!\d)|\b(?:while|whereas|but|mix\w*|probabilit\w*|third|not|never|neither|nor|rather|instead|unless|if|than|where)\b|n['’]t\b/i), zone = cut < 0 ? rest : rest.slice(0, cut);
      const hits = [...zone.matchAll(new RegExp(BOTH, 'gi'))].map((b) => no(b[1]));
      for (const o of hits) { claimCount++; if (!isPureNE(o, o)) issues.push(notPure(o, o)); }
      if (m[1]?.toLowerCase() === 'two' && m[2] && hits.length === 1 && isPureNE(hits[0], hits[0]) && !/\b(?:or|another|other|respectively)\b/i.test(zone) && !/^\s*[;,]?\s*(?:or|and)\b|\b(?:or|and)\s+(?:have\s+)?both\b/i.test(rest.slice(zone.length)) && (zone.match(new RegExp(LAB, 'gi')) ?? []).length === 1) issues.push(`prose gives two pure equilibria as the one pair (Row ${hits[0]}, Col ${hits[0]})`);
      for (const p of zone.matchAll(new RegExp(String.raw`(${LAB})\s*[–—/]\s*(${LAB})|\bpairs?\s+(${LAB})\s+with\s+(${LAB})`, 'gi'))) {
        const r = no(p[1] ?? p[3]), c = no(p[2] ?? p[4]); claimCount++;
        if (!isPureNE(r, c) && !isPureNE(c, r)) issues.push(notPure(r, c));
      }
    }
    for (const m of text.matchAll(new RegExp(String.raw`\bboth\s+(?:[a-z]+\s+){0,2}?(?:choose|choosing|play|playing|pick|picking|use|using|take|taking|launch|launching|select)\s+(${LAB}),?\s+(?:giving|yielding|paying|earning|for)\s+(?:them\s+)?(?:returns?|payoffs?)\s+(?:of\s+)?(-?\d+(?:\.\d+)?)(?:\s+to\s+(?:player\s+)?A)?\s+and\s+(-?\d+(?:\.\d+)?)(?!\d|\.\d)`, 'gi'))) {
      const o = no(m[1]), x = Number(m[2]), y = Number(m[3]), a = cellAOf(g, o, o), b = cellBOf(g, o, o); claimCount++;
      if (x !== a || y !== b) issues.push(`prose pays ${m[2]} and ${m[3]} where both choose option ${o}, but that cell pays ${a} and ${b}`);
    }
  }
  // "The sole equilibrium has Studio A release a Blockbuster and Studio B choose an Early release": any verb, each player named with an option of its own.
  for (const m of text.matchAll(/\bequilibrium\s+(?:\w+ly\s+|therefore\s+|thus\s+)?has\s+(?:[Tt]he\s+)?(?:\w+\s+)?A\s+((?:[\w-]+\s+){1,6}?)(?:and|while|with)\s+(?:the\s+)?(?:\w+\s+)?B\s+([^.;,:]+)/g)) {
    if (/\b(?:mix\w*|probabilit\w*|not|never|indifferent)\b|\d/i.test(m[0])) continue;
    const pick = (s: string, one?: string, two?: string) => { const h = [one, two].map((l) => !!l?.trim() && new RegExp(labelPattern(l), 'i').test(s)); return h[0] === h[1] ? null : h[0] ? 1 : 2; };
    const r = pick(m[1], labels?.row1, labels?.row2), c = pick(m[2], labels?.col1, labels?.col2);
    if (r && c) { claimCount++; if (!isPureNE(r, c) && !issues.includes(notPure(r, c))) issues.push(notPure(r, c)); }
  }
  /** One narrow wording and when it is false; a negated or supposed lead is no claim. */
  const say = (re: RegExp, bad: (m: RegExpMatchArray) => boolean, what: string) => { for (const m of text.matchAll(re)) {
    if (/\b(?:not|no|never|neither|nor|if|unless|whether|would|without)\b|n['’]t\b/i.test(text.slice(clauseStart(text, m.index!, '.;:,'), m.index))) continue;
    claimCount++; if (bad(m)) issues.push(`prose ${what}: "${m[0]}"`);
  } };
  const gap = (p: 'A' | 'B', q: 1 | 2) => payoff(p, 1, q) - payoff(p, 2, q);
  // J8 (1 real record): "leaving B's dominant option there" gives B one, whatever option is meant.
  say(/(?<![\w'’])([AB])['’]s\s+dominant\s+(?:option|choice|strategy|action|move|plan)\b(?!,?\s+if\b)/g, (m) => gap(m[1] as 'A' | 'B', 1) * gap(m[1] as 'A' | 'B', 2) < 0, 'names a dominant option its player does not have');
  // J17 (1 real record): "B is better at X when A chooses Y, so it is indifferent there": "it" may be either player, "there" one pure option.
  say(/\b(?:when|whenever|if|once|against)\s+(?:(?!\bmix|\bprobab|\brandom)[^.;:,\d%])+,?\s+(?:so|and|thus|hence)\s+(?:it|he|she|they)\s+(?:is|are)\s+(?:also\s+|then\s+)?indifferent\s+there\b/gi, () => (['A', 'B'] as const).every((p) => gap(p, 1) !== 0 && gap(p, 2) !== 0), 'has a player indifferent against an option where neither is');
  // N1 (2 real records): "A's surface has an indifference shelf when B uses a Full audit": with no odds the shelf is put at that option itself.
  for (const [p, q, N, K] of [['A', 'B', 'Col', [labels?.col1, labels?.col2]], ['B', 'A', 'Row', [labels?.row1, labels?.row2]]] as const) for (const k of [1, 2] as const)
    say(new RegExp(String.raw`\b${p}['’]s\s+(?:[\w-]+\s+)?(?:payoff\s+)?surface\s+(?:(?:has|shows|develops|forms|contains)\s+(?:an?|its)\s+(?:flat|level|indifference)\s+shelf|(?:is|becomes|goes)\s+(?:level|flat))\s+(?:when|whenever|if|once)\s+(?:player\s+)?${q}\s+(?:[a-z]+\s+)?(?:(?:the|an?|its)\s+)?(?:${K[k - 1]?.trim() ? `${labelPattern(K[k - 1]!)}|` : ''}${N}\s+${k}\b)(?=\s*(?:[.;]|$|,\s*(?:but|and|so|yet|while|though|although|there|the)\b))`, 'gi'), () => gap(p, k) !== 0, `levels ${p}'s surface at an option of ${q}'s where ${p} is not indifferent`);
  // N2 (1 real record): "the payoff surfaces … always tilt toward Discount", an option both have: no player ever does better with the other one.
  if (same) for (const o of [1, 2] as const) say(new RegExp(String.raw`\b(?:both|the(?:\s+two)?|their)\s+(?:players['’]\s+)?(?:(?:warped|expected|expected-payoff|payoff)\s+)*surfaces\s+(?:(?!\bnot\b|n['’]t\b)[^.;:])*?\b(?:always|consistently|both\s+always)\s+tilt\s+toward\s+(?:the\s+)?(?:${o === 1 ? briefPattern(labels!.row1, labels!.row2) : briefPattern(labels!.row2, labels!.row1)})`, 'gi'), () => (['A', 'B'] as const).some((p) => ([1, 2] as const).some((q) => (o === 1 ? gap(p, q) : -gap(p, q)) < 0)), 'has both surfaces always tilt toward an option that one player sometimes does worse with');
  // N3 (1 real record): "the two pure equilibria have vendors meet at the same entrance" where each pure equilibrium splits them, and the reverse.
  const nouns = same ? `${labels!.row1} ${labels!.row2}`.match(/[A-Za-z]{4,}/g) ?? [] : [];   // letters only, safe in a pattern
  if (same) say(new RegExp(String.raw`\bpure\s+equilibria\s+(?:have|put|place|send|leave|keep)\s+[^.;:,]*?\b(?:at|in|on|to|into)\s+(?:the\s+)?(same|opposite|different)\s+(?:${['option', 'choice', 'action', 'place', 'location', 'site', ...nouns].join('|')})s?\b`, 'gi'), (m) => ([1, 2] as const).some((r) => ([1, 2] as const).some((c) => isPureNE(r, c) && (r === c) !== (m[1].toLowerCase() === 'same'))), 'has the pure equilibria match or split the players the wrong way');
  // N5 (1 real record): "the equilibria lie on the boundary rather than at an interior …" where one is interior (here, everywhere).
  say(/(?<!\bof\s+)\bthe\s+equilibria\s+(?:(?:therefore|thus|all|both|instead|must)\s+)*(?:lie|sit|are|run|fall)\s+(?:only\s+)?(?:on|at|along)\s+(?:the\s+|an?\s+)?(?:board['’]s\s+)?(?:boundary|edges?|corners?)\b(?![^.;]*\b(?:plus|except|besides|apart|one|third|mixed)\b)/gi, () => describeGeometry(g).hasInteriorFlatSpot, 'puts every equilibrium on the boundary, but one is interior');
  // N6 (3 real records): "worth 0.727 to each player", "with both players receiving -0.727" in a zero-sum game, where one's gain is the other's loss.
  const sums = ([[1, 1], [1, 2], [2, 1], [2, 2]] as const).map(([r, c]) => cellAOf(g, r, c) + cellBOf(g, r, c));
  if (sums.every((s) => Math.abs(s - sums[0]) < 1e-9)) say(/(?<![\d.-])(-?\d+(?:\.\d+)?)\s+(?:to|for)\s+(?:each|both)(?:\s+(?:players?|sides?|firms?|company|companies|party|parties|teams?|(?!corner)\w+[eo]rs?)\b|(?=\s*[.,;)]))|\b(?:both|each)\s+(?:players?|sides?|firms?|company|companies|party|parties|teams?|(?!corner)\w+[eo]rs?)\s+(?:receiv|gett|earn|receive|get|earn)(?:ing|s)?\s+(-?\d+(?:\.\d+)?)(?!\.?\d|\s*(?:%|,|and\b|or\b))/gi, (m) => Math.abs(2 * Number(m[1] ?? m[2]) - sums[0]) > 0.0021, 'pays both players the same in a constant-sum game that does not split evenly');
  // J9 (1 real record): "Once B uses X, either route is acceptable" says the other player's two options tie there.
  for (const [p, q, K] of [['A', 'B', [labels?.col1, labels?.col2]], ['B', 'A', [labels?.row1, labels?.row2]]] as const) for (const k of [1, 2] as const) if (K[k - 1]?.trim())
    say(new RegExp(String.raw`\b(?:once|when|if)\s+(?:player\s+)?${q}\s+\w+\s+(?:${labelPattern(K[k - 1])}),\s+either\s+[\w-]+\s+is\s+(?:equally\s+|just\s+as\s+)?(?:acceptable|fine|good)\b`, 'gi'), () => gap(p, k) !== 0, `calls ${p}'s two options equally good where one is better`);
  // J10 (3 real records): at a pure equilibrium nobody wants to move; at a strict one nobody is indifferent or can switch without losing.
  {
    const cost = (p: 'A' | 'B', r: 1 | 2, c: 1 | 2) => (p === 'A' ? cellAOf(g, r, c) - cellAOf(g, (3 - r) as 1 | 2, c) : cellBOf(g, r, c) - cellBOf(g, r, (3 - c) as 1 | 2));
    const pure = ([[1, 1], [1, 2], [2, 1], [2, 2]] as const).filter(([r, c]) => isPureNE(r, c));
    say(/\bin\s+(?:the|both|either|each)\s+pure\s+equilibri(?:a|um),?\s+(?:(?!no\b|not\b|never\b|neither\b|nor\b|nothing\b|without\b)[\w'’-]+\s+){1,8}?makes?\s+the\s+other\s+(?:\w+\s+)?want\s+to\s+(?:move|switch|leave|deviate)\b/gi, () => pure.length > 0, 'has a player want to leave a pure equilibrium');
    say(/\bat\s+(?:either|each|both)\s+(?:of\s+(?:these|those|the)\s+)?(?:pure|fixed|coordinated)\s+\w+,(?:(?!\bmix)[^.;:])*?\b(?:since|because|as)\s+the\s+(?:other|opponent|rival)(?:\s+(?!is\b)\w+)?\s+is\s+indifferent\b/gi, () => pure.some(([r, c]) => cost('A', r, c) > 0 && cost('B', r, c) > 0), 'has a player indifferent at a strict pure equilibrium');
    // N4 (2 real records): "each firm has no reason to keep its protocol fixed once the other does" where leaving costs both players everywhere, and
    // "at Wait, each receives the same payoff from either choice" where that option of the other's leaves no tie.
    say(/\b(?:each|either)\s+(?:[\w-]+\s+)?has\s+no\s+reason\s+to\s+(?:keep|hold|stay|stick)\b[^.;:,]*?\b(?:once|when|if|while|after)\s+the\s+other\s+(?:\w+\s+)?(?:does|has|stays|keeps)\b/gi, () => pure.length > 0 && pure.every(([r, c]) => cost('A', r, c) > 0 && cost('B', r, c) > 0), 'gives no reason to stay at a pure equilibrium that both lose by leaving');
    const X = same ? [briefPattern(labels!.row1, labels!.row2), briefPattern(labels!.row2, labels!.row1)] : ['', ''], LAB = `(${X[0]}|${X[1]})`;
    if (X[0] && X[1]) say(new RegExp(String.raw`\b(?:at|against)\s+${LAB},\s+(?:each|both)\s+(?:[\w-]+\s+)?(?:(?:is|are)\s+indifferent\b|(?:receives?|gets?|earns?)\s+the\s+same\s+(?:payoff|score|amount)\s+(?:from|with)\s+either\s+\w+)`, 'gi'), (m) => {
      const o = new RegExp(`^(?:${X[0]})$`, 'i').test(m[1]) ? 1 : 2; return gap('A', o) !== 0 || gap('B', o) !== 0;
    }, 'has both players indifferent against an option where one is not');
    if (X[0] && X[1]) say(new RegExp(String.raw`\bif\s+both\s+\w+\s+${LAB}(?:\s+or\s+both\s+\w+\s+${LAB})?,\s+either\s+[^\s,;]+\s+can\s+(?:switch|change|move)\s+(?:\w+\s+)?without\s+(?:losing|loss|cost)\b`, 'gi'), (m) => [m[1], m[2]].some((l) => {
      const o = !l ? null : new RegExp(`^(?:${X[0]})$`, 'i').test(l) ? 1 : 2; return !!o && (cost('A', o, o) > 0 || cost('B', o, o) > 0);
    }), 'lets a player leave for free where leaving costs');
  }
  // J11 (1 real record): "a company's route is better when its rival uses the other route". False only when some player has it wrong on both
  // senses: that option is not the better reply there, and it does not pay more there either.
  if (same) say(/\b(?:an?|each|either|every)\s+[^\s,;.'’]+['’]s\s+[\w-]+\s+is\s+better\s+when\s+(?:its|the|his|her|their)\s+(?:rival|opponent|other\s+[^\s,;.]+)\s+\w+\s+the\s+(other|same)\b/gi, (m) => {
    const s = m[1].toLowerCase() === 'same' ? 1 : -1;
    return (['A', 'B'] as const).some((p) => (gap(p, 1) * s < 0 || gap(p, 2) * s > 0) && ([1, 2] as const).some((o) => (payoff(p, o, o) - payoff(p, o, (3 - o) as 1 | 2)) * s < 0));
  }, 'has the rival\'s option backwards');
  // J12 (4 real records): "two pure equilibria: both choose Budget, and both choose Premium" where both plans are A's. A word the other player's
  // options share ("both choose Premium" of a Premium plan and a Premium route) may mean one option each.
  for (const [p, l, other] of [['A', labels?.row1, 'col'], ['A', labels?.row2, 'col'], ['B', labels?.col1, 'row'], ['B', labels?.col2, 'row']] as const) {
    const theirs = other === 'col' ? [labels?.col1, labels?.col2] : [labels?.row1, labels?.row2];
    if (!l?.trim() || !theirs.every((o) => o?.trim()) || l.toLowerCase().match(/[a-z]{3,}/g)?.some((w) => theirs.some((o) => o!.toLowerCase().includes(w)))) continue;
    say(new RegExp(String.raw`(?<=\bequilibri(?:um|a)\b[^.;]*?(?:[:,]|\b(?:and|or|in\s+which|where|with|have|has))\s*)\bboth\s+(?:[^\s,;.]+\s+)?(?:choose|use|play|pick|take)\s+(?:${labelPattern(l)})(?=\s*(?:[.,;:]|$|(?:and|or)\s+both\b))`, 'gi'), () => true, `has both players choose an option only ${p} has`);
  }
  // J13 (2 real records): "making Premium Plan the only equilibrium" needs a pure equilibrium that uses it; "the two pure equilibria are the shops
  // choosing High Price together and …" needs both players on it.
  for (const [p, o, l] of [['A', 1, labels?.row1], ['A', 2, labels?.row2], ['B', 1, labels?.col1], ['B', 2, labels?.col2]] as const) if (l?.trim() && !(same && p === 'B')) {
    const uses = (r: 1 | 2, c: 1 | 2) => isPureNE(r, c) && (p === 'A' ? r === o || (same && c === o) : c === o);
    say(new RegExp(String.raw`\b(?:making|leaving)\s+(?:${labelPattern(l)})\s+(?:as\s+)?(?:the|its)\s+(?:only|sole|single|unique)\s+(?:pure\s+)?equilibrium\b`, 'gi'), () => !([1, 2] as const).some((r) => ([1, 2] as const).some((c) => uses(r, c))), 'gives as the equilibrium an option no pure equilibrium uses');
    if (same) say(new RegExp(String.raw`(?<=\bequilibri(?:um|a)\b[^.;]*?)\b(?:choosing|using|playing|picking)\s+(?:${labelPattern(l)})\s+together\b`, 'gi'), () => !isPureNE(o, o), 'puts both players on one option, which is no equilibrium');
  }
  // J15 (2 real records): "the two pure equilibria pair Bea's Café with Bea's Café"; "the surfaces … always tilt toward the Standard Plan and
  // Experimental Plan", both A's. An outcome, and the pair of surfaces, take one option from each player.
  say(/\bequilibri(?:um|a)\s+(?:\w+\s+)?pairs?\s+([\w-]+)['’]s\s+[^.;,]*?\bwith\s+\1['’]s\b/gi, () => true, 'pairs a player with itself');
  if (!same) for (const [p, x, y] of [['A', labels?.row1, labels?.row2], ['B', labels?.col1, labels?.col2]] as const) if (x?.trim() && y?.trim()) for (const [u, v] of [[x, y], [y, x]])
    say(new RegExp(String.raw`\b(?:both|they)\s+(?:\w+\s+)?tilt\s+toward\s+(?:${labelPattern(u)})\s+and\s+(?:${labelPattern(v)})`, 'gi'), () => true, `tilts the two surfaces toward ${p}'s two options`);
  // J16 (1 real record): "whether B keeps its legacy system at -4 or upgrades at -9": whoever's payoff each figure is, it is paid under that option.
  for (const [p, l1, l2] of [['A', labels?.row1, labels?.row2], ['B', labels?.col1, labels?.col2]] as const) if (l1?.trim() && l2?.trim())
    say(new RegExp(String.raw`\bwhether\s+(?:player\s+)?${p}\s+([^.;,\d]*?)\s+at\s+(-?\d+(?:\.\d+)?)\s+or\s+([^.;,\d]*?)\s+at\s+(-?\d+(?:\.\d+)?)(?![\d%]|\.\d)`, 'gi'), (m) => {
      const one = new RegExp(labelPattern(l1), 'i').test(m[1]) || !new RegExp(labelPattern(l2), 'i').test(m[1]), paid = (o: 1 | 2, v: string) => ([1, 2] as const).some((q) => (p === 'A' ? [cellAOf(g, o, q), cellBOf(g, o, q)] : [cellAOf(g, q, o), cellBOf(g, q, o)]).includes(Number(v)));
      return !paid(one ? 1 : 2, m[2]) || !paid(one ? 2 : 1, m[4]);
    }, `gives a figure that option of ${p}'s never pays`);
  // P2 (3 real records): "whether B chooses Morning (4) or Evening (6)", "… (9 rather than 7) or … (9 rather than 8)", "… Premium for 0 or Budget for 9":
  // the first figures are ONE player's payoffs under those two options, given one option of the other player's: the one the sentence is about, if it
  // names one. A "rather than" figure is what that player's other option pays. The option's own advantage there is right too. ("at N" stays with J16, which lets the two figures be different players'.)
  const FIGS = String.raw`(?:for\s+|\()(-?\d+(?:\.\d+)?)(?![\d%]|\.\d)(?:\s+(?:rather\s+than|instead\s+of|vs\.?|over)\s+(-?\d+(?:\.\d+)?)(?![\d%]|\.\d))?\)?`;
  for (const [p, l1, l2, m1, m2] of [['A', labels?.row1, labels?.row2, labels?.col1, labels?.col2], ['B', labels?.col1, labels?.col2, labels?.row1, labels?.row2]] as const) if (l1?.trim() && l2?.trim())
    say(new RegExp(String.raw`\bwhether\s+(?:player\s+)?${p}\s+([^.;,\d(]*?)\s+${FIGS}\s+or\s+([^.;,\d(]*?)\s+${FIGS}`, 'gi'), (m) => {
      const o = (new RegExp(labelPattern(l1), 'i').test(m[1]) || !new RegExp(labelPattern(l2), 'i').test(m[1]) ? 1 : 2) as 1 | 2, r = p === 'A' ? 'B' : 'A';
      const lead = text.slice(clauseStart(text, m.index!, '.;:,'), m.index), at = [m1, m2].map((l) => (l?.trim() ? lead.search(new RegExp(labelPattern(l), 'i')) : -1)), i = Math.min(...at.filter((x) => x >= 0));
      const named = at[0] === at[1] || /\b(?:worse|loses?|avoids?|beaten)\b/i.test(lead) ? 0 : at[0] === i ? 1 : 2, loser = /\b(?:beats?|beating|over|than|outperform\w*)\s+(?:the\s+|an?\s+)?$/i.test(lead.slice(0, i));
      const about = ([1, 2] as const).filter((q) => !named || (q === named) !== loser);
      const hit = (w: 'A' | 'B', q: 1 | 2, c: 1 | 2, v: string, u?: string) => (!u && w === r && payoff(r, q, c) - payoff(r, (3 - q) as 1 | 2, c) === Number(v)) || (w === r ? payoff(r, q, c) : payoff(p, c, q)) === Number(v) && (!u || (w === r ? payoff(r, (3 - q) as 1 | 2, c) : payoff(p, (3 - c) as 1 | 2, q)) === Number(u));
      return !about.some((q) => (['A', 'B'] as const).some((w) => hit(w, q, o, m[2], m[3]) && hit(w, q, (3 - o) as 1 | 2, m[5], m[6])));
    }, 'gives figures that no player gets under those two options');
  // Three CLAIM-TYPE checks, decided from the matrix without needing to parse
  // which option the sentence means. Round L6 produced one of each, all in
  // games whose two players share their option words ("Bold launch" for both,
  // "Hunt Stag" for both) — precisely where label attribution gives up, so a
  // check that needs no label is the only one that can see them.
  {
    // (1) DOMINANCE named outright: "Pay Toll is A's dominant strategy" (L6
    //     draw 47, where Ford River dominates instead). Verified directly.
    const judgeDom = (owner: 'A' | 'B', opt: 1 | 2, weak: boolean) => {
      const other = (3 - opt) as 1 | 2, d = ([1, 2] as const).map((q) => payoff(owner, opt, q) - payoff(owner, other, q));
      const dominates = weak ? d.every((x) => x >= 0) && d.some((x) => x > 0) : d.every((x) => x > 0);
      claimCount++;
      if (!dominates) {
        issues.push(`prose calls ${owner}'s option ${opt} dominant, but it is not: ${owner === 'A'
          ? `${cellAOf(g, opt, 1)} vs ${cellAOf(g, other, 1)} and ${cellAOf(g, opt, 2)} vs ${cellAOf(g, other, 2)}`
          : `${cellBOf(g, 1, opt)} vs ${cellBOf(g, 1, other)} and ${cellBOf(g, 2, opt)} vs ${cellBOf(g, 2, other)}`}`);
      }
    };
    const DOM = /(?:\b(?:is|remains|stays|becomes)|(?<=\bmak(?:es|ing)\s[^,.;:]{1,40}))\s+(?:(?:(?:player\s+|[A-Z]\w+\s+)?([AB])['’]s|(?:the\s+)?[\w’'-]+['’]s|its|their)\s+)?(?:the\s+|a\s+)?(?:strictly\s+|weakly\s+)?(?:dominant(?:\s+strategy|\s+option|\s+choice|\s+move)?|dominated)\b|\b(?:(?:strictly|weakly)\s+)?dominates\b/i;
    for (const sentence of text.split(/(?<=[.!?])\s+|;\s*/)) {
      const m = DOM.exec(sentence);
      if (!m) continue;
      if (/\b(?:no|not|never|neither|isn['’]t|nothing)\b/i.test(sentence.slice(0, m.index))) continue;
      const hits = findLabels(sentence, sets).filter((h) => h.index < (m.index ?? 0));
      if (!hits.length) continue;
      // "X does better whether B picks Early Shift or Late Shift, so it is A's
      // dominant strategy": the nearest label to the phrase is the OPPONENT's,
      // so the owner named in the phrase decides whose option is meant. With no
      // owner named ("Express Route dominates"), only an adjacent label counts.
      const named = (m[1] ?? '').toUpperCase();
      const owned = named === 'A' || named === 'B' ? hits.filter((h) => h.player === named) : hits;
      if (!owned.length) continue;
      // In a comparative ("Phased launch is better than Rapid launch … so it is
      // A's dominant strategy") the dominant option is the SUBJECT, the first
      // one named; taking the nearest label instead picks the option that was
      // just said to lose, which flagged 6 correct training golds.
      const comparative = /\b(?:better|beats?|outperforms?|stronger|higher|dominates?)\b[^.;]{0,60}?\bthan\b|\bprefers?\b[^.;]{0,60}?\b(?:to|over|rather\s+than|instead\s+of)\b/i.test(sentence);
      // R6 (3 real records): "Once B skips inspection, A does better with X than Y, so X is the supplier's dominant strategy": the option right
      // before the verb is the one meant, not the frame's; with only a role noun, "so it is …" is the comparison's own player's.
      const adj = owned.find((h) => /^\s*$/.test(sentence.slice(h.index + h.length, m.index))), lost = owned.find((h) => /\b(?:than|over|to)\s+(?:the\s+)?$/i.test(sentence.slice(0, h.index)));
      const claimed = adj ?? (comparative ? owned.find((h) => named || !lost || h.player === lost.player)! : owned[owned.length - 1]);
      if (!named && !comparative && (m.index ?? 0) - (claimed.index + claimed.length) > 6) continue;
      const owner = claimed.player;
      if (named && named !== owner) continue;                      // attribution disagrees — leave it
      judgeDom(owner, (/\bdominated\b/i.test(m[0]) ? 3 - claimed.option : claimed.option) as 1 | 2, /\bweakly\b/i.test(m[0]));
    }
    // R10 (13 real records): "both players are pinned to their dominant options" gives each player one. N8 (2 more): or "both studios".
    for (const m of text.matchAll(/\b(?:both\s+(?:players|sides|firms|parties|companies|teams|(?!numbers)\w+[eo]rs|(?:[a-z]+s\s+)?(?=(?:are\s+[a-z]+\s+to\s+their|have)\s+(?:(?:an?|their|own|clear|strictly|weakly)\s+)*dominant\b))|each\s+(?:player|side|firm|party|company|team)|(?:player\s+)?A\s+and\s+(?:player\s+)?B(?:\s+(?:both|each))?)\b[^.;:]{0,60}?\b(weakly\s+)?dominant\s+(?:strateg(?:y|ies)|options?|choices?|actions?|moves?|plans?)\b/gi)) {
      if (/\b(?:no|not|never|neither|nor|if|unless|whether|would|without|lacks?|than|but|while|whereas)\b|n['’]t\b/i.test(text.slice(Math.max(0, (m.index ?? 0) - 25), m.index).split(/[.;:]/).pop()! + m[0])) continue;
      claimCount++;
      const none = (['A', 'B'] as const).filter((p) => !([1, 2] as const).some((o) => { const d = ([1, 2] as const).map((q) => payoff(p, o, q) - payoff(p, (3 - o) as 1 | 2, q)); return m[1] ? d.every((x) => x >= 0) && d.some((x) => x > 0) : d.every((x) => x > 0); }));
      if (none.length) issues.push(`prose gives both players a dominant option, but ${none.join(' and ')} ${none.length > 1 ? 'have' : 'has'} none`);
    }
    // S25c: the option named AFTER the noun: "B's dominant strategy is (to play) X", "B has a dominant choice: X".
    const DOM_N = /(?:\b(?:player\s+)?([AB])['’]s|\b(?:player\s+)?([AB])\s+has\s+an?)\s+(?:(?:only|unique|single|clear)\s+)?(?:(?:strictly|weakly)\s+)?dominant\s+(?:strategy|option|choice|move|action|play|plan|response|reply)\s*(?:(?:is|remains|stays|becomes)\s+(?:(?:therefore|thus|clearly|simply|plainly|then|still|obviously|always)\s+)?(?:to\s+(?:play|choose|pick|use|take)\s+)?|[:—–]\s*)(?:the\s+|an?\s+)?$/i;
    for (const sentence of text.split(/(?<=[.!?])\s+|;\s*/)) {
      for (const h of findLabels(sentence, sets)) {
        const m = DOM_N.exec(sentence.slice(Math.max(0, h.index - 90), h.index)), at = h.index - (m?.[0].length ?? 0);
        if (!m || (m[1] ?? m[2]).toUpperCase() !== h.player || /\b(?:no|not|never|neither|nor|isn['’]t|nothing|if|whether|would|without|lacks?)\b/i.test(sentence.slice(0, at).split(/[,:—–]|\b(?:so|thus|hence|therefore|and|but)\b/i).pop()!)) continue;
        judgeDom(h.player, h.option, /\bweakly\b/i.test(m[0]));
      }
    }
    // (2) INDIFFERENCE claimed at a NAMED PURE equilibrium (L6 draws 1 and 49:
    //     "In the bold launch equilibrium, Firm A is indifferent between its
    //     two launches", where A gets 8 against -7 there).
    //     A blanket "X is never indifferent" test was tried and REJECTED as
    //     unsound: a player IS indifferent against the opponent's equilibrium
    //     MIXTURE whenever a mixed equilibrium exists, so the claim is only
    //     decidable once the sentence pins it to a profile. Games whose two
    //     players share option words — exactly the ones label attribution gives
    //     up on — name that profile with a single word ("the Bold launch
    //     equilibrium"), which resolves it for both axes at once.
    const sharedOption = (word: string): 1 | 2 | null => {
      const w = word.trim();
      const hit = (lab?: string) => !!lab && new RegExp(`^(?:${labelPattern(lab)})$`, 'i').test(w);
      if (hit(labels?.row1) && hit(labels?.col1)) return 1;
      if (hit(labels?.row2) && hit(labels?.col2)) return 2;
      return null;
    };
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const frame = /\b(?:in|at)\s+the\s+([\w' -]{2,30}?)\s+equilibrium\b/i.exec(sentence);
      if (!frame) continue;
      const opt = sharedOption(frame[1]);
      if (!opt) continue;
      if (/\b(?:mixed|mixing|probabilit\w*|randomi\w*)\b/i.test(sentence)) continue;
      for (const m of sentence.matchAll(/\b(?:player\s+|firm\s+|the\s+)?([AB])\b[^.;]{0,24}?\bis\s+indifferent\b/gi)) {
        const who = m[1].toUpperCase() as 'A' | 'B';
        if (/\b(?:not|never|isn['’]t|unless|whether)\b/i.test(sentence.slice(Math.max(0, (m.index ?? 0) - 24), m.index))) continue;
        claimCount++;
        const p1 = who === 'A' ? cellAOf(g, 1, opt) : cellBOf(g, opt, 1);
        const p2 = who === 'A' ? cellAOf(g, 2, opt) : cellBOf(g, opt, 2);
        if (p1 !== p2) {
          issues.push(`prose says ${who} is indifferent at the (${opt}, ${opt}) equilibrium, but ${who}'s two options pay ${p1} vs ${p2} there`);
        }
      }
    }
    // (3) GEOMETRY stated in prose: "the payoff surfaces are not warped by the
    //     other's choice" (L6 draw 20, where B's surface twists by 5). The
    //     model's geometryClaims are already checked against describeGeometry;
    //     this checks the SENTENCE, which is what the reader sees.
    const geo = describeGeometry(g);
    const interacts = Math.abs(geo.twistA) >= 1e-9 || Math.abs(geo.twistB) >= 1e-9;
    // Only GLOBAL non-interaction claims. "A's expected payoff is flat across
    // the actions along A's shelf" is a correct description of an equilibrium
    // shelf and must not be read as "the surfaces do not interact" (it flagged
    // a correct C12 prose when the wording was included).
    const FLAT = /\b(?:not\s+warped|no(?:t)?\s+(?:warp\w*|twist\w*)|no\s+interaction|do(?:es)?\s*n[o']t\s+interact|independent\s+surfaces?)\b/i;
    const SHELF = /\b(?:shelf|shelves|along|at\s+the\s+(?:mixed|equilibrium)|mixes?\s+at|when\s+B\s+mixes|when\s+A\s+mixes)\b/i;
    if (FLAT.test(text) && interacts && !SHELF.test(text)) {
      claimCount++;
      issues.push(`prose says the payoff surfaces do not interact, but they twist: twistA ${geo.twistA}, twistB ${geo.twistB}`);
    }
  }

  // BEST-RESPONSE dependence in PROSE. validateScenario has decided this shape
  // for story descriptions since round C4, but prose was never given the same
  // check, so "each player's best choice depends on the other" shipped on a
  // game where B's first column strictly dominates (C17 draw 20).
  {
    const domA = (cellAOf(g, 1, 1) > cellAOf(g, 2, 1) && cellAOf(g, 1, 2) > cellAOf(g, 2, 2))
      || (cellAOf(g, 2, 1) > cellAOf(g, 1, 1) && cellAOf(g, 2, 2) > cellAOf(g, 1, 2));
    const domB = (cellBOf(g, 1, 1) > cellBOf(g, 1, 2) && cellBOf(g, 2, 1) > cellBOf(g, 2, 2))
      || (cellBOf(g, 1, 2) > cellBOf(g, 1, 1) && cellBOf(g, 2, 2) > cellBOf(g, 2, 1));
    if (domA || domB) {
      const EACH_P = /\b(?:each|both|either)\s+(?:player|side|firm|party|agent|office|team)['’]?s?\s+["“”']?(?:best|better|optimal|preferred)\s+(?:response|reply|choice|move|option|action)["“”']?\s+(?:depends?|hinges?|turns?|varies|shifts?|changes?)\s+(?:on|with)\b|\bboth\s+players['’]?\s+incentives?\s+depend\s+on\b/i;
      const NEG_E = /\b(?:does\s+not|doesn['’]t|never|regardless|no\s+matter|whatever|independent|dominant)\b/i;
      for (const sentence of text.split(/(?<=[.!?])\s+|;\s*/)) {
        if (!EACH_P.test(sentence) || NEG_E.test(sentence)) continue;
        claimCount++;
        issues.push(`prose says each player's best choice depends on the other, but ${domA ? 'A' : 'B'} has a dominant strategy`);
        break;
      }
    }
  }

  // CELL PAYOFFS stated in free text and attached to the wrong opponent option
  // (C17 draw 77: "If A uses Tight inspections, it earns 7 against Community
  // ads and 2 against Permit checks" — those two numbers are swapped, and the
  // story's own cellCitations had them right). The frame fixes the player's own
  // option; each "N against <label>" then names a cell outright.
  {
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const hits = complHits(sentence, findLabels(sentence, sets));   // S24: a complemented label names the other option
      if (hits.length < 2) continue;
      // S26h: the letter is the verb's own subject and the label its object ("better for A whether B chooses Inspect Hull or
      // Wave Through: A gets 5 against Inspect Hull, versus 2 for Stay Put", real, true, took Stay Put as A's frame).
      const frame = /\b(?:player\s+)?([AB])\b(?:(?!\b(?:player\s+)?[AB]\b)[^.;]){0,20}?\b(?:uses?|plays?|chooses?|picks?|selects?)\s+(?:the\s+|an?\s+)?/i.exec(sentence);
      if (!frame) continue;
      const who = frame[1].toUpperCase() as 'A' | 'B', fEnd = (frame.index ?? 0) + frame[0].length;
      const ownHit = hits.find((h) => h.player === who && h.index === fEnd);
      if (!ownHit) continue;
      // "against" only. "Col 2 pays 1 vs Col 1 pays 0" compares a player's OWN
      // two options, so reading "vs" as an opponent frame turns a correct
      // sentence into a false cell claim (it flagged a correct C11 prose).
      for (const m of sentence.matchAll(/\b(?:earns?|gets?|receives?|scores?|takes?|makes?|pays?)\s+(-?\d+(?:\.\d+)?)\s+(?:against|facing|under)\s+/gi)) {
        const at = (m.index ?? 0) + m[0].length;
        const opp = hits.find((h) => h.player !== who && h.index >= at - 2 && h.index <= at + 3);
        if (!opp) continue;
        const claimed = Number(m[1]);
        const actual = who === 'A' ? cellAOf(g, ownHit.option, opp.option) : cellBOf(g, opp.option, ownHit.option);
        claimCount++;
        if (Math.abs(actual - claimed) > 1e-9) {
          issues.push(`prose says ${who} earns ${claimed} with option ${ownHit.option} against opponent option ${opp.option}, but that cell pays ${actual}`);
        }
      }
    }
  }

  // NOT IMPLEMENTED — "the contractor chooses Silence while the inspector
  // chooses Silence", where Silence is only A's option (L7 draw 60). Four
  // successive tightenings of a same-player-profile screen each still flagged
  // correct golds (69, then 12, then 4): a sentence naming one player's options
  // twice is normally a legitimate comparison, and the malformed case is only
  // distinguishable once the ROLE NOUNS are mapped to players — which this
  // scenario did not declare (actorA/actorB were null on all 40 stories).
  // Left open deliberately rather than shipped with a false-positive cost; the
  // fix is to make the model declare its actors, not to guess from the text.

  // EXPLICIT-PLAYER preference. "if B takes Take South Road, A's best reply is
  // Take South Road" (C19 draw 66) is unreadable to the label-aware parser
  // because both players share their option words, so the labels are dropped —
  // yet each label is unambiguous once you read the player named in its own
  // clause. Same technique that already works for profiles.
  {
    const optOf = (player: 'A' | 'B', word: string): 1 | 2 | null => {
      const w = word.trim();
      const cands: [1 | 2, string | undefined][] = player === 'A'
        ? [[1, labels?.row1], [2, labels?.row2], [1, 'Row 1'], [2, 'Row 2']]
        : [[1, labels?.col1], [2, labels?.col2], [1, 'Col 1'], [2, 'Col 2']];
      for (const [o, lab] of cands) if (lab && new RegExp(`^(?:${labelPattern(lab)})$`, 'i').test(w)) return o;
      return null;
    };
    const VERB = String.raw`(?:choos\w*|us\w*|play\w*|pick\w*|select\w*|takes?|taking|hunts?|goes?\s+(?:with|for)|opts?\s+for|backs?|sides?\s+with|prefers?|favou?rs?|does\s+better\s+(?:with|by\s+choosing)|is\s+better\s+off\s+(?:with|choosing))`;
    const BEST = String.raw`(?:best|better|optimal|preferred)\s+(?:reply|response|choice|move|option|action)\s+(?:is|becomes|would\s+be)`;
    const CLAUSE = new RegExp(String.raw`\b(?:player\s+)?([AB])\b\s*(?:['’]s\s+${BEST}|${VERB})\s+(?:the\s+|an?\s+)?([\w' -]{2,40}?)\s*(?=,|;|\.|\band\b|\bwhile\b|\bthen\b|\bso\b|$)`, 'gi');
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if (/\b(?:probabilit\w*|mix\w*|randomi\w*|equilibri(?:um|a))\b/i.test(sentence)) continue;   // profiles and mixtures are other checks
      const found: { player: 'A' | 'B'; option: 1 | 2; isBest: boolean; index: number; end: number; cx?: boolean }[] = [];
      for (const m of sentence.matchAll(CLAUSE)) {
        const player = m[1].toUpperCase() as 'A' | 'B';
        const opt = optOf(player, m[2]);
        // A stated mix on the option ("a 50% chance that B plays X", "X and Y equally often") is not that option: S19a judges it.
        const end = (m.index ?? 0) + m[0].trimEnd().length;
        if (opt && frameMix(sentence, { index: end - m[2].length, length: m[2].length })) continue;
        // "prefers" does not contain "preferred": the preference verbs added to
        // VERB were invisible to this test, so the claim was parsed and then
        // discarded for want of a subject.
        // S24: "unless A plays X" / "when A won't play X" frames A's other option ("unless A avoids X": X itself).
        const p0 = Math.max(0, (m.index ?? 0) - 40), pre = sentence.slice(p0, end - m[2].length), isBest = /best|better|optimal|prefer|favou?r/i.test(m[0]);
        const fx = opt && !isBest ? FLIP_AT.exec(pre) : null, cx = fx ? (complN(pre) % 2 ? 3 - opt : opt) as 1 | 2 : undefined;
        if (opt) found.push({ player, option: cx ?? opt, isBest, index: fx ? p0 + fx.index : m.index ?? 0, end, ...(fx ? { cx: true } : {}) });
      }
      // EVERY best-reply clause in the sentence, not just the first: the local
      // model writes "A prefers launching A against B launching A and launching
      // B against B launching B", two claims in one sentence, and judging only
      // the first let the second ship (all four of L11's seeded defects).
      // ELIDED-SUBJECT CONTINUATIONS WERE TRIED AND REVERTED. The local model
      // writes "A prefers Launch A against Launch A and Launch B against Launch
      // A", where the second claim drops the subject. Gathering those
      // continuations and inheriting the player flagged 51 training golds and
      // broke an existing character test, and it still did not catch the target
      // sentence. The multi-claim reach gap stays open; a sentence-splitting
      // parser, not another regex, is what this needs.
      // ONLY the first best-reply clause is judged. Judging every one flagged
      // 58 golds, because a sentence like "Against Signal, A prefers the Direct
      // Route; against Silence, A prefers the Detour, while B prefers …" needs
      // each claim matched to ITS OWN frame, and a nearest-frame heuristic pairs
      // later claims with earlier frames. Correct segmentation, not a wider
      // regex, is the fix; the reach gap is documented and left open.
      const best = found.find((f) => f.isBest);
      if (best) {
      // The frame is the one in the claim's own segment, nearest before it, else after (S19h; a later frame paired the first
      // claim of "if B takes Harbor, A prefers Upland, but if B takes Upland, …" with Upland, 8 golds). "…against B’s
      // Inspect, but against B’s Ignore A does better with Inspect" pairs with Ignore; "A prefers X; when B chooses Y, A is
      // indifferent" gives the first claim no frame.
      const segs = [...sentence.matchAll(/;|:|\b(?:but|while|whereas|yet)\b/gi)].map((s) => s.index ?? 0);
      const s0 = Math.max(-1, ...segs.filter((i) => i < best.index)), s1 = Math.min(sentence.length, ...segs.filter((i) => i > best.index));
      const inSeg = found.filter((f) => !f.isBest && f.player !== best.player && f.index > s0 && f.index < s1);
      // Failing that, the nearest earlier frame ("Against Retreat, the payoffs are clear; A prefers Cooperate") — only when
      // the claim's own segment has no frame word: "while against Restriction A does better with Open" may name an
      // unresolved frame of its own, never the earlier one (two true golds, a10).
      const ownSeg = sentence.slice(s0 + 1, best.index) + ' ' + sentence.slice(best.end, s1);
      const canBack = !/\b(?:against|versus|vs|facing|when|whenever|if|with|under|at|once|after|given|whether|for)\b/i.test(ownSeg);
      let frame = inSeg.filter((f) => f.index < best.index).pop() ?? inSeg[0];
      // The frame often names no player at all — "Against Hunt Hare, A prefers
      // Hunt Stag". In a game where both players share option words the OPTION
      // INDEX is still unambiguous (the same words in the same order for both),
      // so the opponent's option resolves even though the owner is unstated.
      if (!frame) {
        const other: 'A' | 'B' = best.player === 'A' ? 'B' : 'A';
        // "Against A’s Plaza": the possessive names the opponent, so shared words resolve.
        // S26h: "which pays B 7 against Patrol North rather than -3 against Patrol South" (real, true) runs ONE option across both
        // columns: neither leg is the claim's frame.
        const xc = [...sentence.matchAll(/-?\d+(?:\.\d+)?\s+(?:against|versus|facing)\s+[^,;:]{1,40}?\s+(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to)|over|and|but)\s+(?:only\s+|just\s+)?-?\d+(?:\.\d+)?\s+(?=(?:against|versus|facing)\s)/gi)].map((x) => [x.index ?? 0, (x.index ?? 0) + x[0].length]);
        const fs = [...sentence.matchAll(new RegExp(String.raw`\b(?:against|versus|vs\.?|facing|when|if|unless|(?:except|save)\s+(?:when|if|against))\s+(?:(?:[Pp]layer\s+)?${other}['’]s\s+)?(?:the\s+|an?\s+)?([\w'’ -]{2,40}?)\s*(?=,|;|:|\.|\band\b|\bwhile\b|$)`, 'gi'))].filter((f) => (f.index ?? 0) < s1 && !xc.some(([a, b]) => (f.index ?? 0) >= a && (f.index ?? 0) <= b));
        // S24: "when A avoids / does not play Cooperate" names A's other option (a complement only: "when A mixes X" stays unread).
        const compl = (f: RegExpMatchArray) => {   // the capture may have eaten the letter ("A" reads as an article)
          const w = f[0].trim().split(/\s+/);
          for (let k = 2; k < Math.min(w.length, 8); k++) {
            const o = optOf(other, w.slice(k).join(' ')), pre = `${w.slice(0, k).join(' ')} `;
            if (o && FLIP_AT.test(pre)) return (complN(pre) % 2 ? 3 - o : o) as 1 | 2;   // "doesn't avoid X" is X
          }
          return null;
        };
        // A capture that ran on into the claim ("against A’s Full inspection B prefers Open doors") is cut at its subject.
        const rs = fs.map((f) => { const o = optOf(other, f[1]) ?? optOf(other, f[1].replace(/\s+(?:[Pp]layer\s+)?[AB]\s+\w.*$/, '')); return /^(?:unless|except|save)\b/i.test(f[0]) && o ? { index: 0, option: null } : { index: f.index ?? 0, option: o ?? compl(f), end: o ? 0 : (f.index ?? 0) + f[0].length }; }).filter((r) => r.option);
        const own = rs.filter((x) => x.index > s0), r = own.filter((x) => x.index < best.index).pop() ?? own[0];
        if (r) frame = { player: other, option: r.option!, isBest: false, index: r.index, end: r.end || r.index, cx: !!r.end };   // cx: a complement frame, read
        else if (canBack) frame = [...found.filter((f) => !f.isBest && f.player !== best.player), ...rs.map((x) => ({ player: other, option: x.option!, isBest: false, index: x.index, end: x.index }))].filter((x) => x.index <= s0).sort((x, y) => x.index - y.index).pop();
      }
      if (!frame || COMPL.test(sentence.slice(Math.min(frame.index, s0 + 1), s1).replace(frame.cx ? sentence.slice(frame.index, frame.end) : /$^/, ''))) continue;
      claimCount++;
      const own = best.option, opp = frame.option;
      const mine = best.player === 'A' ? cellAOf(g, own, opp) : cellBOf(g, opp, own);
      const alt = best.player === 'A' ? cellAOf(g, (3 - own) as 1 | 2, opp) : cellBOf(g, opp, (3 - own) as 1 | 2);
      // A tie is a best reply, but not a preference ("B prefers the Station" where both pay 9).
      if (alt > mine || (alt === mine && /prefer|favou?r|better/i.test(sentence.slice(best.index, best.index + 60).split(/[,;]/)[0]))) {
        issues.push(`prose says ${best.player}'s best reply to opponent option ${opp} is option ${own}, but that pays ${mine} against ${alt}`);
      }
      }
    }
  }

  // A payoff pair welded into a comparison and attached to a column: "it earns
  // 5 rather than 2 against Fast Track and 2 rather than 2 against Full Review"
  // (L8 draw 67 — the second pair is false and self-contradictory). The
  // existing cell check reads "N against X" but not the "N rather than M" weld.
  {
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const raw = findLabels(sentence, sets), hits = complHits(sentence, raw);   // S24: a complemented label names the other option
      if (!hits.length) continue;
      // The verb is stated once and ELIDED in the second pair: "it earns 5
      // rather than 2 against Fast Track AND 2 rather than 2 against Full
      // Review". The rule first shipped requiring the verb every time, so it
      // missed the exact sentence it was written for — my regression test had
      // paraphrased the defect and restored the verb.
      for (const m of sentence.matchAll(/(?:\b(?:earns?|gets?|pays?|scores?|receives?|yields?|gives?)\s+|\band\s+)(-?\d+(?:\.\d+)?)\s+(?:rather\s+than|instead\s+of|over|vs\.?|versus|not)\s+(-?\d+(?:\.\d+)?)\s+(?:against|facing|under|(?:when|if|once)\s+(?:(?:player\s+)?[AB]|the\s+[a-z]+)\s+(?:chooses|picks|plays|uses|takes|selects))\s+/gi)) {
        const at = (m.index ?? 0) + m[0].length;
        const opp = hits.find((h) => h.index >= at - 2 && h.index <= at + 3);
        if (!opp) continue;
        // Which own-option is the sentence about? Normally the NEAREST preceding
        // label — "Bold pays 7 … while Steady pays 3 …" carries two welds and
        // the first label would score the second weld against Bold. But in a
        // COMPARATIVE the subject leads and a pronoun carries it: "B prefers the
        // Priority Contract to the Basic Contract: it pays 8 rather than 5 …"
        // means Priority, not the nearer Basic. Same trap as the dominance rule.
        // S26g: "B does better with North Hub, which pays 7 rather than -4 against South Hub" (real, true): the weld's subject is the
        // frame label's own other option, so "against" contrasts the pair, at the other player's named option (either, if none/two).
        // Not an elided "and N rather than M against Q'" after a frame ("… against Advance and 2 rather than 0 against Retreat").
        const sj = /^and\b/i.test(m[0]) ? undefined : hits.filter((h) => h.index < (m.index ?? 0)).pop();
        if (sj && sj.player === opp.player && sj.option !== opp.option && !/\b(?:against|facing|under|versus|vs\.?|when|if|once|whether|or)\s+(?:the\s+|an?\s+)?$/i.test(sentence.slice(0, sj.index)) && /^\s*(?:,\s*)?(?:(?:which|that|and|it)\s+)?(?:(?:also|still|then|only|always)\s+)?$/i.test(sentence.slice(sj.index + sj.length, m.index))) {
          const qs = [...new Set(hits.filter((h) => h.player !== opp.player && h.index < (m.index ?? 0)).map((h) => h.option))], cols = qs.length === 1 ? qs : [1, 2] as const;
          claimCount++;
          if (!cols.some((q) => payoff(opp.player, sj.option, q) === Number(m[1]) && payoff(opp.player, opp.option, q) === Number(m[2])))
            issues.push(`prose says ${opp.player}'s option ${sj.option} earns ${m[1]} rather than option ${opp.option}'s ${m[2]} against opponent option ${cols.join(' or ')}, but ${cols.map((q) => describe(opp.player, sj.option, q)).join('; ')}`);
          continue;
        }
        const ownHits = hits.filter((h) => h.player !== opp.player && h.index < (m.index ?? 0));
        const comparativeLead = /\b(?:prefers?|favou?rs?)\b[^.;]{0,60}?\b(?:to|over|rather\s+than|instead\s+of)\b|\bis\s+better\s+than\b/i.test(sentence)
          && /\bit\s+(?:pays?|earns?|gets?|yields?|scores?)\b/i.test(sentence);
        let own = comparativeLead ? ownHits[0] : ownHits.pop();
        // S23: "Defect beats Cooperate and pays 3 rather than 0 against Q": the contrast object is not the weld's subject, unless a
        // relative clause makes it one ("… than Cooperate, which earns 1 rather than 0").
        if (own && !comparativeLead && /\b(?:beats|than|over|outperforms|outearns|dominates)\s+(?:with\s+)?(?:the\s+|an?\s+)?$/i.test(sentence.slice(0, own.index))
          && !/^\s*,?\s*(?:which|that|who)\b/i.test(sentence.slice(own.index + own.length))) own = ownHits.filter((h) => h.player === own!.player && h.option !== own!.option).pop();
        if (!own) continue;
        const better = Number(m[1]), worse = Number(m[2]);
        const mine = own.player === 'A' ? cellAOf(g, own.option, opp.option) : cellBOf(g, opp.option, own.option);
        // J2X: "… when B chooses P rather than Q": the second figure is the same option's against Q.
        const turn = hits.some((h) => h.player === opp.player && h.option !== opp.option && /^\s*,?\s*(?:rather\s+than|instead\s+of)\s+(?:the\s+|an?\s+)?$/i.test(sentence.slice(opp.index + opp.length, h.index)));
        const alt = turn ? payoff(own.player, own.option, (3 - opp.option) as 1 | 2) : payoff(own.player, (3 - own.option) as 1 | 2, opp.option);
        claimCount++;
        // S24: after "B avoids X", "it earns N rather than M" may be X's figures or B's (playing X'): either order holds.
        const ita = own.option !== raw[hits.indexOf(own)].option && /\bit\b[^,;:]*$/i.test(sentence.slice(own.index + own.length, m.index));
        if ((Math.abs(mine - better) > 1e-9 || Math.abs(alt - worse) > 1e-9) && !(ita && Math.abs(alt - better) < 1e-9 && Math.abs(mine - worse) < 1e-9)) {
          issues.push(`prose says ${own.player}'s option ${own.option} earns ${better} rather than ${worse} against opponent option ${opp.option}, but those cells pay ${mine} and ${alt}`);
        }
      }
    }
  }

  // S18c: payoff FIGURES. Only "N against X" and "N rather than M against X" were read, so "A gets 5 from Defect", "B earns
  // 9" and "Defect and Retreat yields payoffs 7 and 8" passed. A figure is held to the cell its sentence names when it
  // names one, else to what that player can be paid (a cell, an equilibrium payoff). A stated mix makes any blend true,
  // so such a sentence is judged only when anchored at the equilibrium, and then only against that set.
  {
    const truthP = computeAllNE(g), cont = hasEquilibriumContinuum(g);
    const close = (v: number, a: number) => Math.abs(a - v) <= Math.max(0.01, Math.abs(a) * 0.005);
    // A pure equilibrium's payoff is a cell, so only a mixed one may stand in for the cell a sentence names.
    const eqPay = (p: 'A' | 'B', v: number, mixedOnly = false) => truthP.some((t) => (!mixedOnly || t.type !== 'pure') && close(v, p === 'A' ? t.eA : t.eB));
    const cellsOf = (p: 'A' | 'B') => [1, 2].flatMap((o) => [1, 2].map((q) => payoff(p, o as 1 | 2, q as 1 | 2)));
    const canPay = (p: 'A' | 'B', v: number) => cellsOf(p).some((c) => close(v, c)) || eqPay(p, v);
    const pairs = [...[1, 2].flatMap((r) => [1, 2].map((c) => [cellAOf(g, r, c), cellBOf(g, r, c)])), ...truthP.map((t) => [t.eA, t.eB])];
    const PROB = /\b(?:probabilit\w*|mix\w*|expect\w*|average\w*|percent|odds|random\w*|split\w*|even(?:ly)?|equal(?:ly)?|fifty|coin|blend\w*|lotter\w*|frequen\w*|often|sometimes|fraction\w*|proportion\w*|shares?|weight\w*|half|halves|thirds?|quarters?|fifths?|sixths?|eighths?|tenths?)\b|%|\b[xy]\s*\*?\s*[=≈]/i;
    const EQ = /\b(?:at|in)\s+(?:the|this|that|its)\s+(?:\w+\s+)?equilibri(?:um|a)\b/i;
    const HYP = /\b(?:if|would|could|might|deviat\w*|switch\w*|instead|otherwise|unilateral\w*|were|alternative\w*)\b/i;
    const WHOLE = /\b(?:whether|regardless|whatever|no\s+matter|either\s+way|in\s+(?:both|every|each)\s+cases?)\b/i;
    const FRW = /\b(?:(?:against|versus|vs\.?|facing|under)\s+|(?:when|whenever|if|once|after)\s+(?:(?:player\s+)?[AB]|they|he|she|the\s+[\w’'-]+|[A-Z][\w’'-]*)\s+(?:[\w’'-]+\s+){1,3}?)(?:the\s+|an?\s+)?$/i;
    const V = String.raw`(?:gets?|receives?|earns?|scores?|collects?|nets?|makes?|takes?)`;
    const LEAD = String.raw`(?:only\s+|just\s+|exactly\s+|a\s+payoff\s+of\s+|an?\s+(?:expected\s+|average\s+)?payoff\s+of\s+)?`;
    // A figure is read only where a payoff word may follow it ("gets 2 more", "2 points less", "3 over Cooperate" are
    // differences, "makes 2 moves" no payoff).
    const WN = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
    const NT = String.raw`-?\d+(?:\.\d+)?(?:\s*\/\s*\d+(?!\d|\.\d))?|${WN.join('|')}`;
    const val = (t: string) => { const [n, d] = t.split('/').map(Number); return WN.includes(t.toLowerCase()) ? WN.indexOf(t.toLowerCase()) : d === undefined ? n : n / d; };
    const NUM = String.raw`(${NT})(?!\d|\.\d)(?=\s*$|\s*[,;:)!?]|\s*\.(?!\d)|\s+(?:from|by|against|at|and|while|whereas|but|if|when|whenever|under|facing|in|on|rather|instead|over(?=\s+-?\d)|versus|vs|regardless|whatever|no|either|(?:points?|units?)(?!\s+(?:more|less|fewer|higher|lower|better|worse|extra|above|below|ahead|over|up|down)\b)|apiece|there|here|then|too|as|so|because|since|each|both|for|with)\b)`;
    const BY = String.raw`(?:from|with|by\s+(?:choosing|playing|using|picking|taking))\s+`;
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const hits = complHits(sentence, findLabels(sentence, sets));   // S24: "when A avoids X" names the cell of A's other option
      const optsOf = (p: 'A' | 'B') => [...new Set(hits.filter((h) => h.player === p).map((h) => h.option))];
      const ra = optsOf('A'), cb = optsOf('B');
      let prob = PROB.test(sentence); const eqAnch = EQ.test(sentence) && !HYP.test(sentence) && !cont;
      // S19b: one stated mix on one player's label ("if B plays Advance 50% of the time") makes the OTHER player's figures
      // expected payoffs at that mix; any other probability sentence is judged only when anchored at the equilibrium.
      // Only when that player's label is named once: "Against Advance, A gets 1, though B plays Advance 50% of the time" is not.
      const mixes = hits.flatMap((h) => { const q = frameMix(sentence, h); return q && !q[2] ? [{ by: h.player, q: h.option === 1 ? [q[0], q[1]] : [1 - q[1], 1 - q[0]] }] : []; });
      const mixQ = !eqAnch && mixes.length === 1 && hits.filter((h) => h.player === mixes[0].by).length === 1 ? mixes[0] : undefined;
      if (mixes.length) prob = true;
      if (prob && !eqAnch && !mixQ) continue;
      const inMix = (p: 'A' | 'B', o: 1 | 2, v: number) => {
        const [a, b] = mixQ!.q.map((q) => q * payoff(p, o, 1) + (1 - q) * payoff(p, o, 2));
        return close(v, Math.min(a, b)) || close(v, Math.max(a, b)) || (v > Math.min(a, b) && v < Math.max(a, b));
      };
      // The cell a figure names: labels in its clause before it, and after it up to the next clause or claim, minus a
      // contrast's own label ("2 rather than its 0 with Retreat"). "from either X" names both own cells of the column.
      // A bare deviation ("if B switched") also admits that player's flipped cell.
      const BEFORE = /[;:]|,\s+(?:and|but|while|whereas)\s|\b(?:while|whereas|but)\b|\band\s+(?=(?:[Pp]layer\s+)?[AB]\b)/g;
      const AFTER = /[,;:]|\b(?:so|which|because|since|while|whereas|but|though|although|whether|regardless)\b|\bwhere\b(?=[^,;:.]*\b(?:gives?|pays?|earns?|yields?|gets?|receives?)\s)|\band\s+(?:only\s+|just\s+)?[-−]?\d|\b(?:[Pp]layer\s+)?[AB](?:['’]s)?\s+(?:\w+\s+)?(?:gets?|receives?|earns?|scores?|payoffs?)\b/;
      type Cells = [number, number][] | undefined;
      const grid = (r: number[], c: number[]): Cells => (r.length > 1 || c.length > 1 || (!r.length && !c.length) ? undefined
        : (r.length ? r : [1, 2]).flatMap((x) => (c.length ? c : [1, 2]).map((y) => [x, y] as [number, number])));
      // A label inside the contrast is read both ways ("2 rather than its 0 with Retreat" vs "-5 rather than -6 by staying
      // with the Helicopter"): as the alternative's, or as the figure's own with the contrast its own-option flip.
      const cellsAt = (i: number, e: number, p?: 'A' | 'B'): { n: Cells; m: Cells; n2?: Cells; m2?: Cells } => {
        let s0 = 0; for (const b of sentence.slice(0, i).matchAll(BEFORE)) s0 = (b.index ?? 0) + b[0].length;
        const stop = sentence.slice(e).search(AFTER), t1 = stop < 0 ? sentence.length : e + stop;
        const ct = /\b(?:rather\s+than|instead\s+of|over|versus|vs\.?|compared\s+(?:with|to)|than)\b/i.exec(sentence.slice(e, t1)), c0 = ct ? e + ct.index : t1;
        // S26h: once the figure has its own frame ("pays B 7 against Patrol North rather than -3 against Patrol South"), the frame
        // after the contrast is the contrast's: the same option in that column.
        const ownFr = p && hits.some((h) => h.player !== p && h.index >= e && h.index < c0 && FRW.test(sentence.slice(Math.max(0, h.index - 60), h.index)));
        const fr = ownFr ? null : /\b(?:when|whenever|if|once|against|facing|under|given)\b/i.exec(sentence.slice(c0, t1)), c1 = fr ? c0 + fr.index : t1;
        const opts = (hs: LabelHit[], pl: 'A' | 'B') => [...new Set(hs.filter((h) => h.player === pl).map((h) => h.option))];
        const own = hits.filter((h) => (h.index >= s0 && h.index < i) || (h.index >= e && h.index < t1 && !(h.index >= c0 && h.index < c1)));
        const con = hits.filter((h) => h.index >= c0 && h.index < c1);
        let r = opts(own, 'A'), c = opts(own, 'B');
        const cr = opts(con, 'A'), cc = opts(con, 'B');
        if (prob) return { n: undefined, m: undefined };
        // The contrast's label is the alternative ("2 rather than its 0 with Retreat"): the figure's own is the other one.
        const m = cr.length + cc.length ? grid(cr.length ? cr : r, cc.length ? cc : c) : undefined;
        const n2 = m && p ? grid([...new Set([...r, ...cr])], [...new Set([...c, ...cc])]) : undefined;
        const m2 = n2?.map(([x, y]) => (p === 'A' ? [3 - x, y] : [x, 3 - y]) as [number, number]);
        if (!r.length && cr.length === 1 && !cc.length) r = [(3 - cr[0]) as 1 | 2];
        if (!c.length && cc.length === 1 && !cr.length) c = [(3 - cc[0]) as 1 | 2];
        if (p && /^\s+(?:from|with|under|at|by|for|across)\s+(?:either|both|each)\b/i.test(sentence.slice(e))) {
          const opp = p === 'A' ? c : r;   // "A receives -6 from either crew plan": every own option in that column
          return { n: opp.length === 1 ? [1, 2].map((o) => (p === 'A' ? [o, opp[0]] : [opp[0], o]) as [number, number]) : undefined, m, n2, m2 };
        }
        const n = grid(r, c);
        if (n && n.length === 1) for (const d of sentence.slice(s0, t1).matchAll(/\b([AB])\s+(?:\w+\s+)?(?:switch|deviat|mov|chang|swapp?|turn)\w*\b(?!\s+(?:over\s+)?to\b)/g)) n.push(d[1] === 'A' ? [3 - r[0], c[0]] : [r[0], 3 - c[0]]);
        return { n, m, n2, m2 };
      };
      const inLabel = (i: number) => hits.some((h) => i >= h.index && i < h.index + h.length);
      // (1) "[Against X,] P gets N from Y [rather than M from Z]": the frame's column, every column under "whether/regardless", else some column.
      if (!prob || mixQ) for (const m of sentence.matchAll(new RegExp(String.raw`\b${V}\s+${LEAD}${NUM}\s+${BY}`, 'gi'))) {
        const at = (m.index ?? 0) + m[0].length;
        const own = hits.find((h) => h.index >= at && h.index <= at + 2);
        if (!own) continue;
        const subj = /(?<![\w'’-])([AB])\s+(?:\w+\s+)?$/.exec(sentence.slice(Math.max(0, (m.index ?? 0) - 20), m.index));
        if (subj && subj[1] !== own.player) continue;
        // The contrast is the other option's, labelled ("rather than 0 from Cooperate") or not ("rather than 0").
        const rest = new RegExp(String.raw`^(?:\s+(?:against|versus|facing|under)\s+(?:the\s+|an?\s+)?[^,;:.\d]{1,40}?)?\s*,?\s*(?:(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to)|over)\s+(?:only\s+|just\s+)?(${NT})(?!\d|\.\d|\s*%)(?=\s*$|\s*[,;:)]|\s*\.(?!\d)|\s+(?:against|when|whenever|if|once|under|facing|given|at|so|while|whereas|but|because|since)\b)|(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to)|over|(?<!^\s+(?:against|versus|facing|under)\b[^]*)and)\s+(?:only\s+|just\s+)?(${NT})\s+${BY})`, 'i').exec(sentence.slice(own.index + own.length));
        const altAt = rest?.[2] ? own.index + own.length + rest[0].length : -1;
        const alt = rest?.[2] ? hits.find((h) => h.player === own.player && h.option !== own.option && h.index >= altAt && h.index <= altAt + 2) : undefined;
        // S26h: a frame in the figure's own clause ("whatever Ada does: against Lean Plan Ben gets 8 from Expedite versus -5 from
        // Audit, and against Robust Plan he gets 6 …", real, true) is its column; the sentence's other labels are other clauses'.
        let s0 = 0; for (const b of sentence.slice(0, m.index).matchAll(BEFORE)) s0 = (b.index ?? 0) + b[0].length;
        const t0 = own.index + own.length, stp = sentence.slice(t0).search(AFTER), t1 = stp < 0 ? sentence.length : t0 + stp;
        const loc = [...new Set(hits.filter((h) => h.player !== own.player && ((h.index >= s0 && h.index < (m.index ?? 0)) || (h.index >= t0 && h.index < t1))
          && FRW.test(sentence.slice(Math.max(0, h.index - 60), h.index))).map((h) => h.option))];
        // A contrast with its own frame ("7 from X against P rather than -3 against Q") is X in that column (as (2) reads it).
        const cAt = rest?.[1] ? own.index + own.length + rest[0].length : -1, cf = cAt < 0 ? null : /^\s+(?:against|versus|facing|under)\s+(?:the\s+|an?\s+)?/i.exec(sentence.slice(cAt));
        const cq = cf ? hits.find((h) => h.player !== own.player && h.index === cAt + cf[0].length && !frameMix(sentence, h)) : undefined;
        const lc = cq ? loc.filter((q) => !hits.some((h) => h === cq && h.option === q) || hits.filter((h) => h.player !== own.player && h.option === q).length > 1) : loc;
        const N = val(m[1]), M = alt ? val(rest![2]) : rest?.[1] ? val(rest[1]) : undefined, other = lc.length === 1 ? lc : cq && !lc.length ? [] : own.player === 'A' ? cb : ra;
        const cols: (1 | 2)[] = other.length === 1 ? other : [1, 2];
        const fits = (c: 1 | 2) => close(N, payoff(own.player, own.option, c)) && (M === undefined || close(M, cq ? payoff(own.player, own.option, cq.option) : payoff(own.player, (3 - own.option) as 1 | 2, c)));
        if (mixQ) {
          if (own.player === mixQ.by) continue;   // the mixer's own payoff turns on a mix the sentence does not state
          claimCount++;
          if (!inMix(own.player, own.option, N) || (M !== undefined && !inMix(own.player, (3 - own.option) as 1 | 2, M)))
            issues.push(`prose says ${own.player} gets ${N} from option ${own.option}${M === undefined ? '' : ` rather than ${M} from option ${3 - own.option}`} when the opponent's option 1 has probability ${mixQ.q.map((q) => +q.toFixed(4)).join(' to ')}, but the expected payoffs there are ${[own.option, 3 - own.option].map((o) => mixQ.q.map((q) => +(q * payoff(own.player, o as 1 | 2, 1) + (1 - q) * payoff(own.player, o as 1 | 2, 2)).toFixed(3)).join(' to ')).join(' vs ')}`);
          continue;
        }
        claimCount++;
        if (!(other.length !== 1 && WHOLE.test(sentence) ? cols.every(fits) : cols.some(fits)))
          issues.push(`prose says ${own.player} gets ${N} from option ${own.option}${M === undefined ? '' : ` rather than ${M} ${cq ? `against opponent option ${cq.option}` : `from option ${3 - own.option}`}`} against opponent option ${cols.join(' or ')}, but ${cols.map((c) => `option ${c} pays ${payoff(own.player, own.option, c)} vs ${cq ? `${payoff(own.player, own.option, cq.option)} against option ${cq.option}` : payoff(own.player, (3 - own.option) as 1 | 2, c)}`).join('; ')}`);
      }
      // (2) "A earns N", "gives B N", "A always receives N": the named cell, the whole matrix, or anything that player is paid.
      const ADV = String.raw`(?:(?:always|still|only|then|now|thus|therefore|hence|so|also|just|again|clearly|in\s+turn|would|will|could|can|might|should|does|do)\s+)*`;
      const LET = String.raw`(?<![\w'’-])(?:[Pp]layer\s+)?([AB])\s+(${ADV})${V}\s+${LEAD}${NUM}`;
      const GIVE = String.raw`\b(?:giv(?:e|es|ing)|pay(?:s|ing)?|award(?:s|ing)?|leav(?:e|es|ing))\s+(?:[Pp]layer\s+)?([AB])\s+()${LEAD}${NUM}`;
      const POSS = String.raw`(?<![\w'’-])(?:[Pp]layer\s+)?([AB])['’]s\s+(?:(?:expected|average|equilibrium|own|final)\s+)?(?:payoff|score|return|earnings?)\s+(?:is|of|would\s+be|equals|becomes|stays|remains|falls\s+to|rises\s+to)\s+()${LEAD}${NUM}`;
      const figs: { i: number; e: number; p: 'A' | 'B'; adv: string; N: number }[] = [];
      for (const m of sentence.matchAll(new RegExp(`${LET}|${GIVE}|${POSS}`, 'g'))) {
        if (inLabel((m.index ?? 0) + m[0].search(/[AB]\s/))) continue;   // "Plan B earns" is an option, not player B
        figs.push({ i: m.index ?? 0, e: (m.index ?? 0) + m[0].length, p: (m[1] ?? m[4] ?? m[7]) as 'A' | 'B', adv: m[2] ?? m[5] ?? m[8] ?? '', N: val(m[3] ?? m[6] ?? m[9]) });
      }
      // (2b) "Against Retreat, Defect earns 2": an option as subject pays its own player, or the one named after it.
      for (const h of hits) {
        const tail = sentence.slice(h.index + h.length);
        // "A prefers Defect, which pays 3 rather than 0": the relative clause's antecedent is the label, unless that label is a frame's.
        // A pronoun or role in a relative clause is the chooser ("Back, which gives her 2", "Avoid, which gives the thief -2").
        const o = new RegExp(String.raw`^(,\s+which)?\s+(${ADV})(earns?|pays?|gives?|yields?|nets?|brings?|returns?|delivers?|scores?)\s+(?:(?:[Pp]layer\s+)?([AB])\s+|(?<=,\s+which\s+\w+\s+)(?:her|him|them|it|the\s+[a-z]+)\s+)?${LEAD}${NUM}`).exec(tail);
        if (!o || (o[4] && /^(?:giv|pay)/.test(o[3]))) continue;   // "Defect gives B 2" is GIVE's
        // A role noun counts only as the clause's own subject ("the thief chooses Avoid, which gives the thief -2").
        const role = o[1] && /\bthe\s+([a-z]+)\s+(?:-?\d|a\s+payoff)/.exec(o[0])?.[1];
        if (role && !new RegExp(String.raw`\bthe\s+${role}\s+(?:\w+\s+){1,2}$`, 'i').test(sentence.slice(0, h.index))) continue;
        // "does better with X, which" and "trades off X against Y, which" name the chooser's own option, not a frame.
        const before = sentence.slice(0, h.index);
        if (o[1] && /\b(?:against|versus|vs\.?|at|when|whenever|if|facing|under|given|once|after|with|from|to|than|over|and|or)\s+(?:the\s+|an?\s+)?$/i.test(before)
          && !/\b(?:better|best|well)\s+with\s+(?:the\s+|an?\s+)?$|\btrad\w*\s+off\b[^.;:]*\b(?:against|and)\s+(?:the\s+|an?\s+)?$/i.test(before)) continue;
        // The player is named after ("earns B 2", "2 for B") or before ("For B, Defect pays 2", "A's Defect pays 3").
        const pre = /(?:(?:^|[,;:])\s*[Ff]or\s+(?:[Pp]layer\s+)?([AB])\s*,\s*|(?<![\w'’-])([AB])['’]s\s+)$/.exec(sentence.slice(0, h.index));
        const p = (o[4] ?? /^\s+for\s+(?:[Pp]layer\s+)?([AB])\b(?!['’])/.exec(tail.slice(o[0].length))?.[1] ?? pre?.[1] ?? pre?.[2]) as 'A' | 'B' | undefined;
        // Without a letter only a clause-initial option is the subject ("Retreat against Defect earns 0" is not Defect's).
        if (!p && !o[1] && !/(?:^|[,;:]|\b(?:then|but|while|whereas|yet|so|thus|hence|where))\s*(?:(?:playing|choosing|picking|taking|using)\s+)?$/i.test(sentence.slice(0, h.index))) continue;
        figs.push({ i: h.index + h.length, e: h.index + h.length + o[0].length, p: p ?? h.player, adv: o[2], N: val(o[5]) });
      }
      // A relative clause on a label the label sets cannot hold (both players' "Plaza") pays the clause's player letter.
      for (const m of sentence.matchAll(new RegExp(String.raw`(?<![\w'’-])(?:[Pp]layer\s+)?([AB])\b(?!['’])[^,;:.]*,\s+which\s+(?:pays?|gives?|yields?|returns?|earns?)\s+(?:(?:[Pp]layer\s+)?\1\s+|her\s+|him\s+|it\s+)?${LEAD}${NUM}`, 'g'))) {
        const e = (m.index ?? 0) + m[0].length, i = e - m[0].length + m[0].lastIndexOf(',');
        if (figs.some((f) => f.e === e) || hits.some((h) => h.index < i && h.index > (m.index ?? 0))) continue;
        figs.push({ i, e, p: m[1] as 'A' | 'B', adv: '', N: val(m[2]) });
        // "A trades off X, which pays -9, against Y, which pays 7": the second option is the same player's.
        const t = /\btrad\w*\s+off\b/i.test(m[0]) ? new RegExp(String.raw`^\s*,\s*(?:against|and)\s+[^,;:.]{1,40},\s+which\s+(?:pays?|gives?|yields?|returns?|earns?)\s+${LEAD}${NUM}`).exec(sentence.slice(e)) : null;
        if (t) figs.push({ i: e + t[0].lastIndexOf(','), e: e + t[0].length, p: m[1] as 'A' | 'B', adv: '', N: val(t[1]) });
      }
      // A list goes on with the same subject ("pays -1 against Detailed and -5 against Quick"): the next figure keeps the
      // clause before the first and takes the frame after itself; a new subject or figure (not its contrast) ends the list.
      for (const f of [...figs]) {
        const k = new RegExp(String.raw`^(?:(?:rather\s+than|instead\s+of|versus|vs\.?)\s+(?:(?:its|the)\s+)?(?:${NT})\b|,(?=\s*(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to))\s)|(?!\b(?:[Pp]layer\s+)?[AB]\b|\d)[^,;:.])*?,?\s*\band\s+${LEAD}(${NT})(?!\d|\.\d|\s*%)(?=\s+(?:rather|instead|against|when|whenever|if|with|from|at|under|facing|versus|vs|once|given)\b)`, 'i').exec(sentence.slice(f.e));
        if (k) figs.push({ ...f, e: f.e + k[0].length, adv: '', N: val(k[1]) });
      }
      for (const { i, e, p, adv, N } of figs) {
        const after = sentence.slice(e);
        if (mixQ) {
          // At a stated mix a figure is the expected payoff of an option this player's labels name (of either if none, of
          // both under "from either"); its contrast, of the other option.
          if (p === mixQ.by) continue;
          const named = [...new Set(hits.filter((h) => h.player === p).map((h) => h.option))], cand = (named.length ? named : [1, 2]) as (1 | 2)[];
          const vsM = new RegExp(String.raw`^\s*,?\s*(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to))\s+(?:(?:its|the|their|his|her)\s+)?(${NT})(?!\d|\.\d|\s*%)`, 'i').exec(after);
          const ok = (o: 1 | 2) => inMix(p, o, N) && (!vsM || inMix(p, (3 - o) as 1 | 2, val(vsM[1])));
          claimCount++;
          if (!(/^\s+(?:from|with|under|at|by|for|across)\s+(?:either|both|each)\b/i.test(after) ? [1, 2].every((o) => inMix(p, o as 1 | 2, N)) : cand.some(ok)))
            issues.push(`prose says ${p} gets ${N}${vsM ? ` rather than ${val(vsM[1])}` : ''} when the opponent's option 1 has probability ${mixQ.q.map((q) => +q.toFixed(4)).join(' to ')}, but no option ${cand.join(' or ')} has that expected payoff there`);
          continue;
        }
        const always = !prob && /\balways\b/i.test(adv) && !/^\s+(?:from|by|against|at|if|when|whenever|under|facing|with|in|on|for)\b/i.test(after);
        const both = /^\s+(?:from|with|under|at|by|for|across)\s+(?:either|both|each)\b/i.test(after);
        const at = cellsAt(i, e, p), pay = ([r, c]: [number, number]) => (p === 'A' ? cellAOf(g, r, c) : cellBOf(g, r, c));
        const cell = at.n && (at.n2 ? [...at.n, ...at.n2] : at.n).map(pay);
        // S26h: also after the figure's own frame ("pays B 7 against Patrol North rather than -3 against Patrol South"): cellsAt reads it.
        const vs = new RegExp(String.raw`^(?:\s+(?:against|versus|facing|under)\s+(?:the\s+|an?\s+)?[^,;:.\d]{1,40}?)?\s*,?\s*(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to))\s+(?:(?:its|the|their|his|her)\s+)?(${NT})(?!\d|\.\d|\s*%)(?!\s*(?:,|and)\s*${LEAD}-?\d)`, 'i').exec(after);
        // An unlabelled contrast of ONE named cell is that player's other option there ("Defect, which pays 3 rather than 0"),
        // or an equilibrium payoff; a labelled one is the cell its label names.
        const one = !both && at.n?.length === 1 && !at.n2 ? at.n[0] : undefined;
        // S26i: on an open column ("against Leave Open, B gets 7 rather than 3"), the column the figure fits there.
        const fl = ([r, c]: [number, number]): [number, number] => (p === 'A' ? [3 - r, c] : [r, 3 - c]);
        const fitN = !both && !at.m && !at.n2 && at.n && at.n.length > 1 ? at.n.filter((c) => close(pay(c), N)) : [];
        // "A gets 9 against Wave Through, versus -2 for Stay Put": a label after the contrast is its option, in the figure's column.
        const vlAt = vs ? /^\s+(?:for|from|with|under|by\s+(?:choosing|playing|using|picking|taking))\s+(?:the\s+|an?\s+)?/i.exec(after.slice(vs[0].length)) : null;
        // "which gives her -3 against Expedite where Robust Plan gives her -5" (real, true) is a labelled contrast too.
        const wm = vs ? null : /^(?:\s+(?:against|versus|facing|under)\s+(?:the\s+|an?\s+)?[^,;:.\d]{1,40}?)?\s*,?\s+(?:where|while|whereas)\s+(?:the\s+)?/i.exec(after);
        const wl = wm ? hits.find((h) => h.player === p && h.index === e + wm[0].length) : undefined;
        const wf = wl ? new RegExp(String.raw`^\s+(?:gives?|pays?|yields?|earns?|nets?|returns?)\s+(?:(?:[Pp]layer\s+)?${p}\s+|her\s+|him\s+|it\s+|them\s+)?${LEAD}(${NT})(?!\d|\.\d|\s*%)(?!\s*(?:,|and)\s*${LEAD}-?\d|\s*,?\s*(?:against|versus|vs\.?|facing|under|when|if|whenever)\b)`).exec(sentence.slice(wl.index + wl.length)) : null;
        // "-9 and -8" / "-8 against Inspect" after the where-label is a list or its own frame, not a contrast in this one.
        const cv = vs ? val(vs[1]) : wf ? val(wf[1]) : undefined;
        const vl0 = (vlAt && hits.find((h) => h.player === p && h.index === e + vs![0].length + vlAt[0].length)) || (wf ? wl : undefined);
        // "4 rather than −9 from Row 1 vs Row 2" (real): a pair after the contrast is respective, the contrast is the second's.
        const vl = vl0 && (hits.find((h) => h.player === p && h.option !== vl0.option && /^\s*,?\s+(?:vs\.?|versus|instead\s+of|rather\s+than|over|compared\s+(?:with|to)|and)\s+(?:the\s+|an?\s+)?$/i.test(sentence.slice(vl0.index + vl0.length, h.index))) ?? vl0);
        const vCols = vl && !at.m && at.n ? [...new Set((fitN.length ? fitN : at.n).map(([r, c]) => (p === 'A' ? c : r)))] : [];
        const mc = at.m ? [...at.m, ...(at.m2 ?? [])].map(pay) : vCols.length ? vCols.map((q) => pay(p === 'A' ? [vl!.option, q] : [q, vl!.option])) : one ? [pay(fl(one))] : fitN.length ? fitN.map((c) => pay(fl(c))) : undefined;
        // An equilibrium payoff excuses only a contrast with no option of its own (not a labelled one, not one in a pinned frame).
        const eqOk = !at.m && !vl && (!fitN.length || /^[^.;]{0,30}\b(?:equilibri|nash|stable|outcome)/i.test(after.slice(vs?.[0].length ?? 0)));
        if (cv !== undefined && !prob && (mc ? !mc.some((c) => close(cv, c)) && !(eqOk && eqPay(p, cv)) : !canPay(p, cv)))
          issues.push(`prose contrasts ${p}'s ${N} with ${cv}, but ${mc ? `the ${at.m ? 'cell it names' : 'other option there'} pays ${p} ${mc.join(' or ')}` : `no cell or equilibrium pays ${p} that`}`);
        claimCount++;
        if (always ? !cellsOf(p).every((c) => close(N, c)) : cell ? !(both ? cell.every((c) => close(N, c)) : cell.some((c) => close(N, c)) || eqPay(p, N, true)) : !canPay(p, N))
          issues.push(`prose says ${p} ${always ? 'always ' : ''}gets ${N}, but ${always ? `${p}'s cells pay ${cellsOf(p).join(' / ')}` : cell ? `the cell it names pays ${p} ${cell.join(' or ')}` : `no cell or equilibrium pays ${p} that`}`);
      }
      // (2d) K2 (real record): "Outdoor …: it gives A 5 rather than 3 for Indoor when B chooses Morning, and 1 rather than -2 for Outdoor when B
      // chooses Evening". The label after a contrast may name either figure's option, but the same one in every pair.
      if (!prob) for (const p of ['A', 'B'] as const) {
        const pr = [...sentence.matchAll(new RegExp(String.raw`(?<![\w.])(${NT})\s+(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to)|over)\s+(${NT})\s+(?:for|from|with)\s+(?:the\s+|an?\s+)?`, 'gi'))].flatMap((m) => {
          const e = (m.index ?? 0) + m[0].length, y = hits.find((h) => h.player === p && h.index <= e && h.index + h.length > e); return y ? [{ m, y, e: y.index + y.length }] : [];
        });
        const fit = pr.map(({ m, y, e }, k) => {
          const q = [...new Set(hits.filter((h) => h.player !== p && h.index >= e && h.index < (pr[k + 1]?.m.index ?? sentence.length)).map((h) => h.option))], cols = q.length === 1 ? q : ([1, 2] as const);
          const at = (n: string, w: string) => cols.some((c) => close(val(n), payoff(p, y.option, c)) && close(val(w), payoff(p, (3 - y.option) as 1 | 2, c)));
          return [at(m[2], m[1]), at(m[1], m[2])];   // the label owns the second figure / the first
        });
        // K2H: a pair is false on its own when no reading holds: neither figure is the labelled option's beside one this player can be paid, nor
        // are both the opponent's against it ("pays B 6 rather than 0 with Early"). Its column is not used: a frame may belong to the next pair.
        for (const { m, y, e } of pr) {
          const n = val(m[1]), w = val(m[2]), own = (v: number) => [1, 2].some((c) => close(v, payoff(p, y.option, c as 1 | 2)));
          const theirs = (v: number) => [1, 2].some((o) => close(v, payoff(p === 'A' ? 'B' : 'A', o as 1 | 2, y.option)));
          if (!(own(w) && canPay(p, n)) && !(own(n) && canPay(p, w)) && !(theirs(n) && theirs(w)))
            issues.push(`prose contrasts ${m[1]} with ${m[2]} at ${p}'s option ${y.option}, but no cells pay that: "${sentence.slice(m.index, e)}"`);
        }
        if (pr.length) claimCount++;
        if (fit.length > 1 && fit.every(([a, b]) => a || b) && ![0, 1].some((o) => fit.every((f) => f[o])))
          issues.push(`prose gives a contrast to the wrong option: "${pr.map((x) => sentence.slice(x.m.index, x.e)).join('" and "')}"`);
      }
      // (2c) "6 against Challenge and 9 against Settle …, compared with -6 and -2 from Delay Filing" (real): the pair is Y's, in
      // the frames' order. Unjudged before (the pair-to-frame binding was dropped); the frames are the last two in its segment.
      // Also "…, while Open Beta pays only 2 and -2" (real): the label then its unframed pair.
      const wy = [...sentence.matchAll(/\b(?:while|whereas|but)\s+(?:the\s+)?/gi)].flatMap((w) => {
        const y = hits.find((h) => h.index === (w.index ?? 0) + w[0].length);
        const v = y && new RegExp(String.raw`^\s+(?:gives?|pays?|yields?|earns?|nets?|returns?)\s+(?:(?:[Pp]layer\s+)?[AB]\s+|her\s+|him\s+|it\s+|them\s+)?${LEAD}(${NT})\s*,?\s+and\s+${LEAD}(${NT})(?!\d|\.\d|\s*%)(?!\s*,?\s*(?:against|versus|vs\.?|facing|under|when|if|whenever|respectively)\b)`, 'i').exec(sentence.slice(y.index + y.length));
        return v ? [Object.assign([w[0], v[1], v[2]], { index: w.index, y })] : [];
      });
      if (!prob) for (const m of [...sentence.matchAll(new RegExp(String.raw`(?:compared\s+(?:with|to)|versus|vs\.?|rather\s+than|instead\s+of)\s+(${NT})\s+and\s+(${NT})\s+(?:from|for|with|by)\s+(?:the\s+)?`, 'gi')), ...wy]) {
        const y = (m as { y?: LabelHit }).y ?? hits.find((h) => h.index === (m.index ?? 0) + m[0].length);
        if (!y) continue;
        const seg = Math.max(0, ...[...sentence.slice(0, m.index).matchAll(/[;:]/g)].map((b) => (b.index ?? 0) + 1));
        const fq = hits.filter((h) => h.player !== y.player && h.index >= seg && h.index < (m.index ?? 0)
          && new RegExp(String.raw`(?:${NT})\s+(?:against|versus|facing|under)\s+(?:the\s+)?$`, 'i').test(sentence.slice(seg, h.index))).slice(-2);
        if (fq.length !== 2 || fq[0].option === fq[1].option) continue;
        const want = fq.map((q) => payoff(y.player, y.option, q.option)), got = [val(m[1]), val(m[2])];
        claimCount++;
        if (!got.every((v, k) => close(v, want[k])))
          issues.push(`prose says ${y.player}'s option ${y.option} pays ${got.join(' and ')} against opponent options ${fq.map((q) => q.option).join(' and ')}, but it pays ${want.join(' and ')}`);
      }
      // (3b) "Comply Fully against Full Audit, with A at -2 and B at 3 in that cell", "(Set Up Downtown with Issue Permit at -8 for A
      // and 4 for B)" (real): that cell's payoffs, the label pair right before the figures.
      if (!mixQ && !prob) for (const m of sentence.matchAll(new RegExp(String.raw`(?:\bwith\s+)?(?:(?<![\w'’-])(?:[Pp]layer\s+)?([AB])\s+at\s+(${NT})\s*,?\s+and\s+(?:[Pp]layer\s+)?([AB])\s+at\s+(${NT})|\bat\s+(${NT})\s+for\s+(?:[Pp]layer\s+)?([AB])\s*,?\s+and\s+(${NT})\s+for\s+(?:[Pp]layer\s+)?([AB]))(?![\w'’]|\.\d|\s*%)`, 'g'))) {
        const [p1, v1, p2, v2] = m[1] ? [m[1], m[2], m[3], m[4]] : [m[6], m[5], m[8], m[7]];
        const at = m.index ?? 0, pr = hits.filter((h) => h.index + h.length <= at).slice(-2);
        if (p1 === p2 || pr.length < 2 || pr[0].player === pr[1].player || !/^\s*,?\s*$/.test(sentence.slice(pr[1].index + pr[1].length, at))
          || !/^\s*,?\s*(?:against|with|and|versus|vs\.?|facing|meeting|plus)\s+(?:the\s+|an?\s+)?$/i.test(sentence.slice(pr[0].index + pr[0].length, pr[1].index))) continue;
        const [r, c] = pr[0].player === 'A' ? [pr[0].option, pr[1].option] : [pr[1].option, pr[0].option], want = (q: string) => (q === 'A' ? cellAOf(g, r, c) : cellBOf(g, r, c));
        claimCount++;
        if (!close(val(v1), want(p1)) || !close(val(v2), want(p2)))
          issues.push(`prose gives ${p1} ${val(v1)} and ${p2} ${val(v2)} in the cell of options ${r} and ${c}, but it pays A ${cellAOf(g, r, c)} and B ${cellBOf(g, r, c)}`);
      }
      // (3) "Defect and Retreat, yielding payoffs 3 and 0": A's then B's, from the one cell named, else from some cell or equilibrium.
      if (!mixQ) for (const m of sentence.matchAll(new RegExp(String.raw`\b(?:(?:yield|giv|produc|earn|pay|leav|result)\w*\s+(?:in\s+)?|with\s+|for\s+|the\s+)(?:the\s+)?(?:resulting\s+|final\s+|equilibrium\s+|expected\s+)?(?:payoffs|scores|returns|earnings)\s+(?:of\s+|are\s+|were\s+|would\s+be\s+)?(${NT})\s+and\s+(${NT})(?!\d|\.\d|\s*\/|\s*,?\s*(?:for|to|respectively|against|from|when|if|across|under|facing|versus|vs)\b)`, 'gi'))) {
        const N = val(m[1]), M = val(m[2]);
        const at = cellsAt(m.index ?? 0, (m.index ?? 0) + m[0].length).n, named = at ? [...at.map(([r, c]) => [cellAOf(g, r, c), cellBOf(g, r, c)]), ...truthP.filter((t) => t.type !== 'pure').map((t) => [t.eA, t.eB])] : pairs;
        claimCount++;
        if (!named.some(([a, b]) => close(N, a) && close(M, b)))
          issues.push(`prose gives the payoffs ${N} and ${M}, but ${at ? `the cell it names pays ${named[0].join(' and ')}` : 'no cell or equilibrium pays that pair'}`);
      }
    }
  }

  // ZERO-SUM value signs: the two players' values must sum to zero, so a
  // sentence crediting both sides the SAME value has a sign wrong (L8 draw 65:
  // "the patrol's value of 1 and the smuggler's of 1").
  {
    const zeroSum = [[1, 1], [1, 2], [2, 1], [2, 2]].every(([r, c]) =>
      Math.abs(cellAOf(g, r as 1 | 2, c as 1 | 2) + cellBOf(g, r as 1 | 2, c as 1 | 2)) < 1e-9);
    if (zeroSum) {
      for (const sentence of text.split(/(?<=[.!?])\s+/)) {
        if (!/\b(?:value|minimax|payoffs?)\b/i.test(sentence)) continue;
        // The owner is a SHORT noun phrase of letters only. A charset that
        // allowed spaces and digits spanned "A's payoff is -9 and B" and read
        // that whole run as one owner, flagging a correct zero-sum story.
        const owned = [...sentence.matchAll(/\b(?:the\s+)?([A-Za-z][A-Za-z-]{0,18}(?:\s+[A-Za-z][A-Za-z-]{0,18})?)(?:['’]s)\s+(?:(?:expected\s+)?(?:value|payoff|score)\s+)?(?:of|is|=)\s*(-?\d+(?:\.\d+)?)/gi)]
          .map((m) => ({ who: m[1].trim().toLowerCase(), n: Number(m[2]) }));
        const distinct = owned.filter((o, i) => owned.findIndex((q) => q.who === o.who) === i);
        if (distinct.length !== 2) continue;
        claimCount++;
        if (Math.abs(distinct[0].n + distinct[1].n) > 1e-9) {
          issues.push(`prose gives ${distinct[0].who} ${distinct[0].n} and ${distinct[1].who} ${distinct[1].n} in a zero-sum game, where the two values must sum to zero`);
        }
      }
    }
  }

  // The game's CHARACTER — coordination vs anti-coordination — stated backwards.
  // This was 3 of C19's 4 wrong-shown and 4 of C18's 6, and the earlier repair
  // (more verbs for the profile parse) could not reach it, because the claim is
  // carried by a summary NOUN: "two coordination equilibria", "they fully
  // coordinate", "the strategic trade-off is coordination". Decided only when
  // the game HAS pure equilibria and they all sit on one diagonal, so the
  // character is unambiguous; games with mixed or no pure equilibria are left
  // alone (coordination framing has produced false positives before).
  {
    const pure = computeAllNE(g).filter((t) => t.type === 'pure');
    const diag = pure.filter((t) => (t.x === 1 && t.y === 1) || (t.x === 0 && t.y === 0)).length;
    const anti = pure.filter((t) => (t.x === 1 && t.y === 0) || (t.x === 0 && t.y === 1)).length;
    // "Coordination" only means something when the two players have the SAME
    // options to coordinate on. With disjoint labels (North/South vs West/East)
    // the diagonal is an artifact of the order the options happen to be listed
    // in, and "these alternatives reflect a coordination tension" is a fair
    // description of any two-equilibrium game — it flagged a training gold.
    const norm = (x?: string) => (x ?? '').trim().toLowerCase();
    const aOpts = [norm(labels?.row1), norm(labels?.row2)].filter(Boolean).sort();
    const bOpts = [norm(labels?.col1), norm(labels?.col2)].filter(Boolean).sort();
    const sharedOptions = aOpts.length === 2 && bOpts.length === 2 && aOpts[0] === bOpts[0] && aOpts[1] === bOpts[1];
    // The pure-equilibrium test cannot see a game with NO pure equilibrium —
    // C24 draw 24 shipped a false coordination claim on exactly that (a
    // zero-sum game). Best replies are defined for every game: A MATCHES when
    // its best reply mirrors B's option and MISMATCHES when it opposes.
    const brA1 = cellAOf(g, 1, 1) > cellAOf(g, 2, 1) ? 1 : cellAOf(g, 1, 1) < cellAOf(g, 2, 1) ? 2 : 0;
    const brA2 = cellAOf(g, 1, 2) > cellAOf(g, 2, 2) ? 1 : cellAOf(g, 1, 2) < cellAOf(g, 2, 2) ? 2 : 0;
    const brB1 = cellBOf(g, 1, 1) > cellBOf(g, 1, 2) ? 1 : cellBOf(g, 1, 1) < cellBOf(g, 1, 2) ? 2 : 0;
    const brB2 = cellBOf(g, 2, 1) > cellBOf(g, 2, 2) ? 1 : cellBOf(g, 2, 1) < cellBOf(g, 2, 2) ? 2 : 0;
    const aMatches = brA1 === 1 && brA2 === 2, aMismatches = brA1 === 2 && brA2 === 1;
    const bMatches = brB1 === 1 && brB2 === 2, bMismatches = brB1 === 2 && brB2 === 1;
    const allMatching = sharedOptions && ((pure.length >= 2 && diag === pure.length) || (aMatches && bMatches));
    const allMismatching = sharedOptions && ((pure.length >= 2 && anti === pure.length) || (aMismatches && bMismatches));
    // THE NO-PURE FAMILY. A previous attempt at this ("neither player matches")
    // was UNREACHABLE: with no pure equilibrium neither player has a dominant
    // strategy, so each best reply either matches or mismatches, and the
    // best-reply cycle forces EXACTLY ONE of each — verified on 30,388 sampled
    // games, zero hits (round C25 proved it structurally, not statistically).
    // What IS decidable: a game with no pure equilibrium has no coordination
    // EQUILIBRIA, so a claim about the game or its equilibria is false. Claims
    // about a player's motive ("A wants to coordinate on Stag") stay untouched,
    // because in this family exactly one player really is a matcher.
    const noPure = sharedOptions && pure.length === 0;
    if (allMatching || allMismatching || noPure) {
      // (?<!anti[- ]) is load-bearing: without it "anti-coordination" contains
      // "coordination", and this check — written to catch a FALSE character
      // claim — suppressed the TRUE one (found by round L9 probing the very
      // word the pattern is built from).
      // The adjacency also has to be loose: C20 shipped "both hunters to
      // coordinate" and "reflect perfect coordination", both near-misses of a
      // tight pattern.
      /**
       * THE COPULAR BRANCH NOW NEEDS A PLAYER SUBJECT, and the reasoning for
       * that already existed 1,550 lines up in this same file.
       *
       * `(?:are|is|were|was|both)\s+coordinat(?:ed|ive)` had no subject test at
       * all, so it fired on any passive with the word in it. Measured by
       * RED-GATE over 9,497 descriptions x 200 matrices, this rule is the ONLY
       * thing in `validateProseDirections` with any reach on claim-free
       * descriptions, and its entire measured behaviour there was THREE hits,
       * all on that branch, all with a subject that is a thing in the world:
       *
       *   "how the season's extraction work IS COORDINATED around the corridor"
       *   "high-value fabric orders ARE COORDINATED across the mill"
       *   "The two operations ARE COORDINATED, and the resulting schedules…"
       *
       * `ABSTRACT_COORD` above already reached the right conclusion for the
       * same word — "gating on 'coordinate' itself has 11.9% precision … 7.6% of
       * local draws rejected merely for containing the JOB TITLE 'coordinator'"
       * — and requires an abstract-PLAYER subject bridged to the verb. The
       * reasoning was applied in one screen and not in the other.
       *
       * The objection to a subject test on a passive is that a passive has no
       * agent. True, and beside the point: what the SURFACE subject is decides
       * what the sentence is ABOUT, and "the work is coordinated" is not about
       * the players. So the branch keeps the copula and requires a player noun
       * in front of it. "The players are coordinated at both pure equilibria" —
       * a real claim a model could write about a game where they are not —
       * still fires, as do "both are coordinated" and "the two are coordinated".
       *
       * THE SUBJECT LIST COVERS THE GAME'S OWN OBJECTS, NOT ONLY ITS PARTIES,
       * and that was found by a fixture rather than by reasoning: this file's
       * own suite asserts that "The equilibria are coordinative" must be caught,
       * and a parties-only list went blind to it. Equilibria, outcomes, corners,
       * profiles, choices, moves, strategies and picks all name the game; work,
       * orders, operations and schedules name the world.
       *
       * The third example is ARGUABLE ("the two operations") and is killed by
       * this narrowing. Recorded as a judgement call rather than as a fact: with
       * no reroll on the report path a false positive deletes a story, so the
       * arguable case is resolved toward accepting.
       *
       * Exposure is bounded by `sharedOptions`, 13.5% of draws, so the rate
       * inside the exposed population was 3/1,281 = 0.23%.
       */
      const COORD = /(?<!anti[- ])\b(?:coordinat(?:ion|ed|ive)\s+(?:equilibri(?:um|a)|game|problem|outcomes?|corners?|succeeds?|works?|holds?|type|style|like|pair(?:ing)?s?|trade-?offs?|tensions?|on\b|benefits?|gains?)|(?:players|sides|firms|parties|hunters|operators|growers|both|they|the\s+two|equilibri(?:um|a)|outcomes?|corners?|profiles?|choices?|moves?|strategies|picks)\s+(?:are|is|were|was)\s+coordinat(?:ed|ive)|(?:fully|successfully|perfectly|both)\s+(?:\w+\s+){0,3}?coordinat\w+|coordinate\s+on|trade-?off\s+is\s+coordination|(?:reflect|show|represent|mean)s?\s+(?:\w+\s+){0,2}?coordination|(?:perfect|complete|full|total)\s+coordination|matching\s+equilibri(?:um|a)|both\s+(?:players|sides|firms|hunters)\s+choose\s+the\s+same)\b/i;
      const ANTI = /\b(?:anti[- ]?coordination|mismatch\w*\s+(?:equilibri(?:um|a)|outcomes?|corners?)|opposite\s+choices|must\s+differ|choose\s+differently)\b/i;
      // The negation must attach to the CHARACTER claim, not merely appear in
      // the sentence: C21 draw 66 shipped a false coordination claim whose
      // sentence also said the players "prefer not to deviate", and a
      // sentence-wide guard threw the true flag away.
      const NEG = /\b(?:not|never|no|isn['’]t|aren['’]t|rather\s+than|instead\s+of|despite|hardly|far\s+from|anything\s+but|nothing\s+like)\s+(?:\w+\s+){0,2}?(?:coordinat\w*|match\w*|mismatch\w*|anti-?coordination)/i;
      // Four of C22's five defects were this ONE rule losing to typography:
      // "coordinated", "coordination-type", "coordination-style" and curly
      // quotes around "coordination" all reached the screen. Normalising quotes
      // and hyphens before matching costs nothing and closes all four at once.
      // Normalisation has now cut BOTH ways and each direction was found by a
      // round rather than by me:
      //   - deleting apostrophes turned "isn't" into "isnt", so the negation
      //     guard stopped matching and a TRUE "this isn't a coordination game"
      //     was withheld (C23);
      //   - turning every hyphen into a space split "co-ordination" into
      //     "co ordination", invisible to a rule matching "coordination" (L12).
      // So: quotation marks are dropped, curly apostrophes are mapped to
      // straight ones rather than deleted, and BOTH hyphen readings are tested —
      // hyphen-as-space for "coordination-style", hyphen-as-nothing for
      // "co-ordination". A sentence is judged if EITHER reading trips the rule,
      // and exempted if EITHER reading trips the negation guard.
      const base = (t: string) => t.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d"]/g, '');
      const variants = (t: string) => {
        const b = base(t);
        return [b.replace(/[-\u2010-\u2015]/g, ' ').replace(/\s+/g, ' '), b.replace(/[-\u2010-\u2015]/g, '')];
      };
      for (const raw of text.split(/(?<=[.!?])\s+/)) {
        const forms = variants(raw);
        if (forms.some((f) => NEG.test(f))) continue;
        const GAME_LEVEL = /(?<!anti[- ])\b(?:coordinat(?:ion|ed|ive)\s+(?:equilibri(?:um|a)|game|problem|outcomes?|corners?|pair(?:ing)?s?)|matching\s+equilibri(?:um|a))\b/i;
        if (noPure && forms.some((f) => GAME_LEVEL.test(f))) {
          claimCount++;
          issues.push(`prose calls this a coordination game, but it has no pure equilibrium at all`);
          break;
        }
        if (allMismatching && forms.some((f) => COORD.test(f))) {
          claimCount++;
          issues.push(`prose calls this a coordination game, but every pure equilibrium sits on a MISmatched pair`);
          break;
        }
        if (allMatching && forms.some((f) => ANTI.test(f))) {
          claimCount++;
          issues.push(`prose calls this an anti-coordination game, but every pure equilibrium sits on a matching pair`);
          break;
        }
      }
    }
  }

  // A stated SPLIT must sum to 1. C20 draw 72 shipped "B uses the same
  // two-fifths/two-fifths split", which is 4/5 of a probability distribution —
  // decidable without knowing which option is which, so it works even in games
  // where both players share their option words.
  {
    const WORDF: Record<string, number> = { half: 0.5, third: 1 / 3, quarter: 0.25, fifth: 0.2, sixth: 1 / 6, eighth: 0.125, tenth: 0.1 };
    const NUMW: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
    const one = String.raw`(?:(one|two|three|four|five|six|seven|eight|nine)[-\s])?(half|third|quarter|fifth|sixth|eighth|tenth)s?`;
    const parse = (n: string | undefined, unit: string) => (n ? NUMW[n.toLowerCase()] : 1) * WORDF[unit.toLowerCase()];
    // J5 (2 real records): "the North Corridor with probability three-fifths and the South Corridor with probability one-fifth", "mixes between X
    // and Y with probability 0.333 each": one player's two options, so the figures sum to 1.
    const VAL = String.raw`(?:${one}|(0?\.\d+|\d\s*/\s*\d+)(?![\d%/]))`, val = (n?: string, u?: string, d?: string) => { if (u) return parse(n, u); const [a, b] = d!.split('/').map(Number); return b ? a / b : a; };
    for (const ls of [[labels?.row1, labels?.row2, 'Row'], [labels?.col1, labels?.col2, 'Col']]) {
      if (!ls[0]?.trim() || !ls[1]?.trim() || ls[0].trim().toLowerCase() === ls[1].trim().toLowerCase()) continue;
      const [p1, p2] = [1, 2].map((k) => `(?:${labelPattern(ls[k - 1]!)}|${ls[2]}\\s+${k}\\b)`);
      for (const [x, y] of [[p1, p2], [p2, p1]]) {
        for (const m of text.matchAll(new RegExp(String.raw`${x}\s+with\s+(?:an?\s+)?probability\s+(?:of\s+)?${VAL}\s+(?:and|but)\s+${y}\s+with\s+(?:an?\s+)?probability\s+(?:of\s+)?${VAL}(?![-\w])`, 'gi'))) {
          const a = val(m[1], m[2], m[3]), b = val(m[4], m[5], m[6]); if (!m[2] && !m[5]) continue;   // two decimals: the check below
          claimCount++; if (Math.abs(a + b - 1) > 5e-3) issues.push(`prose gives one player's two options probabilities that sum to ${(a + b).toFixed(3)}, not 1: "${m[0]}"`);
        }
        for (const m of text.matchAll(new RegExp(String.raw`\b(?:mix\w*|randomi\w*|split\w*)\s+(?:between\s+)?${x}\s+and\s+${y}\s*,?\s+(?:with|at)\s+(?:an?\s+)?probabilit(?:y|ies)\s+(?:of\s+)?${VAL}\s+(?:on\s+|for\s+)?each\b`, 'gi'))) {
          const v = val(m[1], m[2], m[3]); claimCount++; if (Math.abs(2 * v - 1) > 5e-3) issues.push(`prose gives each of one player's two options probability ${+v.toFixed(4)}, which sum to ${(2 * v).toFixed(3)}, not 1`);
        }
      }
    }
    const SPLIT = new RegExp(String.raw`\b${one}\s*(?:/|\s+(?:and|to|vs\.?|versus)\s+)\s*${one}\s+(?:split|mix|mixture|odds)\b`, 'gi');
    for (const m of text.matchAll(SPLIT)) {
      const a = parse(m[1], m[2]), b = parse(m[3], m[4]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      claimCount++;
      if (Math.abs(a + b - 1) > 1e-6) {
        issues.push(`prose states a ${m[0].trim()} whose two probabilities sum to ${(a + b).toFixed(3)}, not 1`);
      }
    }
  }

  // A player's two stated probabilities must sum to 1. The word-fraction form
  // is checked above; this is the DECIMAL form, and it catches a typo class the
  // per-label probability check cannot: C21 draw 59 shipped "Pay Toll with
  // probability 0.9412 and Ford River with probability 0.0598", where each
  // number is close enough to an equilibrium value to pass individually but the
  // pair sums to 1.001. Only judged when both numbers attach to the SAME
  // player's two options, so a cross-player pair is never added up.
  {
    const PAIR = /\bwith\s+probability\s+(0?\.\d+|1(?:\.0+)?|0)\b[^.;]{0,40}?\band\b[^.;]{0,40}?\bwith\s+probability\s+(0?\.\d+|1(?:\.0+)?|0)\b/gi;
    for (const sentence of text.split(/(?<=[.!?])\s+|;\s*/)) {
      for (const m of sentence.matchAll(PAIR)) {
        const hits = findLabels(sentence, sets).filter((h) => h.index >= (m.index ?? 0) - 40 && h.index <= (m.index ?? 0) + m[0].length);
        let players = new Set(hits.map((h) => h.player));
        let options = new Set(hits.map((h) => h.option));
        // On games where both players share option words the scenario labels are
        // dropped as ambiguous, so there are no hits and this check quietly did
        // NOTHING — in exactly the games where every mixture defect of the
        // campaign has occurred (found by round L13). When the sentence names
        // the player, its own two options resolve unambiguously.
        if (!players.size) {
          const named = /\b(?:player\s+|firm\s+)?([AB])\s+(?:plays?|uses?|chooses?|picks?|mixes?)\b/i.exec(sentence);
          const who = named?.[1]?.toUpperCase() as 'A' | 'B' | undefined;
          // G5: the second figure is the other player's when that player is named between the two.
          if (who && !new RegExp(String.raw`\b(?:${who === 'A' ? 'B' : 'A'}|(?:opponent|rival|other)\w*)\b`).test(m[0])) {
            const own = who === 'A' ? [labels?.row1, labels?.row2] : [labels?.col1, labels?.col2];
            const seen = new Set<1 | 2>();
            own.forEach((lab, i) => { if (lab && new RegExp(labelPattern(lab), 'i').test(sentence)) seen.add((i + 1) as 1 | 2); });
            if (seen.size === 2) { players = new Set([who]); options = seen; }
          }
        }
        if (players.size !== 1 || options.size !== 2) continue;      // must be ONE player's TWO options
        const a = Number(m[1]), b = Number(m[2]);
        claimCount++;
        if (Math.abs(a + b - 1) > 5e-4) {
          issues.push(`prose gives ${[...players][0]}'s two options probabilities ${a} and ${b}, which sum to ${(a + b).toFixed(4)}, not 1`);
        }
      }
    }
  }

  // RUNG 2's NUMBER-COVERAGE CHECK WAS BUILT AND REVERTED (round C27).
  // The premise was that a number cannot be paraphrased, so checking that every
  // figure in the prose EXISTS in the game would resist the synonym evasion that
  // defeated rung 1. Measured live it was worthless and harmful:
  //   catch rate on numeric defects 0/1, live precision 0/2, and it CAUSED TWO
  //   CORRECT-WITHHELD — supplied option labels carrying a numeral ("Pay 60
  //   Credits", "Bid 12") are not game figures, so it suppressed two entirely
  //   true paragraphs.
  // The reason it caught nothing is the important part: the defects are not
  // INVENTED figures, they are correctly-valued figures attached to the WRONG
  // CLAIM. The round's one numeric defect said "Row 2 with probability 0" where
  // the dominant row carries 1 — both 0 and 1 are legitimate figures for that
  // game, so existence-checking can never see it. Assignment, not existence, is
  // where the error lives, and assignment cannot be checked without reading the
  // sentence — which is the hard problem rung 2 was meant to sidestep.
  // It also had a 28% blind spot: a sentence-final figure was never scanned,
  // because the regex lookahead rejects a digit followed by a full stop.

  // Tie LOCATION ("it ties A when B chooses Targeted", "the organizer is tied
  // to the Main Stage when the manager chooses the Evening Show", "with Local
  // route, A is tied between the two repairs" — L4 draws 4, 5, 11x2, 7b). The
  // model routinely has the tie and the strict preference both right in its
  // declarations and then attaches the word to the wrong column, often
  // contradicting the next clause. Read CLAUSE by clause (a neighbouring
  // clause's "against X" is not this clause's frame), with the frame allowed on
  // either side of the tie word.
  {
    // S26e: "equally attractive / well off", "pay (A) the same" are tie words too; "tied down/up/to" is not.
    const TIE_WORD = /\b(?:ties?(?!-?\s*break)|tied(?!\s+(?:\w+ly\s+)?(?:down|up|to)\b)|breaks?\s+even|(?<!\bat\s+least\s+)(?<!\bor\s+)(?:(?:just|exactly|every\s+bit)\s+)?as\s+(?:good|well)\b|equally\s+(?:good|well|attractive|valuable|profitable|desirable|appealing|happy|content|satisfied)|no\s+different|the\s+same\s+(?:payoff|score|amount|return|result)s?|(?:pays?|gives?|earns?|yields?|gets?|receives?|returns?)\s+(?:(?:player\s+)?[AB]\s+|it\s+|them\s+)?(?:exactly\s+)?the\s+same)\b/i;
    const FRAME = /\b(?:when|if|against|versus|vs\.?|facing|whenever|with|under|at|unless|except(?:ing)?|barring|excluding)\b/gi;
    const MIXY = /\b(?:probabilit\w*|mix\w*|randomi\w*|indifferent\s+between|so\s+that|(?:leaves?|holds?|keeps?|makes?|renders?)(?!\s*(?:[.,;!?]|$)))\b|\d\.\d|%/i;   // S26e: not "the choice B makes."
    for (const clause of text.split(/(?<=[.!?])\s+|;\s*|,\s*(?=while\b|whereas\b|but\b)|\bbut\b|\bwhile\b|\bwhereas\b/i)) {
      if (MIXY.test(clause)) continue;
      // "away from those ties", "these ties make several corners stable": the
      // word is a NOUN referring back to ties already established, not a claim
      // that a tie sits at the option this clause frames. S25: nor is a tie excluded ("barring a tie", "except in a tie") or a
      // tie-break supposed ("if there is a tie, B picks X"); one supposed AT an option ("if there is a tie at X") still is.
      const tie = [...clause.matchAll(new RegExp(TIE_WORD.source, 'gi'))].find((t) => !/(?:\b(?:those|these|such|the|its|his|her|their|both|two|no|any|of|from|beyond)\s+)$/i.test(clause.slice(0, t.index))
        && !/\b(?:barring|excluding|except|save|short\s+of|without|outside\s+of|apart\s+from|aside\s+from|other\s+than)\s+(?:(?:for|in|at)\s+)?(?:an?\s+|any\s+)?$/i.test(clause.slice(0, t.index))
        && !(/\b(?:in\s+(?:case|the\s+event)\s+of|(?:if|unless|should|in\s+case)\s+there\s+(?:is|are|were|was|be))\s+(?:an?\s+|any\s+)?$/i.test(clause.slice(0, t.index))
          && !/^\w*\s+(?:at|against|versus|vs\.?|facing|when|if|with|under|for)\b/i.test(clause.slice(t.index))));
      if (!tie || (/\bas\s+well$/i.test(tie[0]) && !/\b(?:does|do|did|is|are|be|fares?|performs?)\s+(?:(?:not|never|also|still|always|just|exactly)\s+)*$/i.test(clause.slice(0, tie.index)))) continue;   // "as well as" joining items is not a payoff tie
      const hits = complHits(clause, findLabels(clause, sets)), tieAt = tie.index ?? 0, pre = clause.slice(0, tieAt);   // S26e: "unless B plays X" names X'
      if (/\b(?:hardly|scarcely|barely)\s+(?:\w+\s+)?$/i.test(pre)) continue;   // unread, as S26a's "hardly better"
      const neg = /(?:\b(?:not|never|no\s+longer)|n['’]t)\s+(?:\w+\s+){0,2}$/i.test(pre);   // S26e: a denial of the tie
      // Frame → the option it names: the label starting within ~25 chars after it.
      const framed: { hit: LabelHit; at: number }[] = [];
      for (const f of clause.matchAll(FRAME)) {
        const fEnd = (f.index ?? 0) + f[0].length;
        const h = hits.find((x) => x.index >= fEnd - 1 && x.index <= fEnd + 25);
        // "equally well off with X or Y": the tied pair itself, not a frame; "at / under" frame only a label right after them
        if (h && /^with$/i.test(f[0]) && hits.some((o) => o.player === h.player && o.option !== h.option && /^\s*,?\s*(?:or|and)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(h.index + h.length, o.index)))) continue;
        if (h && /^(?:at|under)$/i.test(f[0]) && !/^\s*(?:the\s+|an?\s+)?$/i.test(clause.slice(fEnd, h.index))) continue;
        if (h) framed.push({ hit: h, at: f.index ?? 0 });
      }
      if (!framed.length) {
        // S26e: no frame. The tied player: a letter in or right after the tie phrase ("pay A the same", "tie for A"), else the
        // subject letter before it, else the player whose labels no whether-frame holds. Its pair: both its labels, "its two
        // routes", "either option", or a bare "X ties". Judged as S26b: both-ways, false if a column does not tie; else false if
        // one option wins both columns; a denial, false only if both columns tie. Any other (unread) frame word: unjudged.
        const BW = /\b(?:whether|regardless\s+of|irrespective\s+of|no\s+matter|whatever|whichever|(?:for|against|under)\s+(?:either|each|every|any)|against\s+both)\b[^,;]*/gi;
        const bws = [...clause.matchAll(BW)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length]), inBw = (h: LabelHit) => bws.some(([s, e]) => h.index >= s && h.index < e);
        if (/\b(?:when|whenever|if|once|against|versus|vs\.?|facing|after|given|under|unless|except\w*|barring|excluding|save|until|since|because)\b/i.test(bws.reduceRight((t, [s, e]) => t.slice(0, s) + t.slice(e), clause))) continue;
        const tail = clause.slice(tieAt + tie[0].length), r1 = /\b([AB])\s+(?:exactly\s+)?the\s+same$/.exec(tie[0])?.[1] ?? /^\s*(?:\w+\s+)?(?:for|to)\s+(?:player\s+)?([AB])\b(?!['’])/.exec(tail)?.[1];
        const subj = [...clause.matchAll(/(?<![\w’'])(?:player\s+)?([AB])(?=['’]s\s|\s*,|\s+(?!(?:chooses|plays|picks|uses|selects|takes|does|is\s+playing)\b)\w)/g)]
          .filter((m) => (m.index ?? 0) < tieAt && !/\b(?:whether|when|if|once|against|unless|for|of|than|to|by|from|that)\s+$/i.test(pre.slice(0, m.index))).pop()?.[1];
        const fp = [...new Set(hits.filter(inBw).map((h) => h.player))], who = (r1 ?? subj ?? (fp.length === 1 && hits.every(inBw) ? (fp[0] === 'A' ? 'B' : 'A') : !bws.length && new Set(hits.map((h) => h.player)).size === 1 ? hits[0]?.player : undefined)) as 'A' | 'B' | undefined;
        if (!who) continue;
        const mine = hits.filter((h) => h.player === who), bw = bws.length > 0 && hits.every((h) => h.player === who || inBw(h));
        const N = String.raw`(?!(?:of|ways?|sides?|players?|parties|firms?|cases?|columns?|rows?|outcomes?|cells?|equilibri\w*|payoffs?|times?|scores?|results?|returns?)\b)[a-z]{3,}`;
        const pair = mine.length ? new Set(mine.map((h) => h.option)).size === 2 : new RegExp(String.raw`\b(?:(?:its|their|his|her|the|(?:player\s+)?${who}['’]s)\s+(?:[\w’'-]+\s+)?two\s+${N}|(?:its|(?:player\s+)?${who}['’]s)\s+${N}s|both\s+${N}s|either\s+(?:of\s+(?:its|(?:player\s+)?${who}['’]s)\s+)?${N}(?!['’]))\b`, 'i').test(clause)
          || (/^tie[sd]?$/i.test(tie[0]) && !/^\s+(?:with|to|down|up)\b/i.test(tail) && !/\bit\s+$/i.test(pre));
        if (!pair || (hits.length > mine.length && !bw)) continue;
        claimCount++;
        const d = ([1, 2] as const).map((q) => payoff(who, 1, q) - payoff(who, 2, q)), nm = (t: string) => t.replace(/_+(?:\s*(?:and|or)\s+(?:the\s+)?_+)?\s*/g, '');
        const q = bw || PINNED.test(nm(blank(clause, hits)).replace(/\bwith\s*(?=[.!?]?\s*$)/i, '')) ? 0 : everTie(nm(blank(clause, hits).slice(0, tieAt)), '');
        if (q ? everBad(q, d) : neg ? d.every((x) => x === 0) : bw ? d.some((x) => x !== 0) : d.every((x) => x > 0) || d.every((x) => x < 0))
          issues.push(`prose says ${who}'s options ${neg ? 'never tie' : `tie${bw ? ' against every opponent option' : ''}`} with no single frame, but ${describe(who, 1, 1)}; ${describe(who, 1, 2)}`);
        continue;
      }
      // S20c: a frame in the tie's own conjunct wins ("does better with Deep against Open and ties … against Closed"
      // frames the tie at Closed); "between X and Y" is not a conjunct boundary.
      const own = framed.filter((f) => !/\band\b/i.test(clause.slice(Math.min(f.at, tieAt), Math.max(f.at, tieAt)).replace(/\bbetween\b[^,;]*?\band\b/gi, '')));
      if (own.length) framed.splice(0, framed.length, ...own);
      framed.sort((x, y) => Math.abs(x.at - tieAt) - Math.abs(y.at - tieAt));
      const opp = framed[0].hit;
      // Who is tied: an explicit player letter next to the tie word wins, then
      // the nearest label belonging to the other player, then the complement.
      // Letters inside the framed phrase ("when B chooses Targeted") name the
      // OPPONENT, not the tied player; the tied player is the nearest letter
      // outside it — subject before the verb ("A gains nothing … its two plans
      // tie") or object right after it ("it ties A when …").
      const frameStart = framed[0].at, frameEnd2 = framed[0].hit.index + framed[0].hit.length;
      let letter: 'A' | 'B' | undefined;
      let bestD = Infinity;
      for (const lm of clause.matchAll(/\b(?:player\s+)?([AB])\b/g)) {
        const at = lm.index ?? 0;
        if (at >= frameStart && at <= frameEnd2) continue;
        const d = Math.abs(at - tieAt);
        if (d < bestD) { bestD = d; letter = lm[1] as 'A' | 'B'; }
      }
      // A named player that IS the framed player means the clause is talking
      // about that player's own options ("once B does so A gains nothing by
      // switching because its two plans tie" frames A) — not a claim about the
      // opponent, and not resolvable here; leave it alone rather than guess.
      if (letter && letter === opp.player) continue;
      const others = hits.filter((h) => h.player !== opp.player && h !== opp);
      const who: 'A' | 'B' = letter ?? (others.length ? others[others.length - 1].player : (opp.player === 'A' ? 'B' : 'A'));
      if (who === opp.player) continue;
      claimCount++;
      // S26e: "tie when B plays X three quarters of the time" is a tie at that mix (as S19e's "indifferent when …").
      const q = frameMix(clause, opp), fq = q && (opp.option === 1 ? q : [1 - q[1], 1 - q[0], q[2], 1 - q[4], 1 - q[3]] as typeof q);
      if (fq) {
        const [q0, q1] = neg ? [fq[3], fq[4]] : [fq[0], fq[1]], z = (v: number) => Math.abs(v) <= 1e-12;
        const d0 = q0 * (payoff(who, 1, 1) - payoff(who, 2, 1)) + (1 - q0) * (payoff(who, 1, 2) - payoff(who, 2, 2)), d1 = q1 * (payoff(who, 1, 1) - payoff(who, 2, 1)) + (1 - q1) * (payoff(who, 1, 2) - payoff(who, 2, 2));
        if (neg ? z(d0) && z(d1) : fq[2] ? !(z(d0) && z(d1)) : (d0 > 1e-12 && d1 > 1e-12) || (d0 < -1e-12 && d1 < -1e-12))
          issues.push(`prose says ${who}'s options ${neg ? 'do not tie' : 'tie'} when the opponent's option 1 has probability ${[q0, q1].map((x) => +x.toFixed(4)).join(' to ')}, but there they differ by ${+d0.toFixed(3)} to ${+d1.toFixed(3)}`);
        continue;
      }
      const p1 = who === 'A' ? cellAOf(g, 1, opp.option) : cellBOf(g, opp.option, 1);
      const p2 = who === 'A' ? cellAOf(g, 2, opp.option) : cellBOf(g, opp.option, 2);
      if ((Math.abs(p1 - p2) > 1e-9) !== neg) {
        issues.push(neg ? `prose denies a tie for ${who} against opponent option ${opp.option}, but ${who}'s two options pay ${p1} vs ${p2} there`
          : `prose says ${who} ties against opponent option ${opp.option}, but ${who}'s two options pay ${p1} vs ${p2} there — a strict preference`);
      }
    }
  }

  // S22: a verbless "; against Q, Y" / "; Y against Q" (Y a bare label) continues the previous claim: rejoined so it is judged.
  // S23: also after ". — : ( while"; fillers ("though", "then", "it is", "instead") dropped, the rejoined text is the canonical
  // "against Q, Y" / "Y against Q". Any other part after — : ( or while is put back exactly as written.
  const fragOf = (p: string): string | null => {
    // "; against Q', too" / "; the same holds against Q'" / "; it does against Q' too": the previous claim's second frame.
    const x = /^(?:(?:and|but)\s+)?((?:(?:the\s+)?same\s+(?:holds|is\s+true|goes|applies)\s+|it\s+(?:also\s+)?does\s+(?:so\s+)?)?(?:also\s+)?(?:against|versus|vs\.?|facing|when|if)\s+[^,;]*?)(\s*,?\s*(?:too|as\s+well|alike))?[\s.!?]*$/i.exec(p), xh = x ? findLabels(x[1], sets) : [];
    if (x && (x[2] || /^(?:the\s+)?same|^it\b|^also\b/i.test(x[1])) && xh.length === 1 && xh[0].index + xh[0].length === x[1].length) return `and ${x[1]}`;
    const FR = String.raw`((?:against|versus|vs\.?|facing|when|if)\s+[^,;]*?)`, y = new RegExp(String.raw`^(?:(?:and|but)\s+)?(?:it\s+(?:does|did)(?:\s+not|n['’]t)(?:\s+do\s+so)?\s+${FR}|${FR},\s*(?:though,?\s+)?(?:it\s+(?:does|did)(?:\s+not|n['’]t)|not\s+so))[\s.!?]*$`, 'i').exec(p), yf = y?.[1] ?? y?.[2], yh = yf ? findLabels(yf, sets) : [];
    if (yf && yh.length === 1 && yh[0].index + yh[0].length === yf.length) return `but not ${yf}`;   // "; it does not against Q'" denies it there
    const t = p.replace(/(?:\s*,?\s*\b(?:instead|too|though|however|as\s+well))?[\s).!?]*$/i, ''), hs = findLabels(t, sets), z = hs[hs.length - 1], a = hs[0];
    if (!z || z.index + z.length !== t.length) return null;
    const f = /^(?:(?:and|but|yet)\s*,?\s+)?(?:(?:however|though|meanwhile|conversely|by\s+contrast|in\s+contrast|on\s+the\s+other\s+hand),?\s+)?((?:against|when|if|facing|versus|vs\.?|once|after|given|with)\b[^,;]*?),\s*(?:(?:though|however|instead|by\s+contrast),\s*)?(?:then\s+|it\s+is\s+|it['’]s\s+)?(?:with\s+|by\s+choosing\s+)?(?:the\s+|an?\s+)?$/i.exec(t.slice(0, z.index));
    if (f) return `${f[1]}, ${t.slice(z.index)}`;
    const l = hs.length === 2 && /^(?:(?:and|but|yet)\s*,?\s+)?(?:the\s+|an?\s+)?$/i.test(t.slice(0, a.index)) ? /^\s*,?\s*((?:against|when|if|facing|versus|vs\.?)\b[^,;]*)$/i.exec(t.slice(a.index + a.length)) : null;
    return l ? `${t.slice(a.index, a.index + a.length)} ${l[1]}` : null;
  };
  const parts = text.split(/((?<=[.!?])\s+|;\s+|\s*—\s*|\s+–\s+|:\s+|\s+\(|,?\s+(?:while|whereas)\s+)/i), sentences: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const frag = i > 0 ? fragOf(parts[i]) : null;
    if (frag) sentences[sentences.length - 1] = sentences[sentences.length - 1].replace(/[.!?]\s*$/, '') + '; ' + frag;
    else if (i > 0 && !/^(?:\s+|;\s+)$/.test(parts[i - 1])) sentences[sentences.length - 1] += parts[i - 1] + parts[i];
    else sentences.push(parts[i]);
  }
  let carry: Claim | null = null;   // the previous sentence's last claim: "… Defect. Against Q, it pays …" binds "it" to it
  for (const sentence of sentences) {
    let sentLast: Claim | null = null;
    // Explicit profile predicates carry their own polarity; mixtures and unrelated denials must not turn into pure pairs.
    if (/\b(?:equilibri(?:um|a)|stable\s+(?:corner|outcome|pair)s?|rests?\s+at|settles?\s+(?:at|on)|coordination|coordinate\s+on|corner)\b/i.test(sentence)) {
      const sh = findLabels(sentence, sets);
      const PAIR_JOIN = /^\s*(?:with|and|while|&|\+|paired\s+with|alongside|[–—/-])\s*(?:the\s+|an?\s+)?(?:(?:player\s+)?[AB]\s+|(?:player\s+)?[AB]['’]s\s+|the\s+\w+\s+)?(?:(?:choos|us|play|pick|select|tak|adopt|go)\w*\s+(?:the\s+|an?\s+|with\s+)?)?$/i;
      for (let k = 0; k + 1 < sh.length; k++) {
        const a = sh[k], b = sh[k + 1];
        if (a.player === b.player) continue;
        const between = sentence.slice(a.index + a.length, b.index);
        const tuple = /\(\s*$/.test(sentence.slice(0, a.index)) && /^\s*,\s*$/.test(between) && /^\s*\)/.test(sentence.slice(b.index + b.length));
        if (between.length > 45 || (!tuple && !PAIR_JOIN.test(between))) continue;
        const predicate = /^(?:\s*\))?\s+(?:is|are|remains|stays|isn['’]t|aren['’]t)\s+(?:not\s+)?(?:an?\s+)?(?:pure(?:-strategy)?\s+)?(?:nash\s+)?equilibri(?:um|a)\b/i.exec(sentence.slice(b.index + b.length));
        const front = tuple ? /\b(?:the\s+)?(?:pure\s+|nash\s+)?equilibrium\s+(?:is|isn['’]t)\s+(?:not\s+)?(?:the\s+)?(?:profile\s+|pair\s+)?\(\s*$/i.exec(sentence.slice(0, a.index)) : null;
        if (tuple && !predicate && !front) continue;
        if (predicate && /^\s+(?:if|provided|assuming|only\s+if)\b/i.test(sentence.slice(b.index + b.length + predicate[0].length))) continue;
        const denied = /\bnot\b|n['’]t\b/i.test(predicate?.[0] ?? front?.[0] ?? '');
        if (!predicate && !front && (/^\s+(?:is|are)\s+(?:one\s+)?(?:possible|reachable)\s+outcome\b/i.test(sentence.slice(b.index + b.length)) || /\b(?:no|not|never|isn['’]t|aren['’]t|fails?|would\s+not|cannot|can['’]t|neither|away\s+from|probabilit\w*|mixes|mixture|mixing|randomi\w*|weight\w*|percent\w*|of\s+the\s+time)\b/i.test(sentence))) continue;
        // The first label must itself be an outcome word's object, not a frame:
        // "… A chooses X and B chooses Y" / "… : X with Y" — not "against X and Y".
        const beforeA = sentence.slice(Math.max(0, a.index - 30), a.index);
        if (/\b(?:against|versus|vs\.?|when|if|whether|prefers?|favou?rs?|better|best|between)\b[^,;:]*$/i.test(beforeA)) continue;
        const row = (a.player === 'A' ? a : b).option, col = (a.player === 'B' ? a : b).option;
        // J2R: "… A earns 1 rather than the 3 it gets at X/Y": X/Y is the other outcome, and pays the second figure.
        const away = /(?<![\d.])(-?\d+(?:\.\d+)?)(?:\s+(?:at|in)\s+(?:the|this|that)\s+(?:\w+\s+)?(?:equilibrium|outcome))?\s*,?\s+(?:rather\s+than|instead\s+of)\s+(?:the\s+)?(-?\d+(?:\.\d+)?)\s[^.;,:]*\b(?:at|with|in)\s+(?:the\s+)?$/i.exec(sentence.slice(0, a.index));
        if (away && [cellAOf, cellBOf].some((pay) => pay(g, row, col) === Number(away[2]) && computeAllNE(g).some((e) => e.type === 'pure' && pay(g, 2 - e.x, 2 - e.y) === Number(away[1])))) continue;
        // "…, although both would earn more at X/Y": the outcome both would leave the equilibrium for, checked as that.
        if (/\b(?:both|each|they)\b[^.;:]*\bwould\b[^.;:]*\b(?:more|better|higher)\b[^.;:,]*\b(?:at|with|in|from)\s+(?:the\s+)?$/i.test(sentence.slice(0, a.index)) && computeAllNE(g).some((e) => e.type === 'pure' && [cellAOf, cellBOf].every((pay) => pay(g, row, col) > pay(g, 2 - e.x, 2 - e.y)))) continue;
        claimCount++;
        if (isPureNE(row, col) === denied) {
          issues.push(denied ? `prose denies (Row ${row}, Col ${col}) is an equilibrium, but neither player gains by switching` : `prose presents (Row ${row}, Col ${col}) as an equilibrium, but it is not: A pays ${cellAOf(g, row, col)} vs ${cellAOf(g, (3 - row) as 1 | 2, col)} switching rows, B pays ${cellBOf(g, row, col)} vs ${cellBOf(g, row, (3 - col) as 1 | 2)} switching columns`);
        }
        k++; // a pair consumes both labels: "X with Y and Z with W" never pairs Y with Z
      }
    }
    // S23: "A prefers X while B plays Y." — a bare "while <player> plays <label>" ending the sentence is the frame of a clause that
    // names none of that player's options: rejoined, not split off.
    const clauses: string[] = [];
    for (const p of sentence.split(/(\s+(?:while|whereas)\s+)/i)) {
      const k = clauses.length, ph = findLabels(p, sets), m = /^(?:player\s+)?([AB])\s+(?:plays|chooses|picks|uses|takes|selects|is\s+playing)\s+(?:the\s+|an?\s+)?/i.exec(p);
      if (k >= 2 && m && ph.length === 1 && ph[0].player === m[1] && ph[0].index === m[0].length && /^[.!?]?\s*$/.test(p.slice(ph[0].index + ph[0].length))
        && /^\s+while\s+$/i.test(clauses[k - 1]) && !findLabels(clauses[k - 2], sets).some((o) => o.player === m[1])) clauses[k - 2] += clauses.pop()! + p;
      else clauses.push(p);
    }
    for (let k = clauses.length - 2; k > 0; k -= 2) clauses.splice(k, 1);
    for (const clause of clauses) {
      const hits = findLabels(clause, sets);
      // S26j: "A is indifferent between its two options" (no label) is still S26f's claim; every other judge needs a label.
      if (!hits.length && !/\bindifferent\b/i.test(clause)) continue;
      // Complement words inside a label ("Avoid", "Stay Away") are the option's name: tested on the clause with labels blanked.
      const bare = hits.reduce((t, h) => t.slice(0, h.index) + '_'.repeat(h.length) + t.slice(h.index + h.length), clause);
      // S21: a deviation that names its target ("B gains by switching to the South Depot whether …", real, false on a tie) is a
      // preference claim on that label: still judged here.
      if (DEVIATE_RE.test(clause) && !hits.some((h) => /\b(?:switch(?:ing)?|mov(?:e|ing)|deviat(?:e|ing)|chang(?:e|ing))\s+to\s+(?:the\s+|an?\s+|its\s+|their\s+)?$/i.test(clause.slice(0, h.index)))) continue;

      // Indifference: "indifferent between X and Y [against/when/whether Z]".
      // Indifference INDUCED by the opponent's mixture ("A mixes at 0.25 so
      // that B is indifferent between …", "B's mix leaves A indifferent") is
      // a statement about the equilibrium, not about a pure opponent option —
      // skipped, never judged against a single column/row.
      const MIXING = /\b(?:probabilit\w*|mix\w*|randomi\w*|odds|fraction\w*|percent\w*|half|third|quarter|so\s+that|makes?|leaves?|holds?|keeps?|renders?)\b|\d\.\d|%/i;
      // S19e: indifference under a stated opponent mix ("A is indifferent when B plays X 1 time in 2") holds only where
      // the player's options tie; its frame is the nearest mixed opponent label in its own segment, else the last before.
      // A bound must hold throughout; a denial ("is not indifferent") is false only at a tie on the stated figure itself.
      let segFrom = 0;
      for (const ia of clause.matchAll(/\b(?:(?:[Pp]layer\s+)?(?<p1>[AB])\s+(?:is|becomes|would\s+be|will\s+be|stays|remains|was)(?<n1>n['’]t)?\s+(?<n2>(?:not|never|no\s+longer)\s+)?(?:\w+\s+)?|(?:makes?|leaves?|keeps?|renders?|making|leaving|keeping)\s+(?:[Pp]layer\s+)?(?<p2>[AB])\s+)indifferent\b/g)) {
        const pl = (ia.groups!.p1 ?? ia.groups!.p2) as 'A' | 'B', at = ia.index ?? 0, iEnd = at + ia[0].length, segEnd = iEnd + (/[,;]|\b(?:but|and)\b/.exec(clause.slice(iEnd))?.index ?? clause.length - iEnd);
        const lead = clause.slice(segFrom, at), cut = [...lead.matchAll(/;|\b(?:but|while|whereas|though|although|yet)\b|(?<!\bor\s+)\bso\b/gi)].pop(), leadFrom = segFrom + (cut ? (cut.index ?? 0) + cut[0].length : 0);
        segFrom = segEnd;
        const mixOf = (h: LabelHit) => { const q = frameMix(clause, h); return q && (h.option === 1 ? q : [1 - q[1], 1 - q[0], q[2], 1 - q[4], 1 - q[3]] as typeof q); };
        const opp = hits.filter((h) => h.player !== pl), trail = opp.filter((h) => h.index >= iEnd && h.index < segEnd);
        // The lead frames only after a frame word ("If B plays X 50% of the time, A is indifferent"), never a bare fact,
        // unless it is the cause ("B playing X half the time leaves A indifferent").
        const lead2 = opp.filter((h) => h.index >= leadFrom && h.index < at && (ia.groups!.p2 || /\b(?:if|when|whenever|suppose|supposing|given|once|facing|against|versus|should|were|at|under|with)\b/i.test(clause.slice(leadFrom, h.index))));
        const fr = trail.length ? trail.map(mixOf).find(Boolean) : lead2.map(mixOf).filter(Boolean).pop();
        if (!fr || COMPL.test(clause.slice(leadFrom, segEnd))) continue;
        claimCount++;
        const neg = !!(ia.groups?.n1 || ia.groups?.n2), [q0, q1] = neg ? [fr[3], fr[4]] : [fr[0], fr[1]];
        const d = (q: number) => q * (payoff(pl, 1, 1) - payoff(pl, 2, 1)) + (1 - q) * (payoff(pl, 1, 2) - payoff(pl, 2, 2)), d0 = d(q0), d1 = d(q1), z = (v: number) => Math.abs(v) <= 1e-12;
        if (neg ? z(d0) && z(d1) : fr[2] ? !(z(d0) && z(d1)) : (d0 > 1e-12 && d1 > 1e-12) || (d0 < -1e-12 && d1 < -1e-12))
          issues.push(`prose says ${pl} is ${neg ? 'not ' : ''}indifferent when the opponent's option 1 has probability ${[q0, q1].map((q) => +q.toFixed(4)).join(' to ')}, but there ${pl}'s option 1 vs option 2 differ by ${+d0.toFixed(3)} to ${+d1.toFixed(3)}`);
      }
      // H1: "always / never indifferent [between …]": judged here, whatever follows ("…, so A can mix freely").
      const ever = [...clause.matchAll(/\bindifferent\b/gi)].some((im) => {
        const at = im.index ?? 0, b = blank(clause, hits), ob = /^\s+between\s+(?:(?:the|its|their|his|her|(?:player\s+)?[AB]['’]s)\s+)?(?:_+\s+(?:and|or)\s+(?:the\s+)?_+|(?:\w+\s+){0,2}(?:options?|actions?|moves?|choices?|strateg(?:y|ies)|two))/i.exec(b.slice(at + 11));
        const q = everTie(b.slice(0, at), b.slice(at + 11 + (ob?.[0].length ?? 0))), own = [...new Set(hits.filter((h) => h.index > at && h.index < at + 11 + (ob?.[0].length ?? 0)).map((h) => h.player))];
        const P = (own[0] ?? /(?<![\w’'])(?:[Pp]layer\s+)?([AB])\s+(?:\w+\s+){0,3}$/.exec(b.slice(0, at))?.[1]) as 'A' | 'B' | undefined;
        if (!q || !P || own.length > 1) return false;
        claimCount++;
        if (everBad(q, ([1, 2] as const).map((o) => payoff(P, 1, o) - payoff(P, 2, o)))) issues.push(`prose says ${P} is ${q === 1 ? 'always' : 'never'} indifferent, but ${describe(P, 1, 1)}; ${describe(P, 1, 2)}`);
        return true;
      });
      // S26f: a labelless indifference ("B is indifferent against X", "against X, the inspector is indifferent between the gates")
      // ties the subject's options: judged at a pure opponent frame (complements flipped), on both columns under a both-ways
      // frame, else existentially (S26b; letter subject, no frame word). The subject is a letter, else the player opposite the
      // frame. A named pair is the INDIFF block's below, a mixed frame S19e's above; an unread frame word leaves it unjudged.
      const noMix = clause.search(NO_MIX) >= 0;
      if (!ever && !noMix && !MIXING.test(clause)) for (const im of clause.matchAll(/\bindifferent\b/gi)) {
        const at = im.index ?? 0, ob = /^\s+between\s+[^,;:]*?(?=\s+(?:against|versus|vs\.?|facing|when|whenever|if|once|under|with|given|whether|regardless|irrespective|no\s+matter|whatever|whichever|for|unless|except\w*|so|because|since|and|but|or|while|whereas|at)\b|[,;:.!?)—–]|$)/i.exec(clause.slice(at + 11)), oEnd = at + 11 + (ob?.[0].length ?? 0);
        if (hits.some((h) => h.index >= at && h.index < oEnd)) continue;
        const pre = clause.slice(0, at), cm = [...pre.matchAll(/[;:—–]|\b(?:but|and|while|whereas|though|although|yet|so|because|since|which|where|that)\b/gi)].pop(), from = cm ? (cm.index ?? 0) + cm[0].length : 0;
        const stop = clause.slice(oEnd).search(/[,;:—–(]|\b(?:but|and|while|whereas|so|because|since|which|though|although|yet)\b/i), to = stop < 0 ? clause.length : oEnd + stop;
        if (/\b(?:hardly|scarcely|barely)\s+(?:\w+\s+)?$/i.test(pre)) continue;
        // "there is no flat shelf where A is indifferent" (real, true): a denied existence governs its relative clause.
        const neg = /(?:\b(?:not|never|no\s+longer)|n['’]t)\s+(?:\w+\s+){0,2}$/i.test(pre)
          || /\b(?:no|nowhere|without|not\s+(?:a|an|any))\b[^,;:.]{0,50}?\b(?:where|wherein|in\s+which|at\s+which|on\s+which|that|when)\s+(?:(?:player\s+)?[AB]|it|they)\s+(?:is|becomes|would\s+be|will\s+be|stays|remains|was|seems|appears)\s+(?:\w+\s+){0,2}$/i.test(pre), letter = /(?<![\w’'])(?:player\s+)?([AB])\s+(?:is|isn['’]t|becomes|would\s+be|will\s+be|stays|remains|was|wasn['’]t|seems|appears)\s+(?:\w+\s+){0,3}$/.exec(clause.slice(from, at))?.[1] as 'A' | 'B' | undefined;
        const seg = (t: string) => t.slice(0, Math.max(0, at - from)) + ' '.repeat(oEnd - at) + t.slice(oEnd - from, to - from), segT = seg(blank(clause, hits).slice(from));
        const FW = /\b(?:against|versus|vs\.?|facing|under|with|given|at|when|whenever|if|once|after|unless|until|provided|except\w*|barring|excluding)\b/i;
        const fr = complHits(clause, hits).filter((h) => h.index >= from && h.index < to && !(h.index >= at && h.index < oEnd)
          && new RegExp(String.raw`(?:\b(?:against|versus|vs\.?|facing|under|with|given|at|(?:when|whenever|if|once|after|unless|until|provided)\b(?!\s+(?:choosing|using|playing|picking|selecting|taking)\b)[^,;]{0,40}?)|${EXC})\s+(?:the\s+|an?\s+)?$`, 'i').test(clause.slice(Math.max(from, h.index - 60), h.index)));
        const fp = [...new Set(fr.map((h) => h.player))], who = letter ?? (fp.length === 1 ? (fp[0] === 'A' ? 'B' : 'A') : undefined);
        // "A is indifferent whether B plays Advance or Retreat": the opponent's labels in a both-ways frame are that frame.
        const bwH = hits.filter((h) => h.player !== who && h.index >= from && h.index < to && !fr.includes(h) && !frameMix(clause, h)
          && /\b(?:whether|regardless\s+of\s+whether|no\s+matter\s+whether)\b[^,;]{0,40}?(?:\bor\s+)?(?:the\s+|an?\s+)?$/i.test(clause.slice(Math.max(from, h.index - 60), h.index)));
        if (!who || fp.length > 1 || fp[0] === who || fr.length + bwH.length < hits.filter((h) => h.index >= from && h.index < to).length || fr.some((h) => frameMix(clause, h))) continue;
        const bw = /\b(?:whether|regardless|irrespective|no\s+matter|whatever|whichever|(?:for|against|under|at)\s+(?:either|each|every|any|both|all))\b/i.test(segT) , d = ([1, 2] as const).map((q) => payoff(who, 1, q) - payoff(who, 2, q));
        if (!fr.length && !bw && (!letter || FW.test(segT) || /\b(?:if|unless|whether|were|neither|nor|no|nobody|none|suppose\w*)\b/i.test(clause.slice(from, at)))) continue;
        claimCount++;
        const T = bw ? [1, 2] : [...new Set(fr.map((h) => h.option))], bad = fr.length || bw ? (neg ? T.every((q) => d[q - 1] === 0) && !bw || (bw && d.every((x) => x === 0)) : T.some((q) => d[q - 1] !== 0)) : neg ? d.every((x) => x === 0) : d.every((x) => x > 0) || d.every((x) => x < 0);
        if (bad) issues.push(`prose says ${who} is ${neg ? 'not ' : ''}indifferent${T.length && (fr.length || bw) ? ` against opponent option ${T.join(' and ')}` : ''}, but ${describe(who, 1, 1)}; ${describe(who, 1, 2)}`);
      }
      // S26j: under a mix word ("leaves a flat shelf where A becomes indifferent") the claim is that SOME mix ties the subject's
      // options: false when one strictly beats the other in both columns. Affirmed, unhedged forms only (0/3183 real hits).
      if (!noMix && MIXING.test(clause)) for (const im of clause.matchAll(/(?:(?<![\w’'])(?:player\s+)?([AB])\s+(?:is|becomes|stays|remains|was)\s+(?:\w+\s+){0,2}|\b(?:makes?|leaves?|keeps?|renders?|making|leaving|keeping)\s+(?:player\s+)?([AB])\s+(?:\w+\s+)?)indifferent\b/g)) {
        const P = (im[1] ?? im[2]) as 'A' | 'B', d = ([1, 2] as const).map((q) => payoff(P, 1, q) - payoff(P, 2, q));
        if (/\b(?:not|never|no|nobody|nothing|none|neither|nor|cannot|without|if|were|would|could|might|suppos\w*|unless|whether|impossible|fails?|outside|only|hardly|scarcely|barely)\b|n['’]t\b/i.test(clause.slice(0, (im.index ?? 0) + im[0].length))) continue;
        claimCount++;
        if (d.every((x) => x > 0) || d.every((x) => x < 0)) issues.push(`prose says some mix leaves ${P} indifferent, but ${describe(P, 1, 1)}; ${describe(P, 1, 2)}`);
      }
      // G7: a tie at EVERY mix needs both columns level; a tie at NO mix is false where one mix levels them.
      for (const [re, none] of [[NO_MIX, true], [ANY_MIX, false]] as const) for (const qm of clause.matchAll(re)) {
        const G = qm.groups!, P = (G.p1 ?? G.p2 ?? G.p3 ?? G.p4) as 'A' | 'B', neg = none || !!G.neg;
        if (!/[AB]/.test(P) || (G.neg && !/\bany\b/i.test(qm[0])) || /\b(?:if|unless|suppose)\b/i.test(clause.slice(0, qm.index))) continue;   // "not indifferent at every mix": at some, or at none?
        claimCount++;
        const d = ([1, 2] as const).map((o) => payoff(P, 1, o) - payoff(P, 2, o)), flat = d.every((x) => x === 0);
        if (neg ? flat || d[0] * d[1] < 0 : !flat) issues.push(`prose says ${P} is indifferent at ${neg ? 'no' : 'every'} mix, but ${describe(P, 1, 1)}; ${describe(P, 1, 2)}`);
      }
      if (!hits.length) continue;
      const ind = INDIFF.exec(clause);
      if (ind && (ever || noMix)) continue;
      if (ind && MIXING.test(blank(clause, hits))) continue;   // "Hold Firm" is a name, not "holds B indifferent"
      if (ind) {
        claimCount++;
        const after = hits.filter((h) => h.index > ind.index + ind[0].length);
        const own = after.filter((h) => h.player === after[0]?.player).slice(0, 2);
        const adjacent = own.length === 2
          && /^\s*(?:the\s+|an?\s+|its\s+)?$/i.test(clause.slice(ind.index + ind[0].length, own[0].index))
          && /^\s*(?:,\s*)?(?:and|or)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(own[0].index + own[0].length, own[1].index));
        if (adjacent && own[0].option !== own[1].option) {
          const player = own[0].player;
          // Opponent frame for the indifference claim: from the second own
          // label to the next separator (a later "but prefers X against Y"
          // is a different claim).
          const winStart = own[1].index + own[1].length;
          const rest = clause.slice(winStart);
          const sep = SEP.exec(rest)?.index ?? rest.length;
          const winEnd = winStart + sep;
          const leadText = clause.slice(0, ind.index);
          const leadCut = Math.max(leadText.lastIndexOf(' but '), leadText.lastIndexOf(' and '), leadText.lastIndexOf('; '), leadText.lastIndexOf(' while '));
          const leadOppsI = hits.filter((h) => h.player !== player && h.index > leadCut && h.index < ind.index).map((h) => h.option);
          const trailOppsI = hits.filter((h) => h.player !== player && h.index >= winStart && h.index < winEnd).map((h) => h.option);
          const opps = leadOppsI.length ? leadOppsI : trailOppsI;
          const targets: (1 | 2)[] = opps.length ? [...new Set(opps)] : (BOTH_WAYS.test(rest.slice(0, sep)) || (/\b(?:whatever|whichever|regardless|irrespective|no\s+matter)\b/i.test(leadText.slice(Math.max(0, leadCut))) && !/\bequilibri/i.test(clause)) ? [1, 2] : []);
          // S26c: "is not / never / no longer indifferent" denies the tie; unframed, a tie is false only if one option wins both
          // columns (no mix levels them), a denial only if both columns tie (S26b's existential reading).
          const neg = /(?:\b(?:not|never|no\s+longer)|n['’]t)\s+(?:\w+\s+){0,2}$/i.test(leadText), d = ([1, 2] as const).map((q) => payoff(player, 1, q) - payoff(player, 2, q));
          if (/\b(?:hardly|scarcely|barely)\s+(?:\w+\s+)?$/i.test(leadText)) continue;   // unread, as S26a's "hardly better"
          for (const opp of targets) {
            if ((payoff(player, 1, opp) === payoff(player, 2, opp)) === neg) {
              issues.push(neg ? `prose denies a tie that holds: ${describe(player, 1, opp)}` : `prose says ${player} is indifferent against opponent option ${opp}, but ${describe(player, 1, opp)} — a strict preference`);
            }
          }
          if (!targets.length && (neg ? d.every((x) => x === 0) : d.every((x) => x > 0) || d.every((x) => x < 0)))
            issues.push(`prose says ${player} is ${neg ? 'never' : ''} indifferent with no frame, but ${describe(player, 1, 1)}; ${describe(player, 1, 2)}`.replace(' is  ', ' is '));
        }
        continue;
      }

      // Claim anchors: a label next to a preference verb, or an elliptical
      // continuation ("… but Y against Q", "… but Y or Z against Q").
      const claims: Claim[] = [], used = new Set<LabelHit>();
      // S23: "Defect against Advance is better (for A)", "Defect, when B plays Retreat, is worse": a frame between the label and its
      // predicate. Judged on that frame (c.fr); the frame's own label anchors nothing. A predicate outside the vocabulary
      // ("Defect against Advance would pay only 0") is a statement of its own, never an ellipsis of the previous claim.
      const FX = /^\s*,?\s*(?:against|versus|vs\.?|facing|when|whenever|if|once)\s+(?:(?:player\s+)?[AB]\s+(?:plays|chooses|picks|uses|takes|selects)\s+)?(?:(?:player\s+)?[AB]['’]s\s+)?(?:the\s+|an?\s+)?$/i;
      const framed = (h: LabelHit) => {   // "against Advance and/or Retreat" frames both
        const f = hits.find((o) => o.player !== h.player && o.index > h.index + h.length && FX.test(clause.slice(h.index + h.length, o.index)));
        const g = f && hits.find((o) => o.player === f.player && o.option !== f.option && /^\s*,?\s*(?:and|or)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(f.index + f.length, o.index)));
        return f && (g ? { f, l: g, fr: [1, 2] as (1 | 2)[] } : { f, l: f, fr: [f.option] });
      };
      for (const h of hits) {
        if (used.has(h)) continue;
        const before = clause.slice(0, h.index);
        const afterText = clause.slice(h.index + h.length);
        const tail = before.slice(-40);
        let verbBefore = STRICT_BEFORE.exec(tail);
        // "does better matching Track Early to Early Launch" (real): a gerund phrase spanning a label is a pairing, not a choice.
        if (verbBefore && /\b(?:better|best)\b/i.test(verbBefore[0]) && hits.some((o) => o !== h && o.index >= before.length - tail.length + verbBefore!.index && o.index < h.index)) verbBefore = null;
        // "… boosting effects makes hiding the spotlight best" — the label after
        // makes/renders/leaves is the choice when "best/better" follows it.
        if (!verbBefore) {
          const mk = /\b(?:makes?|making|renders?|leaves?)\s+(?:the\s+|an?\s+)?$/i.exec(tail);
          if (mk && /^\s+(?:the\s+)?(?:best|better|optimal)\b/i.test(afterText)) verbBefore = mk;
          // S28: "A likes X better/more/best" ranks X; "likes X more often" is a frequency.
          const lk = /\b(?:likes?|liked|liking)\s+(?:the\s+|an?\s+)?$/i.exec(tail);
          if (!verbBefore && lk && /^\s+(?:(?:much|far|a\s+lot|rather)\s+)?(?:better|more|best)\b(?!\s+(?:often|frequently|of\s+the\s+time))/i.test(afterText)) verbBefore = lk;
        }
        if (!verbBefore && /^\s+as\s+(?:(?:its|their|the|an?)\s+)?(?:(?:strictly\s+)?dominant\s+strategy|best\s+(?:reply|response))\b/i.test(afterText)) verbBefore = /\bha(?:s|ve)\s+$/i.exec(tail);
        // "<actor> is best with X" (no option label right before the verb) names X as the choice;
        // "<label> is better with Y" (label before the verb) is a frame — handled by STRICT_AFTER.
        if (!verbBefore) {
          const m = /\b(?:is|are|was|were)\s+(?:\w+\s+)?(?:better|best)\s+(?:off\s+)?with\s+(?:the\s+|an?\s+)?$/i.exec(tail);
          if (m) {
            const verbAt = before.length - tail.length + m.index;
            const labelBeforeVerb = hits.some((o) => o.index + o.length <= verbAt && o.index + o.length >= verbAt - 3);
            if (!labelBeforeVerb) verbBefore = m;
          }
        }
        // S21: "would rather <verb> X" (real: "B would rather Integrate than Stay Separate when A pilots", on a tie). The verb slot is
        // lowercase and never an opponent-facing verb ("would rather face X", "rather B choose X" are wishes about the other side).
        if (!verbBefore) {
          verbBefore = /\b[Ww]ould\s+(?:much\s+)?rather\s+(?:not\s+|never\s+)?(?:(?!(?:than|it|they|he|she|them|player|see|face|meet|have|let|watch|encounter|get)\b)[a-z][\w’'-]*\s+){0,2}$/.exec(tail);
        }
        // S21: "A should avoid X" names the worse option; "B never chooses X" denies X. COMPL skips "avoid" only in the frame.
        // S24: and so do the other avoidance verbs ("A should shun X", "B rules out X", "A refrains from X").
        if (!verbBefore) verbBefore = /\b(?:(?:should|would|will|must|to|tends?\s+to)\s+(?:avoid(?:ing)?|shun|eschew|forgo|reject|abandon|(?:refrain|abstain)\s+from|steer\s+clear\s+of|rule\s+out|give\s+up(?:\s+on)?|stop\s+(?:playing|using|choosing|picking)|(?:decline|refuse)\s+to\s+(?:play|use|choose|pick|select))|(?:avoids|shuns|eschews|forgoes|rejects|abandons|(?:refrains|abstains)\s+from|steers\s+clear\s+of|rules\s+out|gives\s+up(?:\s+on)?|stops\s+(?:playing|using|choosing|picking)|(?:declines|refuses)\s+to\s+(?:play|use|choose|pick|select)))\s+(?:the\s+|an?\s+)?$|\b(?:never|(?:would|will|does|do|should|must)\s+not|(?:would|does|do|should)n['’]t|won['’]t)\s+(?:choose|chooses|pick|picks|play|plays|select|selects|use|uses)\s+(?:the\s+|an?\s+)?$/i.exec(tail);
        // S22: "A will choose X if B plays Y" / "A should play X, not Z, against Y" is a choice claim (present-tense "chooses" is not:
        // an equilibrium report says it at a tie).
        if (!verbBefore) verbBefore = /\b(?:would|will|should|must)\s+(?:always\s+|then\s+|still\s+)?(?:choose|pick|play|select|use)\s+(?:the\s+|an?\s+)?$/i.exec(tail);
        let vAt = verbBefore ? before.length - tail.length + verbBefore.index : -1;
        if (!verbBefore) { const w = before.slice(-90); verbBefore = STRICT_BEST.exec(w) ?? GETS.exec(w); if (verbBefore) vAt = before.length - w.length + verbBefore.index; }
        if (verbBefore && /\b(?:whether|depending\s+on|on\s+whether)\b[^,;]{0,40}$/i.test(before)) continue;   // "…depends on whether A favors X or Y"
        // S21: "A prefers Advance" / "A would rather face Advance" (Advance is B's) is A's wish about B's move, not B's preference.
        if (verbBefore && /\b(?:[Pp]layer\s+)?([AB])\s+(?:(?:also|still|then|now|likewise|clearly|strictly|really|always|thus|therefore|instead|however|would|will|should|must|does|do|tends?\s+to),?\s+)*$/.exec(before.slice(0, vAt))?.[1] === (h.player === 'A' ? 'B' : 'A')) continue;
        // S23: "Once A commits to X, B prefers Y" — an action verb under once/when/if names a FRAME for the other player's claim.
        if (verbBefore && /^\s*(?:(?:does|do|did|will|would)(?:\s+not|n['’]t)\s+(?:choose|pick|play|select|use)\s|(?:never|won['’]t)\s+(?:choose|pick|play|select|use)s?\s|(?:avoids|shuns|eschews|forgoes|rejects|abandons|(?:refrains|abstains)\s+from|steers\s+clear\s+of|rules\s+out|gives\s+up|stops\s+playing|(?:declines|refuses)\s+to\s+play)\s|opts?\s+for|(?:is\s+|are\s+)?(?:pinned|locked)\s+(?:to|into)|settles?\s+on|commits?\s+to|go(?:es)?\s+(?:for|with)|stick(?:s|ing)?\s+(?:with|to)|leans?\s+to|gravitates?\s+to|(?:is|are)\s+(?:drawn|pushed|pulled)\s+to)/i.test(verbBefore[0])
          && /\b(?:once|when|whenever|if|after|as\s+soon\s+as|as\s+long\s+as|so\s+long\s+as|provided|until|should|while|unless)\s+(?:(?:player\s+)?[AB]|it|they|he|she|the\s+[\w’'-]+(?:\s+[\w’'-]+)?)\s+(?:(?:is|has|then|already|finally|instead|now|never|always|still)\s+)*$/i.test(before.slice(0, vAt))) continue;
        if (verbBefore) {   // "would rather not X" names the worse option: an inversion, not a denial
          // S24: a frame inside "B's best reply, when A does not play X, is" is the window's (flipped there), not a denial.
          const vb = verbBefore[0].replace(/\b(?:to|against|versus|facing|when|if|unless|(?:except|save)\s+(?:when|if|against))\s+[^,;:]{1,40}?\s*,?\s+(?=(?:here\s+|then\s+)?(?:is|becomes|remains|would\s+be)\s)/i, '');
          const gap = before.slice(0, vAt), pol = new RegExp(String.raw`\b(?:rather\s+(?:not|never)|${CMPVB})\b`, 'i').test(vb) ? { neg: NEG_GAP.test(gap), inv: true } : polar(vb, gap);
          claims.push({ own: h, start: vAt, end: h.index + h.length, kind: 'strict', ...pol, ...(/^\s+as\s+(?:(?:its|their|the|an?)\s+)?best\s+(?:reply|response)\b/i.test(afterText) ? { weak: true } : {}) }); continue;
        }
        const fh = framed(h), ft = fh ? clause.slice(fh.l.index + fh.l.length).replace(/^\s*(?:,|:\s*it\b)/i, '') : '';
        if (fh && !BYX.test(ft)) {
          const g1 = GIVES.exec(ft), v = WEAK_AFTER.exec(ft) ?? STRICT_AFTER.exec(ft) ?? STRICT_AFTER_DESIRE.exec(ft) ?? AFTER_CMP.exec(ft) ?? (g1 && !/\bleaves?\b/.test(g1[0]) ? g1 : null);
          const fv = v ? null : FIG.exec(ft);
          if (fv) { used.add(fh.f).add(fh.l); claims.push({ own: h, start: h.index, end: clause.length - ft.length + fv[0].length, kind: 'strict', ...(fv[3] === undefined ? { fig: +fv[2] } : +fv[2] < +fv[3] ? { inv: true } : {}), rcp: fv[1] === (h.player === 'A' ? 'B' : 'A'), fr: fh.fr }); continue; }
          if (v && !(/^\s*(?:does|do)\b/i.test(v[0]) && BYX.test(ft.slice(v[0].length)))) {
            const n = NARM.exec(ft), r = n?.[1] ?? (v === g1 ? g1.groups?.rcp?.replace(/^[Pp]layer\s+/, '') : undefined) ?? /^\s*(?:\w+\s+){0,2}?for\s+(?:player\s+)?([AB])\b(?!['’])/.exec(ft.slice(v[0].length))?.[1];
            used.add(fh.f).add(fh.l); claims.push({ own: h, start: h.index, end: clause.length - ft.length + v[0].length, kind: 'strict', ...polar(v[0], ''), ...(n?.[3] !== undefined && +n[2] < +n[3] ? { inv: true } : {}), rcp: r === (h.player === 'A' ? 'B' : 'A'), fr: fh.fr }); continue;
          }
        }
        // "leaves A more exposed" is no payoff comparison: "leaves" counts only as "leaves A better/worse off".
        const g0 = GIVES.exec(afterText), gv = g0 && /\bleaves?\b/.test(g0[0]) && !/\b(?:better|worse)\s+off\b/i.test(afterText.slice(0, g0[0].length + 4)) ? null : g0;
        const rcp = gv?.groups?.rcp?.replace(/^[Pp]layer\s+/, '');
        // "Express gives B a better result" names the OTHER player's payoff: not a preference claim (two real, both garbled).
        // S21: "switching to X helps A" / "… hurts A": the label is the claim; a named other player is not this one's preference.
        // S22: "Moving to X against Q would cost A", "If A switches to X against Q, its payoff falls" (the switcher's own payoff).
        const sw = /\b(?:switching|moving|deviating|changing)\s+to\s+(?:the\s+|an?\s+)?$/i.test(tail) ? /^(?:\s+(?:against|when|if|versus|facing|once)\s+[^,;]{1,40}?)?\s*,?\s*(?:(?:would|will|does|do|can)(?:\s+not|n['’]t)?\s+)?(?:helps?|benefits?|hurts?|harms?|costs?)(?=\s+(?:(?:player\s+)?(?<r>[AB])\b|it\b|them\b))/i.exec(afterText)
          : new RegExp(`\\b(?:if|when|once|should)\\s+(?:(?:player\\s+)?${h.player}|it|they)\\s+(?:switch(?:es)?|moves?|deviates?|changes?)\\s+to\\s+(?:the\\s+|an?\\s+)?$`, 'i').test(tail)
            ? /^(?:\s+(?:against|when|if|versus|facing|once)\s+[^,;]{1,40}?)?\s*,?\s*(?:then\s+)?(?:(?:its|their|his|her|(?:player\s+)?(?<r>[AB])['’]s)\s+)payoff\s+(?:(?:would|will)\s+)?(?:rises?|increases?|goes\s+up|go\s+up|improves?|grows?|falls?|drops?|decreases?|goes\s+down|go\s+down|shrinks?)\b/i.exec(afterText) : null;
        if (sw && (!sw.groups?.r || sw.groups.r === h.player)) { claims.push({ own: h, start: h.index, end: h.index + h.length, kind: 'strict', neg: /\bnot\b|n['’]t/i.test(sw[0]), inv: /\b(?:hurts?|harms?|costs?|falls?|drops?|decreases?|down|shrinks?)\b/i.test(sw[0]) }); continue; }
        // S22: the label's own relative clause or a pronoun after a colon carries the claim ("Defect, which is better against Q",
        // "Hub is B's dominant choice: it does better whether …"). The bridge is skipped, then the same vocabulary applies.
        // A bare "X: it …" binds "it" to X only when X is its clause's subject ("… than a Rapid Release: it is better" means the winner).
        const bm = /^(\s+(?:is|remains)\s+[^:;.,]{0,40}?\b(?:dominant|choice|strategy|option|move|pick|plan)\b)?\s*(?:,\s*(which)|[:—–]\s*it)(?=\s)/i.exec(afterText);
        const bridge = bm && (bm[1] || bm[2] || /(?:^|[.;:!?—–]\s*|,\s*(?:and|but|while|whereas)\s+|,\s*)(?:(?:the|a|an)\s+|(?:player\s+)?[AB]['’]s\s+|(?:the\s+)?[\w’'-]+['’]s\s+)?$/i.test(before)) ? bm[0].length : 0;
        const aft = afterText.slice(bridge);
        const hasPayoff = /^\s*(?:ha(?:s|ve)|does(?:\s+not|n['’]t)?\s+have)\s+(?:a|the)\s+(?:higher|better|lower|worse)\s+payoff\b/i.exec(aft);
        const verbAfter0 = hasPayoff ?? WEAK_AFTER.exec(aft) ?? STRICT_AFTER.exec(aft) ?? STRICT_AFTER_DESIRE.exec(aft) ?? (bridge ? null : gv) ?? AFTER_CMP.exec(aft);
        const verbAfter = verbAfter0 && bridge ? Object.assign([afterText.slice(0, bridge) + verbAfter0[0]], { index: 0 }) as unknown as RegExpExecArray : verbAfter0;
        // S22: "Defect is better for B" / "Defect gives B more" (Defect is A's) compares B's payoffs across A's two options:
        // judged on B's payoff, never read as A's preference (S20b skipped the GIVES form; a garbled one now gets judged too).
        const other = h.player === 'A' ? 'B' : 'A', forP = verbAfter && /^\s*(?:\w+\s+){0,2}?for\s+(?:player\s+)?([AB])\b(?!['’])/.exec(afterText.slice(verbAfter[0].length))?.[1];
        // The numeric arm ("Defect pays B 2 rather than 0") names its recipient and its polarity in the figures: lower first = inverted.
        const nArm = verbAfter0 && NARM.exec(verbAfter0 === gv ? aft : aft.slice(verbAfter0.index));
        const xr = verbAfter === null ? false : (verbAfter0 === gv && rcp === other) || forP === other || nArm?.[1] === other;
        const nInv = nArm?.[3] !== undefined && Number(nArm[2]) < Number(nArm[3]);
        // S22: "A picks X against Q because it pays more" — the pronoun's comparison is the claim; the frame stays in the trail.
        const bc = verbAfter || claims.length || !/\b(?:picks?|chooses?|plays?|uses?|selects?|takes?|goes\s+with|opts\s+for)\s+(?:the\s+|an?\s+)?$/i.test(tail) ? null : /^[^,;.]{0,50}?,?\s+(?:because|since|as)\s+it\s+(?:(?:does|do)(?:\s+not|n['’]t)\s+)?(?:pays?|gives?|earns?|yields?|does|is|nets?)\s+(?:(?:player\s+)?(?<r>[AB])\s+)?(?:(?:strictly|clearly|much|far)\s+)?(?:more|better|higher|less|worse|lower)\b/i.exec(afterText);
        if (bc && (!bc.groups?.r || bc.groups.r === h.player) && !hits.some((o) => o.player === h.player && o.index > h.index && o.index < h.index + h.length + bc[0].length)) { claims.push({ own: h, start: h.index, end: h.index + h.length, kind: 'strict', ...polar(bc[0].replace(/^[^,;.]{0,50}?(?=,?\s+(?:because|since|as)\s)/i, ''), '') }); continue; }
        if (verbAfter && /^\s*(?:does|do)\b/i.test(verbAfter[0]) && BYX.test(afterText.slice(verbAfter[0].length))) { /* "X does better with Y": Y is the claim, anchored via STRICT_BEFORE */ }
        else if (verbAfter) { claims.push({ own: h, start: h.index, end: h.index + h.length + verbAfter[0].length, kind: 'strict', ...polar(verbAfter0![0], ''), ...(nInv ? { inv: true } : {}), rcp: xr }); continue; }
        // Elliptical continuation of the previous claim: "… but Y against Q",
        // "…, against Q Y" — a same-side label after a separator, with no
        // other same-side label since that separator.
        const prev = claims[claims.length - 1];
        if (prev && h.player === prev.own.player && h.index > prev.end) {
          const sepMatches = [...before.matchAll(new RegExp(SEP.source, 'gi'))];
          let lastSep = sepMatches.length ? sepMatches[sepMatches.length - 1] : null;
          // S22: "…, and against Q, Y" — the frame's own comma cuts it off; the segment starts at the separator before it.
          const pSep = sepMatches.length > 1 ? sepMatches[sepMatches.length - 2] : null;
          if (lastSep?.[0] === ',' && pSep && (pSep.index ?? 0) >= prev.end && /^,\s*(?:with\s+|by\s+choosing\s+)?(?:the\s+|an?\s+)?$/.test(before.slice(lastSep.index ?? 0)) && /^\s*(?:[,.;:!?)]|$)/.test(afterText)
            && /^[\s,]*(?:against|versus|vs\.?|when|if|once|facing|after|given|with|(?:(?:regardless|irrespective)\s+of\s+|no\s+matter\s+)?whether)\b[^,;]*$/i.test(before.slice((pSep.index ?? 0) + pSep[0].length, lastSep.index))) lastSep = pSep;
          const segStart = lastSep && (lastSep.index ?? 0) >= prev.end ? (lastSep.index ?? 0) : -1;
          if (segStart >= 0) {
            const seg = before.slice(segStart);
            const otherOwn = hits.some((o) => o !== h && o.player === h.player && o.index >= segStart && o.index < h.index);
            const hasOpp = hits.some((o) => o.player !== h.player && o.index >= segStart && o.index < h.index);
            const afterLabel = clause.slice(h.index + h.length, h.index + h.length + 30);
            const frameFollows = /^\s*(?:against|versus|vs\.?|when|if|whether|with|no\s+matter|regardless|facing|toward|in\s+response|under|after|for|at|to|following|given|once)\b/i.test(afterLabel)
              || hits.some((o) => o.player !== h.player && o.index >= h.index + h.length && o.index <= h.index + h.length + 4);
            const bareSep = /^(?:,|;|\bbut\b|\band\b)\s*(?:then\s+)?(?:with\s+|by\s+choosing\s+)?(?:the\s+|an?\s+)?$/i.test(seg);
            // S20b: the elided verb keeps its polarity ("does worse with X against P, and with Y against Q"); after a denial
            // or inversion a contrast ("…, but Y against Q") may flip it, so that one is not judged. A segment stating an
            // equilibrium or a consequence ("…, so the equilibria pair Audit with Inspect") is not an ellipsis.
            const flip = (prev.neg || prev.inv) && /^(?:;|\bbut\b|\bwhile\b|\bwhereas\b)/i.test(seg);
            // S26h: so does an unframed one ("…, which gives her -3 against Expedite where Robust Plan gives her -5", real, true).
            const ownPred = new RegExp(String.raw`^\s*(?:would|will|could|might|can|is|are|was|were|pays?|earns?|gives?|yields?|leaves?|nets?|brings?|returns?|costs?|loses?|gets?|does|do${fh ? '|only' : ''})\b`, 'i').test(fh ? ft : afterText);
            // "(…, and Set Up at Market with Deny Permit at -6 for A …)" (real, true) names a cell: an unframed opponent label
            // paired with this one is no elided claim ("…, and against Q with Y" still is).
            const cellName = hits.some((o) => o.player !== h.player && o.index >= segStart && /^\s+(?:with|and|plus|meeting)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(o.index + o.length, h.index))
              && !/\b(?:against|versus|vs\.?|when|whenever|if|once|facing|under|given|after)\s+(?:(?:player\s+)?[AB]\s+\w+\s+)?(?:the\s+|an?\s+)?$/i.test(clause.slice(segStart, o.index)));
            const cFig = /\b(?:rather\s+than|instead\s+of|versus|vs\.?|compared\s+(?:with|to)|over)\s+(?:only\s+|just\s+)?[-−]?\d+(?:\.\d+)?\s+(?:from|for|with|by|under)\s+(?:the\s+|an?\s+)?$/i.test(before);
            if (!otherOwn && !flip && !ownPred && !cellName && !cFig && !/\b(?:equilibri\w*|so|thus|therefore|hence)\b/i.test(clause.slice(prev.end, h.index)) && (hasOpp || (bareSep && frameFollows))) {
              claims.push({ own: h, start: segStart + (lastSep?.[0].length ?? 1), end: h.index + h.length, kind: 'strict', neg: prev.neg, inv: prev.inv, weak: prev.weak, ell: true, rcp: prev.rcp });
            }
          }
        }
      }
      // S23: "…: against Q, it pays 3 rather than 1" / "…, but against Q it does worse": "it" right after an opponent frame is the
      // previous claim's option (this sentence, else the last one), judged on that frame; "it pays N" alone is a figure there.
      // A label right after the verb ("it does better with X") is that label's own claim, anchored above.
      for (const o of hits) {
        const pm = /^\s*,?\s+(?:(?:there|where)\s+)?it\s+/.exec(clause.slice(o.index + o.length)), at = o.index + o.length + (pm?.[0].length ?? 0) - 3;
        if (!pm || claims.some((c) => c.start <= at && at < c.end) || !new RegExp(String.raw`\b(?:against|versus|vs\.?|facing|unless|(?:when|whenever|if|once)\s+(?:(?:player\s+)?[AB]|they|the\s+[\w’'-]+(?:\s+[\w’'-]+)?|[A-Z][\w’'-]*(?:\s+[A-Z][\w’'-]*)?)\s+(?:(?:does|do|did|will|would)(?:\s+not|n['’]t)\s+)?(?:plays?|chooses?|picks?|uses?|takes?|selects?|goes\s+(?:with|for)|opts\s+for))\s+(?:(?:player\s+)?[AB]['’]s\s+)?(?:the\s+|an?\s+)?$`, 'i').test(clause.slice(Math.max(0, o.index - 70), o.index))) continue;
        const vt = clause.slice(at + 3), fg = FIG.exec(vt);
        const v = fg ?? WEAK_AFTER.exec(vt) ?? STRICT_AFTER.exec(vt) ?? STRICT_AFTER_DESIRE.exec(vt) ?? GIVES.exec(vt) ?? AFTER_CMP.exec(vt), r = fg?.[1] ?? GIVES.exec(vt)?.groups?.rcp?.replace(/^[Pp]layer\s+/, '');
        // "it does better with/by X", "it is better to use X": "it" is the chooser and X the claim (anchored as X's own).
        if (!v || (/^\s+(?:off\s+)?(?:with|by|at|on|in|to|choosing|picking|playing|using|switching|deviating|changing|moving|if\s+it)\b/i.test(vt.slice(v[0].length)) && !MARGIN.test(vt.slice(v[0].length)))) continue;
        // "it does better than Cooperate" names its own contrast: "it" is the other option even with no claim before it.
        const vEnd = at + 3 + v[0].length, nx = hits.find((h) => h.player !== o.player && h.index >= vEnd && h.index <= vEnd + 30);
        const cx = nx && /^\s*(?:than|over|rather\s+than|instead\s+of|compared\s+(?:to|with))\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(vEnd, nx.index));
        const ant = claims.filter((c) => c.end <= o.index).pop() ?? sentLast ?? carry ?? (cx ? { own: { ...nx, option: (3 - nx.option) as 1 | 2 } } as Claim : null);
        if (!ant || ant.own.player === o.player) continue;
        const rc = r ? r !== ant.own.player : !!ant.rcp;   // "it pays B 2" / "…better for B: against Q, it pays 0": B's payoff, B's frame
        if (nx && (nx.player !== ant.own.player || nx.option === ant.own.option || !cx)) continue;
        const own = { ...ant.own, index: at, length: 2 }, nums = fg && fg[3] !== undefined ? [Number(fg[2]), Number(fg[3])] : null;
        claims.push(fg && !nums ? { own, start: at, end: vEnd, kind: 'strict', fig: Number(fg[2]), rcp: rc } : { own, start: at, end: vEnd, kind: 'strict', ...polar(fg ? '' : v[0], ''), ...(nums && nums[0] < nums[1] ? { inv: true } : {}), rcp: rc });
      }
      claims.sort((a, b) => a.start - b.start);
      if (claims.length) sentLast = claims[claims.length - 1];
      if (!claims.length) continue;
      claimCount += claims.length;

      const tgt = new Map<Claim, (1 | 2)[] | null>();   // each judged claim's frame (null: a mixed frame), for its participle figures
      for (let i = 0; i < claims.length; i++) {
        const c = claims[i];
        const player = c.own.player;
        // Window: text between this claim and its neighbours, split at the
        // first separator so a leading frame of the NEXT claim ("…, against
        // South Route A prefers Economy") is not read as ours.
        const prevEnd = i === 0 ? 0 : claims[i - 1].end;
        const nextStart = i + 1 < claims.length ? claims[i + 1].start : clause.length;
        const leadRaw = clause.slice(prevEnd, c.start);
        const leadSepRe = i === 0 ? /;|:|\bbut\b|(?<!\bbetween\s+(?:about\s+)?(?:\d[\d.]*\s*(?:%|per\s?cent)?|(?:an?\s+|one\s+|two\s+)?(?:half|third|quarter|fifth)s?)\s+)\band\b(?!\s+(?:above|up|upwards?|over|higher|below|under|down|lower)\b)(?!\s*$)|\bwhile\b|\bwhereas\b|\balthough\b|\bthough\b|\byet\b|(?<!\bor\s+)\bso\b|\bbecause\b/gi : new RegExp(SEP.source, 'gi');
        const STRONG = /;|:|—|\(|\s–\s|\bbut\b|\band\b|\bwhile\b|\bwhereas\b|\balthough\b|\bthough\b|\byet\b/gi;
        let leadSep = [...leadRaw.matchAll(leadSepRe)].map((m) => m.index ?? -1).pop() ?? -1;
        // S20b: a later claim whose comma-cut lead names no opponent option takes its frame from the last clause
        // ("…, but when the courier takes Express Route, the regulator prefers Waive Review to Audit").
        if (i > 0 && leadSep >= 0 && !hits.some((o) => o.player !== c.own.player && o.index >= prevEnd + leadSep && o.index < c.start)) {
          const st = [...leadRaw.slice(0, leadSep).matchAll(STRONG)].pop();
          if (st && !hits.some((o) => o.player === c.own.player && o.index >= prevEnd + (st.index ?? 0) && o.index < c.start)) leadSep = st.index ?? leadSep;
        }
        // S23: "…, except/not against Q, where it prefers Y": the where-clause is framed by the label it hangs on.
        const whL = i > 0 && leadSep >= 0 && /^,\s*(?:where|in\s+which)\b/i.test(leadRaw.slice(leadSep)) ? hits.find((o) => o.player !== c.own.player && o.index >= prevEnd && /^\s*$/.test(clause.slice(o.index + o.length, prevEnd + leadSep))) : undefined;
        if (whL) leadSep = [...leadRaw.slice(0, whL.index - prevEnd).matchAll(leadSepRe)].map((m) => m.index ?? -1).pop() ?? -1;
        const lead = leadSep >= 0 ? leadRaw.slice(leadSep) : leadRaw;
        // S22: "A should play X, not Y, against Q" — the contrast parenthetical names this player's other option; the frame follows it.
        const paren = hits.find((o) => o.player === player && o.option !== c.own.option && o.index > c.end && o.index < nextStart
          && /^(?:\s+for\s+(?:player\s+)?[AB])?\s*,\s*(?:and\s+|but\s+)?(?:not|never|rather\s+than|instead\s+of)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(c.end, o.index)) && /^\s*,/.test(clause.slice(o.index + o.length)));
        const skip = paren ? paren.index + paren.length + (/^\s*,/.exec(clause.slice(paren.index + paren.length))?.[0].length ?? 0) - c.end : 0;
        const trailRaw = clause.slice(c.end + skip, nextStart);
        // S23: the "and" of an opponent list ("against Retreat and Advance") joins the frame; it starts no new statement.
        const inList = (k: number) => { const p = c.end + skip + k; return hits.some((x) => x.player !== c.own.player && /^\s*$/.test(clause.slice(x.index + x.length, p)))
          && hits.some((x) => x.player !== c.own.player && /^and\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(p, x.index))); };
        // S23: "whatever B does, except (when B plays) Q": the exception after a both-ways frame is this claim's; the comma is not a cut.
        const exc = /^\s*,?\s*(?:(?:both\s+|equally\s+)?whether|regardless|no\s+matter|whatever|either\s+way)\b[^,;]*,\s*(?:(?:but|and)\s+)?(?:except|unless|other\s+than|apart\s+from|aside\s+from|excluding|save\s+for)\b/i.exec(trailRaw)?.[0].length ?? 0;
        // S24: ", since/because it pays N rather than M" gives THIS claim's figures: that comma is not a cut either.
        const RSN = /^,\s*(?:since|because|as|given\s+that)\s+(?:it|this|that|doing\s+so)\s+(?:(?:also|still|only|then|always)\s+)?(?:pays|earns|gives|yields|nets|returns|gets)\s+[-−–]?\d/i;
        let trailSep = i + 1 < claims.length ? ([...trailRaw.matchAll(new RegExp(SEP.source, 'gi'))].find((x) => !inList(x.index ?? 0) && (x.index ?? 0) >= exc && !RSN.test(trailRaw.slice(x.index)))?.index ?? -1) : -1;
        // Stop the trail at the first comma/semicolon, and at any but/and that
        // begins a new statement ("… and ties Flexible Review against Plan
        // Beta", "… but either option against Rye") — whichever comes first.
        // S23: ", but only against Q" / ", at least when Q" restricts THIS claim: the comma is not a cut.
        // S24: so does ", unless/except/barring … Q" when it complements an opponent label (judged on the other option).
        const cm = /^\s*,\s*(?:(?:but|and)\s+)?(?=(?:unless|except|save|barring|other\s+than|apart\s+from|aside\s+from|excluding|outside\s+of)\b)/i.exec(trailRaw), cmAt = c.end + skip + (cm?.[0].length ?? 0);
        const BW_FRAME = { test: (t: string) => { const fm = /^([^,;]*,)([^,;]*)/.exec(t), f = fm?.[2] ?? '', f0 = c.end + skip + (fm?.[1].length ?? 0);
          return hits.some((o) => o.player !== c.own.player && o.index >= f0 && o.index < f0 + f.length)
          || /\b(?:whichever|whatever|either|both|any|choices?|options?|actions?|plans?|moves?|strateg(?:y|ies)|what\s+(?:player\s+)?[AB]|which)\b/i.test(f); } };
        const own2 = /^\s*,\s*(?:(?:but|and|though|yet)\s+)?(?:only|at\s+least|mainly|chiefly|specifically|particularly|especially)\s+(?=(?:against|when|if|facing|versus|vs\.?|once)\b)/i.exec(trailRaw)?.[0].length
          ?? ((cm && hits.some((o) => o.player !== c.own.player && o.index >= cmAt && !/[,;]/.test(clause.slice(cmAt, o.index)) && complAt(bare, o)) ? cm[0].length : 0)
          // S25c: ", which does better whether …" right after the claim's own label restates it: its frame is the claim's.
          || (c.own.index + c.own.length === c.end && !skip ? /^\s*,\s*which\s+(?:(?:always|also|still|clearly|strictly)\s+)?(?:(?:is|remains)\s+(?:(?:strictly|clearly)\s+)?(?:better|preferable|superior)|does\s+better|pays\s+more|wins|beats\s+\w+|dominates)\s+(?=(?:whether|regardless|no\s+matter|whatever|either|against|versus|vs\.?|facing|when|if|once)\b)/i.exec(trailRaw)?.[0].length ?? 0 : 0)
          // S26i: ", which pays B 7 against Patrol North rather than -3 from Wave Through" (real shape): one Q there is this claim's frame.
          || (c.own.index + c.own.length === c.end && !skip ? ((w) => { if (!w) return 0; const f0 = c.end + w[0].length, f1 = f0 + (/[,;]/.exec(trailRaw.slice(w[0].length))?.index ?? trailRaw.length);
            return hits.filter((o) => o.player !== c.own.player && o.index >= f0 && o.index < f1).length === 1 ? w[0].length : 0; })(/^\s*,\s*which\s+(?:(?:also|still|only)\s+)?(?:pays|gives|earns|yields|nets|returns)\s+(?:(?:player\s+)?[AB]\s+|her\s+|him\s+|it\s+|them\s+)?(?:only\s+|just\s+)?[-−]?\d+(?:\.\d+)?(?:\s+(?:rather\s+than|instead\s+of|versus|vs\.?|over)\s+[-−]?\d+(?:\.\d+)?)?\s+(?=(?:against|versus|vs\.?|facing|under|when|if)\b)/i.exec(trailRaw)) : 0)
          // ", whether B picks X or Y" / ", regardless of B's choice" right after the claim is its both-ways frame, not a cut.
          || (BW_FRAME.test(trailRaw) && /^(?:\s+(?:for\s+(?:player\s+)?[AB]|(?:to|over|than(?:\s+with)?|rather\s+than|instead\s+of)\s+(?:the\s+|an?\s+)?[^,;]{1,40}?))?\s*,\s*(?=(?:(?:both\s+|equally\s+)?whether|regardless|irrespective|no\s+matter|whatever|whichever|either\s+way|against\s+either)\b)/i.exec(trailRaw)?.[0].length) || 0);
        const e2 = Math.max(exc, own2), c2 = [...trailRaw.slice(e2).matchAll(/,|;/g)].find((x) => !RSN.test(trailRaw.slice(e2 + x.index)))?.index, comma = c2 === undefined ? -1 : e2 + c2;
        // S23: after the claim's own frame, a dash, colon or parenthesis that opens a NEW frame for a NEXT claim starts it
        // ("… against Q — against Q', it prefers Y"); one holding this claim's figures ("…: against Q it pays 2 rather than 0") stays.
        const dash = /\s*(?:[—:(]|\s–\s)\s*(?=(?:against|versus|vs\.?|when|whenever|if|facing|once|after|given|with)\b)/i.exec(trailRaw.slice(own2)), dEnd = c.end + skip + own2 + (dash?.index ?? 0);
        // Bare figures right after the new frame ("(against Q 3 rather than 0)") are this claim's; any other statement there is not.
        const dl = dash && hits.find((o) => o.player !== c.own.player && o.index >= dEnd), dFig = !!dl && /^\s*,?\s*[-−–]?\d/.test(clause.slice(dl.index + dl.length));
        const dAt = dash && (i + 1 < claims.length || !dFig) && hits.some((o) => o.player !== c.own.player && o.index >= c.end + skip && o.index < dEnd) ? own2 + dash.index : -1;
        const m = [...trailRaw.slice(own2).matchAll(new RegExp(String.raw`(?:(?<!${UNIV}\s)\bbut\b|\band\b)(?=[^.]*\b(?:either|neither|both|indifferent|better|best|prefers?|favou?rs?|wants?|ties?|tied|equal|same|against|when|if|versus|after|for|at|to)\b)`, 'gi'))].find((x) => !inList(own2 + (x.index ?? 0)));
        const mAt = m ? own2 + (m.index ?? 0) : -1;
        if (trailSep >= 0 && trailSep < own2) trailSep = -1;
        for (const cut of [comma, mAt, dAt]) if (cut >= own2 && (trailSep < 0 || cut < trailSep)) trailSep = cut;
        const trail = trailSep >= 0 ? trailRaw.slice(0, trailSep) : trailRaw;
        const leadStart = prevEnd + (leadSep >= 0 ? leadSep : 0);
        // Window = lead frame, anything between the claim start and its label
        // (frame-first ellipsis), and the trail up to the next separator.
        const inWindow = (h: LabelHit) => (h.index >= leadStart && h.index < c.own.index) || (h.index >= c.end + skip && h.index < c.end + skip + trail.length);
        const winHits = hits.filter(inWindow);
        // "X or Y against Z" — both own options joined by "or": an indifference claim in elliptical form.
        const ownInWin = winHits.filter((h) => h.player === player && h.option !== c.own.option);
        // Only when "or" DIRECTLY joins the two own labels ("X or Y against Z"),
        // not when it joins the opponent's options between them.
        const indiffForm = ownInWin.some((h) => {
          const lo = Math.min(c.own.index, h.index), hi = Math.max(c.own.index, h.index);
          const first = lo === c.own.index ? c.own : h;
          return /^\s*,?\s*n?or\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(first.index + first.length, hi));   // "neither X nor Y is better" = a tie
        });
        // A frame stated before the verb wins over trailing text ("against
        // Online, A prefers Discount, but B answers Discount with In-store").
        // Only opponent labels after the LAST frame keyword in the lead count
        // ("knowing whether B will Filter or keep Open: against Col 1, A prefers…").
        const leadTextFull = clause.slice(leadStart, c.own.index);
        const frameKw = [...leadTextFull.matchAll(/\b(?:against|versus|vs\.?|(?:when|if)(?!\s+there\s+(?:is|are|was|were|be)\b)|whether|facing|after|given|once|(?<!\b(?:save|except|but)\s+)for(?!\s+(?:player\s+)?[AB]\b(?!['’])))\b(?!\s+(?:that|this|those|these)\s+(?:choice|move|decision|option|plan|commitment|action|play)\b)/gi)].pop();   // S25: not "save for", "if there is"; S26g: not "for B"
        const frameAt = frameKw ? leadStart + (frameKw.index ?? 0) : leadStart;
        // A negated opponent label ("when B does NOT audit") names the OTHER option — never judged.
        const negated = (h: LabelHit) => /\b(?:not|never|no|n['’]t)\s+(?:\w+\s+){0,2}$/i.test(clause.slice(Math.max(0, h.index - 24), h.index)) && !/\bwhether\s+or\s+not\s+(?:\w+\s+){0,2}$/i.test(clause.slice(Math.max(0, h.index - 40), h.index));
        // S23: with two options, "when B does not play X" / "unless B plays X" / "except against X" names the OTHER pure option:
        // judged there ("whether or not B plays X," is both ways). A mixed frame stays unjudged (S19j).
        // "except against X, where it prefers Y": a claim inside X's own where-clause is framed by X itself.
        const whereOf = (h: LabelHit) => h.player !== player && h.index < c.own.index && /^\s*,?\s*(?:where|in\s+which)\s+[^,;:.]*$/i.test(clause.slice(h.index + h.length, c.own.index));
        // "unless B avoids X" / "when B doesn't avoid X": a double complement names X itself (the negator sits in the frame, after the claim).
        const flipped = (h: LabelHit) => h.player !== player && !whereOf(h) && complAt(bare, h), dbl = (h: LabelHit) => complDbl(bare, h, h.index > c.own.index ? c.own.index + c.own.length : 0);
        const flips = winHits.filter(flipped), optOf = (h: LabelHit) => (flips.includes(h) && !dbl(h) ? 3 - h.option : h.option) as 1 | 2;
        const named = winHits.some((h) => h.player !== player), wh = winHits.find(whereOf), complText = (bare.slice(wh ? wh.index + wh.length : leadStart, c.own.index).replace(/\bavoid\w*\s+(?:the\s+|an?\s+)?$/i, '') + ' ' + bare.slice(c.end + skip, c.end + skip + trail.length)).replace(flips.length ? new RegExp(String.raw`\b(?:unless|except|save|${CMPV})\b`, 'gi') : /$^/, '')
          // "Apart from that / Away from those ties / Other than at the mixed point, A prefers X against Q": nothing of the opponent's is
          // excluded, so a frame the claim names itself stands (with none, "that" may be the excluded column: skipped).
          .replace(new RegExp(String.raw`\b(?:${CMPV}|except(?:\s+(?:for|in|at|during|that))?|unless\s+there\s+(?:is|are|was|were|be)|besides|(?:any|every|all)\s+other)\b[^,;:.]*`, 'gi'), (x) => (!named || x.includes('_') ? x : ''));   // a blanked label in the span: it excludes an option
        if (winHits.some((h) => h.player !== player && !flips.includes(h) && !whereOf(h) && negated(h)) || flips.some((h) => frameMix(clause, h)) || COMPL.test(complText)) continue;   // the anchoring "avoid" is the claim
        // "whether B guards (then Deliver beats Hold)" names ONE opponent option —
        // a frame; "depending on whether B chooses Col 1 or Col 2: …" names both — not a frame.
        const leadRawOpps = [...new Set(winHits.filter((h) => h.player !== player && h.index < c.own.index && h.index >= frameAt).map(optOf))];
        const whetherLead = frameKw ? /^(?:whether)$/i.test(frameKw[0]) || /\bdepending\s+on\s*$/i.test(leadTextFull.slice(0, frameKw.index ?? 0)) : false;
        // S22: a clause OPENED by "whether B plays X or Y," (or "… X or not,") is the both-ways frame, not a hypothetical.
        const openBoth = whetherLead && /^[\s,;:—–]*(?:(?:and|but|so|yet)[\s,]+)?(?:(?:regardless|irrespective)\s+of\s+|no\s+matter\s+)?whether\b(?:\s+or\s+not\b)?[^,;:]*\bor\b[^,;:]*,|^[\s,;:—–]*(?:(?:and|but|so|yet)[\s,]+)?(?:(?:regardless|irrespective)\s+of\s+)?whether\s+or\s+not\b[^,;:]*,/i.test(leadTextFull);
        const leadIsHypothetical = whetherLead && (leadRawOpps.length !== 1 || openBoth);
        const leadOpps = leadIsHypothetical ? [] : leadRawOpps;
        const trailOpps = [...new Set(winHits.filter((h) => h.player !== player && h.index >= c.end).map(optOf))];
        // An explicit frame right after the verb ("… is best against Col 1")
        // beats a lead frame ("depending on whether B chooses Col 1 or Col 2: …").
        const trailExplicit = /^\s*(?:against|versus|vs\.?|when|if|facing|after|given|once)\b/i.test(trail);
        // S20c: "whether B picks X or Ys" / "regardless of …" after the claim is both ways however many labels resolve.
        // S23: "whatever B does, except against X": the exception names the frame.
        const trailBoth = !leadOpps.length && !flips.some((h) => h.index >= c.end) && /^\s*,?\s*(?:(?:both\s+|equally\s+)?whether|regardless|irrespective|no\s+matter|whatever|whichever|either\s+way)\b/i.test(trail);
        const opps = c.fr ?? (trailBoth ? [1, 2] as (1 | 2)[] : trailExplicit && trailOpps.length ? trailOpps : (leadOpps.length ? leadOpps : trailOpps));
        // "Against Steam Tug, Diesel Tug is better for the pilot" — the frame names
        // the SAME player's other option: the sentence attaches one player's labels
        // to the other player's choice (L3 draw 40). Malformed, never shown.
        const sameSideFrame = winHits.some((h) => h.player === player && h.option !== c.own.option
          && /\b(?:against|versus|vs\.?|facing)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(Math.max(0, h.index - 14), h.index)));
        if (sameSideFrame && !opps.length) {
          issues.push(`prose frames ${player}'s option ${c.own.option} "against" ${player}'s own other option — the opponent's options are the other player's`);
          continue;
        }
        // S22: a recipient claim is framed by the RECIPIENT's options; "Isolate is better for B whether A patches or isolates"
        // (Isolate is A's) names the label-player's own choice instead — malformed, never judged as either reading.
        if (c.rcp && (winHits.some((h) => h.player === player && h.index >= c.end && !/\b(?:than|over|instead\s+of|compared\s+(?:to|with)|as)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(c.end, h.index))) || new RegExp(`^\\s*,?\\s*(?:whether|when|if|once|against|versus|facing|regardless\\s+of\\s+whether)\\s+(?:player\\s+)?${player}\\b(?!['’])`, 'i').test(trail))) {
          issues.push(`prose credits ${player === 'A' ? 'B' : 'A'} with ${player}'s option ${c.own.option} framed by ${player}'s own choice — the recipient's frame is its own options`);
          continue;
        }
        // S22: the claim's own verb span counts too ("Defect is always better for A", "A always does better with X").
        const span = c.start < c.own.index ? clause.slice(c.start, c.own.index) : clause.slice(c.own.index + c.own.length, c.end);
        // S26g: "always" / "dominant" said of the OPPONENT ("Given that B will always audit fully, A's best reply is X", real, true; "since Q
        // is dominant for B") states B's pure play, never this claim's both-ways frame.
        const oth = player === 'A' ? 'B' : 'A', mine1 = (t: string, at: number) => t.replace(new RegExp(String.raw`\b(?:player\s+)?${oth}(?:['’]s)?\s+(?:\w+\s+){0,2}?(?:always|dominant)\b|\bdominant\s+(?:\w+\s+){0,2}?for\s+(?:player\s+)?${oth}\b(?!['’])`, 'gi'), '')
          .replace(/\b(?:is|remains)\s+(?:\w+\s+)?dominant\b/gi, (x, k: number) => (hits.some((h) => h.player === oth && /^\s*$/.test(clause.slice(h.index + h.length, at + k))) ? '' : x));
        // Its verb phrase names B's option when its words stem-match one label only ("audit fully" ~ "Full Audit"): the frame.
        const stem = (w: string, l: string) => { let k = 0; while (k < w.length && w[k] === l[k]) k++; return k >= 4 && k >= 0.6 * Math.min(w.length, l.length); };
        // P4: so does "once A expands" ~ "Expanding plan" (real, false), when no label is spelled out.
        const alw = !opps.length && new RegExp(String.raw`\b(?:player\s+)?${oth}\s+(?:will\s+|would\s+)?always\s+((?:[a-z’'-]+\s*){1,3})|(?:^|[,;]\s+|\band\s+|\bbut\s+)(?:once|when|if)\s+(?:player\s+)?${oth}\s+(?:is\s+)?([a-z]+),`, 'i').exec(lead + ' ' + trail);
        const ao = alw ? ([1, 2] as const).filter((o) => (alw[1] ?? alw[2]).toLowerCase().split(/\s+/).some((w) => w.length >= 4 && (labelOf[oth][o - 1] ?? '').toLowerCase().split(/\s+/).some((l) => stem(w, l)))) : [];
        if (ao.length === 1) opps.push(ao[0]);
        const hasDominant = /\bha(?:s|ve)\s+(?:an?\s+)?(?:strictly\s+)?dominant\s+strategy\s+in\s*$/i.test(span) || /^\s+as\s+(?:(?:its|their|the|an?)\s+)?(?:strictly\s+)?dominant\s+strategy\b/i.test(trail);
        if (hasDominant && /\b(?:if|when(?:ever)?|unless|suppos\w*|assuming|provided)\b[^,;:.!?]*$/i.test(lead)) continue;
        const targets: (1 | 2)[] = hasDominant ? [1, 2] : opps.length ? opps : (openBoth || BOTH_WAYS.test((leadIsHypothetical ? '' : mine1(lead, leadStart)) + mine1(trail, c.end + skip)) || /\b(?:always|regardless|no\s+matter)\b/i.test(span) ? [1, 2] : []);
        // S28: a universal AFTER the denial is in its scope ("does not always prefer X", "is not better in both columns", "does not
        // prefer X whatever B does"): false only if X wins at EVERY target. One before it ("Whatever B does, A does not prefer X")
        // and "never" deny at each target. A trailing universal is read this way too: the reading a denial may be true on.
        const win = clause.slice(leadStart, c.end + skip + trail.length), ngm = /\b(?:not|never|nothing|neither|lacks?|lacked|lacking|without(?!\s+(?:any\s+)?exception)|little)\b|\bno\b(?!\s+matter)|n['’]t\b/i.exec(win);
        const univAfterNeg = !!ngm && new RegExp(String.raw`\b(?:always|whether|regardless|irrespective|no\s+matter|whatever|whichever|both|every|each|either\s+way)\b|${OPP_UNIV}`, 'i').test(mine1(win.slice(ngm.index), leadStart + ngm.index));
        // "Neither X nor Y is always better / is best against both of B's choices": neither DOMINATES, false only if one wins every target.
        const notAll = !!c.neg && !c.nev && !indiffForm && (univAfterNeg || hasDominant), notAllI = indiffForm && univAfterNeg && /^neither$/i.test(ngm![0]);
        // S19a: a MIXED frame ("if B plays Advance 50% of the time") is judged at that mix, never as the option it names:
        // q is the opponent's option-1 probability, E(o, q) this player's expected payoff from its option o there.
        const mixAt = winHits.filter((h) => h.player !== player && opps.includes(h.option)).map((h) => {
          const q = frameMix(clause, h); return q && (h.option === 1 ? q : [1 - q[1], 1 - q[0], q[2], 1 - q[4], 1 - q[3]] as [number, number, boolean, number, number]);
        }).find(Boolean);
        tgt.set(c, mixAt || winHits.some((h) => h.player !== player && frameMix(clause, h)) ? null : targets);
        // rcp: the OTHER player's payoff across this player's options o, the other's option opp fixed.
        const pay = (o: 1 | 2, opp: 1 | 2) => !c.rcp ? payoff(player, o, opp) : player === 'A' ? cellBOf(g, o, opp) : cellAOf(g, opp, o);
        const wins = (d: number) => c.weak ? d >= 0 : d > 0;
        const desc = (o: 1 | 2, opp: 1 | 2) => !c.rcp ? describe(player, o, opp) : `${player === 'A' ? 'B' : 'A'}'s payoff with ${player}'s option ${o} vs option ${3 - o} against its own option ${opp} is ${pay(o, opp)} vs ${pay((3 - o) as 1 | 2, opp)}`;
        const E = (o: 1 | 2, q: number) => q * pay(o, 1) + (1 - q) * pay(o, 2);
        // Quoted comparison numbers ("gives A 5 rather than 3", "7 instead of -9",
        // "8 vs 6") must be the two payoffs of ONE opponent option (C1 draw 31
        // welded a 5 from the tie column with a 3 from the other column).
        const segFull = clause.slice(c.start, c.end + skip + trail.length);   // the claim's own text only — never the lead, which may hold another claim's parenthetical
        // Payoff numbers only: not "Row 2 over Col 1", not probabilities; ASCII or Unicode minus.
        const numM = /(?<!(?:Row|Col|Column|probability|prob\.?|weight)\s)(?<![xy]\s?[=≈])([-−–]?\d+(?:\.\d+)?)\s*(?:rather\s+than|instead\s+of|vs\.?|versus|compared\s+(?:to|with)|beats|is\s+better\s+than|over)\s*(?:[^.;\d−–-]{0,25}?)(?<!(?:Row|Col|Column)\s)([-−–]?\d+(?:\.\d+)?)/i.exec(segFull);
        if (numM && !/^(?:Row|Col)/i.test(segFull.slice(numM.index - 4, numM.index).trim())) {
          const num = (t: string) => Number(t);   // already normalised at the entry point
          const hi = num(numM[1]), lo = num(numM[2]);
          const cols: (1 | 2)[] = [1, 2];
          // Under a mixed frame the two figures are expected payoffs: some q in the stated range must give both (to 0.01).
          // S24: "B avoids X: it earns 3 rather than 0", "A should not play X (3 rather than 0)": with the PLAYER as subject of an
          // avoid/denial claim the pair may be X's or the player's (playing X'): either order. "X is worse: it earns …" stays X's.
          const ords = ((c.inv || c.neg) && c.start < c.own.index ? [c.own.option, 3 - c.own.option] : [c.own.option]) as (1 | 2)[];
          const atMix = (m: [number, number, boolean, number, number], f: 1 | 2) => [[f, hi], [3 - f, lo]].reduce<[number, number] | null>((r, [o, v]) => {
            if (!r) return r; const a = E(o as 1 | 2, 0), b = E(o as 1 | 2, 1) - a, t = Math.max(0.01, Math.abs(v) * 0.005);
            if (Math.abs(b) < 1e-12) return Math.abs(a - v) <= t ? r : null;
            const q = (v - a) / b, dq = t / Math.abs(b), lo2 = Math.max(r[0], q - dq), hi2 = Math.min(r[1], q + dq); return lo2 <= hi2 ? [lo2, hi2] : null;
          }, [m[0], m[1]]) !== null;
          // S23: the pair belongs to the claim's own frame ("against Retreat (3 rather than 1)" is false when only Advance pays that).
          const consistent = ords.some((f) => (mixAt ? atMix(mixAt, f) : (opps.length && !trailBoth && !BOTH_WAYS.test(segFull) ? targets : cols).some((opp) => Math.abs(pay(f, opp) - hi) < 1e-9 && Math.abs(pay((3 - f) as 1 | 2, opp) - lo) < 1e-9)));
          // R3 (real record): "the Standard Route, which pays B 6 rather than 0 with Early Departure" contrasts B's own two options there.
          if (!consistent && c.rcp && targets.length === 1 && Math.abs(pay(c.own.option, targets[0]) - lo) < 1e-9 && Math.abs(pay(c.own.option, (3 - targets[0]) as 1 | 2) - hi) < 1e-9) continue;
          if (!consistent) issues.push(`prose compares ${hi} with ${lo} for ${player}'s option ${c.own.option}, but no single opponent option pays those two values`);
        }
        if (c.fig !== undefined) {   // "against Q, it pays N": that option's cell in the frame
          if (!mixAt && targets.length && !targets.some((opp) => Math.abs(pay(c.own.option, opp) - c.fig!) < 1e-9)) issues.push(`prose says ${player}'s option ${c.own.option} pays ${c.fig} against opponent option ${targets.join(' or ')}, but it pays ${targets.map((opp) => pay(c.own.option, opp)).join(' or ')}`);
          continue;
        }
        if (mixAt) {
          // Linear in q, so the ends decide: a strict claim needs a gain at both (a bound: throughout), a tie none anywhere.
          const [q0, q1, bound] = indiffForm ? mixAt : [mixAt[3], mixAt[4], mixAt[2]], own = (c.inv && !indiffForm ? 3 - c.own.option : c.own.option) as 1 | 2, d = (q: number) => E(own, q) - E((3 - own) as 1 | 2, q);
          const s0 = d(q0) > 1e-12 ? 1 : d(q0) < -1e-12 ? -1 : 0, s1 = d(q1) > 1e-12 ? 1 : d(q1) < -1e-12 ? -1 : 0;
          // A denial is false where the preference it denies holds: anywhere under a bound, at every mix of a point.
          if (indiffForm ? (bound ? s0 !== 0 || s1 !== 0 : s0 === s1 && s0 !== 0) : c.neg ? (bound ? wins(s0) || wins(s1) : wins(s0) && wins(s1)) : (!wins(s0) && !wins(s1)) || (bound && (!wins(s0) || !wins(s1))))
            issues.push(`prose says ${player} ${indiffForm ? 'is indifferent' : `${c.neg ? 'does not prefer' : 'prefers'} option ${own}`} when the opponent's option 1 has probability ${q0 === q1 ? q0.toFixed(3) : `${q0.toFixed(3)} to ${q1.toFixed(3)}`}, but there option ${own} pays ${+E(own, q0).toFixed(3)}${q0 === q1 ? '' : ` to ${+E(own, q1).toFixed(3)}`} vs ${+E((3 - own) as 1 | 2, q0).toFixed(3)}${q0 === q1 ? '' : ` to ${+E((3 - own) as 1 | 2, q1).toFixed(3)}`}`);
        }
        // S23: "… against Q and (also) against Q' (too)", "…, and the same holds against Q'", "…, but not against Q'" extend THIS
        // claim to a second frame, verbless up to the clause end (or ", so …"): judged there too, a "not" as a denial.
        const LIST = /^\s*[,;]?\s*(?:(?:and|as\s+well\s+as)\s+(?:(?:it\s+)?(?:also\s+)?(?:does|did)\s+(?:so\s+)?(?:also\s+)?|(?:the\s+)?same\s+(?:holds|is\s+true|goes|applies)\s+(?:also\s+|too\s+)?|also\s+|even\s+)?|(?:but|though|yet)\s+(?<n>not|it\s+(?:does|did)(?:\s+not|n['’]t)(?:\s+do\s+so)?)\s+)(?:against|versus|vs\.?|facing|when|if)\s+(?:(?:player\s+)?[AB]\s+(?:plays|chooses|picks|takes|uses|selects)\s+)?(?:the\s+|an?\s+)?$/i;
        const cutAt = c.end + skip + trailSep, ext = trailSep < 0 || c.neg || indiffForm || mixAt ? undefined : hits.find((o) => o.player !== player && o.index > cutAt && o.index < nextStart
          && LIST.test(clause.slice(cutAt, o.index)) && /^(?:\s*,?\s*(?:too|as\s+well|alike))?\s*(?:[;.)!?]|$|,\s*(?:so|thus|therefore|hence|which|making|giving)\b)/i.test(clause.slice(o.index + o.length)));
        const no = !!ext && !!LIST.exec(clause.slice(cutAt, ext.index))?.groups?.n;   // "X against Q but not against Q" contradicts itself
        if (ext && (no || !targets.includes(ext.option)) && !frameMix(clause, ext)) {
          const own = (c.inv ? 3 - c.own.option : c.own.option) as 1 | 2, mine = pay(own, ext.option), alt = pay((3 - own) as 1 | 2, ext.option);
          if (no ? wins(mine - alt) : !wins(mine - alt)) issues.push(`prose ${no ? 'denies' : 'extends'} the claim to opponent option ${ext.option}, but ${desc(own, ext.option)}`);
        }
        // S26b: an unframed claim reads existentially (some opponent option or mix): a strict one is false only if strictly false
        // against EVERY opponent option (a one-column tie may be "pinned to X"); a tie ("neither X nor Y is better") only if one
        // option wins both columns, so no mix levels them. Not an ellipsis (its frame is the previous claim's).
        // "The buyer must choose Early Pickup or Late Pickup" (real scenario description) states the choice set, not a tie.
        // "A does not play Defect 42% of the time" / "A should play X with probability 0.4" state its own mix: the probability judges'.
        if (!c.ell && !targets.length && !(indiffForm && /\b(?:choose|pick|play|select|use|decide\s+between)\s+(?:the\s+|an?\s+|either\s+)?$/i.test(clause.slice(c.start, c.own.index)))
          && !/%|\b(?:probabilit\w*|percent\w*|of\s+the\s+time|certainty|frequen\w*|odds|half|third|quarter|fifth)\b/i.test(clause.slice(leadStart, nextStart))) {
          const own = (c.inv && !indiffForm ? 3 - c.own.option : c.own.option) as 1 | 2, d = ([1, 2] as const).map((q) => pay(own, q) - pay((3 - own) as 1 | 2, q));
          // "A never prefers X" is false where X wins against SOME opponent option; "X is better" where X never wins (a tie is
          // not better). Play ("A is pinned to X", "settles on X") and weak preference may rest on a one-column tie.
          const play = /\b(?:pinned|locked|settle[sd]?|commit(?:s|ted)?|stick(?:s|ing)?|go(?:es)?\s+(?:for|with)|opts?\s+for|leans?|gravitates?|drawn|pushed|pulled)\b/i.test(clause.slice(leadStart, c.end));
          if (indiffForm ? d.every((x) => x > 0) || d.every((x) => x < 0) : c.nev ? d.some(wins) : c.neg ? d.every(wins) : d.every((x) => (play ? x < 0 : !wins(x))))
            issues.push(`prose says ${player} ${indiffForm ? 'ties its options' : `${c.nev ? 'never prefers' : c.neg ? 'does not prefer' : 'prefers'} option ${own}`} with no frame, but ${c.nev ? 'against some' : 'against every'} opponent option ${desc(own, 1)}; ${desc(own, 2)}`);
        }
        // "whatever B does, but not against Q": the denial carves Q out of a both-ways frame (an explicit one keeps it: a contradiction).
        const own0 = (c.inv ? 3 - c.own.option : c.own.option) as 1 | 2;
        if (notAll && !mixAt && targets.length && targets.every((q) => wins(pay(own0, q) - pay((3 - own0) as 1 | 2, q))))
          issues.push(`prose denies a strict preference that holds at every opponent option it quantifies over: ${targets.map((q) => desc(own0, q)).join('; ')}`);
        if (notAllI && !mixAt && targets.length && (targets.every((q) => pay(1, q) > pay(2, q)) || targets.every((q) => pay(2, q) > pay(1, q))))
          issues.push(`prose says neither option of ${player}'s wins at every opponent option it quantifies over, but one does: ${targets.map((q) => desc(1, q)).join('; ')}`);
        for (const opp of mixAt ? [] : targets.filter((q) => !(no && !c.fr && (trailBoth || !opps.length) && ext!.option === q))) {
          const own = (c.inv && !indiffForm ? 3 - c.own.option : c.own.option) as 1 | 2, mine = pay(own, opp), alt = pay((3 - own) as 1 | 2, opp);
          if (notAll || notAllI) continue;
          if (indiffForm) {
            if (mine !== alt) issues.push(`prose says ${player} is indifferent against opponent option ${opp}, but ${desc(c.own.option, opp)} — a strict preference`);
          } else if (c.neg) { if (wins(mine - alt)) issues.push(`prose denies a strict preference that holds: ${desc(own, opp)}`); }
          else if (mine === alt && !c.weak) issues.push(`prose words a payoff tie as a strict preference: ${desc(own, opp)}`);
          else if (mine < alt) issues.push(`prose has the direction backwards: ${desc(own, opp)}`);
        }
      }
      // S23: ", earning 4 rather than -1 [against Q]" states the last claim's two payoffs: in the frame it names, else right after an
      // opponent label (", whether B plays Q, paying …"), else the claim's own frame. A denial or inversion may name either option.
      const figAt = (ant: Claim, fr: (1 | 2)[], at: number, end: number, N: number, M: number): number => {
        const stop = clause.slice(end).search(/[,;]|\b(?:but|and|or|while|whereas|so)\b/), fh = hits.find((h) => h.player !== ant.own.player && h.index >= end && (stop < 0 || h.index < end + stop)
          && /\b(?:against|versus|vs\.?|facing|at|when|if|once|with|under|given|for|from|unless)\s+(?:(?:player\s+)?[AB]\s+(?:[\w’'-]+\s+){1,5}?)?(?:the\s+|an?\s+)?$/i.test(clause.slice(end, h.index)));   // S25: "when B does not play Q"
        // The label right before the figure frames it, unless it closes an "X or Y" list (then the claim's own frame decides).
        const near = fh ? undefined : hits.filter((h) => h.player !== ant.own.player && h.index > ant.end && h.index + h.length <= at && /^\s*$/.test(clause.slice(h.index + h.length, at))
          && !hits.some((x) => x.player === h.player && x.option !== h.option && /^\s*,?\s*(?:or|and)\s+(?:the\s+|an?\s+)?$/i.test(clause.slice(x.index + x.length, h.index)))).pop();
        const f0 = fh ?? near, f = f0 && complAt(bare, f0) && !complDbl(bare, f0, ant.end) ? { ...f0, option: (3 - f0.option) as 1 | 2 } : f0;   // S24: "when A avoids Q" frames Q'
        const opps = f ? [f.option] : fr.length ? fr : [1, 2] as (1 | 2)[], mine = ant.neg || ant.inv ? [1, 2] as (1 | 2)[] : [ant.own.option];
        if (!(f && frameMix(clause, f)) && !opps.some((q) => mine.some((o) => Math.abs(payoff(ant.own.player, o, q) - N) < 1e-9 && Math.abs(payoff(ant.own.player, (3 - o) as 1 | 2, q) - M) < 1e-9)))
          issues.push(`prose says ${ant.own.player}'s option ${ant.own.option} earns ${N} rather than ${M} against opponent option ${opps.join(' or ')}, but ${opps.map((q) => describe(ant.own.player, ant.own.option, q)).join('; ')}`);
        return fh ? fh.index + fh.length : end;
      };
      const PAIR = String.raw`(-?\d+(?:\.\d+)?)\s*(?:rather\s+than|instead\s+of|vs\.?|versus|compared\s+(?:to|with)|over)\s*(?:only\s+|just\s+)?(-?\d+(?:\.\d+)?)(?!\d|\.\d|\s*%)`;
      // "… at East Hub, 4 rather than -2": a bare pair right after an opponent label is the same statement, verb elided.
      // S26h: so does ", which gives A N rather than M" hung on the claim's own label ("Given that B will always audit fully, A's
      // best reply is Comply Fully, which gives A -2 rather than -9 for Cut Corners", real, true): the claim's frame is its column.
      for (const pm of clause.matchAll(new RegExp(String.raw`,\s+(?:(?:(?:thus|thereby|so)\s+)?(?:earning|paying|getting|yielding|netting|receiving|collecting|scoring|giving)\s+(?:(?:player\s+)?([AB])\s+|it\s+)?(?:a\s+payoff\s+of\s+)?|(which)\s+(?:(?:also|still|then)\s+)?(?:gives|pays|earns|yields|nets|returns)\s+(?:(?:player\s+)?([AB])\s+|her\s+|him\s+|it\s+|them\s+)?(?:a\s+payoff\s+of\s+)?)?${PAIR}`, 'gi'))) {
        const at = pm.index ?? 0, ant = claims.filter((c) => c.end <= at).pop(), fr = ant && tgt.get(ant);
        const [, l1, wh, l2, N0, M0] = pm, who = l1 ?? l2;
        if (wh && (!ant || ant.own.index + ant.own.length !== at)) continue;
        if (!ant || !fr || ant.rcp || (who && who !== ant.own.player)) continue;
        if (/^,\s+-?\d/.test(pm[0]) && !hits.some((h) => h.player !== ant.own.player && h.index > ant.own.index && h.index + h.length === at)
          && !(/^\s*$/.test(clause.slice(ant.end, at)) && /^\s*,?\s*(?:against|versus|vs\.?|facing|at|when|if|under)\s/i.test(clause.slice(at + pm[0].length)))) continue;
        // "… 8 rather than -9 for Bold or -5 rather than -7 for Steady": each elided pair is judged in its own frame.
        for (let e = figAt(ant, fr, at, at + pm[0].length, Number(N0), Number(M0)), k: RegExpExecArray | null; (k = new RegExp(String.raw`^\s*,?\s*(?:and|or)\s+${PAIR}`, 'i').exec(clause.slice(e))) && e < clause.length;)
          e = figAt(ant, fr, e, e + k[0].length, Number(k[1]), Number(k[2]));
      }
    }
    carry = sentLast;
  }
  return { issues, claims: claimCount };
}
