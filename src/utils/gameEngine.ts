/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { GamePayoffs, SimState, NashEquilibrium, PresetGame, PathSegment } from '../types';

/**
 * Player-colored spans for preset descriptions. TRUSTED, app-authored HTML —
 * these strings are injected via dangerouslySetInnerHTML, which is exactly why
 * user- and model-written text never goes through this path (it is rendered as
 * plain text and colored by the ColorCoded component instead).
 * Classes match the matrix editor's player coloring and adapt to dark mode,
 * unlike the hard-coded hex spans they replace.
 */
const spanA = (t: string) => `<span class="text-player-a-ink dark:text-player-a-ink-dark font-semibold">${t}</span>`;
const spanB = (t: string) => `<span class="text-player-b-ink dark:text-player-b-ink-dark font-semibold">${t}</span>`;

export const PRESETS: Record<string, PresetGame> = {
  search: {
    key: 'search',
    name: 'Search Game',
    a11: 2, b11: -2,  a12: 0, b12: 0,
    a21: 0, b21: 0,   a22: 1, b22: -1,
    row1Label: 'Search L', row2Label: 'Search R',
    col1Label: 'Hide L',   col2Label: 'Hide R',
    actorA: ['searcher'], actorB: ['hider'],
    // RED-PUBLIC B: this preset already carried real row/col labels
    // ("Search L"/"Hide R") but the prose named the same options by their
    // internal index instead ("Left (Row 1)") — a reader sees one name over
    // the matrix and a different one two lines below it, naming the same
    // cell. The label IS the option's name now; prose says "Left"/"Right"
    // and lets the header supply "Search L"/"Search R" rather than repeating
    // (and contradicting) it.
    desc: `<strong>Search Game:</strong> A ${spanA('searcher')} chooses to look ${spanA('Left')} or ${spanA('Right')}; `
        + `a ${spanB('hider')} simultaneously picks ${spanB('Left')} or ${spanB('Right')}. `
        + `The ${spanA('searcher')} wins 2 by finding the ${spanB('hider')} at the left door, and 1 at the right door. `
        + `The ${spanB("hider's")} payoffs are the exact negatives (zero-sum). Neither player has a dominant strategy; both must randomize. `
        + `The unique Nash Equilibrium is mixed: ${spanA('Searcher plays Left with probability 1/3')}, ${spanB('Hider hides Left with probability 1/3')}. `
        + 'Notice the flat spot in both expected-payoff surfaces at (x*, y*)=(1/3, 1/3).'
  },
  bos: {
    key: 'bos',
    name: 'Battle of the Sexes',
    a11: 2, b11: 1,  a12: 0, b12: 0,
    a21: 0, b21: 0,  a22: 1, b22: 2,
    // RED-PUBLIC A: this preset had no row/col labels of its own, so the
    // matrix header fell back to the generic "Row 1"/"Col 2" — technical
    // grid jargon sitting under a matrix whose whole point is Opera vs.
    // Football. Both players choose between the same two venues, so both
    // sides share one label pair.
    row1Label: 'Opera', row2Label: 'Football',
    col1Label: 'Opera', col2Label: 'Football',
    actorA: ['Opera'], actorB: ['Football'],
    desc: '<strong>Battle of the Sexes:</strong> Two partners want to spend the evening together but prefer different activities. '
        + `Player A prefers the ${spanA('Opera')}, `
        + `Player B prefers ${spanB('Football')}. `
        + 'Being together matters to both, but each would rather be at their favourite venue. '
        + `Payoffs: (Opera,Opera)=(${spanA('2')},${spanB('1')}), (Opera,Football)=(${spanA('0')},${spanB('0')}), `
        + `(Football,Opera)=(${spanA('0')},${spanB('0')}), (Football,Football)=(${spanA('1')},${spanB('2')}).`
  },
  pd: {
    key: 'pd',
    name: 'Prisoners Dilemma',
    a11: 3, b11: 3,  a12: 0, b12: 5,
    a21: 5, b21: 0,  a22: 1, b22: 1,
    // Both suspects face the same choice (Cooperate/Defect), so one label
    // pair for both sides, same reasoning as Battle of the Sexes above. No
    // actorA/actorB: the story never distinguishes "suspect one" from
    // "suspect two" by name or role, and inventing a noun neither the desc
    // nor the game states would color text the reader never sees justified.
    row1Label: 'Cooperate', row2Label: 'Defect',
    col1Label: 'Cooperate', col2Label: 'Defect',
    desc: '<strong>Prisoner\'s Dilemma:</strong> Two suspects are arrested and held in separate cells. '
        // RED-APP-21/004: "/" between two inline spans is not a line-break opportunity, so
        // "Cooperate/Cooperate" was one unbreakable token wider than a phone viewport under
        // zoom. U+200B after the slash lets it wrap; nothing visible changes.
        + `Each can ${spanA('Cooperate')}/\u200B${spanB('Cooperate')} with their partner by remaining silent, or ${spanA('Defect')}/\u200B${spanB('Defect')} by confessing. `
        + 'Defecting is a strictly dominant strategy for both players, leading them inexorably to the unique dominant strategy Nash Equilibrium of '
        + `mutual defection (${spanA('1')},${spanB('1')}), `
        + `even though mutual cooperation would have yielded a much higher payoff (${spanA('3')},${spanB('3')}) for both.`
  },
  cnr: {
    key: 'cnr',
    name: 'Cops & Robbers',
    a11: 3, b11: 2,  a12: 3, b12: 3,
    a21: 2, b21: 4,  a22: 4, b22: 1,
    row1Label: 'Stay at Home', row2Label: 'Commit a Crime',
    col1Label: 'Patrol',       col2Label: 'Eat Donuts',
    actorA: ['robber'], actorB: ['cop'],
    desc: `<strong>Cops &amp; Robbers:</strong> A ${spanA('robber')} chooses to ${spanA('Stay at Home')} or ${spanA('Commit a Crime')}. `
        + `A ${spanB('cop')} simultaneously decides to ${spanB('Patrol')} or ${spanB('Eat Donuts')}. `
        + `The ${spanA('robber')} wants to commit crime undetected, while the ${spanB('cop')} wants to patrol and catch them. `
        + `${spanA("Robber's payoff")} is maximized (${spanA('4')}) when they commit crime while the cop eats donuts; `
        + `${spanB("cop's payoff")} is maximized (${spanB('4')}) when patrolling while a crime is committed. `
        + `Payoffs (clockwise from top-left): (${spanA('3')},${spanB('2')}), (${spanA('3')},${spanB('3')}), (${spanA('4')},${spanB('1')}), (${spanA('2')},${spanB('4')}).`
  },
  spy: {
    key: 'spy',
    name: 'Spy vs. Analyst',
    a11: 3, b11: -3,  a12: -2, b12: 2,
    a21: -1, b21: 1,  a22: 0, b22: 0,
    row1Label: 'Leak Intel', row2Label: 'Stay Silent',
    col1Label: 'Publish',    col2Label: 'Hold Story',
    actorA: ['spy'], actorB: ['analyst'],
    desc: `<strong>Spy vs. Analyst:</strong> A ${spanA('spy')} chooses to ${spanA('leak classified intel')} or ${spanA('stay silent')}. `
        + `An ${spanB('analyst')} simultaneously decides to ${spanB('publish a story')} or ${spanB('hold it')}. `
        + `The ${spanA('spy')} gains from publication when leaking but loses credibility if silent and published. `
        + `The ${spanB('analyst')} profits from a confirmed scoop but risks backlash if they publish without a leak. `
        + 'This zero-sum-adjacent game has no pure Nash Equilibrium — both players must mix their strategies. '
        + `Payoffs (clockwise from top-left): (${spanA('3')},${spanB('−3')}), (${spanA('−2')},${spanB('2')}), (${spanA('0')},${spanB('0')}), (${spanA('−1')},${spanB('1')}).`
  },
  penalty: {
    key: 'penalty',
    name: 'Penalty Kick',
    // Built for the guided tour's regret act, tuned by brute force for the
    // parallel-contraction dynamics: dY = -22 with roots y* = 4/11 and
    // x* = 1/11. The strategy lines sit at the corridor midpoints (0.5), so
    // A's line starts leaning 3 payoff units (12.5% of the z-range) and B's 9
    // (37.5%) — and because y* is 3x nearer the midpoint than x*, y declares
    // first (4% regret-declare threshold) while B's line still holds ~2.5
    // units of lean (10%). Both leaning at the start, one still leaning at
    // the first find: measured as the practical maximum for a zero-sum 2x2
    // under these dynamics (equalized optimum ~13%).
    a11: -12, b11: 12,  a12: 8, b12: -8,
    a21: 2, b21: -2,  a22: 0, b22: 0,
    row1Label: 'Aim Left', row2Label: 'Aim Right',
    col1Label: 'Dive Left', col2Label: 'Dive Right',
    actorA: ['kicker'], actorB: ['goalie'],
    desc: `<strong>Penalty Kick:</strong> A ${spanA('kicker')} picks a side to shoot (${spanA('Aim Left')} or ${spanA('Aim Right')}); `
        + `the ${spanB('goalie')} simultaneously picks a side to dive (${spanB('Dive Left')} or ${spanB('Dive Right')}). `
        + `The ${spanA("kicker's")} left-side strike is lethal when the ${spanB('goalie')} guesses wrong but easily smothered when read; `
        + 'the right side is safer but weaker. Zero-sum with no pure Nash Equilibrium — both players must mix. '
        + `Payoffs (clockwise from top-left): (${spanA('−12')},${spanB('12')}), (${spanA('8')},${spanB('−8')}), (${spanA('0')},${spanB('0')}), (${spanA('2')},${spanB('−2')}).`
  },
  custom: {
    key: 'custom',
    name: 'Custom',
    desc: 'Enter your own payoff values in the matrix below.'
  }
};

// ── Payoff functions ─────────────────────────────────────────────────────────
// A payoff EXACTLY 0, or exactly a half thousandth, at a point the app holds exactly returns that value, not
// float dust: a mixed NE's exact zero printed "E[A]=less than 0.001" (BLUE-LOOP-MATH-22 F10), and -0.3125 held
// as -0.31249999999999994 rounded to -0.312 (Z1). Dust is < 1e-12, so the exact check only runs within 1e-9.
export function EA(x: number, y: number, g: GamePayoffs): number {
  const v = x * y * g.a11 + x * (1 - y) * g.a12 + (1 - x) * y * g.a21 + (1 - x) * (1 - y) * g.a22;
  return undust(v, x, y, [g.a11, g.a12, g.a21, g.a22]);
}

export function EB(x: number, y: number, g: GamePayoffs): number {
  const v = x * y * g.b11 + x * (1 - y) * g.b12 + (1 - x) * y * g.b21 + (1 - x) * (1 - y) * g.b22;
  return undust(v, x, y, [g.b11, g.b12, g.b21, g.b22]);
}

const milli = (v: number): number | null => { const m = Math.round(v * 1000); return Math.abs(v * 1000 - m) < 1e-6 ? m : null; };
/** The rational a value stands for: its 3dp decimal when it is one, else the float's own exact binary value. */
function exactOf(v: number): [bigint, bigint] {
  const m = milli(v);
  if (m !== null && m / 1000 === v) return [BigInt(m), 1000n];
  let d = 1n;
  while (!Number.isInteger(v)) { v *= 2; d *= 2n; }
  return [BigInt(v), d];
}
/**
 * A probability as the rational the app means by it: the one with denominator ≤ 1e6 within 2^-50
 * (roots have denominators ≤ 4e5, continuum midpoints ≤ 8e5, grid 1000; two such rationals are
 * ≥ 1e-12 apart, so the match is unique), found among the continued-fraction convergents.
 * ponytail: a float that is not such a rational but lies within 2^-50 of one reads as it.
 */
function ratOf(v: number): [bigint, bigint] {
  const [n, d] = exactOf(v);
  if (v < 0 || v > 1) return [n, d];
  let a = n, b = d, h0 = 0n, h = 1n, k0 = 1n, k = 0n;
  while (b !== 0n) {
    const q = a / b;
    [h0, h, k0, k] = [h, q * h + h0, k, q * k + k0];
    if (k > 1000000n) break;
    const err = h * d - n * k;
    if ((err < 0n ? -err : err) * 2n ** 50n <= d * k) return [h, k];
    [a, b] = [b, a - q * b];
  }
  return [n, d];
}
/** v, or the zero or half thousandth beside it when the payoff with cells c at (x, y) is exactly that (BigInt test). */
function undust(v: number, x: number, y: number, c: number[]): number {
  const h = Math.round(v * 2000), near = h / 2000 || 0;
  if (v === near || !(Math.abs(v - near) < 1e-9) || (h !== 0 && h % 2 === 0)) return v;   // `!(<)`: NaN leaves here
  const [xn, xd] = ratOf(x), [yn, yd] = ratOf(y);
  const k = c.map(exactOf), D = k.reduce((a, [, d]) => a * d, 1n);   // a common denominator
  const [k11, k12, k21, k22] = k.map(([n, d]) => n * (D / d));
  const e = xn * (yn * k11 + (yd - yn) * k12) + (xd - xn) * (yn * k21 + (yd - yn) * k22);
  return e * 2000n === BigInt(h) * xd * yd * D ? near : v;
}

// ── Regret (independent NE oracle) ────────────────────────────────────────────
// A profile (x,y) is a Nash equilibrium iff neither player has positive regret.
// These are computed straight from the payoff matrix and share NO code with
// computeAllNE, so they are a genuine independent oracle: the fuzz suite and the
// report validator can cross-check computeAllNE's output against them.
// INVARIANT: computeAllNE must never call these — doing so would collapse the two
// computations into one and destroy that independence.
export function regretA(x: number, y: number, g: GamePayoffs): number {
  const rA1 = y * g.a11 + (1 - y) * g.a12;
  const rA2 = y * g.a21 + (1 - y) * g.a22;
  return Math.max(rA1, rA2) - (x * rA1 + (1 - x) * rA2);
}

export function regretB(x: number, y: number, g: GamePayoffs): number {
  const rB1 = x * g.b11 + (1 - x) * g.b21;
  const rB2 = x * g.b12 + (1 - x) * g.b22;
  return Math.max(rB1, rB2) - (y * rB1 + (1 - y) * rB2);
}

/**
 * THE rounding to 3 dp. An exact half goes away from zero for both signs (Z1): Math.round sends -5812.5 up,
 * so a zero-sum game printed E[A] = -5.812 beside E[B] = 5.813. A half is the float nearest k/2000, because
 * v * 1000 can miss it (2.0035 * 1000 = 2003.4999999999998).
 */
export function r3(v: number): number {
  const a = Math.abs(v), h = Math.round(a * 2000);
  return Math.sign(v) * (a === h / 2000 ? Math.ceil(h / 2) : Math.round(a * 1000)) / 1000;
}

/**
 * Strip a "-" from a fixed-precision string whose digits are ALL zero.
 *
 * `.toFixed` preserves the sign of the original number regardless of whether
 * any printed digit survives — `(-0.0001).toFixed(3)` is `"-0.000"` — so a
 * tiny negative value that merely ROUNDS to zero at some precision prints as
 * if it were a negative quantity, when the honest reading at that precision
 * is "zero, sign unknown". Only strips when EVERY digit is 0 — a real nonzero
 * digit (e.g. "-0.001") keeps its sign.
 */
function collapseNegZeroDisplay(s: string): string {
  return /^-0(\.0*)?$/.test(s) ? s.slice(1) : s;
}

// ── Typed-field input ────────────────────────────────────────────────────────
/**
 * The ONE conversion from a typed or pasted field to a number.
 *
 * Every numeric control used to answer "is this string a number?" for itself,
 * and the same question got wrong answers pointing in OPPOSITE directions:
 *
 *  - The matrix editor's onChange normalised unicode minus signs; its onBlur
 *    did not. A pasted "−4" (U+2212, what PDF/Word/LaTeX produce) was
 *    accepted on change — every panel recomputed and named the equilibrium for
 *    −4 — then silently reset to 0 on the way out of the cell, which is what
 *    clicking Run does before the run starts. On A=[[−4,4],[2,0]],
 *    B=[[1,0],[0,2]] the report went from the true (x*=0.667, y*=0.400,
 *    E[A]=0.800) to a different game's (0.667, 0.667, 1.333).
 *
 *  - The start-point fields used `parseFloat(x0) || 0.217`, and 0 is falsy. So
 *    x0 = 0 — advertised by the input's own min="0.0", and where the down
 *    button lands from 0.010 — ran from 0.217, and the log opened
 *    "Start (0.217, 0.500)" above a box reading 0.
 *
 * Both vanish once there is exactly one parser AND it signals "not a number" as
 * `null` rather than as a substitute value: a legitimate 0 can never be mistaken
 * for absent, and a normalisation cannot be present at one site and missing at
 * the next. Callers choose their own fallback, explicitly.
 *
 * parseFloat semantics are kept deliberately: Number() would read "" as 0 and
 * "0x10" as 16. Only the normalisation and the null contract are new.
 */
// U+2212 minus, U+2013/2014/2015 dashes, U+2012 figure dash, U+2010/2011
// hyphens, U+2043 hyphen bullet, U+02D7 modifier minus, U+FF0D fullwidth,
// U+FE63/FE58 small forms. Escapes, not glyphs: the literal characters are
// mutually indistinguishable in a monospace diff, and this file has been bitten
// by that five times.
const NUMERIC_INPUT_MINUS = /[\u2212\u2013\u2014\u2015\u2012\u2010\u2011\u2043\u02D7\uFF0D\uFE63\uFE58]/g;
const NUMERIC_INPUT_PLUS = /[\uFF0B\uFE62]/g;
// RED-APP-3 finding 002: fullwidth digits (code points U+FF10 through
// U+FF19 -- the digit forms an IME's fullwidth input mode, or a pasted CJK
// document, produces) were never added to this normalisation, only the
// fullwidth minus/plus signs were. parseFloat only recognises ASCII 0-9, so
// a fullwidth-typed "31" (using the fullwidth digit glyphs, not the ASCII
// ones) made it return NaN immediately, and the caller's null-fallback
// silently committed 0 -- indistinguishable on screen from the user having
// typed zero on purpose. Same bug class as the minus-sign block above (a
// real, meaningful keystroke discarded with no signal), just never extended
// to digits.
//
// Also normalises the fullwidth full stop (U+FF0E) to ASCII "." for the
// same reason: without it, a fullwidth-typed "0.5" digit-normalises to
// ASCII "0" followed by an unrecognised fullwidth dot, and parseFloat then
// stops right after that leading "0" -- returning the NUMBER 0 (a real,
// parseable value) rather than null, which is actually WORSE than the
// pre-fix behaviour: null at least falls back to each field's own
// documented default, where a silently-parsed 0 does not. Both characters
// must normalise together for a fullwidth decimal to survive at all.
//
// U+FF10-U+FF19 is contiguous and exactly 0xFEE0 above its ASCII digit
// (U+FF10 - 0xFEE0 = 0x30 = the character "0"), so a single codepoint-shift
// covers all ten digits -- normalised the same "escape, not glyph" way as
// the minus/plus classes above, for the same reason (five bites is enough
// to distrust a literal character pasted into this file).
const FULLWIDTH_DIGIT_OFFSET = 0xff10 - 0x30;
const FULLWIDTH_FULL_STOP = 0xff0e;
function normalizeFullwidthDigits(s: string): string {
  return s
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - FULLWIDTH_DIGIT_OFFSET))
    .replace(new RegExp(String.fromCharCode(FULLWIDTH_FULL_STOP), 'g'), '.');
}

/**
 * RED-DESKTOP-9/002: a comma anywhere in a numeric field's raw text. Exported
 * so a caller (App.tsx's payoff-cell handlers) can special-case the comma
 * failure mode specifically — e.g. to show a targeted hint — without
 * duplicating what counts as "a comma" here.
 *
 * `parseFloat` does not reject a trailing comma as unparseable: it parses
 * only the LEADING digits it recognises and silently stops, so "3,5" reads
 * as 3 and "1,000" reads as 1 — a real, meaningful keystroke silently
 * truncated to a DIFFERENT, plausible-looking number, with nothing on
 * screen telling the user their input was cut short. A comma is genuinely
 * ambiguous (the decimal separator across most of continental Europe and
 * Latin America; a thousands separator elsewhere) and reinterpreting it
 * either way risks silently changing what the user meant even when it
 * "succeeds" — so it is rejected outright, the same as any other
 * unparseable string, rather than guessed at.
 *
 * CodeRabbit (CLI, this branch): the ASCII-only check missed U+FF0C
 * FULLWIDTH COMMA — an IME's fullwidth input mode emits it, exactly the
 * same source as the fullwidth DIGITS `normalizeFullwidthDigits` already
 * handles a few lines below — so "３，５" (fullwidth 3, fullwidth comma,
 * fullwidth 5) parsed as 3 with no comma ever detected: the same silent
 * truncation this function exists to close, just spelled with a different
 * comma glyph. Checked BEFORE normalisation (like the ASCII case), since a
 * caller must reject before ever calling parseFloat, not after.
 */
export function containsAmbiguousComma(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && /[,\uFF0C]/.test(raw);
}

/** Exactly one complete decimal number (optional sign/exponent), nothing else. */
const SINGLE_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
function canonicalNumericText(raw: string): string {
  return normalizeFullwidthDigits(raw.replace(NUMERIC_INPUT_MINUS, '-').replace(NUMERIC_INPUT_PLUS, '+')).trim();
}

/**
 * RED-APP-10/002 (director-generalised from RED-DESKTOP-9/002): WHY a typed
 * field cannot commit, for the hint beside it. 'comma' — an ambiguous decimal/
 * thousands separator; 'not-one-number' — more than one number or trailing
 * text ("3 5", "3\t5" from a spreadsheet, "2-3"), which parseFloat used to
 * truncate silently to the leading digits. In-progress typing ("", "-", ".",
 * "-.") is not a problem yet — the inactivity timer handles it.
 */
export function numericInputProblem(raw: string | null | undefined): 'comma' | 'not-one-number' | null {
  if (typeof raw !== 'string') return null;
  if (containsAmbiguousComma(raw)) return 'comma';
  const canonical = canonicalNumericText(raw);
  if (canonical === '' || /^[+-]?\.?$/.test(canonical)) return null;
  // A syntactically fine number that is not finite ("1e9999") cannot commit either.
  return SINGLE_NUMBER.test(canonical) && Number.isFinite(parseFloat(canonical)) ? null : 'not-one-number';
}

export function parseNumericInput(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  if (containsAmbiguousComma(raw)) return null;
  const canonical = canonicalNumericText(raw);
  // The whole string must be ONE number: parseFloat's prefix semantics read
  // "3 5" as 3 and "2-3" as 2 with nothing on screen saying so (RED-APP-10/002).
  if (!SINGLE_NUMBER.test(canonical)) return null;
  const v = parseFloat(canonical);
  return Number.isFinite(v) ? v : null;
}

/**
 * RED-APP-21/001: the range each typed numeric field clamps to, named once so
 * the field, its hint text and its tests cannot drift apart. `lo`/`hi` are the
 * bounds; `label` is what the hint says.
 */
export const PAYOFF_RANGE = { lo: -100, hi: 100, label: '-100 to 100' } as const;
export const START_RANGE = { lo: 0, hi: 1, label: '0 to 1' } as const;
export const STEP_SIZE_RANGE = { lo: 0.001, hi: 0.999, label: '0.001 to 0.999' } as const;

export type NumericFieldProblem = 'comma' | 'not-one-number' | 'out-of-range';

/**
 * RED-APP-21/001: ONE commit for every clamping numeric field, returning WHY as
 * well as WHAT. The old commit helpers returned a bare number, so a typed "150"
 * committed 100 into the live game while the box still read "150" — the one
 * numeric-input problem class with no hint. `problem` is 'out-of-range' only
 * when the CLAMP actually moved the parsed value; 3-dp quantising is not a
 * problem, and neither is in-progress text ("", "-", "1e"), which parses to
 * null and commits the fallback exactly as before.
 */
export function commitNumericField(
  raw: string | null | undefined,
  range: { lo: number; hi: number },
  opts: { fallback: number; quantise?: boolean },
): { value: number; problem: NumericFieldProblem | null } {
  const syntax = numericInputProblem(raw);
  if (syntax) return { value: opts.fallback, problem: syntax };
  const parsed = parseNumericInput(raw);
  const base = parsed === null ? opts.fallback : parsed;
  const rounded = opts.quantise ? r3(base) : base;
  const value = Math.max(range.lo, Math.min(range.hi, rounded));
  // Compare against the PARSED number, not the rounded one: r3 is canonicalising,
  // not clamping, so "0.0004" is not out of range for a [0,1] field even though
  // quantising would round it to 0 (unit.test.ts R5b).
  const clamped = parsed !== null && (parsed < range.lo || parsed > range.hi);
  return { value, problem: clamped ? 'out-of-range' : null };
}

/** What a matrix cell commits, given exactly the string the input holds. */
export function commitPayoffInput(raw: string | null | undefined): number {
  return commitNumericField(raw, PAYOFF_RANGE, { fallback: 0, quantise: true }).value;
}

/** A whole matrix through the one cell door. Stored rows can predate the server's
 *  3-dp clean (2026-06-17) or be malformed, so a saved card and the game it loads
 *  must both read THIS, never the row as stored (BLUE-LOOP-MATH-22 F4). */
export function commitPayoffs(g: Partial<Record<keyof GamePayoffs, unknown>> | null | undefined): GamePayoffs {
  const c = (k: keyof GamePayoffs) => commitPayoffInput(String(g?.[k]));
  return { a11: c('a11'), a12: c('a12'), a21: c('a21'), a22: c('a22'), b11: c('b11'), b12: c('b12'), b21: c('b21'), b22: c('b22') };
}

/**
 * What a start coordinate commits. Only a genuinely unparseable field falls
 * back — 0 is a legal start point, not a missing one.
 */
export function commitStartCoordinate(raw: string | null | undefined, fallback = 0.217): number {
  // Held on the 1e-6 grid, which ratOf reads exactly: EA/EB read a coordinate as the rational
  // (denominator ≤ 1e6) within 2^-50, so a typed "0.3333333333333333" printed E[A] = 0 for a
  // nonzero payoff (BLUE-LOOP-MATH-22 F14). 0.0004 stays 0.0004 (R5b).
  return Math.round(commitNumericField(raw, START_RANGE, { fallback }).value * 1e6) / 1e6;
}

/**
 * What the shrink step / regret weight commits. Non-positive is not a legal
 * setting for either mode, so an unusable field keeps the value in force.
 */
export function commitStepSizeField(
  raw: string | null | undefined,
  current: number,
): { value: number; problem: NumericFieldProblem | null } {
  const syntax = numericInputProblem(raw);
  if (syntax) return { value: current, problem: syntax };
  const v = parseNumericInput(raw);
  // Non-positive keeps the value in force AND says so: it is out of the
  // advertised range, not in-progress typing.
  if (v === null) return { value: current, problem: null };
  if (v <= 0) return { value: current, problem: 'out-of-range' };
  return commitNumericField(raw, STEP_SIZE_RANGE, { fallback: current, quantise: true });
}

export function commitStepSize(raw: string | null | undefined, current: number): number {
  return commitStepSizeField(raw, current).value;
}

/** What the "Go to step" box commits: a step index, or null if unusable. */
export function commitStepIndex(raw: string | null | undefined): number | null {
  const v = parseNumericInput(raw);
  return v === null ? null : Math.trunc(v);
}

/**
 * The minus-sign normaliser for PROSE, which needs a narrower rule than a
 * numeric field does.
 *
 * The validators used to decide this per regex, so the set of characters
 * treated as a minus varied by call site — and failed in both directions:
 * three checks missed 100% of false claims written with any unicode minus
 * (measured, 400/400 x 5 spellings), while the comparative check, whose class
 * omits U+2014/U+FF0D/U+2010, read "—4" as 4 and flagged 35% of TRUE claims
 * as false.
 *
 * In prose an en/em dash is usually punctuation, so normalising it blindly
 * would invent negative numbers. U+2212/U+FF0D/U+2010/U+2011/U+02D7 can only be
 * arithmetic or a hyphen and convert unconditionally; an en/em dash converts
 * only in SIGN POSITION — after start, whitespace or an opening/operator
 * character, and immediately before a digit. So "3–5" stays a range and
 * "5 — and" stays punctuation. \s already covers U+00A0 and U+202F.
 */
const PROSE_UNAMBIGUOUS_MINUS = /[\u2212\uFF0D\u2010\u2011\u02D7]/g;
const PROSE_SIGNED_DASH = /(^|[\s(\[{$=≈≃~,:;])[\u2013\u2014\u2015\u2012](?=\d)/g;

export function normalizeProseMinus(text: string): string {
  if (typeof text !== 'string') return text;
  return text.replace(PROSE_UNAMBIGUOUS_MINUS, '-').replace(PROSE_SIGNED_DASH, '$1-');
}

/**
 * How much regret a QUANTISED coordinate can carry while still naming a genuine
 * equilibrium.
 *
 * The simulation reports coordinates through `r3`, so each is up to 5e-4 from
 * the true value. Regret is bilinear, so that displacement admits a residual of
 * roughly (coordinate error) x (payoff spread) per player. Comparing against a
 * flat 1e-6 — as this check first did — declared the app's OWN flagship preset
 * "Settled (not an NE)": the Search Game's (1/3, 1/3) carries 6.67e-4 of purely
 * quantisation-induced regret, and 87.8% of converged mixed runs tripped it,
 * including guided-tour step 15. Scale the tolerance to the thing that causes
 * it instead of guessing a constant.
 */
export function neTolerance(g: GamePayoffs): number {
  return Math.max(neTolerancePlayer(g, 'A'), neTolerancePlayer(g, 'B'));
}

/**
 * Tolerance for ONE player, scaled by THAT player's own payoff range.
 *
 * The global-spread version was not invariant under rescaling a SINGLE player's
 * payoffs: on A=[[0,100],[0,-100]], B=[[0,0.399],[10,9.99]] the spread came from
 * A's ±100, inflating the tolerance applied to B's regret 100x (0.02 -> 0.4) and
 * certifying (1,1) — where B gains 0.399 by switching — as a pure equilibrium.
 * Divide A's payoffs by 100 (which cannot move either player's equilibrium set)
 * and the identical point was correctly refused. A player's own regret must be
 * judged against a tolerance built from that player's own payoffs.
 */
export function neTolerancePlayer(g: GamePayoffs, who: 'A' | 'B'): number {
  const vals = who === 'A' ? [g.a11, g.a12, g.a21, g.a22] : [g.b11, g.b12, g.b21, g.b22];
  const spread = Math.max(...vals) - Math.min(...vals);
  return Math.max(1e-9, 4 * 5e-4 * spread);
}


/**
 * The solution-concept noun for a realised profile, decided from the
 * COORDINATES rather than from which code path arrived or from the nearest
 * listed equilibrium.
 *
 * EXACT vertex test — deliberately NOT the 3dp-rounded one. Deciding this on
 * rounded values announced "PURE STRATEGY NASH EQUILIBRIUM REACHED" on
 * A=[[100,0],[-100,0.09]], B=[[0,0.09],[100,-100]], whose unique equilibrium is
 * strictly mixed at x*=200/200.09, y*=0.09/200.09 and which has NO pure
 * equilibrium at all (every corner has a deviator). Both coordinates round to a
 * vertex, so the rounded test called it pure. That is the exact collapse
 * `fmtProb` refuses to perform three lines up; performing it here handed the
 * user a false solution concept. Rounding is for DISPLAY, never for deciding
 * what is true — render the coordinates with `fmtProb` so the printed numbers
 * ("more than 0.999") agree with the noun instead of contradicting it.
 */
/**
 * The equilibrium the run converged to — exact coordinates, exact concept.
 *
 * Naming the point the run STOPPED at is wrong: the shrink search can lock on
 * the domain boundary at (1,0) while the only equilibrium is mixed at 0.99937,
 * and the regret there IS the rounding error (0.00062 of coordinate x a slope
 * of 40 = 0.025), so it passes the gate and the box announced a PURE
 * equilibrium on a game with none.
 *
 * Recovering it by testing whether `r3(cx)` matched `r3(mixedNE.x)` was worse —
 * a coincidence test that failed in both directions: it missed on the boundary
 * lock (reprinting the same lie) and it hit SPURIOUSLY when a genuine pure NE
 * at (1,1) shared three decimals with the mixed NE, printing the mixed NE's
 * coordinates beside the pure point's payoffs.
 *
 * One rule instead: project the exact converged point onto the exact
 * equilibrium set and report the nearest member. At a true pure NE the distance
 * is 0 and the point names itself; near a mixed NE the projection lands on the
 * mixed NE. No rounding participates in the decision.
 */
export function resolveProfile(g: GamePayoffs, s: Pick<SimState, 'exactX' | 'exactY'>): { x: number; y: number; concept: 'pure' | 'mixed' } {
  const px = s.exactX, py = s.exactY;
  let best: { x: number; y: number; d: number } | null = null;
  for (const r of equilibriumSet(g)) {
    const x = Math.max(r.x0, Math.min(r.x1, px));
    const y = Math.max(r.y0, Math.min(r.y1, py));
    const d = Math.hypot(x - px, y - py);
    if (!best || d < best.d) best = { x, y, d };
  }
  if (!best) return { x: px, y: py, concept: profileConcept(px, py) };
  return { x: best.x, y: best.y, concept: profileConcept(best.x, best.y) };
}

/** The ONE point every rendering shows (panel, Step/━━ lines, sphere, hover): the exact position, or, once
 *  converged on an equilibrium, the member resolveProfile names (the banner's). cx/cy are r3-collapsed inputs to
 *  the dynamics: formatting them printed "0.000" for 0.0004 and 0.219 beside a banner's 0.22 (S10). The 1e-3 bound
 *  (measured runs settle <= 6.5e-4 away) keeps a run left over from an edited game where it stopped. */
export function shownPoint(g: GamePayoffs, s: Pick<SimState, 'exactX' | 'exactY' | 'converged' | 'convergedIsNE'>): { x: number; y: number } {
  const at = { x: s.exactX, y: s.exactY };
  if (!s.converged || s.convergedIsNE === false) return at;
  const r = resolveProfile(g, s);
  return Math.abs(r.x - at.x) < 1e-3 && Math.abs(r.y - at.y) < 1e-3 ? { x: r.x, y: r.y } : at;
}



export function profileConcept(x: number, y: number): 'pure' | 'mixed' {
  const atVertex = (v: number) => v === 0 || v === 1;
  return atVertex(x) && atVertex(y) ? 'pure' : 'mixed';
}

/**
 * `fmtProb` for KaTeX. Its non-numeric forms ("more than 0.999") are PROSE, and
 * dropping prose into math mode renders it as concatenated italic variables —
 * "x∗=morethan0.999". Wrap those in \text{} so the honest form stays readable;
 * plain numbers pass through as maths.
 */
export function texProb(v: number): string {
  const s = fmtProb(v);
  return /^-?[0-9.]+$/.test(s) ? s : `\\text{${s}}`;
}

/**
 * Which players are ACTUALLY indifferent at (x, y), per the CONVERGENCE
 * tolerance (`neTolerancePlayer`, job 1 — see its own docstring).
 *
 * The converged box used to assume that a "mixed" profile means both players
 * are indifferent, and printed both indifference equations. On a CONTINUUM only
 * one player is indifferent — the other strictly prefers the pure strategy it
 * is sitting on, which is precisely why it sits there. That box printed
 * "A indifferent: E[Row 1] = 3.783 ≈ E[Row 2] = -0.698" — a 4.481 gap asserted
 * as an approximate equality. Ask, never assume.
 *
 * NOT the panel's arbiter any more (director decision, 2026-09-02, "Option
 * B"): `src/components/equilibriumPanel.ts`'s `indifferenceLine` used to take
 * this function's verdict as its ≈-vs-strict decision, which let a
 * large-spread game's tolerance exceed a full display unit and print "≈"
 * between two numbers that read differently on screen. The panel now decides
 * that question itself, from the printed digits alone — this function has no
 * production caller left, kept as a directly-tested utility answering the
 * game-theoretic question it was built for (job 1's kind of tolerance, not
 * job 2's display question).
 */
export function indifferenceAt(g: GamePayoffs, x: number, y: number): { a: boolean; b: boolean } {
  // Per-player: the combined tolerance let A's +/-100 spread decide that B was
  // "indifferent" across a gap of 0.3599 — 90% of B's entire payoff range.
  const tolA = neTolerancePlayer(g, 'A');
  const tolB = neTolerancePlayer(g, 'B');
  const eRow1 = y * g.a11 + (1 - y) * g.a12;
  const eRow2 = y * g.a21 + (1 - y) * g.a22;
  const eCol1 = x * g.b11 + (1 - x) * g.b21;
  const eCol2 = x * g.b12 + (1 - x) * g.b22;
  return { a: Math.abs(eRow1 - eRow2) <= tolA, b: Math.abs(eCol1 - eCol2) <= tolB };
}

// ── NE computation ───────────────────────────────────────────────────────────
const NE_EPS = 1e-9;

/**
 * THE root of v*d1 + (1-v)*d2 = 0 (a player's indifference point); NaN if level.
 * One function for the solver, best-reply sets, geometry and validator: two float
 * formulas printed 11/16 as 0.687 and 0.688, and called x*=1 "0.9999999999999999".
 * ponytail: exact on 3dp payoffs (every shipping path quantises); float otherwise.
 */
export function indifferenceRoot(d1: number, d2: number): number {
  const slope = d1 - d2;
  if (Math.abs(slope) < NE_EPS) return NaN;
  const d1I = Math.round(d1 * 1000);
  const d2I = Math.round(d2 * 1000);
  if (Math.abs(d1 * 1000 - d1I) < 1e-6 && Math.abs(d2 * 1000 - d2I) < 1e-6) {
    const den = d1I - d2I;
    if (den !== 0) return -d2I / den;
  }
  return -d2 / slope;
}

export function computeMixedNE(g: GamePayoffs): { x: number; y: number } | null {
  const yE = indifferenceRoot(g.a11 - g.a21, g.a12 - g.a22);
  const xE = indifferenceRoot(g.b11 - g.b12, g.b21 - g.b22);
  // A 3dp root inside (0,1) is >= 1/400000 from an edge, so NE_EPS cannot misclassify it.
  if (!Number.isFinite(xE) || !Number.isFinite(yE)) return null;
  if (xE <= NE_EPS || xE >= 1 - NE_EPS || yE <= NE_EPS || yE >= 1 - NE_EPS) return null;
  // EXACT coordinates, not rounded. Rounding here made the reported tuple
  // (x, y, eA, eB) describe a point that is not the equilibrium, and it was the
  // root of the prose/solver digit disagreement: the prose computed payoffs at
  // the exact point while the label computed them at the rounded one, so the
  // same quantity was reported as 2.316 and 2.315. One source of truth now —
  // the exact equilibrium — with rounding applied only at DISPLAY, identically
  // on both surfaces, so they cannot disagree.
  return { x: xE, y: yE };
}

/**
 * Display formatter for a probability, shared by the solver's label and the
 * template prose so the two can never print the same quantity differently.
 * Never collapses a strictly-interior probability onto 0 or 1 — that turned a
 * mixed equilibrium into a pure profile that is not an equilibrium.
 */
export function fmtProb(v: number): string {
  if (v === 0 || v === 1) return String(v);
  const s = r3(v);
  if (s === 0) return 'less than 0.001';
  if (s === 1) return 'more than 0.999';
  return String(s);
}

/**
 * The same probability in FIXED-WIDTH register — the readout boxes and the
 * simulation log, where a mono column is supposed to line up.
 *
 * `fmtProb` is the PROSE register: it prints 0.4 as "0.4", which is right in a
 * sentence and wrong in a three-decimal column. That register mismatch is why
 * three renderings of the same quantity had drifted apart:
 * `simState.cx.toFixed(3)` in the readout (App.tsx) and
 * `s.cx.toFixed(3)` in the "Step n" log line asserted a PURE strategy for a
 * probability that is merely close to one. STRUCT-MATH-19/001 reproduced it in
 * real output: typing 0.0004 into the x₀ field (its own `min`/`max` accept it,
 * and `commitStartCoordinate` clamps to [0,1] without quantising to the 3-dp
 * grid the way `commitPayoffInput` does) left the readout reading "0.000" and
 * the log opening "Start (0.000, 0.217)", while the panel/prose/report said
 * "less than 0.001" for the same number.
 *
 * Contract, identical to `fmtProb`'s and to `fmtPayoff`'s: an EXACT 0 or 1 is
 * printed as a number; anything that merely ROUNDS to one says so in words.
 * The only difference is padding, so `fmtProbFixed(v)` and `fmtProb(v)` can
 * never disagree about WHICH values are sub-resolution — `src/numberdoors.test.ts`
 * asserts that agreement over the whole reachable range rather than arguing it.
 */
export function fmtProbFixed(v: number): string {
  if (!Number.isFinite(v)) return '—';
  // -0 takes this branch too (`-0 === 0`), and `(-0).toFixed(3)` is "0.000",
  // so a signed zero can never reach the screen from here.
  if (v === 0 || v === 1) return v.toFixed(3);
  const s = r3(v);
  if (s === 0) return 'less than 0.001';
  if (s === 1) return 'more than 0.999';
  return s.toFixed(3);
}

/**
 * A SEARCH CORRIDOR over the probability axis, printed as `[lo,hi]`.
 *
 * The four corridor log lines each built their own bracket out of
 * `r3(v).toFixed(3)`, which is the same door `fmtProbFixed` closes — and
 * unlike the Step line's `domStr`, three of them had no guard keeping a
 * sub-resolution endpoint off the screen. Measured over 293,778 corridor lines
 * on the pre-fix tree, none of them printed a value this changes
 * (STRUCT-MATH-19 _gen/probe_corridor_lines), so this is the invariant being
 * made structural, not a behaviour change.
 *
 * A corridor that has genuinely narrowed to a point (`domXLo = domXHi =
 * stratX`, the landing step) prints `[v,v]` and SHOULD: unlike
 * `fmtPayoffPair`, the two endpoints here are not two sides of a strict
 * relation, so widening them would invent a distinction the search does not
 * have.
 */
export function fmtProbInterval(lo: number, hi: number): string {
  return `[${fmtProbFixed(lo)},${fmtProbFixed(hi)}]`;
}

/**
 * A PAYOFF for display, never claiming a value it does not have.
 *
 * fmtProb has protected probabilities from the sub-resolution lie since round
 * 14; payoffs were left on a bare toFixed(3) and have the same exposure. The
 * matrix accepts values down to 0.001 (commitPayoffInput rounds to 3dp and
 * clamps to ±100), and an expected payoff is a weighted average of four of
 * them, so it can be smaller than the display resolution: on a game scaled to
 * ±0.003 the true E[A] is -3.333e-4 and toFixed(3) prints "-0.000" — a
 * NEGATIVE ZERO, which both claims the payoff is nothing and reads as a
 * typographical error.
 *
 * Same contract as fmtProb: an exact zero prints as "0", and anything that
 * merely ROUNDS to zero says so in words rather than asserting it.
 */
export function fmtPayoff(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  const s = r3(v);
  if (s === 0) return v > 0 ? 'less than 0.001' : 'greater than -0.001';
  // NOTE: this used to end `Object.is(s, -0) ? '0' : s.toFixed(3)`, "to catch
  // the -0 that r3 can produce from a tiny negative". That branch could never
  // run: `-0 === 0` in JavaScript, so the line above already returns for every
  // -0 — a guard whose deletion changes no test result, which is the class this
  // codebase keeps finding. The guarantee it claimed still holds, and holds
  // EARLIER: a value that merely rounds to zero leaves as a phrase, never as a
  // signed zero. Below this point r3(v) is nonzero, so toFixed(3) has a nonzero
  // significant digit and cannot print "0" or "-0" either.
  return s.toFixed(3);
}

/**
 * The RIGHT-HAND SIDE of a rendered payoff equation, RELATION INCLUDED.
 *
 * `fmtPayoff` returns prose ("less than 0.001"), which is right for a sentence
 * and wrong inside TeX — "\mathbb{E}[A] = less than 0.001" is not an equation.
 * So the relation moves into the operator instead of the value: a payoff that
 * merely ROUNDS to zero renders as `< 0.001`, never as `= 0.000`.
 *
 * MEASURED, not hypothetical: over 40,000 random games, 8 equilibrium expected
 * payoffs are non-zero yet print as exactly "0.000" — the display asserts a
 * quantity is nothing when it is not, and an exact zero becomes
 * indistinguishable from 0.0004.
 */
/**
 * The plain-text twin of `payoffTexRhs` for a label on a picture: relation
 * included, prose register (trimmed zeros, so an integer preset stays "= 2").
 * "A = less than 0.001" is a sentence fragment stuck onto an equals sign; the
 * relation belongs in the operator: "A < 0.001" (Opus review of #181).
 */
export function payoffProseRhs(v: number): string {
  if (!Number.isFinite(v)) return '= —';
  if (v === 0) return '= 0';
  if (r3(v) === 0) return v > 0 ? '< 0.001' : '> -0.001';
  return `= ${fmtPayoffProse(v)}`;
}

export function payoffTexRhs(v: number): string {
  if (!Number.isFinite(v)) return '= \\text{--}';
  if (v === 0) return '= 0';
  if (r3(v) === 0) return v > 0 ? '< 0.001' : '> -0.001';
  return `= ${r3(v).toFixed(3)}`;
}

/**
 * Two payoffs that a STRICT relation is asserted between, rendered at whatever
 * precision keeps that assertion legible.
 *
 * At 3dp the app could print "0.030 > 0.030" — two different numbers collapsed
 * to one string with a strict inequality still between them, which is visibly
 * self-contradictory mathematics. It happens where the gap exceeds the
 * per-player indifference tolerance (so `indifferenceAt` reports NOT
 * indifferent and a strict relation is drawn) while falling under 3dp
 * resolution. Measured with the shipped condition: 28 of 640,000 relation
 * renderings, across 24 distinct games.
 *
 * An earlier count of 19,719 was 33x too high because it substituted `p === q`
 * for the real `indifferenceAt` tolerance — recorded because the inflated
 * number is what a stand-in condition buys you.
 *
 * ONLY EVER CALL THIS UNDER A STRICT RELATION. The loop terminates on
 * `p !== q`, which makes "tell them apart" the goal — right when the panel is
 * asserting `>` or `<`, and wrong when it is asserting `≈`, because under `≈`
 * the two values may be mathematically EQUAL and differ only by float dust. The
 * flagship preset is the counter-example: at Search Game's equilibrium
 * `2*(1/3)` is 0.6666666666666666 and `1-(1/3)` is 0.6666666666666667, so this
 * function chases one ulp all the way to its exponential fallback and the panel
 * reads `6.67e-1 ≈ 6.67e-1`. Verified by mutation, not reasoned about.
 * `src/components/equilibriumPanel.ts` is the one caller, and under `≈` it
 * renders from the midpoint instead whenever the gap is below display
 * resolution.
 */
export function fmtPayoffPair(p: number, q: number): { p: string; q: string } {
  // 3 dp goes through r3: a bare toFixed(3) drops a half whose float lies below it (1.0005 -> 1.000), beside a headline that keeps it (Z1).
  const at = (v: number, dp: number) => collapseNegZeroDisplay((dp === 3 ? r3(v) : v).toFixed(dp));
  if (!Number.isFinite(p) || !Number.isFinite(q)) {
    return { p: r3(p).toFixed(3), q: r3(q).toFixed(3) };
  }
  if (p === q) {
    // Equal values still owe the false-zero rule: 0.0001 twice must not read
    // "0.000" twice. Unreachable from equilibriumPanel (it takes the
    // indifference branch when |p-q| < 5e-4) but exported, so it holds here too
    // (Opus review of #181, 2026-09-08).
    for (let dp = 3; dp <= 8; dp++) {
      const s = at(p, dp);
      if (!isFalseZeroAt(s, p)) return { p: s, q: s };
    }
    return { p: p.toExponential(2), q: q.toExponential(2) };
  }
  // Widen only as far as it takes to tell them apart; 3dp stays the common case.
  for (let dp = 3; dp <= 8; dp++) {
    // `.toFixed` preserves the ORIGINAL sign even when every printed digit is
    // zero — unlike `r3(p).toFixed(3)` above, whose `-0` prints as "0.000"
    // (JS quirk: `(-0).toFixed(3)` drops the sign) — so a tiny negative left
    // side that widening never needed to separate (the other side already
    // differs at dp=3) would print "-0.000". Collapse that sign artifact the
    // same way the `p === q` branch already does.
    const sp = at(p, dp), sq = at(q, dp);
    if (sp !== sq && !isFalseZeroAt(sp, p) && !isFalseZeroAt(sq, q)) return { p: sp, q: sq };
  }
  return { p: p.toExponential(2), q: q.toExponential(2) };
}

/**
 * STRUCT-MATH-19/002 — "this string is all zeros and the value it stands for
 * is not."
 *
 * Telling two values apart is not the same as stating either one honestly, and
 * `fmtPayoffPair` used to stop the moment the two strings differed. When one
 * side is sub-resolution and the other is ordinary, 3 dp already separates
 * them, so no widening happened and the small side was printed as an exact
 * zero: MEASURED on the shipping condition (54,981 equilibrium panels rendered
 * from runs driven to convergence — `_gen/probe_panel_reachable.ts`), 8 real
 * panels read
 *
 *   E[Row 1] = 0.000 < E[Row 2] = 0.009        (E[Row 1] is 0.00012)
 *   E[Row 1] = 0.000 < E[Row 2] = 0.005        (E[Row 1] is -0.000264)
 *
 * while the panel's OWN headline, three lines above, printed "< 0.001" /
 * "> -0.001" for the same kind of quantity through `payoffTexRhs`. The sign
 * was erased as well. Widening one more digit states both sides truthfully
 * AND keeps them distinct, which the operator-swap alternative did not: giving
 * the small side "< 0.001" collided with an ordinary 0.001362 rendered as
 * "0.001" and tripped `equilibriumpanel.test.ts`'s "a strict line must never
 * print the same digits twice".
 *
 * THE BAND. A magnitude below 5e-9 cannot be shown as a nonzero digit at the
 * widest precision this function offers (dp = 8), so calling it a false zero
 * would only push the pair into the exponential fallback — "1.00e-16 vs
 * 6.00e-1" on a panel — for a quantity that IS zero: nothing that started as a
 * real 0.001-resolution matrix entry lands there, only float dust from
 * cancelling arithmetic. The bound is therefore derived from dp's own limit,
 * not chosen: it is exactly the smallest magnitude `toFixed(8)` can render.
 */
function isFalseZeroAt(s: string, v: number): boolean {
  // No `-?` in the pattern, and that is not an oversight: the only call site
  // passes strings that `collapseNegZeroDisplay` has already sign-stripped, so
  // an all-zero string can never arrive with a leading "-". Written with the
  // alternation first, it was a branch whose deletion changed no result — the
  // exact shape this file's own `fmtPayoff` note warns about — so it is gone.
  return /^0(\.0+)?$/.test(s) && v !== 0 && Math.abs(v) >= 5e-9;
}

// NOTE (adversarial round 1, 2026-08-29): the mixed NE is reported at 3-dp
// ROUNDED coordinates, and eA/eB are the expected payoffs AT THAT ROUNDED
// PROFILE — so the tuple (x, y, eA, eB) is self-consistent, which `npm test`'s
// soundness check enforces. The template prose instead states the payoff at the
// EXACT equilibrium, so the two can differ in the third decimal: on
// {a:[[6,-4],[-1,8]], b:[[-9,6],[-1,-8]]} the prose says E[A] = 2.316 (44/19)
// and the solver label says 2.315 (at 0.318, 0.632).
// Computing eA/eB from exact coordinates while displaying rounded ones was
// tried and REVERTED: it made the reported tuple inconsistent and failed 99
// test groups. Reporting exact coordinates instead would change which
// equilibria survive the strict 0<x<1 gate (see evals/golden.ts). Both numbers
// are defensible and internally consistent; this is a display difference, not
// a false statement.

/**
The same payoff, in PROSE register: trailing zeros trimmed.
 *
 * `fmtPayoff` pads to three decimals because it feeds a fixed-width readout
 * where the columns should line up. A sentence does not want "E[A] = 3.000".
 * The trim is cosmetic and cannot weaken the contract: `fmtPayoff` returns "0"
 * only for an exact zero, and every other numeric return has a nonzero
 * significant digit, so removing trailing zeros can never produce "0" or "-0".
 * `testFmtPayoffProseExhaustive` checks that over every value the matrix admits
 * rather than arguing it.
 */
export function fmtPayoffProse(v: number): string {
  const s = fmtPayoff(v);
  return /^-?\d+\.\d+$/.test(s) ? s.replace(/\.?0+$/, '') : s;
}

// THE CONVENTION, and the trap in it (rewritten 2026-09-01 — the note that
// stood here described the OPPOSITE convention and had already misled a reader).
//
// EVERYTHING IS COMPUTED AT THE EXACT EQUILIBRIUM. `computeMixedNE` returns the
// unrounded root (see its own comment for why rounding there deleted genuine
// equilibria), and `eA`/`eB` below are `r3(EA(mn.x, mn.y, g))` — the payoff at
// that exact point, with r3 applied only to the number that will be shown.
// `unit.test.ts`'s soundness sweep asserts `ne.eA ≈ EA(ne.x, ne.y, g)` with
// `ne.x` EXACT, so what the test enforces is exact-point consistency.
//
// THE CONSEQUENCE A FUTURE EDITOR MUST KNOW: the DISPLAYED numbers are not a
// self-consistent tuple. `eA` is not `EA(displayed x, displayed y)` — the
// coordinates are rounded to 3 dp for the screen and the payoff is not
// recomputed at the rounded point. Measured over 200,000 games per row:
//   int[-9,9]     39,985 mixed NEs — 77.5% differ in the third decimal
//   int[-100,100] 49,344 mixed NEs — 99.0% differ, worst gap 0.092
// Nothing printed is false; each number is the correct value of the quantity it
// names. But a reader who recomputes E[A] from the x* and y* on screen will
// usually get a different last digit, and at ±100 payoffs will get a visibly
// different number. That non-identity is the thing to warn about, and the old
// note denied it. (How it is explained on screen is BLUE-APP's call; this
// comment and that wording must agree.)
//
// HISTORY, so the rejected alternative is not re-tried, and the accepted one is
// not re-reverted: computing eA/eB at the exact point while DISPLAYING rounded
// coordinates was tried, reverted once as "inconsistent" (it failed 99 test
// groups), and then deliberately RE-ADOPTED, because the alternative was worse.
// Rounding the coordinates before evaluating made the solver label and the
// template prose print different values for the same quantity — on
// {a:[[6,-4],[-1,8]], b:[[-9,6],[-1,-8]]} the label said E[A] = 2.315 while the
// prose said 2.316 (44/19). Today both say 2.316, because both evaluate at the
// exact root and round once, at the end. One source of truth, rounded last.
// Do not "fix" the tuple by evaluating at the rounded profile; that reopens the
// disagreement between two surfaces the user sees side by side.

export function computeAllNE(g: GamePayoffs): NashEquilibrium[] {
  const nes: NashEquilibrium[] = [];
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]];
  corners.forEach(([x, y]) => {
    const rA1 = y * g.a11 + (1 - y) * g.a12;
    const rA2 = y * g.a21 + (1 - y) * g.a22;
    const rB1 = x * g.b11 + (1 - x) * g.b21;
    const rB2 = x * g.b12 + (1 - x) * g.b22;
    
    // Is A's chosen action (Row 1 if x === 1, Row 2 if x === 0) a best response to y?
    const isABestResponse = (x === 1) ? (rA1 >= rA2 - 1e-9) : (rA2 >= rA1 - 1e-9);
    // Is B's chosen action (Col 1 if y === 1, Col 2 if y === 0) a best response to x?
    const isBBestResponse = (y === 1) ? (rB1 >= rB2 - 1e-9) : (rB2 >= rB1 - 1e-9);

    if (isABestResponse && isBBestResponse) {
      nes.push({
        x,
        y,
        type: 'pure',
        label: `Pure NE (Row${x === 1 ? '1' : '2'}, Col${y === 1 ? '1' : '2'})`,
        eA: r3(EA(x, y, g)),
        eB: r3(EB(x, y, g))
      });
    }
  });

  const mn = computeMixedNE(g);
  if (mn) {
    nes.push({
      x: mn.x,
      y: mn.y,
      type: 'mixed',
      label: `Mixed NE (x*=${fmtProb(mn.x)}, y*=${fmtProb(mn.y)})`,
      eA: r3(EA(mn.x, mn.y, g)),
      eB: r3(EB(mn.x, mn.y, g))
    });
  }
  return nes;
}

// ── Indifference / degenerate-payoff status ──────────────────────────────────
// When a player's payoffs are flat (identical across their own choices) the game
// admits NE continua that computeAllNE's corner+interior model does not enumerate
// (it returns [] for the fully-flat case). Callers that need the complete
// ground-truth picture — the report grounding payload especially — must pair
// computeAllNE with this. Kept a pure function so the server/eval can reuse it.
export interface IndifferenceStatus {
  aIndifferent: boolean;
  bIndifferent: boolean;
  any: boolean;
  both: boolean;
}

export function computeIndifference(g: GamePayoffs): IndifferenceStatus {
  const aIndifferent = g.a11 === g.a21 && g.a12 === g.a22;
  const bIndifferent = g.b11 === g.b12 && g.b21 === g.b22;
  return {
    aIndifferent,
    bIndifferent,
    any: aIndifferent || bIndifferent,
    both: aIndifferent && bIndifferent,
  };
}

/**
 * Exact Nash-equilibrium SET for a 2x2 game, continua included.
 *
 * computeAllNE enumerates corners plus the interior mixed point, which is
 * complete only when no player has a weak best reply. With a payoff tie the
 * equilibrium set can be a segment (a whole edge) or the entire unit square,
 * and prose written from the corner list is then describing a fraction of the
 * truth. This returns the set as a union of axis-aligned rectangles in
 * (x, y) = (P[A plays Row 1], P[B plays Col 1]) space; a point is a degenerate
 * rectangle, an edge is a rectangle of zero width.
 *
 * Best replies come from the sign of a linear function:
 *   DA(y) = y*(a11-a21) + (1-y)*(a12-a22)   > 0 -> x = 1, < 0 -> x = 0, = 0 -> any x
 *   DB(x) = x*(b11-b12) + (1-x)*(b21-b22)   > 0 -> y = 1, < 0 -> y = 0, = 0 -> any y
 */
export interface Rect { x0: number; x1: number; y0: number; y1: number }

/** Rectangles covering { (x,y) : x is a best reply to y }. */
function brA(g: GamePayoffs): Rect[] {
  const d1 = g.a11 - g.a21;
  const d2 = g.a12 - g.a22;
  const slope = d1 - d2;   // DA(y) = slope*y + c
  const c = d2;
  const out: Rect[] = [];
  if (Math.abs(slope) < NE_EPS) {
    if (Math.abs(c) < NE_EPS) return [{ x0: 0, x1: 1, y0: 0, y1: 1 }];   // indifferent everywhere
    return [c > 0 ? { x0: 1, x1: 1, y0: 0, y1: 1 } : { x0: 0, x1: 0, y0: 0, y1: 1 }];
  }
  const root = indifferenceRoot(d1, d2);                              // DA(root) = 0
  const interior = root > NE_EPS && root < 1 - NE_EPS;
  const onSquare = root >= -NE_EPS && root <= 1 + NE_EPS;                   // a root AT y=0 or y=1 is
  const sgnAt = (y: number) => slope * y + c;                         // still a real indifference
  for (const [lo, hi] of (interior ? [[0, root], [root, 1]] : [[0, 1]]) as [number, number][]) {
    const mid = (lo + hi) / 2;
    const x = sgnAt(mid) > 0 ? 1 : 0;
    out.push({ x0: x, x1: x, y0: lo, y1: hi });
  }
  if (onSquare) { const r = Math.min(1, Math.max(0, root)); out.push({ x0: 0, x1: 1, y0: r, y1: r }); }
  return out;
}

/** Rectangles covering { (x,y) : y is a best reply to x }. */
function brB(g: GamePayoffs): Rect[] {
  const d1 = g.b11 - g.b12;
  const d2 = g.b21 - g.b22;
  const slope = d1 - d2;
  const c = d2;
  const out: Rect[] = [];
  if (Math.abs(slope) < NE_EPS) {
    if (Math.abs(c) < NE_EPS) return [{ x0: 0, x1: 1, y0: 0, y1: 1 }];
    return [c > 0 ? { x0: 0, x1: 1, y0: 1, y1: 1 } : { x0: 0, x1: 1, y0: 0, y1: 0 }];
  }
  const root = indifferenceRoot(d1, d2);
  const interior = root > NE_EPS && root < 1 - NE_EPS;
  const onSquare = root >= -NE_EPS && root <= 1 + NE_EPS;
  const sgnAt = (x: number) => slope * x + c;
  for (const [lo, hi] of (interior ? [[0, root], [root, 1]] : [[0, 1]]) as [number, number][]) {
    const mid = (lo + hi) / 2;
    const y = sgnAt(mid) > 0 ? 1 : 0;
    out.push({ x0: lo, x1: hi, y0: y, y1: y });
  }
  if (onSquare) { const r = Math.min(1, Math.max(0, root)); out.push({ x0: r, x1: r, y0: 0, y1: 1 }); }
  return out;
}

/** Each player's best-reply set (A: x given y; B: y given x) — what a drawing of the replies must show. */
export const bestReplySets = (g: GamePayoffs): { A: Rect[]; B: Rect[] } => ({ A: brA(g), B: brB(g) });

const intersect = (p: Rect, q: Rect): Rect | null => {
  const x0 = Math.max(p.x0, q.x0), x1 = Math.min(p.x1, q.x1);
  const y0 = Math.max(p.y0, q.y0), y1 = Math.min(p.y1, q.y1);
  return x0 <= x1 + NE_EPS && y0 <= y1 + NE_EPS ? { x0, x1: Math.max(x0, x1), y0, y1: Math.max(y0, y1) } : null;
};
const contains = (big: Rect, small: Rect) =>
  big.x0 <= small.x0 + NE_EPS && big.x1 >= small.x1 - NE_EPS && big.y0 <= small.y0 + NE_EPS && big.y1 >= small.y1 - NE_EPS;

export function equilibriumSet(g: GamePayoffs): Rect[] {
  const parts: Rect[] = [];
  for (const p of brA(g)) for (const q of brB(g)) { const r = intersect(p, q); if (r) parts.push(r); }
  // Drop any component contained in another (a corner sitting on an edge).
  return parts.filter((r, i) => !parts.some((o, j) => j !== i && contains(o, r) && (o.x1 - o.x0 + o.y1 - o.y0 > r.x1 - r.x0 + r.y1 - r.y0 + NE_EPS)))
    .filter((r, i, a) => a.findIndex((o) => Math.abs(o.x0 - r.x0) < NE_EPS && Math.abs(o.x1 - r.x1) < NE_EPS && Math.abs(o.y0 - r.y0) < NE_EPS && Math.abs(o.y1 - r.y1) < NE_EPS) === i);
}

export const kindOf = (r: Rect): 'point' | 'segment' | 'area' =>
  r.x1 - r.x0 < NE_EPS && r.y1 - r.y0 < NE_EPS ? 'point' : (r.x1 - r.x0 > NE_EPS && r.y1 - r.y0 > NE_EPS ? 'area' : 'segment');

/** Every `equilibriumSet()` component that is NOT a single point — a genuine
 * continuum (segment or area), not a finite set of isolated equilibria. */
export function continuumComponents(g: GamePayoffs): Rect[] {
  return equilibriumSet(g).filter((r) => kindOf(r) !== 'point');
}

/**
 * The ONE shared "does this game have a continuum of equilibria" test.
 * RED-MATH-7/001 found `report.ts`'s old `computeIndifference(g).any` test
 * too narrow (true only for FULL indifference, missing 14% of small-integer
 * games with a PARTIAL tie continuum) and #101 fixed report.ts's own caller
 * with this exact expression, inline. RED-MATH-8/002 found that
 * `nashValidator.ts`'s `validateReport`/`validateProseClaims` were never
 * updated to match — they kept `computeIndifference(g).any`, so the two
 * files DISAGREED on every one of those games: report.ts told the model to
 * emit a `'continuum'` claim, and validateReport rejected any claim typed
 * that way, 100% of the time. Every caller of "is this game degenerate for
 * equilibrium-reporting purposes" now goes through this one function so the
 * question can never again be answered two different ways in this codebase.
 */
export function hasEquilibriumContinuum(g: GamePayoffs): boolean {
  return continuumComponents(g).length > 0;
}

export const pointInRect = (r: Rect, x: number, y: number): boolean =>
  x >= r.x0 - NE_EPS && x <= r.x1 + NE_EPS && y >= r.y0 - NE_EPS && y <= r.y1 + NE_EPS;

/**
 * RED-MATH-8/001: `computeAllNE`'s enumerated points can include equilibria
 * that are genuinely DISJOINT from every continuum component the game also
 * has — a game can have both a continuum (e.g. "A plays Row 2 while B mixes
 * with y in [0.615, 1]") AND a separate, isolated pure equilibrium elsewhere
 * (e.g. (x=1, y=0)) that is not part of it. `report.ts` used to offer EVERY
 * `computeAllNE` point as an interchangeable "representative point" for the
 * continuum claim, including strays that directly contradict the continuum's
 * own described range. This splits the enumerated points into the ones that
 * really do lie ON some continuum component (safe to offer as a
 * representative) and the ones that don't (deserve their own separate
 * pure/mixed claim, never folded into the continuum's "pick any of these"
 * framing).
 */
export function splitEquilibriaByContinuum(g: GamePayoffs): { onContinuum: NashEquilibrium[]; stray: NashEquilibrium[] } {
  const comps = continuumComponents(g);
  const all = computeAllNE(g);
  if (comps.length === 0) return { onContinuum: [], stray: all };
  const onContinuum: NashEquilibrium[] = [];
  const stray: NashEquilibrium[] = [];
  for (const e of all) {
    if (comps.some((r) => pointInRect(r, e.x, e.y))) onContinuum.push(e);
    else stray.push(e);
  }
  return { onContinuum, stray };
}

/**
 * Plain-language description of ONE continuum component (a segment or area
 * from equilibriumSet). Extracted from `describeContinua` (RED-MATH-9/001) so
 * a caller who only has the ONE component a specific settled point landed on
 * — `continuumSettledDescription`/`formatConvergenceLogLine` below, used by
 * the sim log and the aria-live announcement — can quote the exact same
 * wording `describeContinua` produces for that component, verbatim. Before
 * this split those two callers would have had to reimplement the phrasing
 * (and could drift from it); now there is exactly one place this sentence is
 * built, so the log/aria-live text can never disagree with the panel's own
 * continuum bullet for the same component.
 *
 * Use the SHARED formatter. This function carried its own copy, so every
 * invariant won for `tieProse` and the solver label skipped it: pct(0.00049975)
 * returned "0", and the line then claimed "x anywhere from 0 to 1" on a set
 * that starts at 0.00049975 — at (0,1) regretB is 0.1, so the stated interval
 * began at a NON-equilibrium. Found by an adversarial red team; 3.3% of random
 * 3-dp matrices with a continuum print an interior coordinate as 0 or 1.
 */
function describeContinuumRect(r: Rect): string {
  const pct = fmtProb;
  // `fmtProb` may return a THRESHOLD phrase rather than a number, which reads
  // wrong after "=" ("y = less than 0.001"). Use a preposition in that form.
  const at = (axis: string, v: number) => {
    const t = fmtProb(v);
    return t.startsWith('less') ? `${axis} below 0.001`
      : t.startsWith('more') ? `${axis} above 0.999`
      : `${axis} = ${t}`;
  };
  const fixedRow = (x: number) => `Row ${x === 1 ? '1' : '2'}`;
  const fixedCol = (y: number) => `Col ${y === 1 ? '1' : '2'}`;
  const kind = kindOf(r);
  if (kind === 'area') {
    return 'Every pair of mixtures in the whole [0, 1] × [0, 1] space is an equilibrium — both players are indifferent everywhere.';
  }
  const xFixed = r.x1 - r.x0 < NE_EPS;
  if (xFixed) {
    const aPart = r.x0 === 0 || r.x0 === 1 ? `A plays ${fixedRow(r.x0)}` : `A mixes at ${at('x', r.x0)}`;
    const bPart = r.y0 === 0 && r.y1 === 1
      ? 'B plays ANY mixture (y anywhere in [0, 1])'
      : `B mixes with y anywhere from ${pct(r.y0)} to ${pct(r.y1)}`;
    return `A continuum of equilibria: ${aPart} while ${bPart}.`;
  }
  const bPart = r.y0 === 0 || r.y0 === 1 ? `B plays ${fixedCol(r.y0)}` : `B mixes at ${at('y', r.y0)}`;
  const aPart = r.x0 === 0 && r.x1 === 1
    ? 'A plays ANY mixture (x anywhere in [0, 1])'
    : `A mixes with x anywhere from ${pct(r.x0)} to ${pct(r.x1)}`;
  return `A continuum of equilibria: ${bPart} while ${aPart}.`;
}

/**
 * Plain-language description of the equilibrium COMPONENTS that the corner
 * model cannot express — the segments and areas returned by equilibriumSet.
 * Isolated points are already listed by computeAllNE, so they are skipped:
 * this exists to stop the report from silently under-reporting a continuum
 * (a whole edge is an equilibrium set on 3 of every 4 games with a payoff tie).
 * x = P(A plays Row 1), y = P(B plays Col 1), matching computeAllNE's labels.
 */
export function describeContinua(g: GamePayoffs): string[] {
  return equilibriumSet(g).filter((r) => kindOf(r) !== 'point').map(describeContinuumRect);
}

/**
 * RED-MATH-9/001: the ONE place left that assumed a converged run's settled
 * point is a discrete, singled-out equilibrium — the simulation log's
 * convergence line and App.tsx's aria-live announcement. #101/#105 unified
 * the payload/panel/MenuDrawer/tieProse renderings on `hasEquilibriumContinuum`/
 * `describeContinua`; those two DYNAMIC narration channels were never
 * touched, so a run that settles ON a continuum (very often at nothing but
 * the user's own arbitrary start coordinate — see the finding) still
 * announced a definite "Pure NE: x=…, y=…" with no hint that every other
 * point on the same component is an equally valid equilibrium.
 *
 * Returns the ONE continuum component's description (via the shared
 * `describeContinuumRect`, so it is byte-identical to the panel's own bullet
 * for that component) when (x, y) lies on a continuum, else null — the
 * caller keeps its existing Pure/Mixed wording in the null case.
 */
export function continuumSettledDescription(g: GamePayoffs, x: number, y: number): string | null {
  const r = continuumComponents(g).find((rect) => pointInRect(rect, x, y));
  return r ? describeContinuumRect(r) : null;
}

/**
 * The simulation log's / aria-live announcement's SHARED convergence-line
 * formatter — a PURE function of the game and the settled coordinate, so
 * `doStep`'s two convergence branches and App.tsx's aria-live effect can
 * share the exact same wording instead of each inlining their own copy (the
 * pre-fix shape: both branches hardcoded "Pure"/"Mixed NE: x=…" with no
 * continuum check). `x`/`y`/`eA`/`eB` are the EXACT (unrounded) values — the
 * one contract every renderer in this file follows (RED-MATH-6/001):
 * `fmtProb`/`fmtPayoff` are applied here, never before the call.
 */
export function formatConvergenceLogLine(
  g: GamePayoffs,
  x: number,
  y: number,
  convergedIsNE: boolean,
  eA: number,
  eB: number,
  regretMax: number
): string {
  const payoffTail = `E[A]=${fmtPayoff(eA)}  E[B]=${fmtPayoff(eB)}`;
  if (!convergedIsNE) {
    // `fmtPayoff`, not a bare `.toFixed(3)`: the gain is a PAYOFF, and this
    // sentence denies the profile is an equilibrium — printing "gains 0.000"
    // in it would contradict the clause it sits inside. Same padded register
    // as before (`fmtPayoff` returns `r3(v).toFixed(3)` for every value with a
    // significant digit), so the 318 "NOT an equilibrium" lines a 5,000-game
    // sweep produced are unchanged (STRUCT-MATH-19 _gen/probe_regret_zero).
    return `━━ Settled at x=${fmtProb(x)}, y=${fmtProb(y)} — NOT an equilibrium (a player still gains ${fmtPayoff(regretMax)} by switching)  ${payoffTail}`;
  }
  const continuumDesc = continuumSettledDescription(g, x, y);
  if (continuumDesc) {
    return `━━ Settled on the equilibrium continuum at x=${fmtProb(x)}, y=${fmtProb(y)}: ${continuumDesc}  ${payoffTail}`;
  }
  return `━━ ${profileConcept(x, y) === 'pure' ? 'Pure' : 'Mixed'} NE: x=${fmtProb(x)}, y=${fmtProb(y)}  ${payoffTail}`;
}

// ── Random game generation ───────────────────────────────────────────────────
// Rejection-sample integer matrices until the SOLVER (not a heuristic) agrees
// the game has the requested equilibrium structure:
//   'pure'  — at least one pure NE, so best-response dynamics settle on a corner.
//   'mixed' — no pure NE at all and a fully-interior mixed NE, the cycling
//             games where the ghost-coordinate machinery earns its keep.
// Ties in a player's own payoffs are rejected up front: a tie makes a best
// response weak, which admits NE continua that computeAllNE's corner+interior
// model cannot enumerate — exactly the games the report validator refuses.
export function generateRandomGame(kind: 'pure' | 'mixed'): GamePayoffs {
  for (let tries = 0; tries < 5000; tries++) {
    const cell = () => Math.floor(Math.random() * 19) - 9; // integers in [-9, 9]
    const g: GamePayoffs = {
      a11: cell(), a12: cell(), a21: cell(), a22: cell(),
      b11: cell(), b12: cell(), b21: cell(), b22: cell(),
    };
    if (g.a11 === g.a21 || g.a12 === g.a22 || g.b11 === g.b12 || g.b21 === g.b22) continue;
    const nes = computeAllNE(g);
    const pureCount = nes.filter((n) => n.type === 'pure').length;
    const hasMixed = nes.some((n) => n.type === 'mixed');
    if (kind === 'mixed' ? pureCount === 0 && hasMixed : pureCount > 0) return g;
  }
  // Statistically unreachable (each draw succeeds well over 10% of the time);
  // matching pennies / prisoner's dilemma keep the return type total anyway.
  return kind === 'mixed'
    ? { a11: 1, a12: -1, a21: -1, a22: 1, b11: -1, b12: 1, b21: 1, b22: -1 }
    : { a11: -1, a12: -3, a21: 0, a22: -2, b11: -1, b12: 0, b21: -3, b22: -2 };
}

export function chooseBestPureNEForMover(mover: 'A' | 'B', pureNEs: NashEquilibrium[]): NashEquilibrium | null {
  if (pureNEs.length === 0) return null;
  if (pureNEs.length === 1) return pureNEs[0];
  return pureNEs.reduce((best, ne) => {
    const myP   = mover === 'A' ? ne.eA   : ne.eB;
    const bestP = mover === 'A' ? best.eA : best.eB;
    return myP > bestP ? ne : best;
  });
}

// ── Payoff equation string builder ───────────────────────────────────────────
export function buildPolyStr(cXY: number, cX: number, cY: number, cC: number): string {
  const terms: string[] = [];
  function addTerm(coef: number, v: string) {
    const c = r3(coef);
    if (Math.abs(c) < 1e-9) return;
    const sign = c > 0 ? '+' : '-';
    const abs  = Math.abs(c);
    const cs   = (Math.abs(abs - 1) < 1e-9 && v !== '') ? '' : abs.toString();
    if (terms.length === 0) terms.push((c < 0 ? '-' : '') + cs + v);
    else terms.push(' ' + sign + ' ' + cs + v);
  }
  addTerm(cXY, 'xy');
  addTerm(cX, 'x');
  addTerm(cY, 'y');
  addTerm(cC, '');
  return terms.length === 0 ? '0' : terms.join('');
}

// ── Bisection helper: adjusts domain on Phase 1 cycle detection ──────────────
// Records the best-response sign pattern from the first cycle. On subsequent
// cycles, if the pattern is unchanged the domain shrinks normally. When the
// pattern flips (domain overshot the NE coordinate) we bisect between the last
// known-good domain and the current bad domain until the EPS check fires.
function applyBisectCycleStep(s: SimState, g: GamePayoffs, defaultStep: number, mover: 'A' | 'B'): void {
  const sAFn = (y: number) => y * (g.a11 - g.a21) + (1 - y) * (g.a12 - g.a22);
  const sBFn = (x: number) => x * (g.b11 - g.b12) + (1 - x) * (g.b21 - g.b22);
  const pat = {
    aHi: sAFn(s.domainHi), aLo: sAFn(s.domainLo),
    bHi: sBFn(s.domainHi), bLo: sBFn(s.domainLo),
  };

  // A flip smaller than discovery's own tolerance (|D| * 0.00065) is no flip. A flat 1e-4 let a
  // bound sit past the root by 1e-4/|D| (0.01 at D = 0.01) and still count as good, so the bracket
  // lost the root and the bisection stalled for good (F16).
  const dA = Math.abs(g.a11 - g.a12 - g.a21 + g.a22), dB = Math.abs(g.b11 - g.b12 - g.b21 + g.b22);
  const EPS_PAT_A = dA > 1e-9 ? dA * 0.00065 : 0.00065, EPS_PAT_B = dB > 1e-9 ? dB * 0.00065 : 0.00065;
  const patternOK = s.cyclePattern === null || (
    !(Math.abs(pat.aHi) > EPS_PAT_A && Math.sign(pat.aHi) !== Math.sign(s.cyclePattern.aHi)) &&
    !(Math.abs(pat.aLo) > EPS_PAT_A && Math.sign(pat.aLo) !== Math.sign(s.cyclePattern.aLo)) &&
    !(Math.abs(pat.bHi) > EPS_PAT_B && Math.sign(pat.bHi) !== Math.sign(s.cyclePattern.bHi)) &&
    !(Math.abs(pat.bLo) > EPS_PAT_B && Math.sign(pat.bLo) !== Math.sign(s.cyclePattern.bLo))
  );

  let newLo: number;
  let newHi: number;

  if (!s.bisecting) {
    if (patternOK) {
      // Forward phase: store reference on first cycle, update good bounds, shrink normally
      if (s.cyclePattern === null) s.cyclePattern = pat;
      s.bisectGoodLo = s.domainLo;
      s.bisectGoodHi = s.domainHi;
      newLo = r3(s.domainLo + defaultStep);
      newHi = r3(s.domainHi - defaultStep);
    } else {
      // First overshoot: enter bisect mode, try midpoint between last good and current bad
      s.bisecting = true;
      s.bisectBadLo = s.domainLo;
      s.bisectBadHi = s.domainHi;
      newLo = r3((s.bisectGoodLo + s.bisectBadLo) / 2);
      newHi = r3((s.bisectGoodHi + s.bisectBadHi) / 2);
    }
  } else {
    // Bisect phase: update good or bad boundary based on current pattern result
    if (patternOK) {
      s.bisectGoodLo = s.domainLo;
      s.bisectGoodHi = s.domainHi;
    } else {
      s.bisectBadLo = s.domainLo;
      s.bisectBadHi = s.domainHi;
    }
    newLo = r3((s.bisectGoodLo + s.bisectBadLo) / 2);
    newHi = r3((s.bisectGoodHi + s.bisectBadHi) / 2);
    // If rounding made no progress (stuck at bisectGood), use the bad boundary instead
    // so the EPS check can fire at the correct rounded coordinate.
    if (newLo === s.bisectGoodLo && newHi === s.bisectGoodHi) {
      newLo = s.bisectBadLo;
      newHi = s.bisectBadHi;
    }
  }

  s.domainLo = newLo;
  s.domainHi = newHi;

  if (s.domainLo >= s.domainHi - 0.0005) {
    s.domainLo = s.domainHi = r3((s.domainLo + s.domainHi) / 2);
  }

  s.cx    = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.cx)));
  s.cy    = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.cy)));
  // The sphere is drawn at exactX/exactY: clamp them with the readout, or a cycle frame shows
  // the sphere at the old corner, outside the domain the log just printed (review R1, 2026-10-06).
  s.exactX = Math.max(s.domainLo, Math.min(s.domainHi, s.exactX));
  s.exactY = Math.max(s.domainLo, Math.min(s.domainHi, s.exactY));
  s.calcX = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.calcX ?? s.cx)));
  s.calcY = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.calcY ?? s.cy)));
  // Squeeze the strategy-line representative into the contracted corridor so it
  // eases toward the NE coordinate as the bracket closes (gradual flattening).
  s.stratX = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.stratX)));
  s.stratY = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.stratY)));

  // Retroactively snap only the mover's axis in the last recorded path point.
  // The non-mover axis stays at its pre-clamp value so the NEXT step (opposite mover)
  // changes only that axis — keeping the path axis-aligned with no diagonals.
  if (s.pathSegmentsA.length > 0) {
    const lastA = s.pathSegmentsA[s.pathSegmentsA.length - 1];
    const nA = lastA.xs.length - 1;
    if (nA >= 0) {
      if (mover === 'A') lastA.xs[nA] = s.cx;
      else lastA.ys[nA] = s.cy;
      lastA.zs[nA] = EA(lastA.xs[nA], lastA.ys[nA], g);
    }
  }
  if (s.pathSegmentsB.length > 0) {
    const lastB = s.pathSegmentsB[s.pathSegmentsB.length - 1];
    const nB = lastB.xs.length - 1;
    if (nB >= 0) {
      if (mover === 'A') lastB.xs[nB] = s.cx;
      else lastB.ys[nB] = s.cy;
      lastB.zs[nB] = EB(lastB.xs[nB], lastB.ys[nB], g);
    }
  }
}

// ── Phase 2 ghost corridor bisection ─────────────────────────────────────────
// Contracts the search corridor [domainLo, domainHi] onto the second mixed
// coordinate — the single root of the unfound axis's indifference line.
//
// The line is monotone and, at Phase-2 entry, is bracketed by [lo,hi] with
// OPPOSITE signs (doStep resets the corridor to [0,1] if the Phase-1 bracket was
// lost). A single root can only be approached from one side per bound, so the old
// scheme — stepping BOTH bounds inward symmetrically — marched to the corridor
// CENTRE and stalled (or collapsed to the wrong point) whenever the root sat
// off-centre. This version moves each bound TOWARD THE ROOT instead: it advances a
// bound by the largest step ≤ defaultStep that does not cross the root (same sign),
// halving the step on overshoot. Small step ⇒ linear creep; large step ⇒
// overshoot-and-halve ≡ classical bisection — the v2 contraction schedule of
// RESEARCH_PLAN §2.1. The converged coordinate is read off the live indifference
// signal (smallest |fn| on the grid), never a precomputed root, per the design
// ethos ("found by dynamics, not precomputed").
function applyGhostBisectCycleStep(s: SimState, g: GamePayoffs, defaultStep: number): void {
  // foundAxis='x': x* found → searching y* → sA(y) = y*(a11-a21)+(1-y)*(a12-a22)
  // foundAxis='y': y* found → searching x* → sB(x) = x*(b11-b12)+(1-x)*(b21-b22)
  const fn = s.foundAxis === 'x'
    ? (v: number) => v * (g.a11 - g.a21) + (1 - v) * (g.a12 - g.a22)
    : (v: number) => v * (g.b11 - g.b12) + (1 - v) * (g.b21 - g.b22);

  const lo = s.domainLo;
  const hi = s.domainHi;
  const sLo = fn(lo);
  const sHi = fn(hi);

  // Advance `from` toward the opposite bound `toward` by the largest step
  // ≤ defaultStep that keeps fn's sign (i.e. does not cross the root). Halve the
  // step on overshoot; return `from` unchanged once no sub-step clears the root.
  const advance = (from: number, toward: number, keepSign: number): number => {
    const dir = Math.sign(toward - from);
    if (dir === 0) return from;
    let step = defaultStep;
    for (let k = 0; k < 24 && step >= 1e-4; k++) {
      const cand = r3(from + dir * step);
      const beyond = dir > 0 ? cand >= toward : cand <= toward;
      if (!beyond && Math.sign(fn(cand)) === keepSign) return cand;
      step /= 2;
    }
    return from;
  };

  let newLo: number;
  let newHi: number;
  if (sLo === 0) {
    // Root sits exactly on lo — collapse there, not the midpoint. (Unreachable in
    // the mixed-NE-only path: sLo===0 needs a12===a22, which drives the root to a
    // boundary and makes computeMixedNE return null so Phase 2 is never entered.
    // Guarded anyway because the failure mode would be a silent wrong answer.)
    newLo = newHi = r3(lo);
  } else if (sHi === 0) {
    newLo = newHi = r3(hi);
  } else if (Math.sign(sLo) !== Math.sign(sHi)) {
    newLo = advance(lo, hi, Math.sign(sLo));
    newHi = advance(hi, lo, Math.sign(sHi));
    if (newLo > newHi) { const m = r3((newLo + newHi) / 2); newLo = m; newHi = m; }
  } else {
    // Same sign at both ends. A root ON a bound is a same-signed float residue there (fn(0.6) =
    // 2.2e-16 for A=[[-9,-3],[-7,-6]]): that bound is the root by ghostStep's own discovery
    // tolerance, and the midpoint stalled the run forever (F15). Else the bracket is lost.
    const d = Math.abs(fn(1) - fn(0));
    const eps = d > 1e-9 ? d * 0.00065 : 0.00065;
    const near = Math.abs(sLo) <= Math.abs(sHi) ? lo : hi;
    newLo = newHi = r3(Math.abs(fn(near)) < eps ? near : (lo + hi) / 2);
  }

  s.domainLo = newLo;
  s.domainHi = newHi;

  // Tight bracket → snap to the grid point carrying the smallest live indifference
  // signal (the root) and collapse. Read purely off the signal, not a precomputed
  // coordinate, so a half-grid boundary can't round onto the wrong cell.
  if (s.domainHi - s.domainLo <= 0.0025) {
    let root = r3(s.domainLo);
    for (let v = r3(s.domainLo); v <= s.domainHi + 1e-9; v = r3(v + 0.001)) {
      if (Math.abs(fn(v)) < Math.abs(fn(root))) root = r3(v);
    }
    s.domainLo = s.domainHi = root;
  }

  s.calcX = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.calcX ?? s.cx)));
  s.calcY = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.calcY ?? s.cy)));
  // Squeeze the strategy-line representative into the contracted corridor.
  s.stratX = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.stratX)));
  s.stratY = r3(Math.max(s.domainLo, Math.min(s.domainHi, s.stratY)));
}

// ── Algorithm control parameters ─────────────────────────────────────────────
export function pickShrinkStep(
  lo: number, 
  hi: number, 
  mixedNE: NashEquilibrium | undefined, 
  defaultStep: number,
  foundAxis: 'x' | 'y' | null = null
): number {
  if (!mixedNE) return 0.001;
  
  let dists: number[] = [];
  if (foundAxis === 'x') {
    // x is found, so we are searching for y. Check only distance of lo and hi to y*
    dists = [
      Math.abs(lo - mixedNE.y),
      Math.abs(hi - mixedNE.y),
    ];
  } else if (foundAxis === 'y') {
    // y is found, so we are searching for x. Check only distance of lo and hi to x*
    dists = [
      Math.abs(lo - mixedNE.x),
      Math.abs(hi - mixedNE.x),
    ];
  } else {
    // Both/neither found
    dists = [
      Math.abs(lo - mixedNE.x), Math.abs(hi - mixedNE.x),
      Math.abs(lo - mixedNE.y), Math.abs(hi - mixedNE.y),
    ];
  }
  
  const minDist = Math.min(...dists);
  if (minDist <= 0.01) return 0.001;
  if (minDist <= defaultStep) return 0.01;
  return defaultStep;
}

// Draw the position's move to (x, y) from the path tip. The legend reads "A Moves (x)" / "B Moves (y)",
// so a move that also changes the other axis (a discovery snap, a cycle clamp) is drawn as the
// mover's own-axis move, then the other axis's move in that player's colour (F17/F19/F20).
function drawMoveTo(s: SimState, g: GamePayoffs, x: number, y: number, mover: 'A' | 'B') {
  const seg = s.pathSegmentsA[s.pathSegmentsA.length - 1], n = seg ? seg.xs.length - 1 : -1;
  const tx = n >= 0 ? seg.xs[n] : x, ty = n >= 0 ? seg.ys[n] : y;
  // Exact z: a path point lies on its surface (an r3 z did not; S13).
  const at = (px: number, py: number, who: 'A' | 'B') => pushToSegs(s, px, py, EA(px, py, g), EB(px, py, g), who);
  if (mover === 'A' ? y === ty : x === tx) return at(x, y, mover);
  if (mover === 'A' ? x !== tx : y !== ty) at(mover === 'A' ? x : tx, mover === 'A' ? ty : y, mover);
  at(x, y, mover === 'A' ? 'B' : 'A');
}

// ── Helper to append points into paths ────────────────────────────────────────
export function pushToSegs(
  state: SimState,
  x: number,
  y: number,
  zA: number,
  zB: number,
  mover: 'A' | 'B'
) {
  if (state.pathSegmentsA.length === 0 || state.pathSegmentsA[state.pathSegmentsA.length - 1].mover !== mover) {
    const prevSeg = state.pathSegmentsA[state.pathSegmentsA.length - 1];
    const nsA: PathSegment = { xs: [], ys: [], zs: [], mover };
    if (prevSeg && prevSeg.xs.length > 0) {
      const n = prevSeg.xs.length - 1;
      nsA.xs.push(prevSeg.xs[n]);
      nsA.ys.push(prevSeg.ys[n]);
      nsA.zs.push(prevSeg.zs[n]);
    } else {
      nsA.xs.push(x);
      nsA.ys.push(y);
      nsA.zs.push(zA);
    }
    state.pathSegmentsA.push(nsA);
  }
  const currSegA = state.pathSegmentsA[state.pathSegmentsA.length - 1];
  currSegA.xs.push(x);
  currSegA.ys.push(y);
  currSegA.zs.push(zA);

  if (state.pathSegmentsB.length === 0 || state.pathSegmentsB[state.pathSegmentsB.length - 1].mover !== mover) {
    const prevSeg = state.pathSegmentsB[state.pathSegmentsB.length - 1];
    const nsB: PathSegment = { xs: [], ys: [], zs: [], mover };
    if (prevSeg && prevSeg.xs.length > 0) {
      const n = prevSeg.xs.length - 1;
      nsB.xs.push(prevSeg.xs[n]);
      nsB.ys.push(prevSeg.ys[n]);
      nsB.zs.push(prevSeg.zs[n]);
    } else {
      nsB.xs.push(x);
      nsB.ys.push(y);
      nsB.zs.push(zB);
    }
    state.pathSegmentsB.push(nsB);
  }
  const currSegB = state.pathSegmentsB[state.pathSegmentsB.length - 1];
  currSegB.xs.push(x);
  currSegB.ys.push(y);
  currSegB.zs.push(zB);
}

// ── Correct Ghost steps in Phase 2 ───────────────────────────────────────────
// Updates exactly ONE axis depending on who moves:
// - If foundAxis === 'x': y is unfound axis (controlled by B).
//   - When B moves: B flips y to the opposite corridor boundary (lo <-> hi).
//   - When A moves: A best-responds with x to the current y boundary.
// - If foundAxis === 'y': x is unfound axis (controlled by A).
//   - When A moves: A flips x to the opposite corridor boundary (lo <-> hi).
//   - When B moves: B best-responds with y to the current x boundary.
// A discovery LOCKS the solver root it announces, not the 3dp landing that tripped the tolerance: the landing put
// "x=1.000" (a vertex) in every later Step line, panel and sphere under "✓ discovered: more than 0.999" (S12).
// The tour (App.tsx) already locks mixedNE.x/y. The landing is the fallback when the closed form is unavailable.
function lockedRoot(g: GamePayoffs, axis: 'x' | 'y', landing: number): number {
  const m = computeMixedNE(g);
  return m ? m[axis] : landing;
}

export function ghostStep(g: GamePayoffs, state: SimState, mover: 'A' | 'B') {
  const lo = state.domainLo;
  const hi = state.domainHi;

  const Dx = g.b11 - g.b12 - g.b21 + g.b22;
  const Dy = g.a11 - g.a12 - g.a21 + g.a22;
  const EPS_B = Math.abs(Dx) > 1e-9 ? Math.abs(Dx) * 0.00065 : 0.00065;
  const EPS_A = Math.abs(Dy) > 1e-9 ? Math.abs(Dy) * 0.00065 : 0.00065;

  let newX = state.calcX ?? state.cx;
  let newY = state.calcY ?? state.cy;

  if (state.foundAxis === 'x') {
    // y is unfound axis. Player B controls y, Player A controls x.
    if (mover === 'B') {
      // Flip y mechanically to opposite corridor boundary
      newY = (Math.abs(newY - lo) < Math.abs(newY - hi)) ? hi : lo;

      // Check discovery of y*: does newY make Player A indifferent?
      const sAcheck = newY * (g.a11 - g.a21) + (1 - newY) * (g.a12 - g.a22);
      if (Math.abs(sAcheck) < EPS_A && state.discoveredMixedY === null) {
        state.discoveredMixedY = lockedRoot(g, 'y', newY);
      }
    } else {
      // Player A moves and reacts on x-axis by best-responding to current y
      const sA = newY * (g.a11 - g.a21) + (1 - newY) * (g.a12 - g.a22);
      newX = sA > 1e-9 ? hi : (sA < -1e-9 ? lo : newX);
    }
  } else {
    // x is unfound axis. Player A controls x, Player B controls y.
    if (mover === 'A') {
      // Flip x mechanically to opposite corridor boundary
      newX = (Math.abs(newX - lo) < Math.abs(newX - hi)) ? hi : lo;

      // Check discovery of x*: does newX make Player B indifferent?
      const sBcheck = newX * (g.b11 - g.b12) + (1 - newX) * (g.b21 - g.b22);
      if (Math.abs(sBcheck) < EPS_B && state.discoveredMixedX === null) {
        // EXACT, not r3: this coordinate positions the current-position marker, and
// rounding it here put the sphere ~5e-4 from the NE diamond at convergence
// (visibly off-centre, and depth-flickering because the two no longer shared
// a depth). Rounding for READOUT happens where displayX is written.
        state.discoveredMixedX = lockedRoot(g, 'x', newX);
      }
    } else {
      // Player B moves and reacts on y-axis by best-responding to current x
      const sB = newX * (g.b11 - g.b12) + (1 - newX) * (g.b21 - g.b22);
      newY = sB > 1e-9 ? hi : (sB < -1e-9 ? lo : newY);
    }
  }

  state.calcX = r3(newX);
  state.calcY = r3(newY);
}

// ── Step logic ───────────────────────────────────────────────────────────────
export function doStep(
  g: GamePayoffs,
  s: SimState,
  firstMover: 'A' | 'B',
  defaultShrinkStep: number,
  allNE: NashEquilibrium[],
  committedNE: NashEquilibrium | null,
  addLog: (msg: string) => void,
  onCycleDetected: () => void,
  onConverged: () => void,
  stepMode: 'shrink' | 'regret' = 'shrink'
) {
  if (s.converged) return;

  // The convergence delta check below needs exactly TWO NUMBERS: this step's
  // pre-move position. It used to get them from `s.historyStack.push(
  // createSnapshot(s))` — a deep clone of the entire trajectory, twelve array
  // clones per path segment across four segment arrays. Shrink mode opens a new
  // segment every step, so step k cloned ~k segments: O(N^2) allocation, run
  // SYNCHRONOUSLY inside a click handler. Measured on
  // A=[[7,-6],[-7,0]] B=[[-7,-4],[1,-6]] at the slider's own minimum lambda:
  // 69MB at 500 steps, 559MB at 1500, 2.7GB at 3000, and an OOM at 5000 even
  // with an 8GB heap. In the browser the renderer died outright, with ZERO
  // console errors — a single Step click was enough, which is what isolates it
  // to this precompute rather than to Plotly.
  //
  // Nothing else in the codebase ever read the stack: App.tsx only ever wrote
  // `historyStack: []`, and Back/"Go to step" are implemented by replayToStep,
  // not by undo. So the stack had exactly one consumer, reading exactly the
  // element it had just pushed.
  const prevX = s.exactX, prevY = s.exactY;

  const pureNEs = allNE.filter(n => n.type === 'pure');
  const mixedNE = allNE.find(n => n.type === 'mixed');
  const mover: 'A' | 'B' = (s.stepCount % 2 === 0) ? firstMover : (firstMover === 'A' ? 'B' : 'A');
  s.stepCount++;

  let nx = s.exactX;
  let ny = s.exactY;

  if (pureNEs.length > 1 && committedNE) {
    if (mover === firstMover) {
      // The first mover commits to its own preferred pure NE coordinate,
      // forcing the other player to best-respond into that equilibrium.
      if (mover === 'A') nx = committedNE.x;
      else ny = committedNE.y;
    } else if (mover === 'A') {
      // Follower A best-responds to the current y, breaking ties toward committedNE.
      const valRow1 = s.cy * g.a11 + (1 - s.cy) * g.a12;
      const valRow2 = s.cy * g.a21 + (1 - s.cy) * g.a22;
      nx = Math.abs(valRow1 - valRow2) < 1e-9 ? committedNE.x : (valRow1 > valRow2 ? 1 : 0);
    } else {
      // Follower B best-responds to the current x, breaking ties toward committedNE.
      const valCol1 = s.cx * g.b11 + (1 - s.cx) * g.b21;
      const valCol2 = s.cx * g.b12 + (1 - s.cx) * g.b22;
      ny = Math.abs(valCol1 - valCol2) < 1e-9 ? committedNE.y : (valCol1 > valCol2 ? 1 : 0);
    }
  } else if (pureNEs.length >= 1) {
    // Alternating best response: each mover best-responds to the opponent's
    // CURRENT strategy, EXACT (S11: r3(0.0004) = 0 flipped sB's sign and sent B to a strictly worse column),
    // not a frozen reference. (calcX/calcY are kept in sync below; previously they were read here but never
    // updated, so
    // both players forever best-responded to the START point — converging to the
    // mutual best response to the start rather than the equilibrium.)
    if (mover === 'A') {
      const sY = s.exactY;
      const sA = sY * (g.a11 - g.a21) + (1 - sY) * (g.a12 - g.a22);
      if (sA > 1e-9) nx = s.domainHi;
      else if (sA < -1e-9) nx = s.domainLo;
      else if (mixedNE) nx = Math.max(s.domainLo, Math.min(s.domainHi, mixedNE.x));
    } else {
      const sX = s.exactX;
      const sB = sX * (g.b11 - g.b12) + (1 - sX) * (g.b21 - g.b22);
      if (sB > 1e-9) ny = s.domainHi;
      else if (sB < -1e-9) ny = s.domainLo;
      else if (mixedNE) ny = Math.max(s.domainLo, Math.min(s.domainHi, mixedNE.y));
    }
    // Keep the best-response reference current for the next step and for the
    // cycle-detection / bisection helpers (mirrors the mixed-NE Phase-1 branch).
    s.calcX = r3(nx);
    s.calcY = r3(ny);
  } else {
    // ── Mixed NE only: Domain shrinking dynamics ────────────────────────────
    const Dx = g.b11 - g.b12 - g.b21 + g.b22;
    const Dy = g.a11 - g.a12 - g.a21 + g.a22;
    const EPS_B = Math.abs(Dx) > 1e-9 ? Math.abs(Dx) * 0.00065 : 0.00065;
    const EPS_A = Math.abs(Dy) > 1e-9 ? Math.abs(Dy) * 0.00065 : 0.00065;

    // We are in the no-pure-NE branch (the corner best-response checks found none).
    // By Nash's theorem a non-degenerate 2×2 game with no pure NE must have an
    // interior mixed NE — so the best responses cycle and the regret search is
    // valid WITHOUT ever consulting the precomputed mixed coordinate. Dx,Dy ≠ 0
    // just rules out a degenerate game where a player is indifferent everywhere.
    const regretEligible = stepMode === 'regret'
      && Math.abs(Dx) > 1e-9 && Math.abs(Dy) > 1e-9;

    if (regretEligible) {
      // ── Two-domain regret contraction (genuinely regret-driven) ───────────
      // Each player keeps their OWN domain. Every cycle a bound steps by the LIVE
      // regret signal evaluated THERE — the opponent's indifference gap — never by
      // distance to a precomputed root:
      //   sB(x) = E[Col1]−E[Col2] at x   (B's regret signal; zero ⇒ B indifferent)
      //   sA(y) = E[Row1]−E[Row2] at y   (A's regret signal; zero ⇒ A indifferent)
      // The step is a damped Newton move on that signal, step = λ·s / s′ (s′ = Dx
      // or Dy, the signal's own slope from the payoffs). Its direction is the sign
      // of the signal (which way reduces the opponent's regret) and its magnitude
      // scales with |s| — so it decelerates as the line flattens. The indifference
      // point is DISCOVERED where the signal crosses zero (detected by a sign flip
      // and pinned by secant), not supplied in advance. The midpoint (hi+lo)/2,
      // where the strategy line is drawn, eases flat one cycle at a time.
      const lambda = Math.max(0.001, Math.min(0.95, defaultShrinkStep));
      const regretGlide = (b: number, sfn: (v: number) => number, slope: number): number => {
        const sHere = sfn(b);
        if (Math.abs(sHere) < 1e-12) return b; // already indifferent here
        let step = lambda * sHere / slope; // damped Newton on the live regret signal
        if (Math.abs(step) < 0.001) step = Math.sign(step) * 0.001; // grid-unit floor → progress
        let nb = b - step;
        const sNext = sfn(nb);
        // Sign flip ⇒ the step crossed the indifference point; land on the zero by
        // secant (still derived only from the live signal, no precomputed root).
        if (sHere * sNext < 0) nb = b - sHere * (nb - b) / (sNext - sHere);
        return r3(Math.max(0, Math.min(1, nb)));
      };
      const sBfn = (x: number) => x * (g.b11 - g.b12) + (1 - x) * (g.b21 - g.b22);
      const sAfn = (y: number) => y * (g.a11 - g.a21) + (1 - y) * (g.a12 - g.a22);

      // Best-response cycling: each mover flips its OWN axis to a domain corner in
      // response to the opponent's CURRENT corner (s.cx / s.cy), so the path rotates
      // around the box perimeter exactly like shrink mode. (Using the midpoint here
      // would freeze it at one corner — no rotation.)
      if (mover === 'A') {
        nx = sAfn(s.cy) > 0 ? s.domXHi : s.domXLo;
        ny = s.cy;
      } else {
        ny = sBfn(s.cx) > 0 ? s.domYHi : s.domYLo;
        nx = s.cx;
      }
      s.calcX = r3(nx);
      s.calcY = r3(ny);

      // One contraction per full perimeter loop: step each domain's bounds by the
      // opponent's live regret. As the signal → 0 the steps shrink, so the domain
      // closes and its midpoint's strategy line flattens. The converged coordinate
      // is read off the collapsed domain — found by the dynamics, not precomputed.
      // not-a-rendering: a dedupe KEY for visitedPositions, never shown.
      const rkey = r3(nx).toFixed(3) + ',' + r3(ny).toFixed(3);
      if (s.visitedPositions.includes(rkey)) {
        // A revisited best-response corner means the dynamics cycle — proof there
        // is no pure-strategy NE, so a mixed-strategy NE must exist to find.
        if (s.cycleCount === 0) {
          addLog('↻ Best responses cycle — no pure NE, so a mixed NE must exist. Contracting on it via regret.');
        }
        s.cycleCount++;
        s.visitedPositions = [];
        // Both corridors contract IN PARALLEL, every cycle. A brief revision
        // contracted one at a time ("steepest first") so the waiting line kept
        // its lean until its turn — but a line frozen mid-search reads as
        // rigged, and the same separation falls out honestly from the
        // declaration criterion below: with a widened declare threshold, the
        // coordinate whose root sits nearer the corridor midpoint reaches
        // indifference first while the other still has visible lean left.
        if (s.discoveredMixedX === null) { s.domXLo = regretGlide(s.domXLo, sBfn, Dx); s.domXHi = regretGlide(s.domXHi, sBfn, Dx); }
        if (s.discoveredMixedY === null) { s.domYLo = regretGlide(s.domYLo, sAfn, Dy); s.domYHi = regretGlide(s.domYHi, sAfn, Dy); }
        s.stratX = r3((s.domXLo + s.domXHi) / 2);
        s.stratY = r3((s.domYLo + s.domYHi) / 2);
        // A domain has converged once its remaining regret span is negligible.
        // Pin it to the neighbouring grid point with the smallest LIVE regret
        // (so a half-grid midpoint like r3(0.1675) can't round to the wrong cell) —
        // still read purely off the signal, not a precomputed root.
        /**
         * Declare once the midpoint's signal is within a few percent of zero,
         * and LAND by one undamped Newton step — exact for a linear signal, so
         * the declared value is the true root, not a 4%-off approximation. The
         * old criterion (|s| < |D|*0.00065) required the corridor to grind to
         * within a pixel of the root before declaring; by then the OTHER
         * line's lean had decayed by the same factor and the "first
         * coordinate found" moment showed nothing left to contrast against
         * (measured 0.2-0.3% of range, every game). Declaring at 4% keeps the
         * other line's lean visible at the first find — that is the entire
         * reason for the constant. Still blind: signal and slope both come
         * from the payoffs alone. The ±1-grid scan guards r3 rounding.
         */
        const REGRET_DECLARE = 0.04;
        const landOnIndifference = (mid: number, sfn: (v: number) => number, slope: number): number => {
          const landed = r3(Math.max(0, Math.min(1, mid - sfn(mid) / slope)));
          const cands = [r3(landed - 0.001), landed, r3(landed + 0.001)].filter(v => v >= 0 && v <= 1);
          return cands.reduce((best, v) => Math.abs(sfn(v)) < Math.abs(sfn(best)) ? v : best, landed);
        };
        const xDone = Math.abs(s.domXHi - s.domXLo) < 0.0015 || Math.abs(sBfn(s.stratX)) < Math.abs(Dx) * REGRET_DECLARE;
        const yDone = Math.abs(s.domYHi - s.domYLo) < 0.0015 || Math.abs(sAfn(s.stratY)) < Math.abs(Dy) * REGRET_DECLARE;
        // Declare EACH coordinate the moment its own criterion fires, exactly
        // like shrink mode does. This used to declare both atomically "to avoid
        // a transient exactly-one-found state" — but that transient IS the
        // discovery event: without it regret mode never logs a first
        // coordinate, never sets foundAxis, and the "1st NE Coord" jump stays
        // dead no matter the game. The ghost renderer (the reason for the old
        // caution) is shrink-phase furniture and is now gated off in regret.
        if (xDone) {
          s.stratX = landOnIndifference(s.stratX, sBfn, Dx);
          // The box closes on the LOCKED root, so the position clamped into it below is the discovered value (S12).
          const firstX = s.discoveredMixedX === null;
          if (firstX) s.discoveredMixedX = lockedRoot(g, 'x', s.stratX);
          s.domXLo = s.discoveredMixedX!; s.domXHi = s.discoveredMixedX!;
          if (firstX) {
            if (s.foundAxis === null) s.foundAxis = 'x';
            // The Newton landing can sit exactly ON a grid endpoint (0) while
            // the coordinate it discovered is 0.0004 — state the exact root,
            // as every other discovery message does.
            const _rx = computeMixedNE(g);
            addLog('✓ x-coordinate discovered: ' + fmtProb(_rx ? _rx.x : s.stratX));
          }
        }
        if (yDone) {
          s.stratY = landOnIndifference(s.stratY, sAfn, Dy);
          const firstY = s.discoveredMixedY === null;
          if (firstY) s.discoveredMixedY = lockedRoot(g, 'y', s.stratY);
          s.domYLo = s.discoveredMixedY!; s.domYHi = s.discoveredMixedY!;
          if (firstY) {
            if (s.foundAxis === null) s.foundAxis = 'y';
            const _ry = computeMixedNE(g);
            addLog('✓ y-coordinate discovered: ' + fmtProb(_ry ? _ry.y : s.stratY));
          }
        }
        // The box just contracted: bring the position into it, or the sphere and readout sit outside
        // the box the line below prints (F17, "A∈[0.007,0.957] | Step 6 (B): x=1.000").
        nx = Math.max(s.domXLo, Math.min(s.domXHi, nx));
        ny = Math.max(s.domYLo, Math.min(s.domYHi, ny));
        s.calcX = r3(nx);
        s.calcY = r3(ny);
        addLog(`↺ Cycle ${s.cycleCount} → A∈${fmtProbInterval(s.domXLo, s.domXHi)} B∈${fmtProbInterval(s.domYLo, s.domYHi)} (regretλ=${r3(lambda)})`);
        onCycleDetected();
      } else {
        s.visitedPositions.push(rkey);
      }
    } else {

    const inPhase2 = (s.discoveredMixedX !== null) !== (s.discoveredMixedY !== null);

    if (!inPhase2) {
      // ── Phase 1: standard best-response cycling ───────────────────────────
      nx = s.calcX ?? s.cx;
      ny = s.calcY ?? s.cy;
      if (mover === 'A') {
        const sA3 = ny * (g.a11 - g.a21) + (1 - ny) * (g.a12 - g.a22);
        nx = sA3 > 0 ? s.domainHi : s.domainLo;
        const sB3 = nx * (g.b11 - g.b12) + (1 - nx) * (g.b21 - g.b22);
        if (Math.abs(sB3) < EPS_B && s.discoveredMixedX === null) {
          s.discoveredMixedX = lockedRoot(g, 'x', nx);   // the root it announces, not the landing (S12)
          // Speak from the EXACT solver root, not the grid landing: discovery
          // fires when the landing is within tolerance of the root, so nx can
          // BE 0.000 (a grid point) while the coordinate it discovered is
          // 0.0004 — printing the landing calls a mixed coordinate 0.
          const _p1x = computeMixedNE(g);
          addLog('✓ x-coordinate discovered: ' + fmtProb(_p1x ? _p1x.x : nx));
        }
      } else {
        const sB3 = nx * (g.b11 - g.b12) + (1 - nx) * (g.b21 - g.b22);
        ny = sB3 > 0 ? s.domainHi : s.domainLo;
        const sA3 = ny * (g.a11 - g.a21) + (1 - ny) * (g.a12 - g.a22);
        if (Math.abs(sA3) < EPS_A && s.discoveredMixedY === null) {
          s.discoveredMixedY = lockedRoot(g, 'y', ny);   // the root it announces, not the landing (S12)
          const _p1y = computeMixedNE(g);
          addLog('✓ y-coordinate discovered: ' + fmtProb(_p1y ? _p1y.y : ny));
        }
      }
      s.calcX = r3(nx);
      s.calcY = r3(ny);
    } else {
      // ── Phase 2: ghost cycles freely; large sphere inches along unfound axis ─
      if (s.foundAxis === null) {
        s.foundAxis = s.discoveredMixedX !== null ? 'x' : 'y';
        s.phase1PtsA = s.pathSegmentsA.reduce((n, seg) => n + seg.xs.length, 0);
        s.phase1PtsB = s.pathSegmentsB.reduce((n, seg) => n + seg.xs.length, 0);
        // Use the Phase 1 domain as the starting corridor if it brackets the
        // second NE coordinate (opposite signs of the indifference function at
        // lo and hi). If the bracket is lost, EXTEND ONLY the bound on the
        // root's side — never the whole corridor back to [0,1].
        //
        // The [0,1] reset erased Phase 1's work on camera: on the tab-wedge
        // fixture A=[[7,-6],[-7,0]] B=[[-7,-4],[1,-6]] (x*=0.7, y*=0.3) Phase 1
        // contracts the domain to exactly [y*, x*] = [0.3, 0.7] — the second
        // root sits ON the lo boundary, so fn(lo)·fn(hi) = 0 and the old
        // `>= 0` test read a PERFECT bracket as lost, snapping the corridor
        // back to the full cube right after the green box had narrowed. It
        // also made the run 3500 steps longer than the geometry needs, which
        // is why that fixture "needs exactly 5000".
        //
        // A boundary root needs no reset at all: ghostStep's first flip to
        // that boundary is within the discovery tolerance and declares the
        // coordinate. The tolerance here is the SAME one ghostStep uses, so
        // "keep the corridor" and "discovery will fire" can never disagree.
        // When the root is strictly outside AND far from both bounds, the
        // indifference line is linear with a root strictly inside (0,1) —
        // this path only runs for games with an interior mixed NE — so the
        // root lies beyond the bound with the smaller |fn|; extending just
        // that bound to 0 or 1 always restores a bracket while the other
        // bound keeps everything Phase 1 narrowed.
        const _axis = s.discoveredMixedX !== null ? 'x' : 'y';
        const _fn = _axis === 'x'
          ? (v: number) => v * (g.a11 - g.a21) + (1 - v) * (g.a12 - g.a22)
          : (v: number) => v * (g.b11 - g.b12) + (1 - v) * (g.b21 - g.b22);
        const _det = _axis === 'x'
          ? g.a11 - g.a12 - g.a21 + g.a22
          : g.b11 - g.b12 - g.b21 + g.b22;
        const _eps = Math.abs(_det) > 1e-9 ? Math.abs(_det) * 0.00065 : 0.00065;
        const _sLo = _fn(s.domainLo);
        const _sHi = _fn(s.domainHi);
        if (Math.abs(_sLo) >= _eps && Math.abs(_sHi) >= _eps && _sLo * _sHi > 0) {
          if (Math.abs(_sLo) < Math.abs(_sHi)) s.domainLo = 0;
          else s.domainHi = 1;
          // VERIFY the extension restored a bracket. It always does when the
          // corridor has positive width (proof above), but Phase 1 can also
          // contract the corridor all the way to a POINT — A[[0,1],[5,-3]]
          // B[[-3,-5],[-5,-3]] narrows to [0.5, 0.5] with the second root
          // y*=0.444 on the far side of the point: both |fn| are equal, the
          // tie-break extends the wrong side, and ghost bisection then cycles
          // on a bracket-less corridor forever (caught by the fuzz suite).
          // A point corridor carries no narrowing information to preserve, so
          // widening fully is honest — and a linear fn with an interior root
          // always brackets over [0,1].
          if (_fn(s.domainLo) * _fn(s.domainHi) > 0) {
            s.domainLo = 0;
            s.domainHi = 1;
          }
        }
        s.calcX = s.domainHi;
        s.calcY = s.domainHi;
        s.ghostVisitedPositions = [];
        s.ghostPathSegmentsA = [];
        s.ghostPathSegmentsB = [];
        s.ghostCyclePattern = null;
        s.ghostBisecting = false;
        s.ghostBisectGoodLo = s.domainLo;
        s.ghostBisectGoodHi = s.domainHi;
        s.ghostBisectBadLo = 0;
        s.ghostBisectBadHi = 1;
        addLog(`Phase 2: ${s.foundAxis}* locked, searching ${s.foundAxis === 'x' ? 'y' : 'x'}*`);
      }

      const prevGX = s.calcX!;
      const prevGY = s.calcY!;

      // Run ghost step (flips unfound axis, checks discovery)
      ghostStep(g, s, mover);

      const nextGX = s.calcX!;
      const nextGY = s.calcY!;

      // Find the mover of this ghost step based on which coordinate changed
      const isAMove = Math.abs(prevGX - nextGX) > 1e-7;
      const isBMove = Math.abs(prevGY - nextGY) > 1e-7;
      if (isAMove || isBMove) {
        const ghMover = isAMove ? 'A' : 'B';
        const ea1 = EA(prevGX, prevGY, g);
        const ea2 = EA(nextGX, nextGY, g);
        const eb1 = EB(prevGX, prevGY, g);
        const eb2 = EB(nextGX, nextGY, g);

        s.ghostPathSegmentsA.push({
          xs: [prevGX, nextGX],
          ys: [prevGY, nextGY],
          zs: [ea1, ea2],
          mover: ghMover
        });
        s.ghostPathSegmentsB.push({
          xs: [prevGX, nextGX],
          ys: [prevGY, nextGY],
          zs: [eb1, eb2],
          mover: ghMover
        });
      }

      // The stored coordinate is r3-collapsed, so printing it directly calls a
      // sub-resolution root (y* = 0.0004) "0.000". Speak from the EXACT solver
      // root, exactly as the convergence message below does; fall back to the
      // stored value only if the closed form is unavailable.
      const _gExact = computeMixedNE(g);
      if (s.discoveredMixedY !== null && s.foundAxis === 'x') {
        addLog('✓ y-coordinate discovered: ' + fmtProb(_gExact ? _gExact.y : s.discoveredMixedY));
      }
      if (s.discoveredMixedX !== null && s.foundAxis === 'y') {
        addLog('✓ x-coordinate discovered: ' + fmtProb(_gExact ? _gExact.x : s.discoveredMixedX));
      }

      // Large sphere: locked coord stays fixed; unfound coord snaps visually
      // to nearest corridor boundary to showcase shrinking progress.
      const currentDisplayX = s.displayX ?? s.cx;
      const currentDisplayY = s.displayY ?? s.cy;
      if (s.foundAxis === 'x') {
        nx = s.discoveredMixedX!;
        ny = (Math.abs(currentDisplayY - s.domainLo) <= Math.abs(currentDisplayY - s.domainHi))
          ? s.domainLo : s.domainHi;
      } else {
        ny = s.discoveredMixedY!;
        nx = (Math.abs(currentDisplayX - s.domainLo) <= Math.abs(currentDisplayX - s.domainHi))
          ? s.domainLo : s.domainHi;
      }

      // Ghost cycle detection: checks coordinates (calcX, calcY)
      // not-a-rendering: a dedupe KEY for ghostVisitedPositions, never shown.
      const ghostKey = s.calcX!.toFixed(3) + ',' + s.calcY!.toFixed(3);
      if (s.ghostVisitedPositions.includes(ghostKey)) {
        s.cycleCount++;
        s.ghostVisitedPositions = [];

        applyGhostBisectCycleStep(s, g, defaultShrinkStep);

        // Snap large sphere's visual position to the updated boundaries
        if (s.foundAxis === 'x') {
          nx = s.discoveredMixedX!;
          ny = (Math.abs(ny - s.domainLo) <= Math.abs(ny - s.domainHi))
            ? s.domainLo : s.domainHi;
        } else {
          ny = s.discoveredMixedY!;
          nx = (Math.abs(nx - s.domainLo) <= Math.abs(nx - s.domainHi))
            ? s.domainLo : s.domainHi;
        }

        const searchMover = s.foundAxis === 'x' ? 'B' : 'A';
        addLog(`↺ Ghost cycle ${s.cycleCount} (${searchMover}) → corridor ${fmtProbInterval(s.domainLo, s.domainHi)}${s.ghostBisecting ? ' [bisecting]' : ` (step=${defaultShrinkStep})`}`);
        onCycleDetected();
      } else {
        s.ghostVisitedPositions.push(ghostKey);
      }
    }
    } // end shrink/bisection branch (non-regret)
  }

  // ── Update display position ──────────────────────────────────────────────
  s.displayX = r3(s.discoveredMixedX !== null ? s.discoveredMixedX : nx);
  s.displayY = r3(s.discoveredMixedY !== null ? s.discoveredMixedY : ny);
  s.cx = s.displayX;
  s.cy = s.displayY;
  // Keep the UNROUNDED coordinate. r3 here is a display decision; recording only
  // the rounded value left downstream code unable to tell 0.99937 from 1.
  s.exactX = s.discoveredMixedX !== null ? s.discoveredMixedX : nx;
  s.exactY = s.discoveredMixedY !== null ? s.discoveredMixedY : ny;

  drawMoveTo(s, g, s.displayX, s.displayY, mover);

  const domStr = (s.domainLo > 0.0005 || s.domainHi < 0.9995)
    ? ' ' + fmtProbInterval(s.domainLo, s.domainHi) : '';
  // fmtPayoff, not `.toFixed(3)` on the already-r3-rounded eA/eB above: those
  // exist for pushToSegs' plot z-coordinate (r3 there is a harmless display
  // decision), but `.toFixed(3)` on a value that already collapsed to a
  // literal 0 can never recover "this rounds to zero but isn't" — see
  // RED-MATH-6/001. Recompute fresh from the exact s.cx/s.cy, same contract
  // computeAllNE's callers (equilibriumPanel.ts's neValues) already use.
  // fmtProbFixed, not `.toFixed(3)`: `s.cx` is assigned from the r3-rounded
  // `displayX` today, so this line was honest BY ACCIDENT — measured over
  // 342,964 Step lines from sub-resolution start points, 0 differ
  // (STRUCT-MATH-19 _gen/probe_stepline_subres). Routing it through the shared
  // formatter is what keeps it honest if that assignment ever changes, and is
  // the same contract the E[A]/E[B] halves of this very line already use.
  // From the EXACT position (S10): s.cx is r3-collapsed, so 0.0004 printed "x=0.000" beside a sphere at 0.0004.
  addLog(`Step ${s.stepCount} (${mover})${domStr}: x=${fmtProbFixed(s.exactX)}, y=${fmtProbFixed(s.exactY)}  E[A]=${fmtPayoff(EA(s.exactX, s.exactY, g))}  E[B]=${fmtPayoff(EB(s.exactX, s.exactY, g))}`);

  // Check convergence conditions
  if (pureNEs.length > 0) {
    // A fixed point of the update, on the EXACT position. The r3 delta (< 0.0003 on cx) read 0.0002 -> 0 as "no
    // move" and stopped at "Mixed NE: x=0, y=0.217" one step before B leaves for the only NE (0, 1) (S11). Pure-
    // branch positions are assigned (domain bounds, clamped roots, the committed NE, the start), never computed.
    // Require both players to have moved at least once (stepCount >= 2) before
    // declaring convergence. Otherwise, if the first mover starts exactly on its
    // own indifference line (sA=0 / sB=0 → it legitimately doesn't move), this
    // delta check would fire after a single non-move and freeze at the start
    // point before the opponent ever responds.
    if (s.stepCount >= 2 && s.exactX === prevX && s.exactY === prevY) {
      s.converged = true;
      // STATIONARY IS NOT EQUILIBRIUM. Check the independent regret oracle
      // before using the words "Nash equilibrium": the path can go stationary
      // at a point a player would leave (regret 18 on the fixture in types.ts).
      const rq = Math.max(Math.abs(regretA(s.exactX, s.exactY, g)), Math.abs(regretB(s.exactX, s.exactY, g)));
      const isPure = (s.exactX === 0 || s.exactX === 1) && (s.exactY === 0 || s.exactY === 1);
      s.convergedIsNE = Math.abs(regretA(s.exactX, s.exactY, g)) <= (isPure ? 1e-9 : neTolerancePlayer(g, 'A'))
        && Math.abs(regretB(s.exactX, s.exactY, g)) <= (isPure ? 1e-9 : neTolerancePlayer(g, 'B'));
      // CodeRabbit (round 9): the headline's coordinates/payoffs, and the
      // continuum-membership check inside formatConvergenceLogLine, must use
      // the EXACT (s.exactX/s.exactY), not the r3-rounded (s.cx/s.cy),
      // coordinate. `pointInRect`'s tolerance (NE_EPS = 1e-9) is far tighter
      // than r3's rounding error (up to 5e-4), so a point that is genuinely
      // ON a continuum's boundary in the exact coordinate could round to
      // just outside it and be silently misclassified as a stray point —
      // the same "decide from exact, display from rounded" contract
      // `resolveProfile`/the mixed branch below already follow.
      // fmtPayoff, not `.toFixed(3)` on an r3-pre-rounded value — see
      // RED-MATH-6/001 and the identical fix in the per-step line above.
      const sp = shownPoint(g, s);   // the banner's point, so the ━━ line names the same equilibrium (S10)
      const finalEA = EA(sp.x, sp.y, g);
      const finalEB = EB(sp.x, sp.y, g);
      // The noun comes from WHERE IT LANDED, not from the fact that this is the
      // pure/shrink branch. This path can converge onto a continuum at a
      // strictly interior probability, where "Pure NE" is simply false —
      // and RED-MATH-9/001 found it can ALSO land, un-flagged, on a point
      // that is one of infinitely many on a continuum component (very often
      // nothing but the run's own arbitrary start value). Shared formatter
      // so this line can never disagree with the panel's own continuum text.
      addLog(formatConvergenceLogLine(g, sp.x, sp.y, s.convergedIsNE, finalEA, finalEB, rq));
      onConverged();
      return;
    }
  } else {
    if (s.discoveredMixedX !== null && s.discoveredMixedY !== null) {
      s.cx = s.discoveredMixedX;
      s.cy = s.discoveredMixedY;
      s.displayX = s.cx;
      s.displayY = s.cy;
      s.exactX = s.discoveredMixedX;
      s.exactY = s.discoveredMixedY;
      s.converged = true;
      const rqm = Math.max(Math.abs(regretA(s.cx, s.cy, g)), Math.abs(regretB(s.cx, s.cy, g)));
      s.convergedIsNE = Math.abs(regretA(s.cx, s.cy, g)) <= neTolerancePlayer(g, 'A')
        && Math.abs(regretB(s.cx, s.cy, g)) <= neTolerancePlayer(g, 'B');
      // Format from the EXACT solver coordinate, not from s.cx: the state is
      // already r3-collapsed, so fmtProb(s.cx) was a dead no-op — a sub-
      // resolution x printed as "0", reading as a pure strategy. And the log
      // must fork on the flag exactly as the pure branch does; it previously
      // always said "Mixed NE" regardless.
      const { x: exX, y: exY } = shownPoint(g, s);   // = the exact mixed NE; same point as the banner (S10)
      // fmtPayoff/fmtProb applied INSIDE formatConvergenceLogLine, on the SAME
      // exact point (RED-MATH-6/001): a value that merely rounds to zero must
      // say so, and evaluating at exX/exY rather than s.cx/s.cy keeps the
      // coordinate and payoff wording in this one line describing one point,
      // not two. Shared formatter — RED-MATH-9/001 — so this branch gets the
      // same continuum check as the pure branch above, instead of
      // unconditionally saying "Mixed NE".
      const finalEA = EA(exX, exY, g);
      const finalEB = EB(exX, exY, g);
      addLog(formatConvergenceLogLine(g, exX, exY, s.convergedIsNE, finalEA, finalEB, rqm));
      onConverged();
      return;
    }
  }

  // ── Phase 1 cycle detection ────────────────────────────────────────────────
  // Regret mode handles its own per-cycle contraction inline above, so skip the
  // shared-corridor cycle detection here.
  const inPhase2Now = (s.discoveredMixedX !== null) !== (s.discoveredMixedY !== null);
  if (pureNEs.length === 0 && !inPhase2Now && stepMode !== 'regret') {
    // not-a-rendering: a dedupe KEY for cycle detection, never shown.
    const posKey = s.cx.toFixed(3) + ',' + s.cy.toFixed(3);
    if (s.visitedPositions.includes(posKey)) {
      s.cycleCount++;
      s.visitedPositions = [];
      applyBisectCycleStep(s, g, defaultShrinkStep, mover);
      drawMoveTo(s, g, r3(s.exactX), r3(s.exactY), mover);   // the clamp is drawn: tip = sphere (F20)
      addLog(`↺ Cycle ${s.cycleCount} → domain ${fmtProbInterval(s.domainLo, s.domainHi)}${s.bisecting ? ' [bisecting]' : ` (step=${defaultShrinkStep})`}, now x=${fmtProbFixed(s.exactX)}, y=${fmtProbFixed(s.exactY)}`);
      onCycleDetected();
      return;
    }
    s.visitedPositions.push(posKey);
  }

  // ── Pure NE cycle detection ────────────────────────────────────────────────
  if (pureNEs.length > 0) {
    // not-a-rendering: a dedupe KEY, EXACT like the convergence test above (S11): an r3 key took a 0.0004 -> 0
    // move for a revisit of (1, 0) and shrank the domain off the NE. Positions come from a finite set, so a
    // real cycle still revisits a key exactly.
    const posKey = s.exactX + ',' + s.exactY;
    if (s.visitedPositions.includes(posKey)) {
      s.cycleCount++;
      s.visitedPositions = [];
      applyBisectCycleStep(s, g, defaultShrinkStep, mover);
      s.exactX = s.discoveredMixedX !== null ? s.discoveredMixedX : Math.max(s.domainLo, Math.min(s.domainHi, s.exactX));
      s.exactY = s.discoveredMixedY !== null ? s.discoveredMixedY : Math.max(s.domainLo, Math.min(s.domainHi, s.exactY));
      s.cx = s.discoveredMixedX !== null ? s.discoveredMixedX : r3(Math.max(s.domainLo, Math.min(s.domainHi, s.cx)));
      s.cy = s.discoveredMixedY !== null ? s.discoveredMixedY : r3(Math.max(s.domainLo, Math.min(s.domainHi, s.cy)));
      drawMoveTo(s, g, r3(s.exactX), r3(s.exactY), mover);   // the clamp is drawn: tip = sphere (F20)
      addLog(`↺ Cycle ${s.cycleCount} → domain ${fmtProbInterval(s.domainLo, s.domainHi)}${s.bisecting ? ' [bisecting]' : ` (step=${defaultShrinkStep})`}, now x=${fmtProbFixed(s.exactX)}, y=${fmtProbFixed(s.exactY)}`);
      onCycleDetected();
      return;
    }
    s.visitedPositions.push(posKey);
  }
}

// ── Precomputed run history ──────────────────────────────────────────────────
/**
 * These three are pure simulation helpers with no React in them. They live here
 * rather than in App.tsx so the step cap and its truncation report can be
 * exercised by a unit test with an injected cap — the real cap now has roughly
 * 4x headroom over the worst reachable run (measured max 4,754 steps across
 * ~8,400 configurations), so the truncation path is unreachable from the UI and
 * would otherwise be untested code that renders user-visible text.
 */
/**
 * Was 5000, which the crash fixture converges at EXACTLY step 5000 — so the
 * moment the O(N^2) snapshot cost was fixed and that run could finish, the cap
 * would have cut it one step short and shown a full progress bar with Step
 * disabled: a completed-looking UI over an unfinished run.
 */
export const DEFAULT_MAX_STEPS = 20000;

export interface ThinSnapshot {
  cx: number; cy: number;
  calcX: number | null; calcY: number | null;
  discoveredMixedX: number | null; discoveredMixedY: number | null;
  foundAxis: 'x' | 'y' | null;
  domainLo: number; domainHi: number;
  converged: boolean; stepCount: number; cycleCount: number;
}

export function toThin(s: SimState): ThinSnapshot {
  return {
    cx: s.cx, cy: s.cy, calcX: s.calcX, calcY: s.calcY,
    discoveredMixedX: s.discoveredMixedX, discoveredMixedY: s.discoveredMixedY,
    foundAxis: s.foundAxis,
    domainLo: s.domainLo, domainHi: s.domainHi,
    converged: s.converged, stepCount: s.stepCount, cycleCount: s.cycleCount,
  };
}

export function precomputeThinHistory(
  initState: SimState,
  payoffs: GamePayoffs, firstMover: 'A' | 'B', shrinkStep: number,
  allNE: NashEquilibrium[], committedNE: NashEquilibrium | null,
  stepMode: 'shrink' | 'regret' = 'shrink',
  maxSteps: number = DEFAULT_MAX_STEPS
): { snaps: ThinSnapshot[], neState: SimState | null, truncated: boolean } {
  const snaps: ThinSnapshot[] = [toThin(initState)];
  const state: SimState = {
    ...initState,
    visitedPositions: [...initState.visitedPositions],
    ghostVisitedPositions: [...initState.ghostVisitedPositions],
    pathSegmentsA: initState.pathSegmentsA.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
    pathSegmentsB: initState.pathSegmentsB.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
    phase1PtsA: null, phase1PtsB: null,
    ghostPathSegmentsA: [], ghostPathSegmentsB: []
  };
  let neState: SimState | null = null;
  // Was 5000, which the red-team's own crash fixture converges at EXACTLY step
  // 5000 — so the moment the O(N^2) snapshot cost was fixed and that run could
  // finish, the cap would have silently cut it one step short and shown
  // "4999 / 4999" with Step disabled and no pill: a completed-looking progress
  // bar over an unfinished run. Fixing the crash would have converted a dead
  // defect into a live one. At ~3us/step post-fix, 20000 costs ~60ms.
  const MAX_STEPS = maxSteps;
  while (!state.converged && snaps.length < MAX_STEPS) {
    doStep(payoffs, state, firstMover, shrinkStep, allNE, committedNE, () => {}, () => {}, () => { state.running = false; }, stepMode);
    snaps.push(toThin(state));
    if (neState === null && (state.discoveredMixedX !== null || state.discoveredMixedY !== null)) {
      neState = {
        ...state,
        visitedPositions: [...state.visitedPositions],
        ghostVisitedPositions: [...state.ghostVisitedPositions],
        pathSegmentsA: state.pathSegmentsA.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
        pathSegmentsB: state.pathSegmentsB.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
        ghostPathSegmentsA: [], ghostPathSegmentsB: [], running: false
      };
    }
  }
  // A cap is still a cap. Report when it bound, so the caller can say so rather
  // than let a full-looking progress bar imply the run finished.
  return { snaps, neState, truncated: !state.converged };
}

export function replayToStep(
  initState: SimState, targetStep: number,
  payoffs: GamePayoffs, firstMover: 'A' | 'B', shrinkStep: number,
  allNE: NashEquilibrium[], committedNE: NashEquilibrium | null,
  stepMode: 'shrink' | 'regret' = 'shrink'
): SimState {
  const state: SimState = {
    ...initState,
    visitedPositions: [...initState.visitedPositions],
    ghostVisitedPositions: [...initState.ghostVisitedPositions],
    pathSegmentsA: initState.pathSegmentsA.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
    pathSegmentsB: initState.pathSegmentsB.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
    phase1PtsA: null, phase1PtsB: null,
    ghostPathSegmentsA: [], ghostPathSegmentsB: []
  };
  for (let i = 0; i < targetStep; i++) {
    doStep(payoffs, state, firstMover, shrinkStep, allNE, committedNE, () => {}, () => {}, () => { state.running = false; }, stepMode);
  }
  return state;
}
