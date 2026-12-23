/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import net from "net";
import zlib from "zlib";
import { isDeepStrictEqual, promisify } from "util";
import { createServer as createViteServer } from "vite";
import nodemailer from "nodemailer";
import dotenv from "dotenv";

// First imports from src/ into the server. esbuild bundles these relative
// modules into dist/server.cjs; only npm packages stay external. Sharing one
// solver between client, server, and eval is the point — a second copy here
// would let them drift and quietly invalidate every consistency number.
// Extensionless, matching the rest of src/ (a Vite convention the whole client
// tree relies on). That means the dev runtime must resolve like the bundlers do:
// `npm run dev` uses tsx, NOT node --experimental-strip-types, whose native ESM
// resolver requires explicit extensions and throws ERR_MODULE_NOT_FOUND on the
// first src/ import. esbuild (production) and vite (client) both resolve these.
import { computeAllNE, hasEquilibriumContinuum } from "./src/utils/gameEngine";
import { tieProse, tieProseFull } from "./src/utils/tieProse";
import { validateReport, validateScenario, validateProseClaims, validateProseDirections } from "./src/utils/nashValidator";
import { generateReport, generateScenario, hasCredentials, scenarioIsUsable, DEFAULT_MODEL, LOCAL_SYSTEM_PROMPT, type Scenario } from "./src/utils/report";
import type { ReasoningEffort } from "./src/utils/providers";
import { stripUnsafeText, clampGraphemeSafe } from "./src/utils/textSafety";
import { cleanScenarioActorNouns } from "./src/utils/scenarioActorNouns";
import { screenScenario, type ScreenOptions } from "./src/utils/scenarioScreen";
import { DEFAULT_REPORT_FETCH_TIMEOUT_MS } from "./src/utils/fetchTimeout";

// Production reasoning effort for the explainer. UNSET (provider default)
// since the materialized best-reply table landed: the 2026-08-27 follow-up
// A/B measured zero-effort+table at 7/8 on the baseline families in 7.0s —
// identical fidelity to 'low' without the table (7/8, 10.3s) — and
// low+table added latency (10.7s) with no measurable gain, because the
// table replaces exactly the derivations the thinking was doing. The env
// override remains the escape hatch if fidelity ever regresses. Set here
// at the ROUTE, not inside generateReport, so the eval harness keeps
// measuring the model's unmodified default unless a sweep opts in.
const REPORT_REASONING: ReasoningEffort | undefined =
  (process.env.REPORT_REASONING as ReasoningEffort) || undefined;
// REPORT_LOCAL_PROMPT=1 serves the fine-tuned local explainer: it was trained
// with the compact LOCAL_SYSTEM_PROMPT (the rulebook is in its weights) and
// only on the full-report task, so the scenario-only fast path is served by
// an invention-mode report instead of the separate scenario prompt.
const LOCAL_PROMPT = process.env.REPORT_LOCAL_PROMPT === '1' ? LOCAL_SYSTEM_PROMPT : undefined;

// The BACKEND's own build-time version — read once from package.json, which
// the Dockerfile copies into every runtime image (`COPY package*.json ./`)
// at the exact commit Cloud Build built. Deliberately independent of
// /api/version's `app-version.json` (GCS): that file is written only by the
// separate "Build & Publish macOS DMG" workflow, which itself runs only
// AFTER "Live smoke" succeeds for this same commit — so it can never reflect
// THIS deploy at the moment live-smoke checks it. This field updates the
// instant Cloud Run cuts traffic to the new revision, with no such
// dependency, which is what src/e2e/live-smoke.mjs's deploy-verify gate
// needs to tell a backend/data-only release from a stale one (see
// handbacks/2026-09-04-1620-HANDBACK.md, "Live deploy-gate defect").
// process.cwd(), not __dirname: the Docker image's CMD runs `node
// dist/server.cjs` from WORKDIR /app without cd'ing into dist/, and the
// Dockerfile copies package.json to /app (not /app/dist) — matching the
// existing db.json path convention at DB_FILE, below. __dirname would
// resolve to dist/ once esbuild bundles this file, where no package.json
// exists (a desktop/Electron package hits the same gap and simply gets
// null here, which is fine: this field only matters for the hosted
// deploy-verify check).
const BACKEND_VERSION: string | null = (() => {
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8");
    const v = JSON.parse(raw)?.version;
    return typeof v === "string" && v.length > 0 ? v : null;
  } catch {
    return null;
  }
})();

/**
 * WHERE AN INVENTED SCENARIO COMES FROM — one function, three callers.
 *
 * This was three copies of the same ternary. The copies are what
 * `scenariopaths.contract.test.ts` exists to police, because they had already
 * drifted once: a branch took `server.ts` wholesale from a pre-fix tree and
 * silently reverted the claim-free screen on one path only. A single source
 * makes that particular drift unrepresentable rather than merely detectable.
 *
 * ORDER IS DELIBERATE. The bank is consulted first and ONLY on the desktop,
 * because it exists to replace a bundled model, not to override the cloud. A
 * miss falls through to the model path instead of failing: a thin (domain,
 * band) cell should cost variety, never a report.
 *
 * WHAT THIS DOES NOT DO is decide whether the scenario may be SHOWN. Every
 * caller screens the result — bank rows included — through the same live gates
 * it applies to model output. The bank is frozen at build time while the gates
 * keep moving, so "already verified" must never read as "need not be checked".
 */
/**
 * Can this process produce a scenario at all?
 *
 * A key is no longer the only way. The desktop ships a bank precisely so the
 * offline app has a story WITHOUT credentials, so gating invention on
 * `hasCredentials` alone would have made the bank unreachable in the exact
 * situation it was built for — present, loaded, correct, and never consulted.
 */
function canInvent(): boolean {
  return hasCredentials(DEFAULT_MODEL) || (process.env.IS_ELECTRON === 'true' && bankAvailable());
}

/**
 * FEATURE-REGEN's flag. Read at request time, like `canInvent`'s own
 * credential check — never assigned to a module-level constant, so a test
 * that flips the env var between requests (or the desktop's own 96-98
 * startup block) is observed immediately rather than only at process boot.
 * Default OFF: the route 404s and the client hides the action until this is
 * explicitly `'1'` (a literal in cloudbuild.yaml, never request-toggled —
 * see `src/electronenv.contract.test.ts`'s `flagNames` negative check).
 */
function scenarioRegenEnabled(): boolean {
  return process.env.NASH_SCENARIO_REGEN === '1';
}

/**
 * THE ONE SCREENED, REROLLED SCENARIO DRAW. Every path that invents a scenario
 * goes through here, so none of them can drift from the others again.
 *
 * WHY THIS IS A FUNCTION AND NOT THREE COPIES. server.ts invents a scenario at
 * three places — the rung-3 report path, the tie report path, and the
 * `scenarioOnly` path behind "New AI scenario". They have now drifted THREE
 * separate times, in three different properties, and every time the split was
 * on the MATRIX rather than on anything the user does:
 *
 *   SCREENING drifted first and was unified in #56. That fix's comment is still
 *   in this file, still correct, and reads as a guarantee about this whole
 *   surface — which is exactly why the next two drifts were so easy to miss.
 *   THE RETRY drifted next and was NOT unified, with the polarity reversed, so
 *   the 12.7% tie minority became the weak side. RED-PIPELINE measured the SAME
 *   BUTTON against the shipped bank, n=3000 per cell: 1.30% of tie-game presses
 *   returned no story against 0.00% of non-tie presses, z=6.3. Where the reroll
 *   existed it was a complete rescue — 23 losses to zero.
 *   THE OPT-OUT FLAG drifted third. `NASH_SCENARIO_CHECKS=0` was read only in
 *   `scenarioOnly` and in the now-unreachable LLM path, so it was INERT on both
 *   branches production serves. Its own comment promises that "each gate's
 *   effect is measurable in isolation"; an operator flipping it to measure the
 *   scenario gate on the report path saw no difference and would conclude the
 *   gate does nothing. A measurement instrument that silently does not measure
 *   is worse than a dead flag.
 *
 * WHAT THE MISSING REROLL COST, measured end to end against a real provider at
 * PRODUCTION settings (no `reasoning` argument — thirteen harnesses in this
 * repo hard-code 'low', and every number they produced is at the wrong
 * setting): 4 of 60 reports came back with NO STORY, 6.7%, Wilson 95% CI
 * [2.6%, 15.9%]. One of the four took 83.5 seconds to return a report with no
 * story. The lost draws are persona/META leaks — a bare letter standing in for
 * a character, or the prompt's own "Player A" in the prose — a model-side
 * property with a known per-draw rate, so independent draws are precisely the
 * right instrument. Rewriting model output is not permitted here; a reroll is,
 * and it costs one extra call only on the calls that produced nothing.
 *
 * BOUND ON THE GATE-DROP REROLLS (2026-09-02, BLUE-APP-4's measurement,
 * routed by the director): the single reroll above rescues a LOST draw
 * (timeout/error/unparseable) but only ever gives a GATE-DROPPED draw (one
 * that came back and failed `storyOk`, most often the META/persona-leak
 * screen) ONE second chance. Two draws that are BOTH independently
 * META-dropped is not a floor case: measured against the real teacher
 * corpus through the shipped screens, single-draw drop rate 7.33%, so the
 * two-in-a-row residual is ~0.54% — 2.7x the 0.2% ship bar production
 * confirmed hitting live (two "Player A" drops 5s apart, report shipped
 * with NO scenario at all). `NASH_SCENARIO_REROLLS` (default 2, clamped to
 * [0, 3]) is how many EXTRA draws a GATE-DROPPED result may consume; at the
 * default, a pure gate-drop cascade needs three independent drops in a row
 * (~0.0395% residual) before the report goes without a story.
 *
 * The LOST-draw retry is UNCHANGED and NOT governed by this setting — it
 * still fires at most once, same as before this setting existed. A
 * timed-out or erroring provider must not be hammered a bounded-by-setting
 * number of times; that would multiply the WORST-CASE latency (a genuinely
 * slow/broken provider) by the reroll count instead of by a fixed 2x. Only
 * a draw that the provider actually ANSWERED — fast, in practice — spends
 * from the bounded gate-drop budget.
 *
 * All attempts share a 20s request budget, leaving 2s of the browser's 22s
 * timeout for the screened bank rescue and response. Per-draw caps alone
 * previously let retries take 40–80s: the browser had already abandoned the
 * request before its otherwise valid fallback could arrive.
 */
const SCENARIO_REROLL_LIMIT = (() => {
  const raw = Number(process.env.NASH_SCENARIO_REROLLS);
  const DEFAULT = 2;
  const MAX = 3;
  if (!Number.isInteger(raw) || raw < 0) return DEFAULT;
  return Math.min(raw, MAX);
})();

/**
 * BLUE-CANCEL-12: test-only override, same guard shape as SCENARIO_DEADLINE_MS
 * below (NaN/0/negative and Node's 32-bit signed timer overflow all silently
 * become an immediate 0/1ms setTimeout fire, which would fall back on every
 * draw). Lets an integration test run this whole ladder against a budget of a
 * few seconds instead of 20 real ones — CI-fast, and far less exposed to
 * scheduling jitter than a 20s wait shared with other concurrent CI jobs —
 * without touching the production default. Nothing in production sets it.
 */
const SCENARIO_REQUEST_BUDGET_MS = (() => {
  const raw = Number(process.env.NASH_SCENARIO_REQUEST_BUDGET_MS);
  const DEFAULT = DEFAULT_REPORT_FETCH_TIMEOUT_MS - 2_000;
  return Number.isInteger(raw) && raw >= 1 && raw <= 2147483647 ? raw : DEFAULT;
})();

/**
 * RED-CLOUD-6/002: the reroll ladder above is correctly implemented (every
 * drop across 185 real production-settings draws was a genuine, documented
 * gate rejection, not a bug) but the CURRENT model's real gate-drop rate
 * (~15.2% empirically, roughly double the 7.33% this ladder's own sizing
 * comment cites) means full exhaustion — a report shipped with literally NO
 * scenario at all — happened 3/185 times (1.6%), well above the ~0.04-0.2%
 * bars the reroll bump was built and documented against.
 *
 * LAST RESORT, not a fourth reroll: when every model attempt is exhausted
 * (gate-dropped three times running, or the provider itself was unreachable
 * across the one lost-draw retry), fall back to a single pre-screened bank
 * row before giving up. `NASH_SCENARIO_REROLLS` governs the MODEL budget
 * unchanged — this is a separate, cheap, ALWAYS-AVAILABLE final attempt
 * layered after it, not an extra model call.
 *
 * WHY THE BANK IS SAFE TO USE HERE, ON THE HOSTED PATH TOO — it is not
 * gated on `IS_ELECTRON` the way `inventScenario`'s PRIMARY bank draw is: the
 * artifact is a plain static import (`bankSource.ts`'s own comment: "~745 KB
 * inlined into the server bundle"), so it is already present and loaded in
 * the exact same Cloud Run bundle that serves production. The bank row is
 * re-screened through the SAME `storyOk` gate as model output before it is
 * ever returned — `bankSource.ts`'s own module comment is explicit that
 * "already verified" at build time must never read as "need not be checked"
 * again at request time, since the gates keep moving after the artifact is
 * frozen.
 *
 * WHY THIS DOES NOT REOPEN "a bank predetermined by payoff scale" (Daniel,
 * 2026-09-02 — he does not want the story fully determined by the numbers on
 * screen): it does not change how the bank is INDEXED or PICKED at all. This
 * calls the exact same `bankScenario`/`pickFromBank` every other bank draw in
 * this app already uses (the desktop's own primary invention path, and the
 * "New AI scenario" button when offline) — including `softenBand`'s existing
 * 30%-neighbor-band blend, which is ITSELF the already-shipped answer to that
 * exact concern (scenarioBank.ts's own comment cites it). This is a new
 * CALLER of an unchanged, already-soft picker, only reached on the residual
 * few-percent tail where the model produced nothing usable at all — not a new
 * selection rule.
 *
 * `scenarioSource: 'bank-fallback'` on the returned object (undefined on
 * every ordinary model-drawn scenario) is what makes this measurable, per the
 * finding's own ask — callers thread it into the response so the rate can be
 * tracked in production rather than only inferred.
 */
/**
 * What a "Regenerate scenario" draw must not repeat (FEATURE-REGEN). `name`/
 * `description` identify the CURRENT story so a fresh draw that lands on the
 * exact same one counts as a gate drop, not a success — a same-story draw
 * would read to the user as "nothing happened" despite spending a whole
 * reroll. `domain` (desktop only, from `bankDomainFor`) additionally biases
 * the bank picker away from the setting the current story came from, so a
 * regenerate is more likely to read as genuinely new rather than only
 * guaranteed non-identical. This is a REJECT-AND-REROLL input, never a
 * rewrite: `isSameStory` only ever causes another draw, exactly like every
 * other `storyOk` rejection this ladder already handles.
 */
type RegenAvoid = { name?: string; description?: string; domain?: string };

/**
 * A model-created scenario goes straight to a client preview on the
 * scenario-regenerate path.  The save dialogs and `keepFill` both promise the
 * same budgets (name 40, labels 40, description 800), but `validateScenario`
 * quite intentionally checks meaning rather than UI field length.  Keep the
 * two concerns separate: reject an over-budget model draw and let the shared
 * reroll/bank ladder find another story; never truncate model prose into a
 * different story before showing it to the user.
 *
 * Applied to EVERY exit of `inventScreenedScenario` — the primary model draw
 * and the bank fallback, ordinary and actor-mode alike — so an overlong
 * scenario can never reach a response regardless of which branch produced it.
 */
function scenarioOutputWithinDisplayLimits(sc: SuggestedScenario): boolean {
  const within = (value: unknown, max: number) => value === undefined || (typeof value === 'string' && value.length <= max);
  return within(sc.name, 40)
    && within(sc.row1, 40)
    && within(sc.row2, 40)
    && within(sc.col1, 40)
    && within(sc.col2, 40)
    && within(sc.description, 800);
}

/**
 * THE RESPONSE CARRIES THE NOUNS THE STORY WAS WRITTEN WITH, on every route.
 *
 * There used to be a `withoutActorNouns()` helper here, stripping `actorA`
 * and `actorB` from every scenario except a regenerate's (dd15cf9 "Harden
 * scenario response boundaries", 2026-09-04, on the grounds that actor
 * declarations were "a regeneration-preview affordance, not part of the
 * long-standing report response shape"). That was tidying, not a product rule,
 * and it is what made STRUCT-CLOUD-19/001 real: a bank row's actor noun is
 * frequently the ONLY term its description shares with either player, so
 * stripping it left 84 of 2,442 shipped rows (3.44%) rendering one or both
 * players' half of the story with no highlight anywhere -- RED-DESKTOP-9/001's
 * exact shape, on the one path that finding's fix never covered. With the nouns
 * kept the same measurement is 0/2,442.
 *
 * A field is dropped from a response when serving it would be WRONG, not when
 * it is merely unused: `SuggestedScenario` has always declared the two fields
 * optional, every other field is unchanged, and a client that ignores them
 * behaves exactly as before. What has to hold instead is the invariant in
 * `src/utils/scenarioRenderability.ts` -- every surface that renders this
 * description paints it with the same terms -- which the screen below enforces.
 */

/**
 * BLUE-CANCEL-12: an AbortSignal that fires when the CLIENT is gone before a
 * response was ever sent — Express/Node fire `res`'s `close` event on both a
 * normal completion AND a premature disconnect, so `writableEnded` is the
 * discriminator (transport probe `disconnect-then-retry`: the client aborted
 * at 500ms while the ladder's own budget was still ~19.5s away from caring).
 */
function clientGoneSignal(res: express.Response): AbortSignal {
  const controller = new AbortController();
  onClientGone(res, () => controller.abort());
  return controller.signal;
}

// 'close' fires once, so a listener attached after it never runs: a client that hung up during an
// await or while express.json inflated a gzip body got a full provider ladder or GCS read (sweep 23).
// res.destroyed is the attach-time test. Measured: req.destroyed is true on EVERY request once its
// body is read (live ones too) and req.aborted stays false for a client that is gone.
function onClientGone(res: express.Response, fn: () => void): void {
  if (res.destroyed && !res.writableEnded) return fn();
  res.on("close", () => { if (!res.writableEnded) fn(); });
}

async function inventScreenedScenario(
  payoffs: GamePayoffs,
  onDrop?: (reason: string) => void,
  avoid?: RegenAvoid,
  actorNouns = false,
  /**
   * BLUE-CANCEL-12: fires when the CLIENT is already gone (see
   * `clientGoneSignal` below) — checked before every retry decision so no new
   * provider request starts for a request nobody is waiting on any more.
   */
  clientSignal?: AbortSignal,
): Promise<{ scenario: SuggestedScenario | null; failure?: string; scenarioSource?: 'bank-fallback' }> {
  const requestDeadline = performance.now() + SCENARIO_REQUEST_BUDGET_MS;
  // No draw starts with less than this left on the request clock. A model draw
  // needs seconds (connect + first token alone is hundreds of ms), so a draw
  // started with a few milliseconds left cannot succeed — it only costs one
  // more physical provider request. That is exactly what CI kept catching
  // (#139 run: first call stalls, budget expires at ~20 s, a SECOND call still
  // starts at 20.54 s): the per-draw timer and the request clock disagree by a
  // few ms, `remainingMs` reads as barely positive, and the retry goes out.
  // Two seconds is far above that jitter and far below any budget a draw can
  // actually use; the integration tests' 6 s budgets leave 4 s after their
  // fractional rejection delay, so the documented retry still happens there.
  const MIN_DRAW_MS = 2_000;
  // Honoured on EVERY path now. That is the point of the flag.
  const gateOn = process.env.NASH_SCENARIO_CHECKS !== '0';
  // `actorNouns` (the parameter) still decides which SCHEMA the draw asks for —
  // only the regenerate path sends `SCENARIO_SCHEMA_WITH_ACTORS`. It no longer
  // decides anything about screening: the screens are the same on both routes,
  // and the noun safety pass runs unconditionally (see `SCENARIO_SCREENS`).
  const screenOptions: ScreenOptions = {
    avoid,
    directionChecks: process.env.NASH_DIRECTION_CHECKS === '1',
  };
  /**
   * EVERY REJECTION REPORTS A REASON, and there is exactly one place that
   * decides. Two of the screens used to drop a draw silently (`validateScenario`
   * and the direction checks), so the production log `[report] rung-3 scenario
   * dropped: …` reported three of five reasons and the reroll budget could not
   * be tuned against the two it never saw. The screens themselves now live in
   * `SCENARIO_SCREENS` (`src/utils/scenarioScreen.ts`), where each one is
   * enumerable, unit-testable and required to carry its fixtures and its reach
   * number — none of which a closure in this file could be.
   */
  const screen = (sc: SuggestedScenario): boolean => {
    const verdict = screenScenario(sc, payoffs, screenOptions);
    if (!verdict.ok) onDrop?.(verdict.reason ?? verdict.screen ?? 'validation-failed');
    return verdict.ok;
  };

  // BLUE-CANCEL-12: one AbortController per ladder invocation, combined with
  // the caller's own "client is gone" signal. `ownController.abort()` in the
  // `finally` below kills whatever this loop is still walking away from (a
  // draw that lost its race against the per-attempt deadline, still pending
  // for real) so its SDK promise is CANCELLED rather than left to settle and
  // retry on its own after this function has already answered — the exact
  // shape of the 503-after-user-fallback / late-answer transport-probe
  // findings (an abandoned draw's own retry firing ~1.4s after the response
  // had gone out). `clientSignal` (checked separately below, not just via the
  // combined `signal`) additionally stops the RETRY decisions themselves —
  // ownController is not aborted until this function is done, so checking it
  // mid-loop would never fire early; `clientSignal` is the one that can.
  const ownController = new AbortController();
  const signal = clientSignal ? AbortSignal.any([clientSignal, ownController.signal]) : ownController.signal;
  try {
    let usedTimeoutRetry = false;
    let gateRerollsUsed = 0;
    let exhaustionFailure = "validation-failed";
    for (;;) {
      if (clientSignal?.aborted) { exhaustionFailure = 'aborted'; break; }
      const remainingMs = requestDeadline - performance.now();
      if (remainingMs < MIN_DRAW_MS) { exhaustionFailure = 'timeout'; break; }
      const draw = await drawWithDeadline(payoffs, avoid, actorNouns, remainingMs, signal);
      if (clientSignal?.aborted) { exhaustionFailure = 'aborted'; break; }
      if (requestDeadline - performance.now() < MIN_DRAW_MS) { exhaustionFailure = 'timeout'; break; }
      if (!draw.scenario) {
        // LOST: the draw never produced a scenario at all (timeout, provider
        // error, unparseable output). Exactly one retry, same as before this
        // setting existed — never governed by NASH_SCENARIO_REROLLS.
        if (usedTimeoutRetry) { exhaustionFailure = draw.failure ?? "unparseable"; break; }
        usedTimeoutRetry = true;
        continue;
      }
      // A length overflow is a real model-output failure, not a reason to
      // rewrite the story after generation.  If this guard is removed, the
      // client preview can show unbounded text and `keepFill` later cuts the
      // description mid-sentence (RED-CLOUD-8/001).
      if (!scenarioOutputWithinDisplayLimits(draw.scenario)) {
        onDrop?.('scenario-output-exceeds-display-limit');
        if (gateRerollsUsed >= SCENARIO_REROLL_LIMIT) {
          exhaustionFailure = "validation-failed";
          break;
        }
        gateRerollsUsed++;
        continue;
      }
      if (!gateOn || screen(draw.scenario)) {
        return { scenario: draw.scenario };
      }
      // GATE-DROPPED: a real draw came back and the screen rejected it. This
      // is the only case the bounded reroll setting governs.
      if (gateRerollsUsed >= SCENARIO_REROLL_LIMIT) {
        exhaustionFailure = "validation-failed";
        break;
      }
      gateRerollsUsed++;
    }

    // The model side is exhausted (either failure shape above). One more,
    // free, always-available attempt before this request goes without a story:
    // see this function's own comment for why the bank is reachable and safe
    // to use here, even on the hosted path.
    const fallbackDomain = pickScenarioDomainExcluding(avoid?.domain);
    // RED-CLOUD-7/001: this fallback call is reachable on the HOSTED path
    // (no IS_ELECTRON gate — see this function's own doc comment above), where
    // Cloud Run's single warm process (`--max-instances=1`, no `--min-instances`)
    // can serve many unrelated users' requests over the life of one process.
    // `bankSource.ts`'s `seen` Set is a module-global correctly scoped to ONE
    // DESKTOP LAUNCH for the pre-existing primary bank draw — left unscoped
    // here too, it would accumulate every unrelated user's fallback draw and
    // eventually drift LATER requests onto a story 2+ stakes bands away from
    // their own game (measured: far-band 24-41% after ~400 accumulated draws
    // on one warm process, vs 0/500 properly scoped). A fresh, empty `Set`
    // every hosted request closes that — this request's own ladder can still
    // avoid ITS OWN repeats, since the set starts empty either way. On
    // desktop, pass nothing so `bankScenario`/`bankScenarioAvoiding` keep
    // using the per-launch singleton, exactly as before this fix.
    const hostedFallbackSeen = process.env.IS_ELECTRON === "true" ? undefined : new Set<string>();
    /**
     * THE FALLBACK GETS MORE THAN ONE ROW. It used to draw exactly one and give
     * up if the gates rejected it, which was survivable only because no gate
     * could reject a bank row: the artifact is re-screened against every gate
     * in `src/scenariobank.test.ts`. STRUCT-CLOUD-19/001 adds a screen the
     * artifact is NOT re-screened against and cannot be — the `/api/report`
     * path strips the actor nouns a row's colourability may depend on, so 84 of
     * 2,442 rows (3.44%) are unattributable on THAT path while being perfectly
     * good on the regenerate one. A single attempt would have turned that 3.44%
     * into 3.44% of fallbacks returning no story at all. Each call draws a
     * DIFFERENT row (the `seen` set above), so the attempts are independent;
     * the cap keeps a pathological artifact from spinning the request.
     */
    const FALLBACK_ATTEMPTS = 4;
    for (let attempt = 0; attempt < FALLBACK_ATTEMPTS; attempt++) {
      const fallback = avoid
        ? bankScenarioAvoiding(payoffs, fallbackDomain, avoid.name, hostedFallbackSeen)
        : bankScenario(payoffs, fallbackDomain, hostedFallbackSeen);
      if (!fallback) break;
      if (scenarioOutputWithinDisplayLimits(fallback) && (!gateOn || screen(fallback))) {
        return { scenario: fallback, scenarioSource: 'bank-fallback' };
      }
    }
    return { scenario: null, failure: exhaustionFailure };
  } finally {
    // Whatever the loop above is still walking away from (a draw that lost
    // its race against the per-attempt deadline) is cancelled HERE, the
    // instant this function has its answer — not abandoned to retry on its
    // own after the caller has already sent a response.
    ownController.abort();
  }
}

/**
 * A DEADLINE ON THE STORY, because the story is the optional part.
 *
 * A provider that ACCEPTS the connection and then never answers used to hold
 * the user's request open indefinitely. RED-PIPELINE measured it against a mock
 * that accepts and never responds: 798 seconds — 13m18s — still open, exactly
 * one provider attempt, no timeout at any layer. Every link in that chain is a
 * default nobody chose. `new OpenAI({ baseURL, apiKey })` sets no `timeout` and
 * no `maxRetries`, so the SDK's own 600s x 3 applies; `providers.ts` then walks
 * up to four request shapes and each gets that full budget; and Cloud Run's
 * request timeout on this service is 3600s, not the 300s default. The outer
 * bound in production was an HOUR of a spinning "Explain this game", ending in
 * the client saying the deterministic report above still stands.
 *
 * WHY THE DEADLINE BELONGS HERE and not on the OpenAI client: a `timeout` there
 * caps one ATTEMPT, and the shape ladder multiplies it. This call site is the
 * one that knows the work is OPTIONAL — `suggestedScenario` may be absent on
 * every branch by construction, and the templated report needs no model at all.
 * The same handler already degrades perfectly on eleven provider failures that
 * ARRIVE (500, 400, 429, HTML, empty choices, null content, truncation,
 * refusal, no scenario, prose-not-JSON, null scenario — all under 1.5s). The
 * one badly handled case was the one where the right answer was most obviously
 * already in hand.
 *
 * The draw is abandoned, not cancelled: the provider promise is left to settle
 * on its own (its result is simply discarded) because there is no cancellation
 * token through `generateScenario`, and a rejected orphan would be an unhandled
 * rejection. `.catch` keeps it quiet.
 */
const SCENARIO_DEADLINE_MS = (() => {
  const raw = Number(process.env.NASH_SCENARIO_TIMEOUT_MS);
  // Number(undefined) and Number('') are NaN/0; setTimeout treats both as an
  // immediate fire, which would silently drop the scenario on every draw.
  // setTimeout also normalizes a delay under 1ms, or one that overflows
  // Node's 32-bit signed timer field (> 2147483647), to an immediate 1ms
  // fire — so 0.5 and 2147483648 pass a bare `> 0` check and still drop
  // every scenario the same way NaN/0 did.
  return Number.isInteger(raw) && raw >= 1 && raw <= 2147483647 ? raw : 20_000;
})();

async function drawWithDeadline(payoffs: GamePayoffs, avoid?: RegenAvoid, actorNouns = false, remainingMs = SCENARIO_REQUEST_BUDGET_MS, signal?: AbortSignal): Promise<{ scenario: SuggestedScenario | null; failure?: string }> {
  // CodeRabbit (PR #139, server.ts~486): a controller PER DRAW, combined with
  // the ladder's shared signal, aborted in `finally` BEFORE this function's
  // own promise resolves back to inventScreenedScenario's loop -- so this
  // attempt cannot still be in flight when the loop decides whether to start
  // a retry. Left to inventScreenedScenario's own `ownController.abort()`
  // alone, a draw that lost its race against ITS OWN per-attempt deadline
  // stayed active until the WHOLE ladder finished, so a retry could start a
  // second physical request while the first was still running.
  const attemptController = new AbortController();
  const attemptSignal = signal ? AbortSignal.any([signal, attemptController.signal]) : attemptController.signal;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<{ scenario: null; failure: string }>((resolve) => {
    timer = setTimeout(() => resolve({ scenario: null, failure: "timeout" }), Math.ceil(Math.min(SCENARIO_DEADLINE_MS, remainingMs)));
    // Never hold the process open for a draw nobody is waiting for.
    timer.unref?.();
  });
  try {
    return await Promise.race([
      inventScenario(payoffs, avoid, actorNouns, attemptSignal).catch((err) => {
        console.warn(`[report] scenario draw failed: ${err?.message ?? err}`);
        return { scenario: null, failure: "error" as const };
      }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    // Whichever side of the race won, this attempt is over: abort it so a
    // still-in-flight physical request cannot overlap with the ladder's next
    // decision. A no-op if the draw already settled on its own.
    attemptController.abort();
  }
}

async function inventScenario(payoffs: GamePayoffs, avoid?: RegenAvoid, actorNouns = false, signal?: AbortSignal): Promise<{ scenario: SuggestedScenario | null; failure?: string }> {
  // On the desktop bank path only, bias the domain away from where the
  // CURRENT story came from (regen's `avoid.domain`, from `bankDomainFor`) so
  // a regenerate is not just non-identical but reads as a new setting too.
  // The cloud path is unaffected — the prompt is never told about `avoid` at
  // all (see `inventScreenedScenario`'s doc comment: reject-and-reroll only).
  const domain = pickScenarioDomainExcluding(avoid?.domain);
  if (process.env.IS_ELECTRON === 'true' && bankAvailable()) {
    const sc = avoid ? bankScenarioAvoiding(payoffs, domain, avoid.name) : bankScenario(payoffs, domain);
    if (sc) return { scenario: sc };
  }
  // Actor-mode requests always go through generateScenario, even when
  // REPORT_LOCAL_PROMPT is set: the local explainer was trained only on the
  // full-report task with the compact LOCAL_SYSTEM_PROMPT (no actor-noun
  // rule, no SCENARIO_SCHEMA_WITH_ACTORS), so an actor-mode draw through
  // generateReport can never carry actorA/actorB — it would just burn every
  // reroll attempt against a schema that structurally cannot satisfy the
  // actor-noun validator, then fall through to bank-fallback or failure.
  if (!LOCAL_PROMPT || actorNouns) {
    return generateScenario(payoffs, { model: DEFAULT_MODEL, reasoning: REPORT_REASONING, domain, stakes: true, actorNouns, signal });
  }
  const r = await generateReport(payoffs, { model: DEFAULT_MODEL, systemPrompt: LOCAL_PROMPT, signal });
  return { scenario: r.report?.suggestedScenario ?? null, failure: r.failure };
}

import type { ReportEnvelope, SuggestedScenario } from "./src/types";
import { cleanUserColorTermPair, cleanUserColorTerms } from "./src/utils/colorTerms";
import { pickScenarioDomainExcluding } from "./src/utils/scenarioDomains";
import { bankAvailable, bankScenario, bankDomainFor, bankScenarioAvoiding } from "./src/utils/bankSource";
import { createAccountGameStore, ACCOUNT_FULL, ACCOUNT_GONE, ACCOUNT_GAMES_PREFIX, type AccountBucket } from "./src/server/accountGameStore";

// Load environment variables from .env file
dotenv.config();

// ── Async error boundary (RED-DESKTOP-6/001) ────────────────────────────────
//
// There was NO async error boundary anywhere in this file: every `async (req,
// res) => {...}` route handler is registered with no `express-async-errors`
// and no wrapper, so a synchronous throw inside one (e.g. `db.users.find` on
// a `db.users` that turns out not to be an array — exactly what an
// unvalidated old/malformed db.json shape produces, see `loadDBFromFile`
// below) does not propagate to Express's error handling at all. It silently
// rejects the handler's own returned Promise, which nothing awaits or
// catches. Node 22's default `unhandledRejection` mode ("throw") then turns
// that into an uncaught exception with no handler — CRASHING THE WHOLE
// PROCESS in the standalone `dist/server.cjs` case (confirmed: the PID
// vanishes, every in-flight and future request gets a connection reset). In
// the packaged app (server.ts required IN-PROCESS by electron-main.cjs) the
// process itself survives, but `inMemoryDb` is never reloaded, so the SAME
// failure recurs identically on every future request touching the DB — the
// UI just says "Network error" forever, with nothing naming the cause.
//
// `asyncHandler` closes the gap at its source: any async route handler
// wrapped with it has its rejection routed to `next(err)`, which Express's
// OWN routing then hands to the global error-handling middleware below —
// same one clean, logged 500 response either way, not a hung connection.
function asyncHandler(
  fn: (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<void | express.Response>
): (req: express.Request, res: express.Response, next: express.NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

// Set to true only once `app.listen`'s own callback fires (see
// `startListening` near the bottom of `startServer`). Everything that can go
// wrong BEFORE that point — a bad db.json shape, a filesystem permission
// error, a port bind failure — is a STARTUP failure: the existing behavior
// (an uncaught exception/rejection crashes the process loudly) is exactly
// right there, so this flag is what lets the handlers below tell "starting
// up" apart from "already serving requests" and choose accordingly.
let serverListening = false;

// Set to true the moment a desktop startup refusal has been HANDED OFF to
// the packaged app's dialog hook (`reportDesktopLockFailure`, when
// `globalThis.onDesktopLockFailure` is registered) — separate from
// `serverListening`, which never becomes true on this path at all (the
// refusal means `startServer` returns before ever calling `initDB`/`listen`).
// CodeRabbit, 2026-09-03: without this, the window between that hand-off and
// the user actually seeing/dismissing the async native dialog was still
// treated as "starting up" by `handleFatalAsync` below — so ANY unrelated
// unhandled rejection or uncaught exception during that window (a stray
// analytics call, an IPC handler throw, nothing to do with the refusal
// itself) hit the `!serverListening` branch and called `process.exit(1)`,
// which — because `server.ts` runs IN-PROCESS inside electron-main.cjs —
// kills the ENTIRE Electron main process, dialog included, before or while
// the user is looking at it. Exactly the "silent vanish" class #88/#93's
// dialog hook exists to prevent, reintroduced through a different door.
let startupOutcomeReported = false;

// Last-resort safety net, for anything that reaches neither `asyncHandler`
// nor Express's synchronous error handling — a rejected promise in
// fire-and-forget code (e.g. an un-awaited background save), a throw inside
// a timer/event callback, or simply the next unvalidated assumption someone
// adds next to one of the many `db.users`/`db.games` call sites this class of
// bug came from. Per RED-DESKTOP-6/001's own ask: log loudly WITH the cause,
// keep serving once the server is up (never exit on a request-path error);
// still exit loudly on a startup-time failure, matching today's behavior for
// that case exactly (Node's own default), just with an intentional, findable
// log line instead of a bare default stack dump. A desktop startup refusal
// that has already been handed to the dialog hook (`startupOutcomeReported`)
// is treated the same as "already serving" here — not because the server IS
// serving, but because the outcome is already settled and reported, and a
// bare `process.exit(1)` at this point would only cut off the dialog the
// user is meant to see instead of adding any new information.
function handleFatalAsync(kind: "unhandledRejection" | "uncaughtException", err: unknown): void {
  const cause = err instanceof Error ? (err.stack || err.message) : String(err);
  if (!serverListening && !startupOutcomeReported) {
    console.error(`FATAL (${kind}) during startup — exiting: ${cause}`);
    process.exit(1);
  }
  console.error(
    `Unhandled ${kind} after the server was already listening — logging and continuing to serve `
    + `(this indicates a bug: some code path threw/rejected outside every async-error boundary). `
    + `Cause: ${cause}`
  );
}
process.on("unhandledRejection", (err) => handleFatalAsync("unhandledRejection", err));
process.on("uncaughtException", (err) => handleFatalAsync("uncaughtException", err));

interface GamePayoffs {
  a11: number; a12: number; a21: number; a22: number;
  b11: number; b12: number; b21: number; b22: number;
}

interface SavedGame {
  id: string;
  userId: string;
  name: string;
  description: string;
  payoffs: GamePayoffs;
  createdAt: string;
  /**
   * What this game's four options are actually called.
   *
   * Presets have carried these since the beginning (`row1Label` and friends in
   * PRESETS); saved games could not, so a custom game had no way to say that
   * Row 1 means "Undercut" and Col 2 means "Hold price". The explainer decides
   * whether to reuse a scenario or invent a fresh one by asking whether four
   * labels are present, so a game that cannot store labels was condemned to a
   * new invented story on every single explanation.
   */
  row1Label?: string;
  row2Label?: string;
  col1Label?: string;
  col2Label?: string;
  /**
   * Phrases the USER chose to have colored as player A / player B in their own
   * description. Stored as phrases rather than character ranges because the
   * description is plain text that can be edited afterwards — offsets would
   * slide onto the wrong words, a phrase does not.
   *
   * These decorate the user's description and nothing else. They are NEVER put
   * into a model prompt and never applied to model-written prose: the labels
   * above are the fields the explainer reads, and these are deliberately not
   * among them. src/unit.test.ts asserts that separation.
   */
  colorTermsA?: string[];
  colorTermsB?: string[];
  /**
   * RED-APP-9/002: `POST /api/games` had no idempotency mechanism at all — a
   * dropped response after the server already wrote the row (a flaky mobile
   * connection, a proxy hiccup) left the client's own `fetch()` throwing
   * while the row existed server-side; the Save dialog's natural recovery
   * (stay open, let the user retry) then created a second, byte-identical
   * row on the retry, with the UI actively under-reporting it (only the
   * retry's own response gets appended to `userCustomGames`) until the next
   * full reload. The client now mints ONE `clientRequestId` per Save-dialog
   * submission and resends the SAME one on every retry; this is stored so a
   * later POST from the same user with the same id can be recognized as
   * "this already happened" rather than "a new save."
   */
  clientRequestId?: string;
}

interface User {
  id: string;
  username: string;
  email: string;
  passwordHash: string; // stored simply for sandbox safety (base64 or direct)
  isVerified: boolean;
  verificationCode: string;
  verificationCodeExpires: number;
  verificationCodeAttempts?: number;
  deleteCode?: string;
  deleteCodeExpires?: number;
  deleteCodeAttempts?: number;
  recoveryCode?: string;
  recoveryCodeExpires?: number;
  recoveryCodeAttempts?: number;
  tokenVersion?: number;
  /** Ids of duplicate-email accounts folded into this one (see dedupeAccounts). */
  mergedFrom?: string[];
}

interface DB {
  users: User[];
  games: SavedGame[];
}

const PASSWORD_ITERATIONS = 210_000;
const AUTH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Hosted growth bounds (S14-1): a game flood OOM-crashed a 128 MB heap at ~23 MB
// of db.json and crash-looped at ~31 MB. 8 MB of pretty JSON is ~40% of the lowest
// measured crash point; the per-account cap keeps one account from filling it.
const MAX_GAMES_PER_USER = 200;
const DB_MAX_BYTES = (() => { const n = Number(process.env.DB_MAX_BYTES || 8 * 1024 * 1024); return Number.isFinite(n) && n > 0 ? n : 8 * 1024 * 1024; })();

/**
 * THE DESKTOP'S SESSION SECRET, persisted beside its database.
 *
 * WHY. Every auth token is an HMAC under `AUTH_SECRET`. A packaged app ships no
 * `.env` — correctly, since a distributed binary must not carry credentials —
 * and `electron-main.cjs` sets NODE_ENV/PORT/IS_ELECTRON/ELECTRON_USER_DATA_PATH
 * plus the rung-3 trio, but no secret. So the fallback below minted a NEW random
 * secret on every launch and every token ever issued stopped verifying.
 *
 * MEASURED against the real packaged .app (`electron-builder --dir`, launched
 * with cwd=/ so dotenv loads nothing): register, sign in, save a game, quit,
 * relaunch against the SAME user-data directory —
 *   before: GET /api/auth/me -> 401 "Invalid session."
 *           GET /api/games   -> 401 "Invalid or expired session."
 * The rows are still in `db.json`; the token in localStorage is simply dead. On
 * a local-first desktop app that reads as "my saved games are gone", and it
 * happened on every launch.
 *
 * SCOPE, deliberately narrow. This persists ONLY under
 * `ELECTRON_USER_DATA_PATH` — the desktop, where the user's own machine is the
 * trust boundary and the key sits in the same directory as the database it
 * protects. The hosted path keeps its per-process random fallback on purpose:
 * writing a secret to a Cloud Run container's ephemeral disk would make an
 * unkeyed deploy LOOK fixed while still dropping every session on scale-out or
 * a revision roll, which is worse than the loud warning below. An explicitly
 * configured secret still wins over both, so the deployed service is untouched.
 *
 * Degrades rather than throws: if the file cannot be read or written (read-only
 * home, permissions) this returns null and the caller falls back to exactly
 * today's behaviour — a random per-process secret — rather than failing to boot.
 */
function desktopAuthSecret(): string | null {
  const dir = process.env.ELECTRON_USER_DATA_PATH;
  if (!dir) return null;
  const file = path.join(dir, "auth-secret");
  try {
    assertDesktopDirStillLocked();
    // A SYMLINK here is not a secret file, it is a redirect. `writeFileSync`
    // follows it, so `auth-secret -> ~/.ssh/authorized_keys` (or any path the
    // user can write) had this function OVERWRITE that file with a fresh
    // 64-hex key, and the `chmodSync` that follows changed the TARGET's mode
    // to 0600 — the `mode: 0o600` protects the bytes, never the location.
    // Reproduced: a 644 file outside the data dir came back 600 and holding
    // the session key. A directory in its place threw EISDIR out of the whole
    // function, which silently downgraded sessions to a per-process secret.
    // Same reasoning as the bundle's symlink rule: auditing the path cannot
    // see what the link resolves to, so refuse anything that is not a plain
    // file and replace it in place.
    let st: import("fs").Stats | null = null;
    try { st = fs.lstatSync(file); } catch { /* absent: the fresh path below */ }
    if (st && !st.isFile()) {
      console.warn(`The desktop session secret at ${file} is not a regular file `
        + `(${st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "special"}); `
        + "replacing it. A link here would redirect the key to another path.");
      try {
        if (st.isDirectory()) fs.rmSync(file, { recursive: true });
        else fs.unlinkSync(file);
      } catch (e) {
        console.error("Could not remove it; sessions will not survive a restart:", e);
        return null;
      }
    } else if (st) {
      const existing = fs.readFileSync(file, "utf-8").trim();
      // Only accept something that is actually a key. A truncated or empty file
      // must not silently become a one-character HMAC secret that still "works".
      if (/^[0-9a-f]{64}$/.test(existing)) {
        // Repair the mode on the way out. This is the NORMAL path — every
        // launch after the first — and it used to return before reaching the
        // chmod below, so a key left world-readable by an older build (or by
        // a umask, a restore-from-backup, or another process) stayed that way
        // for the life of the install. Best-effort: a key we can read but not
        // chmod is still better than refusing to boot.
        try { fs.chmodSync(file, 0o600); } catch { /* keep the working key */ }
        return existing;
      }
    }
    const fresh = crypto.randomBytes(32).toString("hex");
    fs.mkdirSync(dir, { recursive: true });
    // 0600: the database beside it is only as private as the user's home
    // directory, but a session key should not be world-readable.
    // `mode` is honoured only when writeFileSync CREATES the file, so an
    // auth-secret already on disk keeps its old permissions — and this branch
    // runs precisely when one was found and rejected. chmod unconditionally.
    // "wx" = O_CREAT|O_EXCL: it refuses to follow a symlink, so a link
    // re-created between the lstat above and this write cannot be written
    // through. O_EXCL also fails when a REGULAR file is present, which is the
    // ordinary rejected-content path (a truncated or garbage auth-secret that
    // must be replaced) — the first spelling returned null there and left the
    // bad file in place, breaking five existing guards. Caught by running them:
    // this is precisely the regression the fix could cause. So unlink first,
    // and keep O_EXCL for the race.
    try { fs.unlinkSync(file); } catch { /* already gone: the normal fresh path */ }
    try {
      fs.writeFileSync(file, fresh, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      console.error(`Something re-created ${file} while replacing it; not writing through it.`);
      return null;
    }
    fs.chmodSync(file, 0o600);
    return fresh;
  } catch (err) {
    console.error("Could not persist the desktop session secret; sessions will not survive a restart:", err);
    return null;
  }
}

/**
 * LAZY, because `desktopAuthSecret()` WRITES to the user-data directory and a
 * module-level const ran it at IMPORT time — before `startServer()` could call
 * `acquireDesktopLock()`. So a second instance, the one the lock exists to
 * refuse, had already rewritten the live owner's key before being turned away.
 *
 * MEASURED: two instances launched together on a FRESH data directory, 6
 * trials. 1/6, the surviving server's tokens did not verify against the
 * auth-secret left on disk — the loser wrote its own key over the winner's
 * after the winner had read it. Every session the winner then issues is dead
 * at the next launch: exactly the "my saved games are gone" defect persisting
 * the secret was added to fix, reintroduced by a startup race. Forced the same
 * state deterministically by corrupting the key file and launching a second
 * instance: refused with exit 1, and the owner's key changed underneath it.
 *
 * `authSecret()` is called only from sign/verify, both of which run after
 * `startServer()` has taken the lock; `primeAuthSecret()` pins it there so the
 * first HTTP request does not pay for the read.
 */
let authSecretCache: string | null = null;
function authSecret(): string {
  if (authSecretCache === null) {
    authSecretCache = process.env.AUTH_SECRET
      || process.env.SESSION_SECRET
      || process.env.ADMIN_SECRET
      || desktopAuthSecret()
      || crypto.randomBytes(32).toString("hex");
  }
  return authSecretCache;
}
function primeAuthSecret(): void { authSecret(); }

if (process.env.NODE_ENV === "production" && !process.env.AUTH_SECRET && !process.env.SESSION_SECRET && !process.env.ADMIN_SECRET
    && !process.env.ELECTRON_USER_DATA_PATH) {
  console.warn("AUTH_SECRET/SESSION_SECRET is not configured; auth sessions will be invalidated on server restart.");
}

const GCS_BUCKET = process.env.GCS_BUCKET_NAME;
const DB_FILE = process.env.ELECTRON_USER_DATA_PATH
  ? path.join(process.env.ELECTRON_USER_DATA_PATH, "db.json")
  : path.join(process.cwd(), "db.json");

/**
 * Replace a file's contents in one indivisible step.
 *
 * `fs.writeFileSync` truncates the target and then writes into it, so between
 * those two operations the file on disk is short. On the desktop `db.json` is
 * the ONLY copy of the user's account and saved games — the GCS branch is
 * skipped whenever ELECTRON_USER_DATA_PATH is set — and a crash, force-quit or
 * power loss in that window leaves a truncated file. `loadDBFromFile` then
 * catches the parse error and returns an empty database, so the app opens
 * looking exactly like a fresh install, and the next save writes that empty
 * database over whatever was left.
 *
 * Write to a sibling temp file, flush it to the platter, then `rename` over the
 * target. POSIX rename within a directory is atomic: a reader sees either the
 * whole old file or the whole new one, never a partial. The fsync is what makes
 * that hold after a power loss rather than only after a process crash.
 */
/**
 * Review #13 F2: a temp name is predictable, so a planted symlink there made "w"
 * write through it. O_EXCL ("wx") never follows a link; a squatted name is
 * unlinked (unlink never follows either) and opened exclusively once more.
 */
function openTempExclusive(tmp: string): number {
  try { return fs.openSync(tmp, "wx", 0o600); } catch (err: any) {
    if (err?.code !== "EEXIST") throw err;
    fs.unlinkSync(tmp);
    return fs.openSync(tmp, "wx", 0o600);
  }
}

function writeFileAtomicSync(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  let fd: number | null = null;
  try {
    // Before the temp exists. A swap after this fails the rename (ENOENT): the temp is in the old folder.
    assertDesktopDirStillLocked();
    fd = openTempExclusive(tmp);
    fs.writeFileSync(fd, data, "utf-8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    // The rename is a DIRECTORY operation, so the directory must be flushed
    // too; flushing the file alone leaves the new name unpersisted.
    try {
      const dirFd = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* not fsyncable on every platform; contents are already flushed */ }
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    // Never leave the scratch file behind to be mistaken for data — best
    // effort: this cleanup runs INSIDE the very failure it is trying to
    // clean up after, so it is not guaranteed to succeed. RED-DESKTOP-7/001:
    // when the directory itself turns unwritable mid-write (the `renameSync`
    // above failing for exactly that reason), `fs.unlinkSync(tmp)` fails for
    // the IDENTICAL reason — unlink needs directory-write permission too —
    // and the scratch file is orphaned. That used to be silent (`catch { }`,
    // no log line), so an operator had no way to learn the file even exists.
    // Log loudly here; `sweepStaleAtomicTmpFiles` (called once at startup)
    // removes anything this cleanup could not, on the next boot.
    //
    // CodeRabbit (this PR): call `unlinkSync` directly rather than gating it
    // on `fs.existsSync(tmp)` first — `existsSync` swallows EVERY error
    // (including an access error on the directory, exactly the failure this
    // whole function exists to survive) and just returns `false`, which used
    // to skip the delete AND the log silently: the tmp file could genuinely
    // still be sitting there, inaccessible, and nothing would ever say so.
    // `ENOENT` is the one code worth staying quiet about (the tmp file
    // legitimately never got created — the failure was in `openSync` itself).
    try {
      fs.unlinkSync(tmp);
    } catch (cleanupErr: any) {
      if (cleanupErr?.code !== "ENOENT") {
        console.error(`writeFileAtomicSync: could not remove scratch file ${tmp} after a write error (it may be orphaned until the next startup sweep):`, cleanupErr);
      }
    }
    throw err;
  }
}

/**
 * Remove stale `<file>.tmp-<pid>-<timestamp>` scratch files left behind by a
 * `writeFileAtomicSync` whose own failure-cleanup could not run
 * (RED-DESKTOP-7/001, see that function's comment) — most commonly a
 * directory that turned read-only or ran out of permission specifically
 * between the tmp file being closed and the rename over the real file.
 *
 * Runs once at startup, AFTER the desktop lock is held (`acquireDesktopLock`
 * already guarantees no other process can be writing this same directory
 * concurrently at that point), and only removes files older than `maxAgeMs` —
 * so it can never race a write actually in flight: the CURRENT process's own
 * first save has not happened yet when this runs, and any OTHER process's tmp
 * file is either long-dead (the lock proves nothing else is live here now) or
 * young enough to be left alone out of caution.
 */
function sweepStaleAtomicTmpFiles(file: string, maxAgeMs = 5000): void {
  if (!ensureDesktopDirOurs()) return;
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.tmp-`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err: any) {
    // CodeRabbit (this PR): this runs BEFORE `initDB`/`loadDBFromFile`, so a
    // silently-swallowed permission/IO error here would be the FIRST place a
    // real problem with the data directory could have been reported, and
    // wasn't. `ENOENT` is the one benign case (nothing to sweep, and
    // `loadDBFromFile` will create the directory momentarily); anything else
    // — EACCES, a busy volume, ... — is worth a log line even though this
    // function still cannot do anything about it itself.
    if (err?.code !== "ENOENT") {
      console.error(`Could not scan ${dir} for a stale atomic-write sweep at startup:`, err);
    }
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    let age: number;
    try {
      age = Date.now() - fs.statSync(full).mtimeMs;
    } catch (err: any) {
      // ENOENT here is the ordinary "vanished between readdir and stat" race
      // (nothing left to sweep); anything else is a real, worth-logging
      // problem reading this specific entry.
      if (err?.code !== "ENOENT") {
        console.error(`Could not check the age of ${full} during the startup atomic-write sweep:`, err);
      }
      continue;
    }
    if (age < maxAgeMs) continue;
    try {
      fs.unlinkSync(full);
      console.warn(`Removed a stale atomic-write scratch file at startup: ${full} (orphaned by an earlier interrupted write; see writeFileAtomicSync).`);
    } catch (err) {
      console.error(`Found a stale atomic-write scratch file ${full} but could not remove it:`, err);
    }
  }
}

let inMemoryDb: DB | null = null;

/**
 * Shape-validate a JSON.parse'd db.json before anything trusts it
 * (RED-DESKTOP-6/001). `loadDBFromFile` used to `return JSON.parse(data)`
 * typed as `DB` with NO check that `users`/`games` were even present, let
 * alone arrays — a db.json that is valid JSON but the wrong shape (a
 * genuinely old file predating 2026-06-18's multi-user/`users` array, or a
 * partial/hand-edited write) loaded unmodified and crashed the FIRST request
 * that touched `db.users`/`db.games` (`ensureLocalOwner`'s `db.users.find`,
 * `POST /api/games`'s `[...db.games, newGame]`, etc.) — in the standalone
 * process that crash takes the whole server down; in the packaged app it
 * poisons `inMemoryDb` for the rest of that run, silently and permanently,
 * with nothing ever naming db.json as the cause.
 *
 * A missing or `null` "users"/"games" field is a KNOWN old shape — normalise
 * it to `[]` and say so loudly (a warning, not silence) rather than crash on
 * first use. A field that is PRESENT but the WRONG TYPE (a string, a number,
 * an object — not a recognised old shape, not something we can guess the
 * intent of) is not safe to default to empty without telling anyone: that
 * case throws, and the caller below treats it exactly like a JSON.parse
 * failure — preserve the bytes, refuse to boot rather than serve a DB that
 * silently discarded who knows what.
 */
function normalizeDbShape(parsed: unknown, filePath: string): DB {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `${filePath} does not contain a JSON object at its top level (got `
      + `${parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed}).`
    );
  }
  const obj = parsed as { users?: unknown; games?: unknown };

  const normalizeCollection = (name: "users" | "games", value: unknown): unknown[] => {
    if (value === undefined || value === null) {
      console.warn(
        `${filePath}: "${name}" was ${value === undefined ? "missing" : "null"} — treating it as an `
        + `empty array. This is expected for a database saved before accounts existed (pre-2026-06-18) `
        + `or after a partial write; existing data in the other collection is untouched.`
      );
      return [];
    }
    if (!Array.isArray(value)) {
      throw new Error(`${filePath}: "${name}" is present but is a ${typeof value}, not an array — refusing to guess its contents.`);
    }
    // The CONTAINER was validated here; its ELEMENTS were not, so the class
    // RED-DESKTOP-6/001 closed survived one level down. `[null]` is an array,
    // so it passed whole, and the very next reader dereferences it: users
    // through `ensureLocalOwner`'s `db.users.find(u => u.id === ...)` and games
    // through `migrateOwnerlessGames`'s `g.userId`. MEASURED against the real
    // bundle, packaged condition: `users:[null]` 500'd every saved-game request
    // for the life of the process, and `games:[null]` threw in the STARTUP path
    // (before `serverListening`), so `handleFatalAsync` exited — which, since
    // electron-main requires this file IN-PROCESS, takes the whole app down
    // with no window and no dialog. That is #88/#93's silent-vanish class,
    // reached through a third door. A non-object element is not a recognised
    // old shape and nothing can guess its intent, so it gets this function's
    // existing policy for that case exactly: throw, and let the caller preserve
    // the bytes aside and refuse to boot rather than serve a DB it misread.
    const bad = value.findIndex((el) => el === null || typeof el !== "object" || Array.isArray(el));
    if (bad !== -1) {
      const el = value[bad];
      throw new Error(
        `${filePath}: "${name}[${bad}]" is ${el === null ? "null" : Array.isArray(el) ? "an array" : `a ${typeof el}`}, `
        + `not an object — refusing to guess its contents.`
      );
    }
    // One level further for users: every auth route calls string methods on
    // these four (`u.email.trim()`, `passwordHash.startsWith`), so `users:[{}]`
    // 500'd login and register for everyone. `''` stays legal (the desktop
    // local owner's passwordHash). Games are not checked: no reader crashes.
    if (name === "users") {
      for (const [i, u] of value.entries()) {
        const f = (["id", "username", "email", "passwordHash"] as const).find((k) => typeof u[k] !== "string");
        if (f) throw new Error(`${filePath}: "users[${i}].${f}" is not a string — refusing to guess its contents.`);
        const m = (u as { mergedFrom?: unknown }).mergedFrom;
        if (m !== undefined && !(Array.isArray(m) && m.every((x) => typeof x === "string"))) {
          throw new Error(`${filePath}: "users[${i}].mergedFrom" is not a list of ids — refusing to guess its contents.`);
        }
      }
    }
    return value;
  };

  return {
    users: normalizeCollection("users", obj.users) as User[],
    games: normalizeCollection("games", obj.games) as SavedGame[],
  };
}

/**
 * Pre-ownership games (no `userId` — the field was added 2026-06-18 with
 * multi-user support) load fine under `normalizeDbShape` above but are then
 * invisible forever: every read filters strictly by `userId`
 * (`g.userId === user.id`), `undefined` never matches any real id, and
 * nothing ever back-fills the field — `GET /api/games` returns `200 []`
 * on every future request while the exact same games sit byte-intact in
 * db.json (RED-DESKTOP-6/002). Desktop-only (the brief's own scoping): a
 * hosted db.json missing `userId` on some rows is a DIFFERENT, ambiguous
 * situation (which of potentially many accounts should adopt them?) with no
 * safe single answer, so it is left alone there, just logged.
 */
function migrateOwnerlessGames(db: DB, filePath: string): boolean {
  if (!isDesktop()) return false;
  const orphaned = db.games.filter((g) => !g.userId);
  if (orphaned.length === 0) return false;
  for (const g of orphaned) g.userId = LOCAL_OWNER_ID;
  console.warn(
    `${filePath}: migrated ${orphaned.length} pre-account game(s) with no "userId" to the desktop `
    + `local owner ("${LOCAL_OWNER_ID}") so they remain visible. This is a one-time migration, `
    + `written back to disk.`
  );
  return true;
}

/**
 * Set when a startup recovery path found an unreadable, unparseable or
 * malformed `DB_FILE` and could NOT move it aside (`fs.renameSync` failed —
 * typically the containing directory is not writable). The original bytes
 * are then still sitting at `DB_FILE`, and the process is running on a fresh
 * empty database: the very next local-file `saveDB`/`saveDBAwaited` would
 * write that empty object straight over the real data — silently, and most
 * likely AFTER an operator has fixed the directory permissions to "make
 * saving work again". (CodeRabbit, 2026-09-03, PR #96: "block local-file
 * writes after failed preservation".) While set, every local-file save is
 * refused with `false` — which the desktop routes already turn into an
 * honest 500 (RED-DESKTOP-4/002) — until the operator resolves the file and
 * restarts. The GCS branch is unaffected: there the local file is scratch
 * and the bucket is the store.
 */
let localPersistenceBlocked: string | null = null;
function blockLocalPersistence(reason: string): void {
  localPersistenceBlocked = reason;
  console.error(
    `Local-file persistence is now BLOCKED for this process: ${reason}. Every save to ${DB_FILE} `
    + `will be refused until the file is repaired, moved or deleted and the server is restarted.`
  );
}
function localFileSaveBlocked(): boolean {
  if (!localPersistenceBlocked) return false;
  if (!process.env.ELECTRON_USER_DATA_PATH && GCS_BUCKET) return false; // GCS is the store; the local file is scratch
  console.error(`Refusing to write ${DB_FILE}: local-file persistence is blocked (${localPersistenceBlocked}).`);
  return true;
}

/**
 * Return direct iCloud/Finder-style conflict copies of the desktop database.
 *
 * A sync conflict can leave a perfectly valid second database beside the
 * primary as `db.json 2` (and later-numbered siblings). Before this check,
 * `loadDBFromFile()` only ever opened the exact `db.json` path, so it quietly
 * served one library while another, equally plausible library remained
 * invisible. Choosing, merging, renaming, or deleting a copy automatically
 * would each risk destroying saved games, so the safe recovery is to stop and
 * make the ambiguity visible to the person who owns both files.
 *
 * This deliberately matches only the narrow observed naming shape. It does
 * not treat normal recovery artifacts (`db.json.corrupt-*`,
 * `db.json.unreadable-*`) or atomic-write scratch files as conflicts; those
 * have their own established recovery behavior below and at startup.
 */
function desktopDbConflictCopies(): string[] {
  const userDataPath = process.env.ELECTRON_USER_DATA_PATH;
  if (!userDataPath) return [];
  try {
    return fs.readdirSync(userDataPath)
      // Finder's first duplicate is " 2"; permit later conflict numbers too,
      // but not " 1" (which is not this conflict-copy convention).
      .filter((name) => /^db\.json (?:[2-9]|[1-9]\d+)$/.test(name))
      .sort()
      .map((name) => path.join(userDataPath, name));
  } catch (err) {
    // A read failure for the data directory is diagnosed by the ordinary
    // load/create path immediately below. Do not mislabel that distinct
    // availability problem as an iCloud conflict.
    console.error(`Could not inspect ${userDataPath} for desktop database conflict copies:`, err);
    return [];
  }
}

function reportDesktopDbConflict(conflictCopies: string[]): boolean {
  // Name only the candidates that actually exist: a conflict copy can land
  // (e.g. synced in from another device) before this machine ever created
  // its own primary db.json, and the refusal message must not claim a file
  // is present when it isn't — that would send the user hunting for "both
  // files" when really only one exists. The wording below follows the same
  // rule: with exactly one candidate on disk, every "both"/"either" becomes
  // singular ("it"/"the file"), never a hard-coded pair.
  const copies = conflictCopies.map((copy) => path.basename(copy));
  const candidates = fs.existsSync(DB_FILE) ? [path.basename(DB_FILE), ...copies] : copies;
  const single = candidates.length === 1;
  return reportDesktopLockFailure(
    `Refusing to start: found multiple possible local databases in ${path.dirname(DB_FILE)}: ${candidates.join(", ")}. `
    + `Sync software can create a conflict copy while the app is closed. To protect your saved games, `
    + (single
      ? `the app will not choose, merge, rename, or delete it. `
      + `Select "Show Location" to back up and inspect the file, resolve the conflict, then relaunch.`
      : `the app will not choose, merge, rename, or delete either file. `
      + `Select "Show Location" to back up and inspect both files, resolve the conflict, then relaunch.`),
    conflictCopies[0],
    "data-conflict",
    candidates.length,
  );
}

function loadDBFromFile(): DB | null {
  try {
    const dbDir = path.dirname(DB_FILE);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }
  } catch (err) {
    console.error("Error creating database directory:", err);
  }
  const conflictCopies = desktopDbConflictCopies();
  if (conflictCopies.length > 0) {
    reportDesktopDbConflict(conflictCopies);
    return null;
  }
  if (!fs.existsSync(DB_FILE)) {
    const fresh: DB = { users: [], games: [] };
    try {
      writeFileAtomicSync(DB_FILE, JSON.stringify(fresh, null, 2));
    } catch (err) {
      console.error("Error creating fresh db.json:", err);
    }
    return fresh;
  }

  let data: string;
  try {
    data = fs.readFileSync(DB_FILE, "utf-8");
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      // TOCTOU: the `fs.existsSync(DB_FILE)` check just above was true a
      // moment ago, and the file is now gone (deleted between the check and
      // this read). Nothing to lose — same as the "no file yet" branch
      // above.
      console.error(`db.json at ${DB_FILE} vanished between the existence check and the read; starting fresh:`, err);
      return { users: [], games: [] };
    }
    // CodeRabbit, 2026-09-03 (Major — real data loss, reproduced): the file
    // EXISTS (confirmed above) but could not be READ — EACCES, EISDIR, EIO,
    // a transient permissions/disk problem, not "no database yet." Blindly
    // returning an empty DB here used to be exactly as dangerous as the
    // JSON-parse/shape-mismatch branches below already guard against: the
    // very next `saveDB` calls `writeFileAtomicSync` and overwrites the file
    // WHOLESALE with that empty object, permanently erasing real data that
    // was never actually corrupted — only unreadable BY THIS PROCESS AT THIS
    // MOMENT. Reproduced against the shipping bundle: `chmod 000` on an
    // existing db.json holding a real user and a real saved game — the
    // server boots, /api/health is 200, and the very next write (a plain
    // registration) replaces the whole file with just the new user; the
    // original user and game are gone, not recoverable.
    //
    // `fs.renameSync` needs only WRITE permission on the containing
    // directory, not read/write permission on the file's own bits, so this
    // still succeeds when the `open()` above failed on EACCES — preserving
    // the original, unmodified bytes for recovery once the underlying
    // problem (permissions, a busy volume, ...) is fixed.
    const aside = `${DB_FILE}.unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    let preserved = false;
    try {
      assertDesktopDirStillLocked();
      fs.renameSync(DB_FILE, aside);
      preserved = true;
    } catch (renameErr) {
      console.error(`Could not move the unreadable db.json aside to ${aside}:`, renameErr);
    }
    const cause = err instanceof Error ? err.message : String(err);

    // Same desktop/hosted split as the shape-mismatch branch below, for the
    // identical reason: a hosted instance must never exit(1) over local
    // scratch state that a transient GCS failure fell back to (see that
    // branch's own comment for the full argument).
    if (!isDesktop()) {
      console.error(
        `${DB_FILE} exists but could not be read (${cause}). Resetting to a fresh database`
        + (preserved
          ? ` — the unreadable file has been preserved at ${aside} for recovery.`
          : `; the unreadable file could NOT be moved aside — it has been left in place, unread.`)
      );
      if (!preserved) blockLocalPersistence(`${DB_FILE} could not be read (${cause}) and could not be moved aside`);
      return { users: [], games: [] };
    }

    reportDesktopLockFailure(
      `Refusing to start: ${DB_FILE} exists but could not be read (${cause}). Starting anyway `
      + `would risk silently replacing real data with an empty games library on the next save. `
      + (preserved
        ? `The unreadable file has been preserved at ${aside} — quit, fix its permissions (or restore it from a backup), then relaunch.`
        : `The unreadable file could not be moved aside; please back it up, then fix its permissions and relaunch.`),
      preserved ? aside : DB_FILE,
    );
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (err) {
    // A database we cannot parse is not a database we may DELETE. Returning the
    // empty DB here is survivable on its own; what made it destructive is what
    // happens next — the first `saveDB` writes that empty object straight over
    // the file, so the unreadable-but-present rows become genuinely gone. Move
    // the bad file aside first, so the bytes still exist to be recovered from
    // and the next save lands on a clean path.
    const aside = `${DB_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    try {
      assertDesktopDirStillLocked();
      fs.renameSync(DB_FILE, aside);
      console.error(`Error reading db.json, resetting database. The unreadable file has been kept at ${aside}:`, err);
    } catch (renameErr) {
      console.error("Error reading db.json, resetting database (and the unreadable file could NOT be preserved):", err, renameErr);
      blockLocalPersistence(`${DB_FILE} is not valid JSON and could not be moved aside`);
    }
    return { users: [], games: [] };
  }

  let db: DB;
  try {
    db = normalizeDbShape(parsed, DB_FILE);
  } catch (shapeErr) {
    // Present, but the WRONG TYPE — not a recognised old shape. Same
    // preserve-the-bytes treatment as an unparseable file either way: move
    // the bad file aside so the bytes still exist to be recovered from and
    // the next save lands on a clean path.
    const aside = `${DB_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    let preserved = false;
    try {
      assertDesktopDirStillLocked();
      fs.renameSync(DB_FILE, aside);
      preserved = true;
    } catch (renameErr) {
      console.error(`Could not move the malformed db.json aside to ${aside}:`, renameErr);
    }
    const cause = shapeErr instanceof Error ? shapeErr.message : String(shapeErr);

    // DESKTOP ONLY past this point (CodeRabbit, 2026-09-03 — a real gap: this
    // function is ALSO reached on the HOSTED path, both from initDB's
    // no-GCS-configured branch and from its GCS-load-threw catch, neither of
    // which sets IS_ELECTRON). On the hosted service this is NOT
    // "survivable on its own" would be the wrong read to invert into a hard
    // failure: unlike the desktop case (one user's own data, a dialog they
    // can act on), a malformed local db.json in a Cloud Run container is
    // ephemeral scratch state a transient GCS failure fell back to — exiting
    // here would crash the instance in a request-unrelated startup path
    // (worse than the old silent-empty-DB fallback this whole function
    // exists to improve on), Cloud Run would just restart it into the same
    // failure, and the refusal's own message ("quit, inspect/repair or
    // delete it, then relaunch") is desktop-specific text no operator would
    // see. Same treatment as an unparseable file there: log loudly, keep the
    // bytes preserved aside, start with a fresh empty DB rather than exit.
    if (!isDesktop()) {
      console.error(
        `${DB_FILE} could not be read as a valid database (${cause}). Resetting to a fresh database `
        + (preserved
          ? `; the unreadable file has been preserved at ${aside} for recovery.`
          : `; the unreadable file could NOT be moved aside — it has been left in place, unread.`)
      );
      if (!preserved) blockLocalPersistence(`${DB_FILE} is not a valid database (${cause}) and could not be moved aside`);
      return { users: [], games: [] };
    }

    // Present, but the WRONG TYPE — not a recognised old shape. This is NOT
    // "survivable on its own" the way a fresh empty DB is for a corrupt-JSON
    // file: silently starting with an empty library here could just as
    // easily be masking real, unknown-shaped data belonging to the one user
    // of this desktop install. Refuse LOUDLY at startup instead — the same
    // dialog/exit machinery `acquireDesktopLock` already uses (#88/#93) for
    // "we cannot trust this data directory, don't start."
    reportDesktopLockFailure(
      `Refusing to start: ${DB_FILE} could not be read as a valid database (${cause}). Starting `
      + `anyway would risk silently showing an empty games library instead of the real cause. `
      + (preserved
        ? `The unreadable file has been preserved at ${aside} — quit, inspect/repair or delete it, then relaunch.`
        : `The unreadable file could not be moved aside; please back it up, then remove or repair ${DB_FILE} and relaunch.`),
      preserved ? aside : DB_FILE,
    );
    return null;
  }

  if (migrateOwnerlessGames(db, DB_FILE)) {
    try {
      writeFileAtomicSync(DB_FILE, JSON.stringify(db, null, 2));
    } catch (err) {
      // Best-effort durability: the in-memory DB is correct either way (every
      // future read/write this run sees the migrated userId), so a write
      // failure here just means the SAME migration note logs again on the
      // next boot rather than being lost.
      console.error(`Could not persist the ownerless-game migration to ${DB_FILE} (will retry on next boot):`, err);
    }
  }

  return db;
}

// GCS concurrency state. See `scheduleGcsSave`/`uploadDbToGcs` below (near
// `saveDB`) for the full explanation of what these protect against.
let gcsGeneration: string | null = null;
let gcsBaselineDb: DB | null = null;
/**
 * Refuse to become a SECOND writer against the same `ELECTRON_USER_DATA_PATH`.
 *
 * `loadDB()`/`saveDB()` cache the ENTIRE database in memory once at startup
 * and always overwrite the WHOLE file on save — `writeFileAtomicSync`'s own
 * comment above promises atomicity per write, but says nothing about a
 * SECOND writer, because there was never supposed to be one. Two
 * `dist/server.cjs` processes pointed at the same user-data directory hold
 * two independent, diverging in-memory snapshots, and whichever one saves
 * LAST silently and completely erases the other's saved games from disk —
 * with a 200 OK returned to BOTH windows at the moment each save was made.
 * (RED-DESKTOP-3, round3/findings/RED-DESKTOP-3/001-concurrent-servers-
 * silent-data-loss.md — reproduced independently before this fix.)
 *
 * Electron's own `app.requestSingleInstanceLock()` (electron-main.cjs)
 * already blocks the ORDINARY path — double-clicking the Dock icon while the
 * app is already open never reaches this file at all, since the second
 * process calls `app.quit()` before `dist/server.cjs` is ever required. This
 * lock is defense for the paths that lock does NOT cover: a support/debug
 * script running the bundle directly against a real install's data
 * directory, `npm run electron:start` (dev) alongside an already-open
 * packaged .app, Electron's own documented non-instantaneous lock
 * acquisition, or two copies of the app sharing one user-data path. Worse,
 * IS_ELECTRON's own EADDRINUSE retry (`startListening`, below) would
 * otherwise let a second process land quietly on the NEXT port and start
 * serving — no crash, no port conflict, nothing to notice until a save goes
 * missing.
 *
 * A PID lockfile turns that silent loss into a loud, immediate startup
 * failure: exit BEFORE `initDB()` ever loads a second in-memory snapshot, so
 * nothing is read, nothing is served, and no divergent write can happen.
 *
 * "Loud" only held for a standalone `node dist/server.cjs` run, where
 * whoever typed the command sees the message on their own terminal. The
 * PACKAGED app requires this file IN-PROCESS (electron-main.cjs), so the
 * original `process.exit(1)` here silently killed the entire Electron main
 * process before any BrowserWindow existed — no window, no dialog, no
 * "app quit unexpectedly" alert, no crash report, nothing in the unified log
 * a normal user would ever find (RED-DESKTOP-4/001-reused-pid-silent-app-
 * vanish.md). Worse, the liveness check below is PID-based and pid numbers
 * get reused by unrelated processes once their original owner is gone, so an
 * ordinary crash history can make this fire on a false positive, forever,
 * with zero visible cause.
 *
 * `reportDesktopLockFailure` is the one exit for both failure sites in this
 * function (see below). Under the packaged app it hands off to
 * `global.onDesktopLockFailure`, which electron-main.cjs registers BEFORE
 * requiring this file — that presence IS the signal "we are the packaged
 * app and someone can show a dialog," so a standalone run (this file's own
 * integration tests included) is untouched: no hook is registered, so
 * `process.exit(1)` still fires exactly as before.
 */
function reportDesktopLockFailure(
  message: string,
  lockFile: string,
  kind: "lock" | "flock" | "data-conflict" = "lock",
  candidateCount?: number,
): boolean {
  console.error(message);
  const onFailure = process.env.IS_ELECTRON === "true" ? (globalThis as any).onDesktopLockFailure : undefined;
  if (typeof onFailure === "function") {
    // Hands the process's fate to electron-main.cjs (dialog, then
    // app.exit()/app.relaunch()) instead of exiting here. Returning `false`
    // tells the caller to stop (no initDB, no listen) WITHOUT exiting itself
    // — the Electron process must stay alive for the async dialog to render.
    // `lockFile` is passed structurally (not parsed back out of the message)
    // so the dialog's own recovery action never has to guess a path out of
    // prose. `kind` keeps a database-conflict's backup-first recovery hint
    // distinct from the lock-file instructions. `candidateCount` (data-
    // conflict only) lets the dialog pick singular/plural wording instead of
    // hard-coding "both files" when a conflict copy exists with no primary.
    //
    // Marked settled BEFORE calling the hook, not after: `onFailure` itself
    // may synchronously trigger further code (electron-main.cjs's own hook
    // body) before this function returns, and `handleFatalAsync` must treat
    // that whole window — hand-off through the async dialog actually being
    // shown and dismissed — as reported, not still "starting up" (see
    // `startupOutcomeReported`'s own comment).
    startupOutcomeReported = true;
    onFailure({ message, lockFile, kind, candidateCount });
    return false;
  }
  process.exit(1);
}

// S75-009 + review #12: on macOS the KERNEL arbitrates. A pid file cannot: a
// pid is reused after a reboot (672 became Passwords.app), and unlinking a
// "stale" lock races a second recoverer into two writers. flock on the data
// directory is released by the kernel when its holder dies, however it dies.
// The pid file is only a label for the dialog. Mac is the only shipping target.
const O_EXLOCK = 0x20; // <sys/fcntl.h>; node exports no constant for it
let desktopFlockFd: number | null = null; // held for the process lifetime
let desktopFlockPath = "";

/**
 * Review #13 F1: the flock holds an INODE, but every write here goes by PATH. If
 * the folder is moved or replaced while we run, a second server can lock the new
 * one and both would write one db.json. So each path write first checks the path
 * still names the folder we lock. If not, we take the folder now at the path only
 * when nobody else can own it: we can lock it and it holds no db.json (the user
 * deleted or emptied it). Otherwise every write refuses (500), logged once.
 * macOS cannot write through a held directory fd (/dev/fd/N/x is ENOENT, measured),
 * so the few microseconds between this check and the open are the floor.
 */
let desktopDirLostLogged = false;
function desktopDirIsOurs(): boolean {
  if (desktopFlockFd === null) return true;
  try {
    const held = fs.fstatSync(desktopFlockFd), now = fs.statSync(desktopFlockPath);
    return held.dev === now.dev && held.ino === now.ino;
  } catch { return false; /* the path is gone */ }
}
function ensureDesktopDirOurs(): boolean {
  if (desktopDirIsOurs()) return true;
  let fd: number | null = null;
  try {
    fs.mkdirSync(desktopFlockPath, { recursive: true });
    fd = fs.openSync(desktopFlockPath,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_EXLOCK | fs.constants.O_NONBLOCK);
    if (fs.existsSync(path.join(desktopFlockPath, "db.json"))) throw new Error("it holds a db.json this process did not write");
  } catch (err: any) {
    if (fd !== null) fs.closeSync(fd);
    if (!desktopDirLostLogged) {
      desktopDirLostLogged = true;
      console.error(`Not saving: the data folder ${desktopFlockPath} was moved or replaced while the app was running, and the `
        + `folder now at that path is not this process's to write (${err?.code === "EAGAIN" ? "another copy of the app holds it"
        : err?.code || err?.message}). Quit and reopen the app.`);
    }
    return false;
  }
  fs.closeSync(desktopFlockFd as number);
  desktopFlockFd = fd;
  desktopDirLostLogged = false;
  console.error(`The data folder ${desktopFlockPath} was recreated while the app was running; it is locked again and saves go there.`);
  writeDesktopLockLabel(path.join(desktopFlockPath, ".server.lock"));
  return true;
}
function assertDesktopDirStillLocked(): void {
  if (!ensureDesktopDirOurs()) throw new Error(`Refusing to write: the data folder ${desktopFlockPath} is not this process's any more.`);
}
/** The pid file is only a label for the dialog. Temp + rename: never empty, and a link at either name is replaced. */
function writeDesktopLockLabel(lockFile: string): void {
  const tmp = `${lockFile}.${process.pid}.tmp`;
  try {
    assertDesktopDirStillLocked();
    const fd = openTempExclusive(tmp);
    try { fs.writeFileSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, lockFile);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    console.error("Could not write the desktop lock's pid label (the directory lock still holds):", err);
  }
}

function acquireDesktopFlock(userDataPath: string, lockFile: string): boolean {
  try {
    desktopFlockFd = fs.openSync(userDataPath,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_EXLOCK | fs.constants.O_NONBLOCK);
    desktopFlockPath = userDataPath;
  } catch (err: any) {
    if (err && err.code === "EAGAIN") {
      // The holder may be between its flock and its pid write: no pid is fine.
      let pid = "";
      try { pid = fs.readFileSync(lockFile, "utf-8").trim(); } catch { /* unreadable: say nothing */ }
      const who = /^\d{1,10}$/.test(pid) ? ` (pid ${pid})` : "";
      return reportDesktopLockFailure(
        `Refusing to start: another Nash Equilibrium Simulator server${who} is already using this data `
        + `directory (${userDataPath}). Starting a second one would silently overwrite its saved games. `
        + `Quit the other instance first, then try again.`,
        lockFile, "flock",
      );
    }
    // Any other error: we cannot know whether another process holds it. Fail closed.
    return reportDesktopLockFailure(
      `Refusing to start: the desktop data directory at ${userDataPath} cannot be locked `
      + `(${err && err.code ? err.code : "unknown error"}), so it could not determine whether another `
      + `Nash Equilibrium Simulator process is using it. Starting anyway could silently overwrite its `
      + `saved games. Check that the folder exists, is a folder and is accessible, then try again.`,
      userDataPath, "flock",
    );
  }
  // We hold the directory: the pid file is ours whatever it says.
  writeDesktopLockLabel(lockFile);
  const release = () => {
    try {
      if (!desktopDirIsOurs()) return; // never touch a label in a folder we no longer hold
      if (fs.readFileSync(lockFile, "utf-8").trim() === String(process.pid)) fs.unlinkSync(lockFile);
    } catch { /* best effort: a leftover label is harmless under the flock */ }
  };
  process.on("exit", release);
  process.on("SIGINT", () => { release(); process.exit(0); });
  process.on("SIGTERM", () => { release(); process.exit(0); });
  return true;
}

function acquireDesktopLock(): boolean {
  const userDataPath = process.env.ELECTRON_USER_DATA_PATH;
  if (!userDataPath) return true; // hosted service: GCS's own analogous risk is a separate, product-scope question
  try {
    if (!fs.existsSync(userDataPath)) fs.mkdirSync(userDataPath, { recursive: true });
  } catch (err: any) {
    // RED-DESKTOP-5b (following up on 001's read-side fix): this branch can
    // ONLY be reached when `fs.existsSync(userDataPath)` just returned false
    // — i.e. there is no accessible pre-existing directory here, for THIS
    // process or any other. Unlike the write-side lock-file branch below
    // (which now checks explicitly), there is no scenario where failing
    // open here reaches a user's real, existing data: `loadDBFromFile`
    // needs the exact same directory access this call just failed to get,
    // so proceeding does not "let them in" — it walks straight into
    // `loadDBFromFile`'s own catch (server.ts ~470-478), which silently
    // returns a FRESH EMPTY database with only a console.error nobody in
    // the packaged app ever sees. That is strictly worse than refusing
    // loudly here with the real error: the user would see an empty library
    // and could easily mistake it for "no games saved yet" rather than "the
    // app can't reach your data directory". Fail CLOSED.
    console.error("Error creating user-data directory for the desktop lock:", err);
    return reportDesktopLockFailure(
      `Refusing to start: could not create or access the desktop data directory at ${userDataPath} `
      + `(${err && err.code ? err.code : "unknown error"}). This usually means a permissions problem, `
      + `a read-only filesystem, or a missing/inaccessible parent directory. Starting anyway would risk `
      + `showing an empty games library instead of a clear error, since your saved games (if any) live `
      + `in this same directory. Fix its permissions/availability and try again.`,
      userDataPath,
    );
  }
  const lockFile = path.join(userDataPath, ".server.lock");
  if (process.platform === "darwin") return acquireDesktopFlock(userDataPath, lockFile);

  // ATOMIC on purpose. An earlier version checked `fs.existsSync(lockFile)`
  // and then `fs.writeFileSync`'d it as two separate steps — a real
  // check-then-act race (CodeRabbit caught it): two processes launched
  // close enough together can both observe "no lock file" before either has
  // written one, and both then proceed to load independent database
  // snapshots — exactly the near-simultaneous-launch case this lock exists
  // to catch, silently defeated. `wx` (write, fail if the path already
  // exists) makes the CREATE itself the race-free step: the filesystem, not
  // this process, decides which of two simultaneous openers wins.
  // Bound raised from 3 to 5: the content-recheck below can now consume an
  // attempt WITHOUT creating the lock (a detected race just loops to
  // re-decide), so a genuine two-way stale-takeover race needs one extra
  // round-trip of headroom over the original bound.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break; // acquired
    } catch (err: any) {
      if (err.code !== "EEXIST") {
        // RED-DESKTOP-5b: `err.code !== "EEXIST"` is NOT reliable proof that
        // no lock file exists. POSIX does not guarantee the O_EXCL
        // existence check runs before an access check: if this process
        // lacks *search/lookup* permission on the directory itself (e.g. its
        // mode has no execute bit — verified empirically: a directory
        // chmod'd 000 reports EACCES for a lock-file path REGARDLESS of
        // whether that lock file exists or not), the kernel can report
        // EACCES/EPERM without ever reaching the "does it exist" test, even
        // though a live lock is sitting right there. Failing open on that
        // would recreate exactly the 001 hole (an ambiguous "can't tell"
        // case discarding the protection) via a different errno.
        //
        // `fs.existsSync` cannot resolve this — it swallows every error
        // internally and returns `false` for BOTH "genuinely absent" and
        // "cannot even check", which are exactly the two cases that must be
        // told apart here (verified empirically: a directory with no search
        // permission makes `existsSync` say `false` whether or not the file
        // is really there). `fs.statSync`'s own error CODE distinguishes
        // them: `ENOENT` is the one code that means the lookup itself
        // succeeded and the name genuinely is not there (verified: a
        // read+execute-but-not-writable directory — the shape
        // desktop-unwritable-save.test.mjs exercises — gives ENOENT for a
        // truly absent lock file); any other code means the lookup itself
        // could not be completed, so absence was never established.
        let statErr: any = null;
        try {
          fs.statSync(lockFile);
          // Succeeded: the file DOES exist. Fall through (no return) to the
          // EEXIST handling below, exactly as a real EEXIST would have.
        } catch (e: any) {
          statErr = e;
        }
        if (statErr) {
          // CodeRabbit (this round): ENOENT on the LOCK FILE alone is not
          // enough — the mkdir/existsSync check above only proved the
          // directory was there AT THAT POINT IN TIME. If `userDataPath`
          // itself was removed in the window between that check and here
          // (another process/tool deleting it, or a race), `openSync`/
          // `statSync` on a path INSIDE a now-missing directory ALSO report
          // ENOENT — indistinguishable from "directory fine, lock file
          // legitimately never existed" by this code alone. Failing open on
          // that would walk into exactly the case the mkdir branch above was
          // fixed to avoid: `loadDBFromFile` finds DB_FILE missing too and
          // silently returns a fresh EMPTY database. Re-check the directory
          // itself, fresh, before trusting the ENOENT.
          const directoryStillThere = fs.existsSync(userDataPath);
          if (statErr.code === "ENOENT" && directoryStillThere) {
            // Positively confirmed: the directory is there RIGHT NOW, and
            // the lock file specifically is not. Any EXISTING games remain
            // readable by `loadDBFromFile`; this failure is specifically
            // about creating a NEW file (a read-only mount, a full disk, a
            // permission that blocks *creates* specifically, ...) and
            // carries no positive evidence of a live second writer. Per
            // round4/#88's `saveDBOrFail`, an actual write attempt under the
            // same condition will fail LOUDLY and honestly at save time, not
            // silently diverge, so this cannot reproduce 001's split-brain
            // scenario. Failing CLOSED here instead would deny the user read
            // access to their existing data for a write-only problem with no
            // real data-loss risk. Fail OPEN — but only for this,
            // positively-confirmed-absent-with-directory-intact case.
            console.error("Error writing desktop lock file:", err);
            return true;
          }
          // Cannot determine either way. Two shapes land here: (a)
          // EACCES/EPERM/... on the stat itself (the directory blocks even
          // looking), or (b) ENOENT on the lock file WHILE `userDataPath`
          // itself is ALSO gone right now (`directoryStillThere` false) —
          // the directory that passed the mkdir/existsSync check above did
          // not survive to this point, so the earlier check's "the
          // directory is fine" no longer holds. Both are genuinely
          // ambiguous: a live lock (or real, now-unreachable data) could be
          // sitting right there, invisible to us. Same principle as 001's
          // read-side fix — "cannot resolve" must mean refuse, not proceed
          // unprotected.
          console.error("Error writing desktop lock file:", err, "— and could not determine whether one already exists:", statErr);
          return reportDesktopLockFailure(
            `Refusing to start: could not create the desktop data-directory lock at ${lockFile} `
            + `(${err && err.code ? err.code : "unknown error"}), and could not determine whether one `
            + `already exists either (${statErr && statErr.code ? statErr.code : "unknown error"}). This `
            + `usually means a permissions problem on ${userDataPath}, or that it stopped being `
            + `accessible partway through startup. Starting anyway could silently overwrite another `
            + `process's saved games if one is currently running, or show an empty library instead of `
            + `a clear error. Fix its permissions/availability and try again.`,
            lockFile,
          );
        }
      }
    }
    // EEXIST: someone else's lock is already there — a live process, or one
    // that crashed without cleaning up. Read it to tell the two apart.
    //
    // TEST HOOK ONLY — never set outside a test process: lets an
    // integration test deterministically win the race CodeRabbit found on
    // re-review — `existsSync` and `readFileSync` are two separate calls,
    // so a competing process (or, in the test, the test itself) can unlink
    // the file in between, and the unguarded `readFileSync` would throw
    // ENOENT outside any catch, crashing `startServer()` before it ever
    // gets to initDB()/listen().
    const readRaceDelayMs = parseInt(process.env.NASH_LOCK_TEST_READ_RACE_DELAY_MS || "", 10);
    if (fs.existsSync(lockFile) && Number.isFinite(readRaceDelayMs) && readRaceDelayMs > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, readRaceDelayMs);
    }
    let rawContent: string;
    try {
      rawContent = fs.readFileSync(lockFile, "utf-8");
    } catch (err: any) {
      if (err && err.code === "ENOENT") {
        // The lock vanished between our EEXIST and this read — someone
        // else's own stale-takeover (or a clean release) already cleared
        // it. Loop and re-decide from scratch instead of treating a
        // gone/unreadable file as a real lock with empty content (which
        // would have parsed as heldBy = NaN and fallen through as if the
        // recorded pid were simply invalid, silently skipping straight to
        // "stale, take over" without ever re-checking what's ACTUALLY there
        // now — possibly a brand-new LIVE lock).
        continue;
      }
      // RED-DESKTOP-5/001: unlike the write-side fail-open above (a
      // directory-creation error carries no positive evidence either way),
      // reaching HERE means `fs.openSync(lockFile, "wx", ...)` already threw
      // EEXIST — the lock file's mere EXISTENCE *is* positive evidence some
      // process wrote it, live or crashed. An unreadable-but-existing lock
      // (permissions changed by a sync/backup tool, an ownership change,
      // ...) is the single most ambiguous case this function exists to
      // resolve, and failing OPEN on it throws away the whole protection:
      // a second process boots normally, becomes an independent writer
      // against the same ELECTRON_USER_DATA_PATH, and whichever one saves
      // last silently erases the other's games — reproduced end-to-end
      // (chmod 000 on a live instance's lock file; the second process
      // booted anyway; db.json ended up holding only the second process's
      // game). "Cannot resolve the ambiguity" must mean refuse, the same as
      // a confirmed-alive pid, not proceed unprotected.
      console.error("Error reading desktop lock file:", err);
      return reportDesktopLockFailure(
        `Refusing to start: the desktop data-directory lock at ${lockFile} exists but could not `
        + `be read (${err && err.code ? err.code : 'unknown error'}). This usually means its file `
        + `permissions changed (a backup/sync tool, or an ownership change) while another Nash `
        + `Equilibrium Simulator process may still be using this data directory (${userDataPath}). `
        + `Starting anyway could silently overwrite its saved games. Fix the file's permissions, or `
        + `— if you're sure no other copy is open — delete the lock file and try again.`,
        lockFile,
      );
    }
    const heldBy = parseInt(rawContent.trim(), 10);
    let alive = false;
    if (Number.isInteger(heldBy) && heldBy > 0) {
      try {
        // Throws ESRCH if no such process exists; EPERM means it exists but
        // is owned by someone else, which still counts as "alive" here.
        process.kill(heldBy, 0);
        alive = true;
      } catch (err: any) {
        alive = err && err.code === "EPERM";
      }
    }
    if (alive) {
      return reportDesktopLockFailure(
        `Refusing to start: another Nash Equilibrium Simulator server (pid ${heldBy}) is already using `
        + `this data directory (${userDataPath}). Starting a second one would silently overwrite its saved `
        + `games. Quit the other instance first, or — if you're sure no other copy is open (this can happen `
        + `after a crash whose process id has since been reused by something unrelated) — delete the lock `
        + `file at ${lockFile} and try again.`,
        lockFile,
      );
    }
    // Stale: the recorded PID is no longer running. TEST HOOK ONLY — never
    // set outside a test process — lets an integration test deterministically
    // win the exact interleaving below rather than hoping real OS scheduling
    // cooperates (a 12-process stress test against the UNFIXED code still
    // serialized to 1 winner in this sandbox's process-spawn timing, so real
    // timing cannot be trusted to exercise this path).
    const testDelayMs = parseInt(process.env.NASH_LOCK_TEST_DELAY_MS || "", 10);
    if (Number.isFinite(testDelayMs) && testDelayMs > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, testDelayMs);
    }
    // CodeRabbit's finding: unconditionally unlinking here is not atomic
    // with the read above. Between that read and this unlink, a DIFFERENT
    // process can run this exact same stale-detection-and-takeover sequence
    // to completion, creating a fresh, LIVE lock with ITS OWN pid — and this
    // process would then delete that live lock out from under it, blind to
    // the change, and go on to create a SECOND live lock of its own. Two
    // writers, the exact thing this file exists to prevent. Re-reading
    // immediately before the unlink and comparing against what we just
    // inspected closes that: if the content changed, someone else already
    // acted on this exact staleness — do NOT touch their fresh lock, loop
    // and re-evaluate whatever is there now instead. Full atomicity would
    // need an OS-level advisory lock (flock) this codebase does not have;
    // this narrows the surviving race to the few instructions between the
    // re-read and the unlink, which is what the loop bound below accounts
    // for as a needed extra round-trip, not evidence of unbounded spinning.
    let recheck: string | null = null;
    try { recheck = fs.existsSync(lockFile) ? fs.readFileSync(lockFile, "utf-8") : ""; } catch { recheck = null; }
    if (recheck !== rawContent) {
      continue; // someone else changed it — re-read and re-decide from scratch
    }
    try { fs.unlinkSync(lockFile); } catch { /* already gone: fine, next attempt recreates it */ }
  }

  // Defensive: if every attempt was consumed by repeated recheck-misses
  // without ever reaching the `break` above, we do NOT actually hold the
  // lock. Falling through un-locked would silently defeat the whole
  // guarantee — verify, and refuse loudly rather than serve unprotected.
  {
    const finalContent = fs.existsSync(lockFile) ? fs.readFileSync(lockFile, "utf-8").trim() : "";
    if (finalContent !== String(process.pid)) {
      return reportDesktopLockFailure(
        `Refusing to start: could not acquire the desktop data-directory lock at ${lockFile} `
        + `after repeated contention. Try again.`,
        lockFile,
      );
    }
  }

  const release = () => {
    try {
      if (fs.existsSync(lockFile) && fs.readFileSync(lockFile, "utf-8").trim() === String(process.pid)) {
        fs.unlinkSync(lockFile);
      }
    } catch { /* best effort — a leftover lock is handled by the liveness check above */ }
  };
  process.on("exit", release);
  process.on("SIGINT", () => { release(); process.exit(0); });
  process.on("SIGTERM", () => { release(); process.exit(0); });
  return true;
}

// @google-cloud/storage's `{ timeout }` is sent as a query parameter, not a
// client deadline (hung-listener reproduction: one request still pending at
// 150s). Every awaited GCS call goes through this race, or a dead GCS blocks
// startup / pins the save pump forever. The error text distinguishes deadline
// breaches from backend errors; unref prevents this timer keeping Node alive.
//
// ponytail: this frees the CALLER, not the socket. A breach cannot cancel the
// underlying request — per-call `signal`, `signal` via StorageOptions, a
// custom http.Agent, a socket timeout on the global agent, and
// `fetchImplementation` were each measured against an accept-and-never-answer
// peer and the auth layer's transport ignores all five, so the connection is
// held until the peer or the OS drops it (measured: still open 75s later).
// For the REQUEST-DRIVEN sites (/api/version, initDB) this is pre-existing:
// each request was already its own unbounded await, and the same probe leaks
// identically against the pre-deadline tree (20 polls -> 20 sockets both
// ways). For the SAVE PUMP it is a deliberate trade, not pre-existing: the
// old behaviour leaked one socket and then pinned gcsUploadInFlight forever,
// so there were no further attempts to leak; freeing the pump means each
// later save retries and leaks again while an outage lasts. Losing sockets
// during an outage beats never persisting a save again (gate review #11).
// Capping in-flight calls here does NOT bound it — retries and auth open
// sockets that never reach this function (measured: 40 sockets for 3
// breaches + 37 refusals). The upgrade path is the SDK's own transport.
const GCS_DEADLINE_MS = (() => {
  const ms = Number(process.env.GCS_DEADLINE_MS || 15_000);
  return Number.isFinite(ms) && ms > 0 ? ms : 15_000;
})();

function withDeadline<T>(p: Promise<T>, what: string, ms = GCS_DEADLINE_MS, peer = 'GCS'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${peer} deadline exceeded after ${ms}ms: ${what} never answered`)),
      ms,
    );
    timer.unref?.();
    p.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}


/**
 * The hosted saved-game store's bucket (src/server/accountGameStore.ts, which
 * makes no GCS call of its own): @google-cloud/storage, every call under
 * `withDeadline`.
 */
function gcsAccountBucket(): AccountBucket {
  const bucket = import('@google-cloud/storage').then(({ Storage }) => new Storage().bucket(GCS_BUCKET!));
  const notFound = (err: unknown) => (err as { code?: unknown })?.code === 404;
  return {
    async stat(name) {
      try {
        const [meta] = await withDeadline((await bucket).file(name).getMetadata(), `${name} getMetadata()`);
        if (meta.generation == null) throw new Error(`${name} metadata carried no generation`);
        const custom = Object.entries((meta.metadata ?? {}) as Record<string, unknown>).filter(([, v]) => typeof v === 'string');
        return { generation: String(meta.generation), metadata: Object.fromEntries(custom) as Record<string, string> };
      } catch (err) { if (notFound(err)) return null; throw err; }
    },
    async read(name, generation) {
      try {
        const [content] = await withDeadline((await bucket).file(name, { generation }).download(), `${name} download()`);
        return content.toString('utf-8');
      } catch (err) { if (notFound(err)) return null; throw err; }
    },
    async write(name, body, ifGenerationMatch, metadata) {
      const file = (await bucket).file(name);
      await withDeadline(file.save(body, {
        contentType: 'application/json', resumable: false, validation: false, metadata: { metadata },
        timeout: 30_000, preconditionOpts: { ifGenerationMatch },
      }), `${name} save()`);
      const generation = file.metadata?.generation; // OUR write's, off the upload response (as uploadDbToGcs)
      return generation != null ? String(generation) : null;
    },
    // One page per call, each under its own deadline: never every object at once (Sweep 30).
    // With `fields` set, storage v7 hands back the raw JSON items (no File objects):
    // `metadata` is then the object's custom metadata itself.
    async list(prefix, pageToken) {
      const [files, next] = await withDeadline((await bucket).getFiles({
        prefix, autoPaginate: false, maxResults: 1000, fields: 'items(name,metadata),nextPageToken', ...(pageToken ? { pageToken } : {}),
      }), `${prefix}* list page`);
      const items = files as unknown as { name: string; metadata?: Record<string, string> }[];
      return {
        items: items.map((f) => ({ name: f.name, metadata: f.metadata ?? {} })),
        next: (next as { pageToken?: string } | null | undefined)?.pageToken ?? null,
      };
    },
  };
}

const ACCOUNT_GAMES_MAX_BYTES = (() => { const n = Number(process.env.ACCOUNT_GAMES_MAX_BYTES || 2 * 1024 * 1024); return Number.isFinite(n) && n > 0 ? n : 2 * 1024 * 1024; })();
const ACCOUNT_GAMES_CACHE_BYTES = 16 * 1024 * 1024;
const formatCap = (n: number) => (n % 1048576 === 0 ? `${n / 1048576} MB` : n % 1024 === 0 ? `${n / 1024} KB` : `${n} bytes`);
const ACCOUNT_GAMES_FULL = `Saved games for this account exceeded the ${formatCap(ACCOUNT_GAMES_MAX_BYTES)} limit. Delete a saved game to make room, then save again.`;

/** What a hosted game route answers, decided inside the object's write. */
type RouteOutcome = { status: number; body: unknown };
/** The objects an account's games live in: its own, then any duplicate account folded into it (dedupeAccounts). */
const accountKeys = (u: User): string[] => [u.id, ...(u.mergedFrom ?? []).filter((k) => k !== u.id)];
/**
 * The account's games without the FIRST copy of `gameId`, or null when there is none. One DELETE is
 * one copy, as on the file-backed route: the migration keeps legacy rows that share an id but differ
 * as separate rows (accountGameStore's `id#k:` identities), and must not lose the others to one
 * request (Sweep 32).
 */
function withoutFirstGame(games: readonly SavedGame[], gameId: string): SavedGame[] | null {
  const i = games.findIndex((g) => g.id === gameId);
  return i === -1 ? null : games.filter((_, k) => k !== i);
}
function accountGamesUnavailable(res: express.Response, err: unknown, error: string): express.Response {
  console.error(`Saved-game store: ${err instanceof Error ? err.message : String(err)}`);
  res.setHeader("Retry-After", "30");
  return res.status(503).json({ error });
}

/**
 * A tombstone on a LIVE account's object means its deletion was confirmed (a
 * valid code reached delete-confirm, which tombstones before it removes the
 * rows) but did not finish: a tombstone write past its deadline that landed
 * anyway, or a db.json write lost to a scale-in. Finish it — every row the
 * deletion covers goes and every object they own is tombstoned — rather than
 * leave an account that signs in but can never save (Sweep 18, finding 2).
 */
async function finishAccountDeletion(user: User): Promise<void> {
  const key = emailKey(user.email);
  const ids = await tombstoneAccounts((u) => u.id === user.id || emailKey(u.email) === key);
  const db = loadDB(); // after the awaits: other routes committed meanwhile (#208)
  saveDB({ users: db.users.filter((u) => !ids.has(u.id)), games: db.games });
  console.warn(`Finished an interrupted account deletion (its saved-game objects were already tombstoned): ${[...ids].join(", ")}`);
}
async function accountWasDeleted(res: express.Response, user: User): Promise<express.Response> {
  try {
    await finishAccountDeletion(user);
  } catch (err) {
    return accountGamesUnavailable(res, err, "Saved games are temporarily unavailable. Please try again shortly.");
  }
  return res.status(401).json({ error: "This account has been deleted." });
}

/**
 * The objects of the accounts a merge removed: each one's own and its folded
 * duplicates' (Sweep 24), bar any key a surviving account still reaches. An
 * account that survived is never removed, whatever its record lost (Sweep 25:
 * a merge that dropped its `mergedFrom` must not destroy its aliases' games).
 */
function removedAccountKeys(before: readonly { id: string; keys: readonly string[] }[], after: readonly User[]): string[] {
  const left = new Set(after.flatMap((u) => [u.id, ...(u.mergedFrom ?? [])]));
  return before.filter((b) => !left.has(b.id)).flatMap((b) => b.keys).filter((k) => !left.has(k));
}

/**
 * Tombstones the objects of every account `matches` picks, own and folded,
 * reading the accounts again after each await: a sync during it can bring in
 * a fold or a duplicate row the first read lacked, and no game may outlive
 * the account under an alias (Sweep 24). Resolves to the ids it covered as of
 * its last read, with no await after it.
 */
async function tombstoneAccounts(matches: (u: User) => boolean): Promise<Set<string>> {
  const covered = new Set<string>();
  for (;;) {
    const users = loadDB().users.filter(matches);
    const keys = users.flatMap(accountKeys).filter((k) => !covered.has(k));
    if (keys.length === 0) return new Set(users.map((u) => u.id));
    for (const k of keys) covered.add(k);
    await accountGames!.removeAll(keys);
  }
}

/** Hosted only (GCS, not desktop): the desktop and the no-bucket server keep every game in db.json, unchanged. */
const accountGames = !process.env.ELECTRON_USER_DATA_PATH && GCS_BUCKET
  ? createAccountGameStore<SavedGame>({
    bucket: gcsAccountBucket(), capBytes: ACCOUNT_GAMES_MAX_BYTES, freshMs: 2_000, cacheBytes: ACCOUNT_GAMES_CACHE_BYTES,
    now: () => performance.now(), log: (msg) => console.error(msg),
  })
  : null;

/**
 * The ONE reader of the bucket's db.json, for boot, re-sync and the 412 retry.
 * Metadata first, then a download BOUND to that generation (`download()`
 * ignores `preconditionOpts` in @google-cloud/storage 7, so content and a
 * separate generation could straddle a concurrent write — CodeRabbit, PR #85).
 * Shape-checked by the same `normalizeDbShape` the local path uses: the boot
 * branch used to `JSON.parse` straight into `inMemoryDb`, so `users:[null]`
 * 500'd every auth route, and a legacy `{games:[...]}` threw AFTER the
 * generation was adopted, so the first save replaced the bucket with an
 * empty database (BLUE-LOOP-CLOUD-22, hit a).
 */
async function readGcsDb(unlessGeneration: string | null = null): Promise<{ db: DB; generation: string; lineage: string } | 'unchanged' | null> {
  const { Storage } = await import('@google-cloud/storage');
  const file = new Storage().bucket(GCS_BUCKET!).file('db.json');
  let meta: { generation?: string | number; metadata?: Record<string, unknown> } = {}, content: Buffer | null = null;
  // One metadata GET per read (404 = no object). The download is bound to that
  // generation; a peer write in between makes it 404 (buckets keep only the
  // live generation), so re-read once rather than fail the re-check.
  for (let attempt = 0; content === null; attempt++) {
    try {
      [meta] = await withDeadline(file.getMetadata(), 'db.json getMetadata()');
    } catch (err: any) {
      if (err?.code === 404) return null;
      throw err;
    }
    if (unlessGeneration !== null && meta.generation != null && String(meta.generation) === unlessGeneration) return 'unchanged';
    try {
      [content] = await withDeadline(file.bucket.file('db.json', { generation: meta.generation }).download(), 'db.json download()');
    } catch (err: any) {
      if (err?.code !== 404 || attempt >= 1) throw err;
    }
  }
  let db: DB;
  try {
    db = normalizeDbShape(JSON.parse(content.toString('utf-8')), `gs://${GCS_BUCKET}/db.json`);
  } catch (err) {
    blockGcsStore(err instanceof Error ? err.message : String(err));
    throw err;
  }
  if (meta.generation == null) throw new Error('db.json metadata carried no generation');
  const { lineage } = meta.metadata ?? ({} as Record<string, unknown>);
  return { db, generation: String(meta.generation), lineage: typeof lineage === 'string' && lineage !== '' ? lineage : LEGACY };
}

/**
 * Which history db.json holds: custom metadata on every upload, minted by the
 * upload that CREATES the object and kept by every write after (GCS's own
 * generation and timeCreated change on every write). A remote under another id
 * was born after our read without our rows (lifecycle delete, then a fresh
 * instance's sign-up), so their absence is no deletion (S18-1): we union and
 * write back. Unstamped objects read as 'legacy', the id their writers keep.
 * A restored generation keeps its id, so it still rolls back; an uploaded file
 * carries none. ponytail: a deliberate wipe or edit-by-upload needs the service
 * stopped (a live instance may write its rows back into the new object).
 */
const LEGACY = 'legacy';
let gcsLineage = LEGACY; // of gcsBaselineDb; set by every read and landed upload

// In-process intervals (freshness, drain, cooldown, rate windows) run on the
// monotonic clock: a wall-clock step backward locked clients out past their
// window, and one forward cut the SIGTERM drain short (sweep 17). Persisted or
// cross-instance times (token exp, code expiry) stay on Date.now().
const GCS_FRESH_MS = 2_000; // see requireGcsStore
let gcsFreshUntil = 0;

/**
 * Set when the bucket's db.json was READ but is not a database we can trust.
 * Exiting would crash-loop the whole site (max-instances=1, scale to zero)
 * for a fault only the DB routes share, so the process keeps serving static,
 * report and download routes; the DB routes answer 503 and the pump never
 * writes, so the bytes stay in the bucket for the operator. Cleared only by a
 * restart after the object is repaired.
 */
let gcsStoreBlocked: string | null = null;
function blockGcsStore(reason: string): void {
  gcsStoreBlocked = reason;
  console.error(`GCS store BLOCKED for this process: ${reason.replace(/\.$/, '')}. Account and saved-game routes answer 503 and nothing `
    + `is written to the bucket; repair or restore gs://${GCS_BUCKET}/db.json, then restart the service.`);
}

/**
 * Establish what is on GCS: adopt it as the baseline and fold the process's
 * own state in (a no-op at boot). Throws on any failure, leaving
 * `gcsGeneration` null so every writer re-syncs first. `loadDB()` is read
 * AFTER the awaits: routes commit meanwhile, and merging an older snapshot
 * wrote it back over them (#208).
 */
let gcsAckEpoch = 0; // bumped when an upload of ours lands

/**
 * Verified accounts of a db.json read whose legacy rows a migration may have written into their
 * objects, with that read's lineage. A migration that failed partway, or whose read was dropped,
 * wrote objects for accounts this process may never have held; the next adopted merge counts them
 * as held, so one deleted meanwhile (by a previous revision, mid-rollover) has its object tombstoned
 * instead of left where no account reaches it (Sweep 33). Only within the same lineage: absence
 * from another lineage (a restored db.json) proves no deletion. Cleared once a merge is adopted.
 */
const migratedAccounts = new Map<string, { lineage: string; keys: string[] }>();
function noteMigratedAccounts(seen: Map<string, { lineage: string; keys: string[] }>, users: readonly User[], games: readonly SavedGame[], lineage: string): void {
  const owners = new Set(games.map((g) => g.userId));
  for (const u of users) if (u.isVerified && accountKeys(u).some((k) => owners.has(k))) seen.set(u.id, { lineage, keys: accountKeys(u) });
}
/** Verified accounts this process held, plus those a migration of this lineage wrote objects for, with the objects they reach. */
function heldAccounts(local: readonly User[], seen: ReadonlyMap<string, { lineage: string; keys: string[] }>, lineage: string): { id: string; keys: string[] }[] {
  const held = new Map(local.filter((u) => u.isVerified).map((u) => [u.id, accountKeys(u)] as const));
  for (const [id, v] of seen) if (v.lineage === lineage) held.set(id, [...new Set([...(held.get(id) ?? []), ...v.keys])]);
  return [...held].map(([id, keys]) => ({ id, keys }));
}

async function syncFromGcs(ifChanged = false): Promise<void> {
  const epoch = gcsAckEpoch;
  const remote = await readGcsDb(ifChanged ? gcsGeneration : null);
  gcsFreshUntil = performance.now() + GCS_FRESH_MS;
  // An upload of ours landed while this read was in flight, so the read may
  // predate it: merged, it restored deleted games and accounts and moved the
  // generation back (sweep 2). Our acked state is at least as new; drop the
  // read. Anything a peer wrote meanwhile arrives by 412 merge or next re-check.
  if (remote === 'unchanged') return;
  // Legacy games in db.json (written before per-account objects, or by a
  // previous revision still serving during a rollover) move into their
  // accounts' objects BEFORE this generation is adopted: once adopted, our next
  // upload writes `games: []` over it, so a row must already be verified in its
  // object by then. A failure throws here, the generation stays unadopted and
  // the legacy rows stay in db.json; the next read migrates again, adding only
  // what is missing (see `migrate`).
  let migrated = false, legacyKept: SavedGame[] = [];
  if (accountGames && remote !== null && remote.db.games.length > 0) {
    noteMigratedAccounts(migratedAccounts, remote.db.users, remote.db.games, remote.lineage);
    const m = await accountGames.migrate(remote.db.games, remote.generation);
    console.log(`Migrated ${m.rows} legacy game row(s) from db.json into ${m.accounts} per-account object(s) `
      + `(${m.added} written by this run, the rest already there; every row written read back byte-identical).`);
    if (m.conflicts.length > 0) {
      console.warn(`Migration: ${m.conflicts.length} legacy row(s) not applied as they stand in db.json (the account's object `
        + `stands, the account is deleted, or its object is blocked): ${m.conflicts.slice(0, 20).join(', ')}`);
    }
    migrated = true;
    legacyKept = m.kept; // rows of a blocked account's object: they stay in db.json
  }
  if (gcsAckEpoch !== epoch) return;
  if (remote === null) {
    gcsBaselineDb = { users: [], games: [] };
    gcsGeneration = '0'; // GCS's own "must not exist yet" precondition
    // Our rows now live only in this process: write them back now, not at the
    // next route write, which a scale-in may never see.
    if (loadDB().users.length + loadDB().games.length > 0) scheduleGcsSave();
    return;
  }
  // Hosted, db.json holds accounts only: its games now live in their objects
  // (bar the rows of an account whose object is blocked, kept as they were).
  const remoteDb: DB = accountGames ? { users: remote.db.users, games: legacyKept } : remote.db;
  // Verified accounts this process held (or a migration wrote objects for), with the objects they reach, to see which the merge removes.
  const heldBefore = accountGames ? heldAccounts(loadDB().users, migratedAccounts, remote.lineage) : [];
  const baseline = jsonClone(remoteDb) as DB; // routes mutate records in place; the baseline must not follow
  const descends = gcsBaselineDb === null || remote.lineage === gcsLineage;
  // `gcsUnackedDb`: an upload we gave up on may still have landed; merged
  // without it, a game created in it and deleted since came back (main too).
  applyMergedDb(unionMergeDb(remoteDb, loadDB(), gcsBaselineDb, gcsUnackedDb, descends));
  if (accountGames) {
    // An account the merge removed was deleted on another instance or revision
    // (a folded duplicate is kept as an alias, not removed). A previous
    // revision deleting it during a rollover never tombstoned its objects:
    // do it here, so its games do not outlive it.
    // Owed until they land: a failure is retried by the next sync, not forgotten.
    accountGames.tombstoneEventually(removedAccountKeys(heldBefore, loadDB().users));
    migratedAccounts.clear(); // every account they named is now held, or removed and owed its tombstone
  }
  gcsBaselineDb = baseline;
  gcsGeneration = remote.generation;
  gcsLineage = remote.lineage;
  // The rows the remote lacked live only in this process until written back;
  // a migrated legacy array is cleared by the same write; so are folds the
  // remote lost (keepFolds restored them here only: Sweep 26).
  if (!descends || migrated || (accountGames && foldsRemoteLacks(loadDB().users, remote.db.users))) scheduleGcsSave();
}

/** One sync at a time: the gate, the refresh and the pump share it. */
let gcsSyncInFlight: Promise<void> | null = null;
function syncShared(ifChanged = false): Promise<void> {
  gcsSyncInFlight ??= syncFromGcs(ifChanged).finally(() => { gcsSyncInFlight = null; });
  return gcsSyncInFlight;
}

/**
 * Hosted DB routes serve only a store this process has READ. After a failed
 * boot read, `inMemoryDb` is an empty stand-in: a real user got 401 from it
 * and could register their own email a second time (hit b). Once read, the
 * copy is re-checked at most every GCS_FRESH_MS (one metadata GET; a download
 * only when the generation moved): in a rollover the new instance never saw
 * the old one's later writes until it wrote itself, so a saved game or a new
 * account stayed invisible there without bound (sweep 1). A re-check holds a
 * request at most 2s (it finishes in the background); a failed one serves the
 * copy it has and backs off 30s; a blocked store is an honest 503.
 */
function requireGcsStore(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (process.env.ELECTRON_USER_DATA_PATH || !GCS_BUCKET) return next();
  // One wait budget per request: the account's games re-check (see
  // `accountGames.snapshot`) spends what this one left, so a slow GCS costs
  // about 2s in total, not 2s per object.
  res.locals.gcsWaitUntil = performance.now() + 2_000;
  const unavailable = () => {
    res.setHeader('Retry-After', '30');
    res.status(503).json({ error: 'Accounts and saved games are temporarily unavailable. Please try again shortly.' });
  };
  if (gcsStoreBlocked) return unavailable();
  const unread = gcsGeneration === null;
  // Not skipped while the pump is busy: in backoff it can stay busy for the
  // whole outage, and reads went stale with it (sweep 4). A re-check during an
  // upload is safe: that upload's precondition then 412s and it re-merges.
  if (!unread && performance.now() < gcsFreshUntil) return next();
  if (!unread) gcsFreshUntil = performance.now() + GCS_FRESH_MS;
  const sync = syncShared(!unread);
  const waited = unread ? sync : Promise.race([sync, new Promise<void>((r) => setTimeout(r, 2_000).unref?.())]);
  waited.then(
    () => (gcsGeneration !== null && !gcsStoreBlocked ? next() : unavailable()),
    (err) => {
      console.error(`GCS ${unread ? 'read' : 're-check'} before serving a DB route failed:`, err);
      if (unread || gcsStoreBlocked) return unavailable();
      gcsFreshUntil = performance.now() + 30_000; // serve the copy we have; retry the re-check later
      next();
    },
  );
  if (!unread) sync.catch(() => { gcsFreshUntil = performance.now() + 30_000; }); // a re-check that outlived the wait
}

// Load DB once at startup: GCS in Cloud Run, local file in Electron/dev.
// Returns `false` when `loadDBFromFile` refused to load an unrecoverable
// db.json shape (RED-DESKTOP-6/001) — the failure has already been reported
// (standalone: `process.exit(1)`; packaged: the startup-blocked dialog via
// `reportDesktopLockFailure`), so the caller (`startServer`) must stop before
// ever calling `app.listen`, exactly like `acquireDesktopLock`'s own contract.
async function initDB(): Promise<boolean> {
  if (process.env.ELECTRON_USER_DATA_PATH) {
    const db = loadDBFromFile();
    if (db === null) return false;
    inMemoryDb = db;
  } else if (GCS_BUCKET) {
    // A read failure keeps the S60 fallback (boot and serve), but the store is
    // then UNREAD: `requireGcsStore` makes the DB routes sync or 503 rather
    // than answer from an empty stand-in (hit b). A MALFORMED object blocks
    // the store for this process instead of exiting — see `gcsStoreBlocked`.
    inMemoryDb = { users: [], games: [] }; // the merge target; stays empty (and unread) if the read fails
    try {
      await syncFromGcs();
      console.log(`DB loaded from GCS bucket "${GCS_BUCKET}": ${inMemoryDb.users.length} users (saved games: one object per account under ${ACCOUNT_GAMES_PREFIX})`);
      accountGames?.knownOwners(); // start the one listing the pending-row sweep needs
    } catch (err) {
      if (!gcsStoreBlocked) console.error('Error loading DB from GCS; DB routes will retry the read before serving:', err);
    }
  } else {
    const db = loadDBFromFile();
    if (db === null) return false;
    inMemoryDb = db;
  }
  return true;
}

// Returns the in-memory DB (always synchronous after initDB resolves)
/**
 * JSON.parse(JSON.stringify(v)), without copying a single string: strings are
 * immutable, so the GCS baseline can share them with the live store. A parsed or
 * structuredClone'd baseline was a second full copy of db.json on the heap; with
 * the upload's own copies, four copies OOM'd a 128 MB heap at ~23 MB (S14-1).
 */
function jsonClone(v: unknown): any {
  if (v !== null && typeof v === "object" && typeof (v as { toJSON?: unknown }).toJSON === "function") return jsonClone((v as { toJSON: () => unknown }).toJSON());
  if (Array.isArray(v)) return v.map((x) => (x === undefined || typeof x === "function" || typeof x === "symbol" ? null : jsonClone(x)));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined && typeof x !== "function" && typeof x !== "symbol") out[k] = jsonClone(x);
    return out;
  }
  return typeof v === "number" ? (Number.isFinite(v) ? v + 0 : null) : v; // -0 -> 0, NaN/Infinity -> null
}

function loadDB(): DB {
  return inMemoryDb ?? { users: [], games: [] };
}

/**
 * Union-merge two DB snapshots by id, after a GCS write lost a generation
 * race to another instance. `remote` is the state we just re-downloaded
 * (the OTHER instance's write); `local` is what THIS instance was about to
 * upload; `baseline` is what this instance last knew to be true on GCS
 * (from `initDB` or its own last successful write).
 *
 * WHY UNION-BY-ID WITH "LOCAL WINS ON COLLISION": neither `User` nor
 * `SavedGame` carries an `updatedAt` field (checked: `interface User`/
 * `SavedGame` in this file have neither), so there is no timestamp to
 * arbitrate a genuine same-id conflict. In practice a same-id collision
 * needs the SAME record edited by two instances in the same short window —
 * rare. The dominant, realistic case this exists for is the one
 * round3/findings/RED-DESKTOP-3/003-cloud-gcs-save-races.md's own
 * reproduction plan describes: each instance handling a DIFFERENT save
 * (disjoint ids), where union recovers BOTH regardless of which id "wins."
 *
 * WHY `baseline` MATTERS — DELETIONS: a plain union of `remote` and `local`
 * would RESURRECT a record this process just deleted (present in `local`'s
 * absence, but the OTHER instance's `remote` copy — which never saw the
 * delete — still has it). An id present in `baseline` but absent from
 * `local` was deleted by THIS process since it last synced; excluding it
 * from both sides of the union honors that deletion even though `remote`
 * doesn't know about it yet.
 */
/**
 * An account changed on BOTH instances since the last read: keep one side's
 * WHOLE record, never a field mix. Mixing verified an attacker's re-register
 * password (owner verified on X, attacker re-registered on Y); plain local-wins
 * reverted a peer's acked password reset (sweep 4). A credential rotation
 * wins; two rotations keep the one GCS already holds (first landed, as on one
 * instance); then verified; then local. A code used up on either side stays
 * so; failed attempts on one code add up to the lockout.
 */
/**
 * Folds never unfold. A record that comes back without the `mergedFrom` this
 * side knew (a previous revision's merge copies the winning record whole)
 * keeps those aliases: hosted, the folded account's games are reached only
 * through them (Sweep 25).
 */
function keepFolds(users: User[], known: readonly User[]): User[] {
  const folds = new Map<string, Set<string>>();
  for (const u of known) for (const k of u.mergedFrom ?? []) folds.set(u.id, (folds.get(u.id) ?? new Set()).add(k));
  return users.map((u) => {
    const all = new Set([...(u.mergedFrom ?? []), ...(folds.get(u.id) ?? [])]);
    return all.size === (u.mergedFrom?.length ?? 0) ? u : { ...u, mergedFrom: [...all] };
  });
}

/** Whether these accounts carry a fold the remote copy of the same account lacks (one to write back). */
function foldsRemoteLacks(users: readonly User[], remote: readonly User[]): boolean {
  const theirs = new Map(remote.map((u) => [u.id, new Set(u.mergedFrom ?? [])]));
  return users.some((u) => (u.mergedFrom ?? []).some((k) => !theirs.get(u.id)?.has(k)));
}

function pickAccount(mine: User, theirs: User, was: User): User {
  const tv = (u: User) => u.tokenVersion ?? 0;
  const rank = (u: User) => [tv(u), u.isVerified ? 1 : 0]; // a reset, then verified
  const d = rank(theirs).map((v, i) => v - rank(mine)[i]).find((v) => v !== 0) ?? 0;
  const theirsWins = (tv(theirs) === tv(mine) && tv(mine) > tv(was)) || d > 0; // two resets: first landed
  const win = (theirsWins ? theirs : mine) as unknown as Record<string, unknown>;
  const lose = (theirsWins ? mine : theirs) as unknown as Record<string, unknown>, base = was as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...win };
  // The accounts folded into this one stay folded whichever record wins: hosted,
  // their games are reached only through `mergedFrom` (per-account objects).
  const folded = [...new Set([...(mine.mergedFrom ?? []), ...(theirs.mergedFrom ?? []), ...(was.mergedFrom ?? [])])];
  if (folded.length > 0) out.mergedFrom = folded;
  for (const f of Object.values(CODE_FIELDS)) {
    // A code the loser issued (and mailed) while the winner issued none stays
    // usable, as if issued after the winner's change (sweep 4).
    const fresh = (u: Record<string, unknown>) => !!u[f.code] && u[f.code] !== base[f.code];
    if (fresh(lose) && !fresh(win)) {
      for (const k of [f.code, f.expires, f.attempts]) out[k] = lose[k];
      continue;
    }
    const spent = () => {
      out[f.code] = f.code === "verificationCode" ? "" : undefined;
      out[f.expires] = f.code === "verificationCode" ? 0 : undefined;
      out[f.attempts] = undefined;
    };
    if (!win[f.code] || base[f.code] !== win[f.code]) continue; // no code, or a fresh one: the winner's stands
    if (!lose[f.code]) { spent(); continue; } // the other side used it up
    if (lose[f.code] !== win[f.code]) continue; // the other side issued a new one: the winner's stands
    const n = (u: Record<string, unknown>) => Number(u[f.attempts] ?? 0);
    const attempts = n(base) + Math.max(0, n(win) - n(base)) + Math.max(0, n(lose) - n(base));
    if (attempts >= MAX_CODE_ATTEMPTS) spent(); else out[f.attempts] = attempts || undefined;
  }
  return JSON.parse(JSON.stringify(out)) as User;
}

function unionMergeDb(remote: DB, local: DB, baseline: DB | null, unacked: DB | null = null, descends = true): DB {
  // THREE-way, not two (BLUE-LOOP-CLOUD-22, hit c): a stale instance's
  // untouched copy of a record another instance DELETED (delete-confirm) or
  // CHANGED (a reset's hash and tokenVersion) used to overwrite that. `unacked`
  // is what uploads we gave up on carried: they may have landed, so their ids
  // count as "known remotely" for deletions made HERE — never as proof of a
  // remote deletion or edit (they may not have landed; data loss is worse).
  const merge = <T extends { id: string }>(r: T[], l: T[], b: T[], u: T[], pick?: (mine: T, theirs: T, was: T) => T): T[] => {
    const base = new Map(b.map((x) => [x.id, x]));
    const sent = new Map(u.map((x) => [x.id, x]));
    const inLocal = new Set(l.map((x) => x.id));
    const inRemote = new Set(r.map((x) => x.id));
    const out = new Map<string, T>();
    for (const x of r) if (inLocal.has(x.id) || !(base.has(x.id) || sent.has(x.id))) out.set(x.id, x);
    for (const x of l) {
      const was = base.get(x.id);
      // A remote born without our rows (see gcsLineage) is no evidence of a
      // deletion or an edit: our row stands (pickAccount arbitrates accounts).
      if (descends && was !== undefined && !inRemote.has(x.id)) continue; // deleted remotely
      // Unchanged here since the baseline: remote's copy stands.
      if (descends && was !== undefined && isDeepStrictEqual(JSON.parse(JSON.stringify(x)), was)) continue;
      const theirs = out.get(x.id);
      const both = pick && was !== undefined && theirs !== undefined && !isDeepStrictEqual(theirs, was);
      out.set(x.id, both ? pick(x, theirs, was) : x); // new or changed here: local wins a same-id collision
    }
    return [...out.values()];
  };
  const users = keepFolds(merge(remote.users, local.users, baseline?.users ?? [], unacked?.users ?? [], pickAccount), [...local.users, ...(baseline?.users ?? [])]);
  const kept = new Set(users.map((u) => u.id));
  // A folded duplicate is not a deleted account: its games follow the alias.
  const alias = new Map(users.flatMap((u) => (u.mergedFrom ?? []).map((from) => [from, u.id] as const)));
  const known = [...(baseline?.users ?? []), ...(unacked?.users ?? [])].map((u) => u.id);
  const goneUsers = new Set(known.filter((id) => !kept.has(id) && !alias.has(id)));
  const games = merge(remote.games, local.games, baseline?.games ?? [], unacked?.games ?? [])
    .map((g) => (alias.has(g.userId) ? { ...g, userId: alias.get(g.userId)! } : g))
    .filter((g) => !goneUsers.has(g.userId));
  // Against a store born without our rows, the accounts we had read are the
  // established ones: a sign-up there that took one's email or name yields.
  return dedupeAccounts({ users, games }, descends || !baseline?.users.length ? remote : baseline);
}

/**
 * Two instances in a rollover each checked "is this email/username free?"
 * against their own memory, so a merge could hold two accounts for one email
 * (the second could neither verify nor log in) or one username. Only pairs
 * involving an account this process ADDED (absent from `remote`) are touched;
 * duplicates GCS already held together stay as they are. Same email: one
 * account survives (verified first, then GCS's) and the other's games move to
 * it — the mailbox owns both. Same username only: two people, so the added
 * one is renamed, never merged.
 */
function dedupeAccounts(db: DB, remote: DB): DB {
  const onGcs = new Set(remote.users.map((u) => u.id));
  const byEmail = new Map<string, User>();
  const movedTo = new Map<string, string>();
  for (const u of [...db.users].sort((a, b) => Number(onGcs.has(b.id)) - Number(onGcs.has(a.id)))) {
    const held = byEmail.get(emailKey(u.email));
    if (!held || (onGcs.has(held.id) && onGcs.has(u.id))) { if (!held) byEmail.set(emailKey(u.email), u); continue; }
    const [keep, drop] = !held.isVerified && u.isVerified ? [u, held] : [held, u];
    movedTo.set(drop.id, keep.id);
    for (const [from, to] of movedTo) if (to === drop.id) movedTo.set(from, keep.id);
    byEmail.set(emailKey(u.email), keep);
  }
  // The kept account records what it absorbed, so a game the other instance
  // saves for the folded id before it learns of the fold still finds a home.
  const absorbed = new Map<string, string[]>();
  for (const [from, to] of movedTo) {
    const was = db.users.find((u) => u.id === from)?.mergedFrom ?? [];
    absorbed.set(to, [...(absorbed.get(to) ?? []), from, ...was]);
  }
  const kept = db.users.filter((u) => !movedTo.has(u.id))
    .map((u) => (absorbed.has(u.id) ? { ...u, mergedFrom: [...new Set([...(u.mergedFrom ?? []), ...absorbed.get(u.id)!])] } : u));
  const taken = new Set(kept.filter((u) => onGcs.has(u.id)).map((u) => usernameKey(u.username)));
  const renamed = new Map<string, string>();
  for (const u of kept.filter((k) => !onGcs.has(k.id))) {
    const name = taken.has(usernameKey(u.username)) ? `${clampGraphemeSafe(u.username.trim(), 33)}-${u.id.slice(-6)}` : u.username;
    taken.add(usernameKey(name));
    if (name !== u.username) renamed.set(u.id, name);
  }
  if (movedTo.size === 0 && renamed.size === 0) return db;
  console.warn(`Account merge: ${movedTo.size} duplicate-email account(s) folded into the kept one `
    + `(${[...movedTo].map(([from, to]) => `${from}->${to}`).join(', ')}); ${renamed.size} username(s) made unique.`);
  return {
    users: kept.map((u) => (renamed.has(u.id) ? { ...u, username: renamed.get(u.id)! } : u)),
    games: db.games.map((g) => (movedTo.has(g.userId) ? { ...g, userId: movedTo.get(g.userId)! } : g)),
  };
}

/**
 * Publish a merged DB as the process's shared state — MUTATING the CURRENT
 * `inMemoryDb` object's properties, never reassigning `inMemoryDb` to a
 * different object.
 *
 * WHY THIS MATTERS, CONCRETELY: every route handler does
 * `const db = loadDB(); ...mutate db in place...; saveDB(db);`, capturing a
 * REFERENCE to whatever `inMemoryDb` was at the START of that request.
 * `saveDB` in turn does `inMemoryDb = db` — a no-op reassignment in the
 * ORDINARY case, because `db` already IS `inMemoryDb`. If a merge here
 * instead reassigned `inMemoryDb` to a BRAND NEW object, any handler still
 * mid-flight holding the OLDER reference would, on its own next `saveDB`
 * call, silently overwrite `inMemoryDb` back to its stale copy — undoing
 * the merge. Caught this exact interleaving in this round's own
 * integration test: a registration handler's first save (adding a user)
 * triggered a merge with pre-existing remote content; its second save (on
 * the SAME stale `db` reference, removing that user again after the SMTP
 * step failed) then overwrote the merge, silently re-erasing the
 * pre-existing remote game a second time. Mutating in place means that
 * handler's `db` reference IS the merged object, so its own filter/save
 * only ever removes what it meant to remove.
 */
function applyMergedDb(merged: DB): DB {
  const target = inMemoryDb ?? { users: [], games: [] };
  target.users = merged.users;
  target.games = merged.games;
  inMemoryDb = target;
  dbBytes = -1;
  return target;
}

/**
 * Upload the CURRENT `db` snapshot to GCS with a generation precondition,
 * re-downloading/merging/retrying once on a conflict.
 *
 * WHY `resumable: false, validation: false`: `db.json` is at most a few
 * hundred KB (never the ~120MB the DMG download path deals with), so the
 * resumable-session protocol (POST to open a session, PUT the bytes to the
 * returned Location) buys nothing here and would need a materially more
 * complex fake-GCS harness to test; the simple multipart upload does the
 * same job in one request. `validation: false` skips the client's own MD5
 * round-trip check — reasonable for a same-connection HTTPS upload where
 * TCP/TLS already guarantee byte-level integrity end to end, and it is what
 * the fake-GCS integration test also mocks against.
 */
async function uploadDbToGcs(): Promise<void> {
  // Never write over state this process has not read: a failed boot read
  // leaves `gcsGeneration` null, and an unconditional save would replace the
  // bucket with the empty stand-in (CodeRabbit). Throws on any failure; the
  // pump owns retrying.
  if (gcsGeneration === null) await syncShared();
  const { Storage } = await import('@google-cloud/storage');
  const file = new Storage().bucket(GCS_BUCKET!).file('db.json');
  for (let attempt = 0; ; attempt++) {
    if (gcsStoreBlocked) return;
    // The CURRENT state, serialized at send time: routes commit while this
    // awaits, and uploading an older snapshot wrote it back over them (#208).
    const bodyStr = JSON.stringify(loadDB(), null, 2);
    dbBytes = Buffer.byteLength(bodyStr); // exact at send time; later writes add their deltas
    const sent = jsonClone(loadDB()); // what bodyStr carries, sharing the store's strings: not a second full copy
    // A create is a new history, even ours re-created after a 404: a peer that
    // read writes it never saw must not take their absence as deletions.
    const stamp = gcsGeneration === '0' ? crypto.randomUUID() : gcsLineage;
    try {
      await withDeadline(file.save(bodyStr, {
        contentType: 'application/json', resumable: false, validation: false,
        metadata: { metadata: { lineage: stamp } },
        // A query parameter, not a local deadline; `withDeadline` is that.
        timeout: 30_000,
        preconditionOpts: { ifGenerationMatch: gcsGeneration! },
      }), 'db.json save()');
      // The generation of OUR write, off the upload response itself, never a
      // follow-up getMetadata() that could adopt another writer's (CodeRabbit).
      const generation = file.metadata?.generation;
      gcsGeneration = generation != null ? String(generation) : null;
      gcsBaselineDb = sent; // a real copy, not a live reference
      gcsLineage = stamp;
      gcsUnackedDb = null; // an older write can no longer land: its precondition is now stale
      gcsAckEpoch += 1;
      return;
    } catch (err: any) {
      // Anything but a definite refusal (a deadline, a reset socket) may still
      // have landed; `unionMergeDb` needs to know what it carried.
      if (err?.code !== 412) gcsUnackedDb = overlayDb(gcsUnackedDb ?? { users: [], games: [] }, sent);
      if (err?.code !== 412 || attempt >= 2) throw err;
      // Someone else wrote first: merge their state, retry. A sync already in
      // flight may predate their write, so run a fresh one after it.
      await gcsSyncInFlight?.catch(() => {});
      await syncShared();
    }
  }
}

let gcsUploadInFlight = false;
let gcsSaveRequested = false;
let gcsPumpDone: Promise<void> = Promise.resolve();
let gcsUnackedDb: DB | null = null;
const overlayDb = (a: DB, b: DB): DB => ({
  users: [...new Map([...a.users, ...b.users].map((u) => [u.id, u] as const)).values()],
  games: [...new Map([...a.games, ...b.games].map((g) => [g.id, g] as const)).values()],
});
let wakeGcsPump: (() => void) | null = null;

/**
 * Serialize and COALESCE saves to GCS, per process.
 *
 * THE DEFECT THIS CLOSES (round3/findings/RED-DESKTOP-3/
 * 003-cloud-gcs-save-races.md, case 1): the previous `saveDB` fired an
 * independent, un-awaited `import(...).then(save)` chain on EVERY call, so
 * two saves within the same upload's latency window raced as two
 * concurrent HTTP uploads with no ordering guarantee between them — GCS is
 * last-COMPLETION-wins, so an older upload finishing after a newer one
 * silently erased the newer save.
 *
 * THE FIX EXPLOITS THIS FILE'S OWN ARCHITECTURE RATHER THAN FIGHTING IT:
 * every `saveDB` call site does `const db = loadDB(); ...mutate db in
 * place...; saveDB(db);` against the ONE shared `inMemoryDb` singleton —
 * `db` is always the SAME object reference, never a fresh clone. That means
 * a pump that (a) never starts a second upload while one is in flight, and
 * (b) always uploads whatever `inMemoryDb` LOOKS LIKE AT THE MOMENT IT
 * ACTUALLY STARTS THAT UPLOAD, automatically uploads the latest state for
 * free — no explicit snapshot queue needed. `gcsSaveRequested` just means
 * "at least one more save happened since the pump last looked"; when the
 * in-flight upload finishes, the pump uploads the CURRENT state exactly
 * once more, however many saves piled up while it was busy.
 */
function scheduleGcsSave(): void {
  gcsSaveRequested = true;
  if (gcsUploadInFlight) return;
  gcsUploadInFlight = true;
  gcsPumpDone = (async () => {
    // A failed upload keeps the request pending and retries with backoff: the
    // save was already acknowledged, and waiting for the NEXT save to carry it
    // lost it for good once the instance scaled in (hit d).
    let backoffMs = 1000;
    while (gcsSaveRequested && !gcsStoreBlocked) {
      gcsSaveRequested = false;
      try {
        await uploadDbToGcs();
        backoffMs = 1000;
      } catch (err) {
        gcsSaveRequested = true;
        console.error(`GCS write failed; the pending save stays queued and retries in ${backoffMs}ms:`, err);
        await new Promise<void>((resolve) => { wakeGcsPump = resolve; setTimeout(resolve, backoffMs).unref?.(); });
        wakeGcsPump = null;
        backoffMs = Math.min(backoffMs * 2, 60_000);
      }
    }
    gcsUploadInFlight = false;
  })().catch((err) => {
    console.error('Unexpected error in the GCS save pump:', err);
    gcsUploadInFlight = false;
  });
}

/**
 * Cloud Run sends SIGTERM before a rollover or scale-in and kills 10s later.
 * Node's default exits at once, dropping a save still queued behind an
 * in-flight upload (hit d, measured: gone in 7ms). Drain the pump first,
 * bounded under the grace period.
 */
async function drainGcsSaves(ms: number): Promise<void> {
  const until = performance.now() + ms;
  const budget = () => new Promise((r) => setTimeout(r, Math.max(0, until - performance.now())));
  const dbPending = () => !gcsStoreBlocked && (gcsUploadInFlight || gcsSaveRequested);
  // A saved-game write in flight is answered only once it lands: let it land
  // (its request then gets its 200) rather than cut the connection mid-upload.
  // The route it unblocks may then write db.json (delete-confirm removing the
  // rows after its tombstones): drain that too, until both are idle (Sweep 28).
  while (performance.now() < until) {
    if (dbPending()) {
      wakeGcsPump?.();
      if (!gcsUploadInFlight) scheduleGcsSave();
      await Promise.race([gcsPumpDone, budget()]);
      continue;
    }
    if (!accountGames?.busy()) break;
    await Promise.race([accountGames.idle().catch(() => {}), budget()]);
    await new Promise((r) => setImmediate(r)); // the unblocked route runs up to its db.json write
  }
  // The writes' own requests answer right after them: give those bytes a moment to leave.
  if (accountGames) await new Promise((r) => setTimeout(r, Math.min(100, Math.max(0, until - performance.now()))));
}
if (!process.env.ELECTRON_USER_DATA_PATH && GCS_BUCKET) {
  process.once('SIGTERM', () => {
    console.log('SIGTERM: flushing pending saves to GCS before exit');
    void drainGcsSaves(8_000).finally(() => process.exit(0));
  });
}

function b64url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf-8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function makeCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

// How many wrong guesses a one-time code tolerates before it's invalidated.
const MAX_CODE_ATTEMPTS = 5;

const CODE_FIELDS = {
  verification: { code: "verificationCode", expires: "verificationCodeExpires", attempts: "verificationCodeAttempts" },
  recovery: { code: "recoveryCode", expires: "recoveryCodeExpires", attempts: "recoveryCodeAttempts" },
  delete: { code: "deleteCode", expires: "deleteCodeExpires", attempts: "deleteCodeAttempts" },
} as const;

// Constant-time, attempt-limited check of a one-time 6-digit code. Increments a
// per-code failure counter and invalidates the code after MAX_CODE_ATTEMPTS
// wrong guesses, so the 10-minute TTL can't be brute-forced across the 1e6
// space (the per-IP rate limit alone is bypassable via IP rotation). Mutates
// `user`; the caller must persist with saveDB(). `locked` means this attempt
// tripped the limit and the code is now cleared.
// Review #14 family note: verify/reset/delete-confirm persist the attempt count with a
// bare saveDB after a WRONG code and answer 400 (honest). If that save fails, the count
// is ahead in memory only, so a relaunch forgets it. That needs a folder that already
// refuses every save; accepted, not a defect. ensureLocalOwner (idempotent), the login
// rehash (the old hash still verifies) and the hosted-only register/email paths
// (GCS saveDB returns true) are the other bare calls, each left deliberately.
function verifyOneTimeCode(user: User, kind: keyof typeof CODE_FIELDS, submitted: string): { ok: boolean; locked: boolean } {
  const f = CODE_FIELDS[kind];
  const u = user as unknown as Record<string, unknown>;
  const stored = u[f.code];
  if (typeof stored !== "string" || stored.length === 0) {
    return { ok: false, locked: false };
  }
  if (safeEqual(stored, submitted)) {
    u[f.attempts] = undefined;
    return { ok: true, locked: false };
  }
  const attempts = ((u[f.attempts] as number) ?? 0) + 1;
  if (attempts >= MAX_CODE_ATTEMPTS) {
    u[f.code] = kind === "verification" ? "" : undefined;
    u[f.expires] = kind === "verification" ? 0 : undefined;
    u[f.attempts] = undefined;
    return { ok: false, locked: true };
  }
  u[f.attempts] = attempts;
  return { ok: false, locked: false };
}

function makeId(prefix: "u" | "g"): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

// pbkdf2 runs off the event loop (sweep 17: pbkdf2Sync, 37 ms a call, held /api/health at p50 636 ms under a
// login flood). HASH_SLOTS hash at once (no more than cloudbuild's --cpu, so the event loop keeps a core's share),
// up to HASH_QUEUE (~1 s of work) wait their turn in order, and past that the request is a 503 with Retry-After.
class ServerBusy extends Error {}
const HASH_SLOTS = 1, HASH_QUEUE = 24;
const pbkdf2 = promisify(crypto.pbkdf2);
let hashing = 0;
const hashWaiters: (() => void)[] = [];
async function derive(password: string, salt: Buffer, iterations: number): Promise<Buffer> {
  if (hashing < HASH_SLOTS) hashing++;
  else if (hashWaiters.length < HASH_QUEUE) await new Promise<void>((r) => hashWaiters.push(r)); // the slot is handed over
  else throw new ServerBusy();
  try {
    return await pbkdf2(password, salt, iterations, 32, "sha256");
  } finally {
    const next = hashWaiters.shift();
    if (next) next(); else hashing--;
  }
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return `pbkdf2$${PASSWORD_ITERATIONS}$${b64url(salt)}$${b64url(await derive(password, salt, PASSWORD_ITERATIONS))}`;
}

// Login/verify identifier: an email match wins over a username match, so a
// username set to someone else's email no longer shadows them (sweep 5).
// WHATWG input[type=email]: one address, no display name, list or header.
const EMAIL_SHAPE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

// One code mail per kind per address per minute (per instance; max-instances
// =1): every re-register re-sends, so without it anyone could flood a pending
// owner's inbox from many IPs (sweep 6). 0 = sent now (slot taken); a failed
// send hands the slot back (releaseCodeMail).
const MAIL_COOLDOWN_MS = 60_000;
// A dead pending row is swept this long after its code expired: with the signup pool, at most ~200 rows live (sweep 17).
const PENDING_TTL_MS = 60 * 60 * 1000;
// Bounded: it holds only the addresses mailed in the last minute (register's
// per-IP limit bounds that rate). One cooldown on a monotonic clock, so entries
// sit in expiry order: expired ones leave from the front, O(1) amortized (sweep 20).
const lastCodeMail = new Map<string, number>();
function mailCooldownLeft(kind: "verification" | "recovery", email: string): number {
  const now = performance.now(), key = `${kind}:${email}`;
  for (const [k, t] of lastCodeMail) { if (now - t < MAIL_COOLDOWN_MS) break; lastCodeMail.delete(k); }
  const left = MAIL_COOLDOWN_MS - (now - (lastCodeMail.get(key) ?? -Infinity));
  if (left <= 0) lastCodeMail.set(key, now);
  return Math.max(0, left);
}
const releaseCodeMail = (kind: "verification" | "recovery", email: string) => lastCodeMail.delete(`${kind}:${email}`);

// Rolling 24 h mail pools (sweep 17): Gmail sends ~500 a day for the whole site and nothing capped the total, so
// rotated IPs could spend it on sign-ups or feedback and silence every recovery mail; one known address took 1440
// codes a day. Taken only where a mail really goes out (after every refusal), never refunded (a timed-out send may
// have left); per address 5 a day. ponytail: in-process (max-instances=1), so a redeploy resets it; persist it if that changes.
const MAIL_POOLS = { signup: 200, recovery: 150, delete: 50, feedback: 50 } as const; // 450 of Gmail's ~500
const MAIL_PER_ADDRESS = 5, MAIL_DAY_MS = 24 * 60 * 60 * 1000;
const mailSends: Record<keyof typeof MAIL_POOLS, { t: number; to: string }[]> = { signup: [], recovery: [], delete: [], feedback: [] };
function takeMail(pool: keyof typeof MAIL_POOLS, to = ""): number { // 0 = taken; else ms until one frees
  if (isDesktop() || process.env.ELECTRON_USER_DATA_PATH) return 0; // the desktop mails nothing it could exhaust
  const now = performance.now(), sent = mailSends[pool];
  while (sent.length && now - sent[0].t >= MAIL_DAY_MS) sent.shift();
  const mine = to ? sent.filter((s) => s.to === to) : [];
  const wait = Math.max(sent.length >= MAIL_POOLS[pool] ? sent[0].t : -Infinity, mine.length >= MAIL_PER_ADDRESS ? mine[0].t : -Infinity) + MAIL_DAY_MS - now;
  if (wait > 0) return wait;
  sent.push({ t: now, to });
  return 0;
}
function mailRefused(res: express.Response, wait: number, what: string) {
  setRetryAfter(res, wait);
  const n = wait < 3_600_000 ? Math.ceil(wait / 60_000) : Math.ceil(wait / 3_600_000), unit = wait < 3_600_000 ? "minute" : "hour";
  return res.status(429).json({ error: `We cannot send more ${what} right now. Please try again in ${n} ${unit}${n === 1 ? "" : "s"}.` });
}

// One email, one key (sweep 22, S1-1): login and verify compared the stored
// email exactly while register, forgot and reset folded it, so a stored
// "Kate@Example.test" was "taken" at sign-up yet unknown at log-in. Every
// email equality goes through this; emailkey.cloud.test.ts greps the rest out.
const emailKey = (s: string) => s.trim().toLowerCase();
// Two rows, one mailbox: every lookup reaches the same one. Verified first (the
// row dedupeAccounts keeps; S1-4: a pending claim took the owner's login and
// recovery), then the spelling typed (S1-3), then store order.
function findByEmail(users: User[], key: string): User | undefined {
  const rank = (u: User) => (u.isVerified ? 2 : 0) + (u.email === key ? 1 : 0);
  return users.filter((u) => emailKey(u.email) === key).reduce<User | undefined>((a, u) => (a && rank(a) >= rank(u) ? a : u), undefined);
}

// `id` arrives as emailKey(input) from both callers (login, verify).
function findByIdentifier(users: User[], id: string): User | undefined {
  const key = usernameKey(id);
  return findByEmail(users, id) ?? users.find((u) => u.username.toLowerCase() === id)
    ?? users.find((u) => usernameKey(u.username) === key);
}

// One username, one person (sweep 19): NFD "José", fullwidth "ａｌｉｃｅ" or a
// zero-width space made a second account under a taken name; invisible-only
// names passed "required". One key: NFKC case fold, ignorables out, whitespace
// runs as one space (ẞ/ß need the first lower). ponytail: Cyrillic look-alikes
// stay distinct (only owner+admin see names); add UTS #39 if names go public.
const nfkcBare = (s: string) => s.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFKC");
const usernameKey = (s: string) => nfkcBare(nfkcBare(s).toLowerCase().toUpperCase().toLowerCase()).replace(/\s+/g, " ").trim();
const cleanUsername = (v: unknown): string => { const name = cleanText(v, 40); return usernameKey(name) ? name : ""; };

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (stored.startsWith("pbkdf2$")) {
    const [, iterRaw, saltRaw, hashRaw] = stored.split("$");
    const iterations = Number(iterRaw);
    if (!iterations || !saltRaw || !hashRaw) return false;
    const salt = Buffer.from(saltRaw.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    const actual = b64url(await derive(password, salt, iterations));
    return safeEqual(actual, hashRaw);
  }

  // Legacy migration path for older local/cloud accounts.
  return safeEqual(Buffer.from(password).toString("base64"), stored);
}

function needsPasswordRehash(stored: string): boolean {
  return !stored.startsWith("pbkdf2$");
}

// A hash no password matches (a random 32-byte digest: 2^-256 a try). Used to spend the same pbkdf2 work on
// a login miss as on a hit, so response timing doesn't reveal whether an
// account exists (user enumeration).
const DUMMY_PASSWORD_HASH = `pbkdf2$${PASSWORD_ITERATIONS}$${b64url(crypto.randomBytes(16))}$${b64url(crypto.randomBytes(32))}`;

// Escape user-controlled text before interpolating it into HTML (email bodies).
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function createAuthToken(user: User): string {
  const payload = b64url(JSON.stringify({
    sub: user.id,
    ver: user.tokenVersion ?? 0,
    exp: Date.now() + AUTH_TOKEN_TTL_MS,
    nonce: b64url(crypto.randomBytes(12)),
  }));
  const sig = b64url(crypto.createHmac("sha256", authSecret()).update(payload).digest());
  return `${payload}.${sig}`;
}

function readAuthToken(token: string): { sub: string; ver: number } | null {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra) return null;
  const expected = b64url(crypto.createHmac("sha256", authSecret()).update(payload).digest());
  if (!safeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8"));
    if (!parsed.sub || typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null;
    return { sub: parsed.sub, ver: typeof parsed.ver === "number" ? parsed.ver : 0 };
  } catch {
    return null;
  }
}

/**
 * Parse a bearer token out of an Authorization header, matching the scheme
 * CASE-INSENSITIVELY (RFC 7235 auth-schemes are case-insensitive) — used by
 * `getAuthUser` (the STRICT resolver). `resolveGameOwner`'s own "was
 * anything presented" question is answered separately, by
 * `hasAuthorizationHeader` below (header PRESENCE, not Bearer-scheme
 * parsing) — CodeRabbit CLI on #163: the old exact-case "Bearer " check
 * meant a lowercase "bearer <dead-token>" header fell through the SAME "no
 * token at all" path as a genuinely absent header, silently re-owning it
 * under the local owner exactly like the bug this PR fixes, for that one
 * narrow spelling; that specific hole is closed here, but the STRUCTURAL
 * fix for the whole class of "any non-absent header" lives in
 * `hasAuthorizationHeader`.
 */
function parseBearerToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string") return null;
  const m = /^bearer\s+(.+)$/i.exec(authHeader);
  return m ? m[1].trim() || null : null;
}

function getAuthUser(req: express.Request): User | null {
  const token = parseBearerToken(req);
  if (!token) return null;
  const claims = readAuthToken(token);
  if (!claims) return null;
  const user = loadDB().users.find(u => u.id === claims.sub) ?? null;
  // Reject tokens minted before the user's current token version (e.g. issued
  // before a password reset), so a stolen token can't outlive the reset.
  if (!user || (user.tokenVersion ?? 0) !== claims.ver) return null;
  return user;
}

/**
 * The desktop's local owner — the reason the offline app no longer asks you to
 * invent a password to save a file to your own disk.
 *
 * On the hosted service an account is what separates one visitor's games from
 * another's. On the desktop there is no other visitor: the database is
 * `db.json` inside this OS user's own data directory, and the "tenant" is the
 * person at the keyboard, who already owns the file. Requiring registration
 * and e-mail verification there was a hosted constraint imposed where it means
 * nothing — the same mistake as rate-limiting a user against a server they do
 * not share.
 *
 * SCOPED TO THE GAME ROUTES ON PURPOSE. `getAuthUser` is also what guards
 * account DELETION, and a fallback identity there would let anyone at the
 * keyboard start a deletion flow against a real account. Those routes keep the
 * strict check; only the routes that read and write this machine's own saved
 * games use the owner below. That distinction is the whole safety argument, so
 * it is asserted in the tests rather than left to the reader.
 */
const LOCAL_OWNER_ID = 'local-owner';

function isDesktop(): boolean {
  return process.env.IS_ELECTRON === 'true';
}

/** Provision the local owner on first use. Never on the hosted service. */
function ensureLocalOwner(): User | null {
  if (!isDesktop()) return null;
  const db = loadDB();
  const existing = db.users.find((u) => u.id === LOCAL_OWNER_ID);
  if (existing) return existing;
  // Built to the real User shape, with NO cast. The first version set
  // `verified: true` — a field this interface does not have — so the owner
  // read as UNVERIFIED everywhere `isVerified` is checked, and the
  // `as unknown as User` cast is precisely what hid the mismatch. A cast is
  // how a schema drift ships looking correct.
  const owner: User = {
    id: LOCAL_OWNER_ID,
    username: 'This device',
    // A reserved, unroutable address: the local owner has no e-mail, and a
    // blank one would collide with any other record missing the field.
    email: 'local-owner@localhost.invalid',
    passwordHash: '',
    isVerified: true,
    verificationCode: '',
    verificationCodeExpires: 0,
    tokenVersion: 0,
  };
  db.users.push(owner);
  saveDB(db);
  return owner;
}

/**
 * Whether this request presented ANY Authorization header at all — not
 * whether it parses as a Bearer token. The earlier `hasPresentedToken`
 * asked the narrower, scheme-specific question (`parseBearerToken(req) !==
 * null`), which meant every OTHER header shape (a bare `Bearer` with no
 * token, `Bearer` with only whitespace after it, a `Basic`/`Token` scheme,
 * a second `Authorization` header shadowing a dead Bearer) still read as
 * "nothing was presented" and fell back to the local owner exactly like
 * RED-DESKTOP-16/001's original bug, for those specific shapes
 * (OPUS-REVIEW-DESKTOP16 NOTE 1; CodeRabbit on #163, server.ts:2066 —
 * flagged "Addressed in 67b3ee4" in error, since that commit never touched
 * this predicate). Structural, not Bearer-specific, closes the whole class
 * in one predicate: the ONLY case that means "no credential was offered at
 * all" is the header being entirely ABSENT (`undefined`); any string value,
 * however malformed, means a credential WAS offered and a failure to
 * resolve it must be a 401, never a silent local-owner substitution.
 */
function hasAuthorizationHeader(req: express.Request): boolean {
  return typeof req.headers.authorization === "string";
}

/**
 * Who owns the saved games for this request, and whether a PRESENTED
 * credential was rejected.
 *
 * On the desktop only, NO Authorization header at all falls back to the
 * shared local owner — the whole point of the feature: no account needed to
 * save a file to your own disk. A header that WAS presented but did not
 * resolve to a live user — missing, garbled, wrong scheme, expired, or
 * invalidated by a password reset elsewhere — must NEVER fall back to that
 * shared identity: doing so silently misfiles the write under a bucket the
 * account can't see, with an ordinary 200/"Saved successfully" and no error
 * anywhere (RED-DESKTOP-16/001 — the account's own prior games can
 * simultaneously vanish from the same list, and the misfiled game is
 * unrecoverable without knowing to check the signed-out local-owner
 * bucket). Every caller must turn a `null` result into a 401, exactly as
 * the strict `getAuthUser` callers already do.
 *
 * OPUS-REVIEW-DESKTOP16 N2: an earlier version returned
 * `{ owner, presentedDeadToken }`; nothing ever read the second field, so it
 * is dropped rather than kept as documented-but-unenforced dead code.
 */
function resolveGameOwner(req: express.Request): User | null {
  const user = getAuthUser(req);
  if (user) return user;
  if (hasAuthorizationHeader(req)) return null;
  return ensureLocalOwner();
}

/** How many games on this device belong to the local owner (0 off the desktop). */
function countLocalGames(db: DB): number {
  if (!isDesktop()) return 0;
  return db.games.filter((g) => g.userId === LOCAL_OWNER_ID).length;
}

/**
 * Move the local owner's games into a signed-in account — ONLY when that user
 * asked for it (POST /api/games/adopt-local, offered by the client after a
 * sign-in whose response reported `localGames > 0`).
 *
 * Daniel's call stands: a local owner who later signs in can take their games
 * with them, so work done before making an account is never stranded. What
 * changed (RED-DESKTOP-11/001): the move used to run inside every successful
 * login with no question asked, which on a shared machine handed one person's
 * no-account games to whoever signed in next, brand-new accounts included.
 * There is no identity behind a no-account save to check against, so the only
 * honest gate is the user's own confirmation.
 *
 * Re-parenting rather than copying, so asking twice cannot duplicate a library.
 */
function adoptLocalGames(db: DB, userId: string): { games: SavedGame[]; adopted: number } {
  if (!isDesktop() || userId === LOCAL_OWNER_ID) return { games: db.games, adopted: 0 };
  // A NEW array of NEW objects, never a mutation of the live rows: the route
  // persists this candidate with saveDBOrFail, which commits it to inMemoryDb
  // only on a CONFIRMED write. A failed or blocked write must leave the
  // process serving exactly what db.json still says (CodeRabbit on #132; the
  // same rule POST/PATCH/DELETE follow).
  let adopted = 0;
  const games = db.games.map((g) => {
    if (g.userId !== LOCAL_OWNER_ID) return g;
    adopted += 1;
    return { ...g, userId };
  });
  return { games, adopted };
}

/**
 * `clampGraphemeSafe` (never splits a surrogate pair or a wider grapheme
 * cluster -- RED-CLOUD-5/001, RED-CLOUD-6/001) now lives in
 * `src/utils/textSafety.ts`, imported above, rather than being defined here:
 * RED-APP-7/004 found the BROWSER needed the identical boundary logic (the
 * label inputs' native `maxLength` attribute was cutting a typed/pasted ZWJ
 * emoji sequence mid-grapheme, client-side, before this server-side clamp
 * ever saw the original string), and a second hand-copied implementation is
 * exactly the kind of drift this codebase has been burned by before (see
 * `cutAtWordBoundary`'s own docstring below, RED-APP-4). One function, two
 * callers, both isomorphic (`Intl.Segmenter` is available in the Node 22
 * runtime this app targets and in every evergreen browser).
 */

/**
 * The one place every user-supplied string passes through before it is
 * persisted via POST/PATCH /api/games, so it has to carry the same
 * bidi-override/control-character stripping the UI form applies
 * (src/utils/textSafety.ts) -- otherwise a direct API call (curl, a script,
 * a modified client) bypasses the form entirely and a RIGHT-TO-LEFT OVERRIDE
 * or raw control character reaches storage intact.
 *
 * Order matters: strip first, then trim, then clamp -- stripping after trim
 * would let a bidi override sitting at the edge of the field decide where
 * the "real" edge is before it gets removed (same reasoning as
 * textSafety.ts's own cleanText). The clamp itself is grapheme-safe
 * (RED-CLOUD-5/001) rather than a bare `.slice`.
 */
function cleanText(value: unknown, maxLength: number): string {
  return typeof value === "string" ? clampGraphemeSafe(stripUnsafeText(value).trim(), maxLength) : "";
}

/** How long an option label may be. Short on purpose: these render as column
 *  and row headers next to the payoff inputs, and a sentence would break the
 *  grid. Long enough for "Advertise heavily", short enough to stay a label. */
const LABEL_MAX = 40;

/**
 * Cut a string to at most `maxLength` characters, preferring the last word
 * boundary within that limit over a mid-word slice — a bare `.slice(0, 40)`
 * on a label that gets PRINTED cuts mid-word and the stub then repeats
 * verbatim through a whole rendered paragraph ("Escalate the dispute to the
 * regional arb", rounds T1 and T2).
 *
 * Shared by `cleanScenario`'s `label()` and `cleanLabels()` — RED-APP-4
 * found these had drifted: `cleanLabels` (POST/PATCH /api/games' own
 * row/col labels) still did the bare mid-word slice this helper exists to
 * avoid, on a sibling path `cleanScenario` had already been fixed on.
 * Reachable only by a direct API call (the Save/Edit modal's own
 * `maxlength=40` already blocks it in ordinary UI use).
 *
 * `s` must already be clamped WIDER than `maxLength` by the caller (see
 * `cleanLabels` and `cleanScenario`'s own `noTags(v, 60)`) — cutting the
 * word boundary out of a string already hard-sliced AT `maxLength` would
 * just reproduce the same bug one step later. `at > minKeep` guards against
 * clamping to almost nothing when the first word itself runs long (no space
 * within the first `minKeep` characters).
 *
 * RED-CLOUD-5/001: this function's OWN `cut = s.slice(0, maxLength)` was a
 * second, independent place a bare UTF-16 slice could split a surrogate
 * pair — reachable even when the caller's wider pre-clamp (`cleanText`,
 * fixed separately) never triggers, because `s` can already be <= that
 * wider width and still > `maxLength` here (the live repro: a 41-unit
 * label passed the 60-unit `noTags` clamp untouched, then got split by
 * THIS function's own slice to 40). `cut` is now grapheme-safe via
 * `clampGraphemeSafe`; the later `cut.slice(0, at)` stays a plain index
 * slice, but `at` is always the index of a literal ASCII space character
 * inside the already grapheme-safe `cut` — a space is a single code unit
 * that is never part of a surrogate pair or a wider grapheme cluster, so
 * slicing up to (excluding) it cannot reopen the same defect.
 */
function cutAtWordBoundary(s: string, maxLength: number, minKeep = 12): string {
  if (s.length <= maxLength) return s;
  const cut = clampGraphemeSafe(s, maxLength);
  const at = cut.lastIndexOf(' ');
  return (at > minKeep ? cut.slice(0, at) : cut).trim();
}

/**
 * The four option labels off a request body, cleaned.
 *
 * Returns only the keys that were actually supplied, so a caller updating just
 * the description does not blank the labels by omission. Same clamping as every
 * other user-supplied string here: these are rendered in the UI and fed to the
 * model prompt, so they are trimmed and length-capped rather than trusted.
 */
function cleanLabels(body: any, allowClear = false): Partial<Pick<SavedGame, "row1Label" | "row2Label" | "col1Label" | "col2Label">> {
  const out: Record<string, string> = {};
  for (const key of ["row1Label", "row2Label", "col1Label", "col2Label"] as const) {
    // Clamped WIDER (LABEL_MAX + 20) first, same pattern as cleanScenario's
    // own noTags(v, 60) -> label() below, so cutAtWordBoundary has room to
    // find a real space instead of working on a string already hard-sliced
    // to exactly LABEL_MAX.
    const v = cutAtWordBoundary(cleanText(body?.[key], LABEL_MAX + 20), LABEL_MAX);
    // Without allowClear an empty value means "not supplied", so a caller
    // updating only the description cannot blank the labels by omission. The
    // edit dialog is the opposite case: it sends every field every time, and a
    // user who deletes a wrong label means it. Only that caller opts in.
    if (v || (allowClear && key in (body ?? {}))) out[key] = v;
  }
  return out;
}

/**
 * The user's own colour terms off a request body, cleaned by the SAME shared
 * rules the client applies before sending them (src/utils/colorTerms.ts), so
 * the two ends cannot disagree about what a valid term is.
 *
 * Follows cleanLabels' supplied-vs-cleared convention: an absent key is "not
 * supplied" and leaves the stored terms alone, while the edit dialog — which
 * sends every field — opts into clearing so a user who removes their last term
 * actually loses it.
 *
 * Unlike the labels, these never reach the model prompt.
 */
function cleanColorTerms(body: any, allowClear = false): Partial<Pick<SavedGame, "colorTermsA" | "colorTermsB">> {
  const out: Partial<Pick<SavedGame, "colorTermsA" | "colorTermsB">> = {};
  // Cleaned as a PAIR: a phrase belongs to one player, and cleaning the lists
  // independently would let a direct PATCH store it in both, after which the
  // colour depends on which list the renderer scans first.
  const pair = cleanUserColorTermPair(body?.colorTermsA, body?.colorTermsB);
  if ("colorTermsA" in (body ?? {}) && (pair.a.length > 0 || allowClear)) out.colorTermsA = pair.a;
  if ("colorTermsB" in (body ?? {}) && (pair.b.length > 0 || allowClear)) out.colorTermsB = pair.b;
  return out;
}

/**
 * A client-supplied scenario goes straight into the model prompt, so it is
 * clamped and stripped rather than trusted.
 *
 * Tags are removed because preset descriptions are stored as HTML and a custom
 * game's description is free text a user typed; neither should reach the prompt
 * as markup. Lengths are capped so a long description cannot crowd out the
 * grounding payload that keeps the explanation correct.
 */
function cleanScenario(value: any, options: { actorNouns?: boolean } = {}): Scenario | undefined {
  if (!value || typeof value !== "object") return undefined;
  const noTags = (v: unknown, n: number) =>
    cleanText(v, n).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  // Option labels are clamped to 40 characters and then PRINTED, so a bare
  // slice cuts mid-word and the stub is repeated four or five times in one
  // rendered paragraph ("Escalate the dispute to the regional arb" — rounds
  // T1 and T2). cutAtWordBoundary (shared with cleanLabels, see its own
  // comment) clamps at the last word boundary instead.
  const label = (v: unknown) => cutAtWordBoundary(noTags(v, 60), LABEL_MAX) || undefined;
  const sc: Scenario = {
    name: noTags(value.name, 80) || undefined,
    row1: label(value.row1),
    row2: label(value.row2),
    col1: label(value.col1),
    col2: label(value.col2),
    description: noTags(value.description, 1200) || undefined,
  };
  // A result carrying only actor nouns and no base scenario field (name,
  // labels, description) is not a usable scenario. Checked BEFORE actor
  // metadata is added, so `Object.assign` below can never smuggle an
  // otherwise-empty draw past this guard (CodeRabbit, PR #111: with
  // NASH_SCENARIO_CHECKS=0 letting an ungated draw reach here, actorA/actorB
  // alone used to count as "non-empty").
  if (!Object.values(sc).some(Boolean)) return undefined;
  // Regenerate is the only caller whose response can legitimately carry actor
  // nouns. Full-report inputs stay on the frozen schema even when a client
  // sends extra fields; opt in only at the regenerate response boundary.
  if (options.actorNouns) Object.assign(sc, cleanScenarioActorNouns(value, sc));
  return sc;
}

/**
 * SR-64. `Number()` COERCES, so validating the coerced value accepted inputs
 * that were never payoffs: null -> 0, [] -> 0, [1] -> 1, true -> 1, "" -> 0,
 * " " -> 0 are all finite. MEASURED against the packaged bundle, POST
 * /api/report with `a11: null` answered 200 and the prose asserted numbers
 * the user never supplied — "against Request Earlier, A prefers Open Later
 * (5 rather than 0)", where that 0 is the coerced null — while `a11: "NaN"`
 * was correctly refused with 400. On the endpoint whose whole job is being
 * trustworthy about the matrix, a confident wrong number is worse than a
 * refusal.
 *
 * A payoff must therefore ARRIVE as a number, or as a string that spells one
 * exactly. Numeric strings stay accepted because they are a legitimate JSON
 * wire shape that round-trips to the number they spell; padded and
 * whitespace-only strings are refused with everything else, so there is one
 * rule ("the string IS the number") rather than a coercion to reason about.
 */
function cleanPayoffs(value: any): GamePayoffs | null {
  const keys: (keyof GamePayoffs)[] = ["a11", "a12", "a21", "a22", "b11", "b12", "b21", "b22"];
  const out = {} as GamePayoffs;
  for (const key of keys) {
    const raw = value?.[key];
    if (typeof raw !== "number" && typeof raw !== "string") return null;
    if (typeof raw === "string" && raw !== raw.trim()) return null;
    if (typeof raw === "string" && raw.trim() === "") return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    // gameEngine's r3, spelled out: desktoppayoffs.contract.test.ts runs this function on its own (Z1).
    const a = Math.abs(n), h = Math.round(a * 2000);
    out[key] = Math.max(-100, Math.min(100, Math.sign(n) * (a === h / 2000 ? Math.ceil(h / 2) : Math.round(a * 1000)) / 1000));
  }
  return out;
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

// Every 429 names its real remaining wait, rounded UP: a client that waits
// exactly this long is never refused again for the same window (sweep 16).
function setRetryAfter(res: express.Response, waitMs: number): void {
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(waitMs / 1000))));
}

// Drop expired buckets from the FRONT: every window is 60 s on a monotonic clock,
// so Map insertion order is expiry order and the scan stops at the first live one
// (O(1) amortized). A full scan per request once 1000 were live cost O(live) per
// call, 1.75 ms at 200k distinct /56s (sweep 20). One window for every limiter
// (ratekey.cloud pins it); a longer one would only delay pruning, never mis-answer.
function pruneRateBuckets(now: number) {
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt > now) return;
    rateBuckets.delete(key);
  }
}

// ponytail: IPv4 has no /24 tier (a /24 is not free to hold); add one beside the /48 if that changes.
const PER_48 = 4;
const to48 = (key: string) => key.replace(/:[0-9a-f]+::\/56$/, "::/48"); // "l:2001:db8:7:100::/56" -> "l:2001:db8:7::/48"
// Counts one request in `key`'s window; returns the wait left if that puts it over `max`, else 0.
function overBudget(key: string, max: number, windowMs: number, now: number): number {
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return 0;
  }
  return ++bucket.count > max ? bucket.resetAt - now : 0;
}

// The throttle's client key, from req.ip (after TRUST_PROXY). IPv4 as-is, an
// IPv4-mapped address as its IPv4; IPv6 by its /56: one subscriber holds a /64
// or more, and a per-address key let one client rotate through fresh buckets
// (live, sweep 9). /56 is the common ISP delegation (express-rate-limit v8's
// default); rateLimit also caps each /48 (a free tunnel-broker grant) at PER_48 /56s.
function rateKey(req: express.Request): string {
  const ip = (req.ip || req.socket.remoteAddress || "unknown").replace(/%.*$/, "");
  if (!net.isIPv6(ip)) return ip;
  const q = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip); // a trailing dotted quad is two groups
  const hex = q ? `${ip.slice(0, q.index)}${((+q[1] << 8) | +q[2]).toString(16)}:${((+q[3] << 8) | +q[4]).toString(16)}` : ip;
  const [head, tail] = hex.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const g = (tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t]).map((x) => parseInt(x, 16));
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  return `${[g[0], g[1], g[2], g[3] & 0xff00].map((x) => x.toString(16)).join(":")}::/56`;
}

/**
 * Per-IP throttle for the hosted service.
 *
 * `hosted-only` marks a limit that exists ONLY to protect a SHARED server from
 * one user. On the desktop there is no shared server: the model runs on the
 * user's own machine, a report costs them nothing, and since this build binds
 * 127.0.0.1 there is nobody else on the socket to throttle. Capping generation
 * there is a pure downgrade — unlimited regeneration at no cost is one of the
 * few things the local app has BY CONSTRUCTION that the hosted one cannot
 * offer, and at ~0.75s per local report, 20/min is under half a minute of
 * ordinary use.
 *
 * Limits that protect the USER rather than the server — sign-in attempts,
 * verification and recovery codes, account deletion, admin endpoints — are
 * deliberately NOT marked and stay in force everywhere. They guard the local
 * database against whoever is at the keyboard, which is a real threat model on
 * a desktop and not one on Cloud Run, so the desktop is the last place to
 * relax them.
 */
function rateLimit(
  label: string,
  max: number,
  windowMs: number,
  scope: 'always' | 'hosted-only' = 'always',
): express.RequestHandler {
  const liftedForDesktop = scope === 'hosted-only' && process.env.IS_ELECTRON === 'true';
  return (req, res, next) => {
    if (liftedForDesktop) return next();
    const key = `${label}:${rateKey(req)}`;
    const now = performance.now();
    pruneRateBuckets(now);
    // A request its /56 allows also counts against its /48 at PER_48 x the budget: one /48 (free from a
    // tunnel broker) held 256 /56 buckets, and its login flood took /api/health from p50 3 ms to 636 ms
    // (sweep 17). A /56 over its own budget does not drain its /48 siblings'.
    const agg = to48(key);
    const wait = overBudget(key, max, windowMs, now) || (agg !== key ? overBudget(agg, max * PER_48, windowMs, now) : 0);
    if (wait > 0) {
      setRetryAfter(res, wait);
      return res.status(429).json({ error: "Too many attempts. Please wait a minute and try again." });
    }
    return next();
  };
}

/**
 * Cloud Run's own documented limit: an HTTP/1 response over 32 MiB fails
 * UNLESS it is sent chunked/streamed rather than as a fixed-length body —
 * "Maximum HTTP/1 response size: 32 MiB per response, if not using
 * Transfer-Encoding: chunked or streaming" (Cloud Run quotas docs). Setting
 * an explicit `Content-Length` tells Node to send a fixed-length body, NOT
 * chunked, so a >=32 MiB DMG download hit exactly this limit: the deployed
 * `/api/download/dmg` returned a bare Google-Frontend `HTTP 500` with an
 * EMPTY body and NONE of this app's own headers (no x-powered-by, no CSP) —
 * i.e. the request never reached our own error handling at all — on every
 * plain GET (no Range) or any Range spanning >=32 MiB of the 137 MB DMG.
 * Verified live (2026-09-02): a request with NO Range header 500s the same
 * way as a malformed one — this is not about Range PARSING, it is the whole
 * full-file download path (RED-DESKTOP-4/003-malformed-range-header-live-
 * 500.md; the finding's own repro used malformed Range headers, which
 * happen to share this exact failure because they too fall through to the
 * >=32 MiB full-file branch — but a well-formed request for the same size
 * fails identically, confirmed by pulling Cloud Run request logs for the
 * `x-cloud-trace-context` of a live repro: "Response size was too large.
 * Please consider reducing response size.").
 *
 * Below the limit, Content-Length is still set (unchanged from before) —
 * small partial-range requests, the common case for a resumable download
 * manager, keep their exact declared size for an accurate progress bar.
 */
// NASH_MAX_SIZED_RESPONSE_BYTES overrides the cap for TESTS ONLY (a
// few-KB fake object then exercises the real production branch without
// this suite moving 32 MiB per run); unset, in production, it is exactly
// Cloud Run's own documented 32 MiB HTTP/1 limit. Reconciled with the
// 2026-09-02 hotfix (PR #89, live incident) onto this branch's own fix —
// same env var name and the same strict `<` boundary, kept as the one
// surviving implementation per the director's call.
const CLOUD_RUN_HTTP1_RESPONSE_LIMIT = (() => {
  const v = parseInt(process.env.NASH_MAX_SIZED_RESPONSE_BYTES || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 32 * 1024 * 1024;
})();
function setContentLengthIfUnderCloudRunLimit(res: express.Response, byteLength: number): void {
  if (byteLength < CLOUD_RUN_HTTP1_RESPONSE_LIMIT) {
    res.setHeader('Content-Length', String(byteLength));
  }
  // >= the limit: leave Content-Length UNSET. Node/Express then sends the
  // piped stream with `Transfer-Encoding: chunked`, which Cloud Run's own
  // limit explicitly exempts.
}

/**
 * Updates in-memory DB immediately; persists to GCS (Cloud Run) or local file
 * (Electron/dev).
 *
 * Returns whether the write is KNOWN to have happened. The two branches are
 * honest about what they can actually promise: the desktop/local-file branch
 * writes SYNCHRONOUSLY, so a caught error here really does mean nothing
 * reached disk, and `false` is returned; the hosted GCS branch is
 * fire-and-forget (an async `.then/.catch`, unchanged), so a caller can never
 * learn its outcome from this return value — `true` here means only "handed
 * off", exactly the same as before this function had a return value at all.
 * (RED-DESKTOP-4/002-unwritable-userdata-fake-save-success.md notes the GCS
 * branch has the identical false-success shape and scopes fixing it as a
 * separate, hosted-side question — not claimed as fixed here.)
 */
function saveDB(db: DB): boolean {
  if (localFileSaveBlocked()) return false;
  if (!process.env.ELECTRON_USER_DATA_PATH && GCS_BUCKET) {
    const prev = inMemoryDb;
    if (dbBytes >= 0 && prev && prev !== db) dbBytes += rowsDelta(prev.users, db.users) + rowsDelta(prev.games, db.games);
    inMemoryDb = db;
    scheduleGcsSave(); // #85's coalescing pump; the GCS write is async, so the caller's boolean cannot reflect it
    return true;
  } else {
    try {
      const dbDir = path.dirname(DB_FILE);
      if (!fs.existsSync(dbDir)) {
        fs.mkdirSync(dbDir, { recursive: true });
      }
      writeFileAtomicSync(DB_FILE, JSON.stringify(db, null, 2));
      dbBytes = -1;
      // STRUCT-DESKTOP-19: commit in memory only once the bytes are on disk.
      // This assignment used to happen BEFORE the write, so a failed write on
      // desktop (a read-only ELECTRON_USER_DATA_PATH) left the process serving
      // a state no restart could reproduce: `/api/auth/delete-confirm` wiped
      // the account in memory, answered 200 "successfully deleted from our
      // records", and the account and every game came back on the next launch.
      // `saveDBAwaited` (the game routes) already had this order; every caller
      // that hands over a CANDIDATE database now gets the same guarantee, and
      // a caller that mutates the shared object in place is unaffected either
      // way. The hosted/GCS branch keeps committing first: the coalescing pump
      // reads `inMemoryDb`, and its write is deliberately not per-request.
      inMemoryDb = db;
      return true;
    } catch (err) {
      console.error("Error writing db.json:", err);
      return false;
    }
  }
}

/**
 * Serializes the game-save/update/delete routes' entire read-build-save
 * sequence into one queue, so two requests that arrive close together can
 * never both build a candidate off the SAME `inMemoryDb` snapshot and have
 * whichever commits second silently clobber the other's change.
 *
 * ORIGIN (CodeRabbit, 2026-09-02, second review round): an earlier version
 * of `saveDBAwaited` awaited a real per-request GCS write, which is a
 * genuine yield point on Node's single-threaded event loop — a second
 * request's handler could run `loadDB()` while the first was still
 * mid-write. That GCS-await design was replaced (see `saveDBAwaited`'s own
 * comment, reconciled with #85's coalescing pump) with a SYNCHRONOUS
 * hand-off to `scheduleGcsSave()`, which removes that specific yield point
 * — so this queue is no longer load-bearing for GCS mode, and the DESKTOP
 * branch (a synchronous file write) was never at risk either. Left in place
 * anyway as cheap insurance: correct and free given `--max-instances=1`
 * (this same PR, so there is only ever one process to serialize against),
 * and it costs nothing to keep the three game routes fully ordered against
 * each other if a future change ever reintroduces a real await in this
 * path. `.catch(() => {})` on the chain link is load-bearing regardless —
 * without it, one caller's write throwing would leave every LATER caller
 * permanently chained onto a rejected promise.
 */
let gameWriteQueue: Promise<unknown> = Promise.resolve();
function serializeGameWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = gameWriteQueue.then(fn, fn);
  gameWriteQueue = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Persist a CANDIDATE `games` array. Used only by the game-save/update/
 * delete routes (via `saveDBOrFail` below) — every other `saveDB` call site
 * is untouched.
 *
 * THE HONESTY GUARANTEE IS DESKTOP-ONLY, BY DIRECTOR'S CALL (2026-09-02,
 * reconciling this with #85 after a merge): the desktop/local-file branch
 * writes SYNCHRONOUSLY, so a caught error here really does mean nothing
 * reached disk, `false` is returned, and the caller gets an honest 500
 * instead of RED-DESKTOP-4/002's false "success" (an unwritable
 * `ELECTRON_USER_DATA_PATH` echoing a save that then vanishes on restart).
 *
 * The GCS/hosted branch does NOT await a real upload here — it delegates to
 * `scheduleGcsSave()`, #85's per-process COALESCING PUMP (generation
 * preconditions, 412 conflict re-download/merge, one upload in flight at a
 * time). An earlier version of this function ran its OWN raw, unawaited-
 * elsewhere `.save()` call with none of that machinery: no
 * `ifGenerationMatch`, a DIFFERENT upload wire shape than the pump's
 * (`resumable`/`validation` defaults, vs. the pump's explicit
 * `resumable:false, validation:false`) — which silently desynced the local
 * `gcsGeneration` tracker from GCS's real state and broke
 * `src/integration/gcs-db-saves.test.mjs`'s wire-format assumptions
 * (all four rapid saves stopped returning 200). Trying to ALSO get a
 * per-request honest 500/rollback out of GCS would mean either awaiting the
 * pump (defeating its whole coalescing purpose — the pump exists precisely
 * so N rapid saves become one upload, not N) or duplicating its generation/
 * merge logic a second time. Not worth it: the pump's own retry-on-412 and
 * `--max-instances=1` (this same PR) already make hosted data loss the
 * class of defect #85 exists to close; RED-DESKTOP-4/002's own repro was
 * desktop-only (an unwritable directory is a desktop/Electron concept —
 * `ELECTRON_USER_DATA_PATH` has no hosted analogue), so scoping the honest-
 * failure guarantee to desktop is not a regression on what was ever proven.
 *
 * `users` is still read FRESH from `inMemoryDb` right before committing —
 * not carried as a stale snapshot from before this function was called —
 * so a concurrent account-route write (registration, deletion, ...; the
 * ~17 OTHER `saveDB` call sites, still untouched) is never silently undone
 * by a game write that started before it and finishes after.
 */
/**
 * Content growth past the hosted budget is refused; a write that does not grow
 * the store (delete, shrinking edit) always passes, so a full store can drain.
 * Cost is the changed rows only: a full stringify per refused write let a /48
 * flood hold /api/health at p50 176 ms (S15-1). `dbBytes` is exact after every
 * upload (its body is measured) and tracks row deltas between uploads.
 */
let dbBytes = -1; // -1: unknown, measured on the next growth check
function storeBytes(): number {
  if (dbBytes < 0) dbBytes = Buffer.byteLength(JSON.stringify(loadDB(), null, 2));
  return dbBytes;
}
function rowsDelta<T>(before: T[], after: T[]): number {
  if (before === after) return 0; // same array: an in-place edit, bounded per row, exact again at the next upload
  // Exact in the pretty store: an element of a top-level array sits at indent 4 and adds ",\n".
  const size = (x: T) => Buffer.byteLength(JSON.stringify(x, null, 2).replace(/\n/g, "\n    ")) + 6;
  const had = new Set(before), kept = new Set(after);
  let delta = 0;
  for (const x of before) if (!kept.has(x)) delta -= size(x);
  for (const x of after) if (!had.has(x)) delta += size(x);
  if (before.length === 0 && after.length > 0) delta += 2; // "[]" opens to "[\n ... \n  ]"
  if (before.length > 0 && after.length === 0) delta -= 2;
  return delta;
}
function growsPastBudget(delta: number): boolean {
  return !isDesktop() && delta > 0 && storeBytes() + delta > DB_MAX_BYTES;
}
const STORAGE_FULL = "Saved-game storage is full right now. Delete a saved game to make room, then save again.";

async function saveDBAwaited(games: SavedGame[]): Promise<boolean | "full"> {
  const delta = rowsDelta(inMemoryDb?.games ?? [], games);
  if (growsPastBudget(delta)) return "full";
  if (!process.env.ELECTRON_USER_DATA_PATH && GCS_BUCKET) {
    inMemoryDb = { users: inMemoryDb?.users ?? [], games };
    if (dbBytes >= 0) dbBytes += delta;
    scheduleGcsSave(); // #85's coalescing pump — see this function's own comment for why this branch cannot also await a per-request result
    return true;
  }
  if (localFileSaveBlocked()) return false;
  try {
    const dbDir = path.dirname(DB_FILE);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }
    const payload: DB = { users: inMemoryDb?.users ?? [], games };
    writeFileAtomicSync(DB_FILE, JSON.stringify(payload, null, 2));
    inMemoryDb = { users: inMemoryDb?.users ?? [], games };
    dbBytes = -1;
    return true;
  } catch (err) {
    console.error("Error writing db.json:", err);
    return false;
  }
}

/**
 * `saveDBAwaited`, but a caller that is about to respond to an HTTP request
 * can use this to turn a real DESKTOP write failure into an honest 500
 * instead of the false "success" RED-DESKTOP-4/002 found — see
 * `saveDBAwaited`'s own comment for why the GCS/hosted branch cannot make
 * the same promise (it delegates to #85's coalescing pump, which is
 * deliberately not awaited per-request) and instead always reports success
 * once handed off, exactly like every other `saveDB` call site.
 */
async function saveDBOrFail(games: SavedGame[], res: express.Response): Promise<boolean> {
  const saved = await saveDBAwaited(games);
  if (saved === "full") { res.status(507).json({ error: STORAGE_FULL }); return false; }
  if (saved) return true;
  res.status(500).json({ error: "Could not save your changes. Please try again." });
  return false;
}

// A mail server that accepts and then goes quiet held register, forgot-password,
// delete-request and feedback open for nodemailer's defaults (2 min to connect,
// 10 min idle) — measured >90s, while the client gives up at 22s. The socket
// options close the connection; the whole-send deadline is what answers the
// request, since a slow drip resets an idle timer on every line.
const SMTP_DEADLINE_MS = (() => {
  const ms = Number(process.env.SMTP_DEADLINE_MS || 15_000);
  return Number.isFinite(ms) && ms > 0 ? ms : 15_000;
})();
const SMTP_SOCKET_TIMEOUTS = { connectionTimeout: SMTP_DEADLINE_MS, greetingTimeout: SMTP_DEADLINE_MS, socketTimeout: SMTP_DEADLINE_MS };

// Helper to get NodeMailer transporter
function getTransporter() {
  const host = process.env.SMTP_HOST ?? "";
  const port = process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT) : 587;
  const user = process.env.SMTP_USER ?? "";
  const pass = process.env.SMTP_PASS ?? "";

  if (host && user && pass) {
    const isGmail = host.toLowerCase().includes("gmail") || user.toLowerCase().includes("gmail");

    if (isGmail) {
      console.log(`Configuring specialized Gmail SMTP transporter for ${user}`);
      return nodemailer.createTransport({
        service: "gmail",
        auth: {
          user,
          pass,
        },
        ...SMTP_SOCKET_TIMEOUTS,
      });
    }

    console.log(`Configuring custom SMTP transporter via ${host}:${port} for ${user}`);
    return nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: {
        user,
        pass,
      },
      // Validate the SMTP server's TLS certificate by default. Disabling it
      // exposes SMTP credentials and mail contents to MITM, so only opt out via
      // an explicit dev-only flag (e.g. a self-signed local relay).
      ...(process.env.SMTP_ALLOW_INSECURE_TLS === "true"
        ? { tls: { rejectUnauthorized: false } }
        : {}),
      ...SMTP_SOCKET_TIMEOUTS,
    });
  }
  return null;
}

// Send real email verification
// A failed send tells the USER only that the send failed. The provider's own
// text names hosts, credential-failure codes and message ids ("535-5.7.8
// Username and Password not accepted ... af79cd13be357-...sm327404985a.11 -
// gsmtp") and it was being returned verbatim to the browser, where it reads as
// the visitor's fault and hands an attacker the mail topology. The detail is
// still logged server-side, where operators can act on it.
function verificationEmailFailure(emailErrorMsg: string): string {
  console.error('[register] verification email send failed:', emailErrorMsg);
  return 'Could not send the verification email just now. Please try again in a few minutes.';
}

async function sendVerificationEmail(email: string, code: string, username: string): Promise<{ success: boolean; via: string; messageId?: string; previewUrl?: string | null; smtpError?: string | null; }> {
  const transporter = getTransporter();
  const from = process.env.SMTP_FROM || `"Nash Equilibrium Simulator" <noreply@example.com>`;

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 500px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; padding: 32px; box-shadow: 0 4px 12px rgba(0,0,0,0.03); background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="font-size: 32px; display: inline-block; margin-bottom: 8px;">🧭</span>
        <h2 style="margin: 0; color: #0f172a; font-size: 22px; font-weight: 800; tracking-tight: -0.025em;">Nash Equilibrium Simulator</h2>
      </div>
      <p style="color: #334155; font-size: 15px; line-height: 1.6; margin-bottom: 16px;">Hello <strong>@${escapeHtml(username)}</strong>,</p>
      <p style="color: #475569; font-size: 14.5px; line-height: 1.6; margin-bottom: 24px;">To complete your setup, please enter this code into the Nash Equilibrium Simulator verification modal:</p>
      
      <div style="text-align: center; margin: 28px 0;">
        <span style="font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 34px; font-weight: 800; letter-spacing: 5px; color: #2563eb; background: #f0f7ff; padding: 14px 28px; border: 2px solid #bfdbfe; border-radius: 14px; display: inline-block;">
          ${code}
        </span>
      </div>

      <p style="color: #64748b; font-size: 12.5px; line-height: 1.6; margin-top: 28px; border-top: 1px solid #f1f5f9; padding-top: 18px; text-align: center;">
        This confirmation code expires in 10 minutes. If you did not create an account, you can safely ignore this email.
      </p>
    </div>
  `;

  if (!transporter) {
    throw new Error("SMTP configuration is incomplete/missing in .env. Please define SMTP_HOST, SMTP_PORT, SMTP_USER, and SMTP_PASS.");
  }

  try {
    const info = await withDeadline(transporter.sendMail({
      from,
      to: email,
      subject: `Your Nash Sim Verification Code: ${code}`,
      text: `Your Nash Sim verification code is: ${code}. It expires in 10 minutes.`,
      html: htmlContent,
    }), 'SMTP sendMail()', SMTP_DEADLINE_MS, 'SMTP');
    console.log("Verification email sent successfully using custom SMTP:", info.messageId);
    return { success: true, via: "smtp", messageId: info.messageId };
  } catch (err: any) {
    console.error("Failed to send email via custom SMTP, error details:", err);
    throw new Error(`SMTP Mail delivery failed: ${err.message}`);
  }
}

async function sendDeleteEmail(email: string, code: string, username: string): Promise<{ success: boolean; via: string; messageId?: string; }> {
  const transporter = getTransporter();
  const from = process.env.SMTP_FROM || `"Nash Equilibrium Simulator" <noreply@example.com>`;

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 500px; margin: 0 auto; border: 1px solid #fecaca; border-radius: 16px; padding: 32px; box-shadow: 0 4px 12px rgba(220, 38, 38, 0.03); background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="font-size: 32px; display: inline-block; margin-bottom: 8px;">⚠️</span>
        <h2 style="margin: 0; color: #991b1b; font-size: 20px; font-weight: 800; tracking-tight: -0.025em;">Confirm Account Deletion</h2>
      </div>
      <p style="color: #334155; font-size: 15px; line-height: 1.6; margin-bottom: 16px;">Hello <strong>@${escapeHtml(username)}</strong>,</p>
      <p style="color: #475569; font-size: 14.5px; line-height: 1.6; margin-bottom: 24px;">We received a request to permanently delete your Nash Equilibrium Simulator account. This action cannot be undone. To proceed, please enter this security confirmation code into the simulator's deletion screen:</p>
      
      <div style="text-align: center; margin: 28px 0;">
        <span style="font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 32px; font-weight: 800; letter-spacing: 5px; color: #dc2626; background: #fef2f2; padding: 14px 28px; border: 2px solid #fca5a5; border-radius: 14px; display: inline-block;">
          ${code}
        </span>
      </div>

      <p style="color: #64748b; font-size: 12.5px; line-height: 1.6; margin-top: 28px; border-top: 1px solid #f1f5f9; padding-top: 18px; text-align: center;">
        If you did not request to delete your account, please ignore this message and consider changing your password. This deletion confirmation code expires in 10 minutes.
      </p>
    </div>
  `;

  if (!transporter) {
    throw new Error("SMTP configuration is incomplete/missing in .env.");
  }

  try {
    const info = await withDeadline(transporter.sendMail({
      from,
      to: email,
      subject: `Confirm Account Deletion Request: ${code}`,
      text: `Your account deletion security code is: ${code}. It expires in 10 minutes.`,
      html: htmlContent,
    }), 'SMTP sendMail()', SMTP_DEADLINE_MS, 'SMTP');
    console.log("Account Deletion confirmation email sent successfully:", info.messageId);
    return { success: true, via: "smtp", messageId: info.messageId };
  } catch (err: any) {
    console.error("Failed to send deletion confirmation email, error details:", err);
    throw new Error(`SMTP Mail delivery failed: ${err.message}`);
  }
}

async function sendRecoveryEmail(email: string, code: string): Promise<{ success: boolean; via: string; messageId?: string; }> {
  const transporter = getTransporter();
  const from = process.env.SMTP_FROM || `"Nash Equilibrium Simulator" <noreply@example.com>`;

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 500px; margin: 0 auto; border: 1px solid #fed7aa; border-radius: 16px; padding: 32px; box-shadow: 0 4px 12px rgba(234, 88, 12, 0.04); background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="font-size: 32px; display: inline-block; margin-bottom: 8px;">🔑</span>
        <h2 style="margin: 0; color: #0f172a; font-size: 22px; font-weight: 800;">Password Recovery</h2>
        <p style="color: #64748b; font-size: 13px; margin-top: 6px;">Nash Equilibrium Simulator</p>
      </div>
      <p style="color: #475569; font-size: 14.5px; line-height: 1.6; margin-bottom: 24px;">We received a request to reset the password for this account. Enter the code below in the simulator to set a new password:</p>

      <div style="text-align: center; margin: 28px 0;">
        <span style="font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 34px; font-weight: 800; letter-spacing: 5px; color: #ea580c; background: #fff7ed; padding: 14px 28px; border: 2px solid #fed7aa; border-radius: 14px; display: inline-block;">
          ${code}
        </span>
      </div>

      <p style="color: #64748b; font-size: 12.5px; line-height: 1.6; margin-top: 28px; border-top: 1px solid #f1f5f9; padding-top: 18px; text-align: center;">
        This recovery code expires in 10 minutes. If you did not request a password reset, you can safely ignore this email — your password will not change.
      </p>
    </div>
  `;

  if (!transporter) {
    throw new Error("SMTP configuration is incomplete/missing in .env. Please define SMTP_HOST, SMTP_PORT, SMTP_USER, and SMTP_PASS.");
  }

  try {
    const info = await withDeadline(transporter.sendMail({
      from,
      to: email,
      subject: `Your Nash Sim Password Recovery Code: ${code}`,
      text: `Your Nash Sim password recovery code is: ${code}. It expires in 10 minutes.`,
      html: htmlContent,
    }), 'SMTP sendMail()', SMTP_DEADLINE_MS, 'SMTP');
    console.log("Password recovery email sent successfully:", info.messageId);
    return { success: true, via: "smtp", messageId: info.messageId };
  } catch (err: any) {
    console.error("Failed to send recovery email:", err);
    throw new Error(`SMTP Mail delivery failed: ${err.message}`);
  }
}

// Destination inbox for all user feedback submissions
const FEEDBACK_INBOX = process.env.FEEDBACK_INBOX || "daluan217@gmail.com";

async function sendFeedbackEmail(
  message: string,
  rating: number | null,
  fromEmail: string | null
): Promise<{ success: boolean; via: string; messageId?: string; }> {
  const transporter = getTransporter();
  // Always send from the project's own mailbox so anonymous submissions stay anonymous.
  const from = process.env.SMTP_FROM || `"Nash Equilibrium Simulator" <noreply@example.com>`;

  if (!transporter) {
    throw new Error("SMTP configuration is incomplete/missing in .env.");
  }

  const stars = rating && rating > 0
    ? "★".repeat(rating) + "☆".repeat(5 - rating) + ` (${rating}/5)`
    : "Not provided";
  const senderLabel = fromEmail ? fromEmail : "Anonymous";
  const safeMessage = (message || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 16px; padding: 32px; box-shadow: 0 4px 12px rgba(0,0,0,0.03); background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="font-size: 32px; display: inline-block; margin-bottom: 8px;">💬</span>
        <h2 style="margin: 0; color: #0f172a; font-size: 22px; font-weight: 800;">New User Feedback</h2>
        <p style="color: #64748b; font-size: 13px; margin-top: 6px;">Nash Equilibrium Simulator</p>
      </div>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
        <tr>
          <td style="color: #64748b; font-size: 13px; font-weight: 700; padding: 6px 0; width: 90px;">Rating</td>
          <td style="color: #ea580c; font-size: 15px; padding: 6px 0;">${stars}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-size: 13px; font-weight: 700; padding: 6px 0;">From</td>
          <td style="color: #334155; font-size: 14px; padding: 6px 0;">${escapeHtml(senderLabel)}</td>
        </tr>
      </table>
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; color: #334155; font-size: 14.5px; line-height: 1.6; white-space: pre-wrap;">${safeMessage}</div>
      <p style="color: #94a3b8; font-size: 11.5px; line-height: 1.6; margin-top: 24px; border-top: 1px solid #f1f5f9; padding-top: 16px; text-align: center;">
        Submitted on ${new Date().toUTCString()}${fromEmail ? " — reply directly to this email to respond." : " — this submission was sent anonymously."}
      </p>
    </div>
  `;

  const textContent =
    `New feedback for Nash Equilibrium Simulator\n\n` +
    `Rating: ${stars}\nFrom: ${senderLabel}\n\n${message}`;

  try {
    const info = await withDeadline(transporter.sendMail({
      from,
      to: FEEDBACK_INBOX,
      ...(fromEmail ? { replyTo: fromEmail } : {}),
      subject: `New Feedback${rating ? ` (${rating}★)` : ""} — Nash Equilibrium Simulator`,
      text: textContent,
      html: htmlContent,
    }), 'SMTP sendMail()', SMTP_DEADLINE_MS, 'SMTP');
    console.log("Feedback email sent successfully:", info.messageId);
    return { success: true, via: "smtp", messageId: info.messageId };
  } catch (err: any) {
    console.error("Failed to send feedback email:", err);
    throw new Error(`SMTP Mail delivery failed: ${err.message}`);
  }
}

// The coding to send, of those on offer, for an Accept-Encoding: the higher q wins, a tie goes to br, `*` covers an
// unlisted coding, q=0 refuses; undefined is identity. q is clamped to [0, 1] (RFC 9110 §12.4.2): `gzip;q=5` ties br
// at 1, and `br;q=-1` refuses br rather than falling back to `*`. The ONE negotiation for every compressed answer.
function pickCoding(acceptEncoding: string, br: boolean, gzip: boolean): "br" | "gzip" | undefined {
  const qOf = (coding: string) => {
    let own = -1, star = 0;
    for (const part of acceptEncoding.toLowerCase().split(",")) {
      const [name, ...params] = part.split(";").map((s) => s.trim());
      const qp = params.find((p) => p.startsWith("q="));
      const v = qp === undefined ? 1 : Number(qp.slice(2));
      const q = Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0;
      if (name === coding) own = Math.max(own, q); else if (name === "*") star = Math.max(star, q);
    }
    return own >= 0 ? own : star;
  };
  const qb = br ? qOf("br") : 0, qg = gzip ? qOf("gzip") : 0;
  return qb > 0 && qb >= qg ? "br" : qg > 0 ? "gzip" : undefined;
}

async function startServer() {
  // First thing, before anything else touches the filesystem or binds a
  // port: refuse to run as a second writer against a data directory another
  // live process already owns. See acquireDesktopLock's own comment. A
  // `false` return means the failure has already been reported (a
  // standalone run's process.exit(1), or the packaged app's dialog hook) —
  // either way this function must stop here: no initDB, no listen.
  if (!acquireDesktopLock()) return;
  // Only now may the session key be read or created: desktopAuthSecret()
  // WRITES, and until the line above returned true this process might have
  // been the second instance whose write would land in another process's
  // data directory. See authSecret()'s comment for the measured race.
  primeAuthSecret();
  // RED-DESKTOP-7/001: clean up any db.json.tmp-* scratch file an earlier,
  // interrupted writeFileAtomicSync could not remove itself. Safe exactly
  // here — the lock above already guarantees no other process can be
  // writing this directory right now, and this runs before this process's
  // own first save.
  //
  // The age threshold is overridable ONLY for tests (CodeRabbit, this PR):
  // a "young, not-yet-stale" fixture is written just before this process is
  // spawned, and on a slow/loaded machine the gap between that write and
  // THIS line running could plausibly approach the 5s production default,
  // making the test flaky through no fault of the sweep itself. The
  // production default (5000ms) is unchanged when the var is unset.
  const sweepMaxAgeMs = Number(process.env.NASH_TMP_SWEEP_MAX_AGE_MS);
  sweepStaleAtomicTmpFiles(DB_FILE, Number.isFinite(sweepMaxAgeMs) && sweepMaxAgeMs > 0 ? sweepMaxAgeMs : undefined);

  const app = express();
  app.disable("x-powered-by"); // advertised the framework on every response (sweep 26)
  // Hosted: a string body (every res.json) of 1 KB or more goes out br/gzip by pickCoding. A 200-game library was
  // 80 KB raw and Cloud Run compresses nothing (sweep 28, S28-1). send then sets Content-Length, a per-coding ETag
  // and 304 from the coded bytes. br q5 costs ~1 ms on the library (q11 ~80 ms). BREACH needs a credential the
  // browser attaches on its own; auth here is a Bearer header only (pinned in src/compression.cloud.test.ts).
  if (process.env.IS_ELECTRON !== "true") {
    const send = app.response.send;
    app.response.send = function (this: express.Response, body?: unknown) {
      if (typeof body === "string" && Buffer.byteLength(body) >= 1024) {
        this.vary("Accept-Encoding");
        const coding = pickCoding(String(this.req.headers["accept-encoding"] ?? ""), true, true);
        if (coding) {
          this.setHeader("Content-Encoding", coding);
          body = coding === "br" ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }) : zlib.gzipSync(body);
        }
      }
      return send.call(this, body);
    };
  }
  const PORT = parseInt(process.env.PORT || "3000", 10);

  // Trust the proxy in front of us (e.g. Cloud Run) so req.ip reflects the real
  // client for rate limiting. Configurable because trusting X-Forwarded-For when
  // NOT behind a trusted proxy would let clients spoof their IP. Set TRUST_PROXY
  // to a hop count (e.g. "1"), "true", or a subnet; defaults to off for local.
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy) {
    app.set("trust proxy", /^\d+$/.test(trustProxy) ? parseInt(trustProxy, 10)
      : trustProxy === "true" ? true
      : trustProxy);
  }

  // SR-63 (DNS rebinding). On the desktop every route answers as `local-owner`
  // with no credential, so the only thing standing between a web page and the
  // user's library is that the page cannot reach 127.0.0.1 as a first-party
  // origin. DNS rebinding defeats exactly that: attacker.example resolves to
  // its own server, the page loads, then the name re-resolves to 127.0.0.1.
  // The browser now believes attacker.example:<port> IS the origin, so it
  // sends NO Origin header at all and CORS never runs.
  // MEASURED against the real bundle: `Host: evil.example:<port>` with no
  // Origin returned 200 and the whole saved-game library, and a POST with the
  // same Host created a game owned by local-owner. With an Origin it was also
  // echoed back in Access-Control-Allow-Origin, because the same-origin test
  // below compares Origin against this very Host — the attacker controls both
  // sides of that comparison.
  // The fix is to stop trusting the request's own alias: the desktop binds
  // loopback, so a request whose Host is not a loopback literal did not come
  // from the app's own origin, whatever it claims.
  // REGISTERED FIRST, ahead of every other middleware. It used to sit after the
  // `www` -> apex 301 and the body parser, so a rebound page still got a real
  // answer out of the app: measured, `Host: www.nash-equilibrium-simulator.com`
  // returned "301 -> https://nash-equilibrium-simulator.com<path+query>", and
  // express.json() parsed an attacker's body before anything rejected it. The
  // 301 leaks nothing by itself, but "rejected before any route" has to be true
  // of the whole stack or the next middleware added above it repeats this.
  if (process.env.IS_ELECTRON === "true") {
    app.use((req, res, next) => {
      const host = typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : "";
      // RFC 7230 §5.4: an IPv6 literal MUST be bracketed, so the two forms are
      // matched separately rather than by stripping a trailing ":<digits>"
      // from anything. Stripping blindly also ate the tail of an UNBRACKETED
      // IPv6 address: "::1:14321" (a real, non-loopback address) became "::1"
      // and was accepted. Not reachable — a browser cannot be made to send an
      // unbracketed IPv6 Host, and a local process needs no bypass — but an
      // exact match costs the same as an approximate one.
      // The bracketed branch requires a colon: brackets are IPv6-only, so
      // "[127.0.0.1]" is malformed and must not be read as the loopback IPv4
      // it resembles. No privilege rides on it (that host is allowed
      // unbracketed anyway), but a guard should mean exactly what it says.
      const m = /^\[([0-9a-f.]*:[0-9a-f:.]*)\](?::\d+)?$/.exec(host)  // [::1] or [::1]:port
        ?? /^([a-z0-9.-]+)(?::\d+)?$/.exec(host);                     // 127.0.0.1 / localhost
      const hostname = m ? m[1] : "";
      if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1") {
        next();
        return;
      }
      res.status(403).json({ error: "Invalid Host header." });
    });
  }

  // Baseline security headers. A full content CSP is intentionally omitted here
  // because the app loads Google Analytics + inline scripts and Plotly may use
  // eval/blob workers — tightening script/style/connect needs browser testing.
  // Second only to the Host guard: it sat after the www 301 and express.json, so
  // those answers and every body-parser 400/413/415 went out bare (sweep 26).
  // HSTS is hosted-only and unconditional: UAs ignore it over http (RFC 6797 §8.1).
  const sendHsts = process.env.IS_ELECTRON !== "true";
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    if (sendHsts) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    next();
  });

  // `www` is not a canonical host (sitemap/robots/canonical all use the bare
  // apex): 301 it straight to the apex, same shape as the existing http->https
  // redirect at the edge. Case-insensitive host match; preserves path+query.
  app.use((req, res, next) => {
    const host = req.headers.host;
    // A trailing-dot FQDN or an explicit port is still www (live, Google's edge 301s both).
    if (host && /^www\.nash-equilibrium-simulator\.com\.?(?::\d+)?$/i.test(host)) {
      // Only an origin-form target ("/…") is a path. Node also accepts absolute-form and "*",
      // and appending those made `GET pany://x/` answer …simulator.company (sweep 21).
      const target = req.originalUrl.startsWith("/") ? req.originalUrl : "/";
      res.redirect(301, `https://nash-equilibrium-simulator.com${target}`);
      return;
    }
    next();
  });

  // Parse JSON bodies
  app.use(express.json());
  // Review #13 F1: several account routes mutate memory and ignore saveDB's
  // result. While the data folder is not ours, no write claims success.
  app.use(["/api/auth", "/api/games"], (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || ensureDesktopDirOurs()) return next();
    res.status(500).json({ error: "Could not save your changes: the app's data folder was moved or replaced while it "
      + "was running. Quit and reopen the app, then try again." });
  });

  // Account data (sessions, games, admin PII) is never kept in a browser's or
  // proxy's cache: on a shared machine it outlived sign-out (sweep 11).
  app.use(["/api/auth", "/api/games", "/api/admin"], (req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

  // CORS for cross-origin API access (e.g. from the local Electron client to the
  // website backend). Set CORS_ALLOWED_ORIGINS (comma-separated) to restrict to
  // known origins; if unset we fall back to "*" for backward compatibility.
  const corsAllowlist = (process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",").map(o => o.trim()).filter(Boolean);
  // The desktop (Electron) client runs on http://127.0.0.1:<port> and calls the
  // hosted backend cross-origin — treat localhost as a trusted first-party origin.
  const isLocalClientOrigin = (origin: string) =>
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    // `.toLowerCase()`: Express routes case-INSENSITIVELY unless
    // `caseSensitive` is set, and it is not — so `GET /api/ADMIN/stats` is
    // served by the same handler as `/api/admin/stats`, while a case-sensitive
    // startsWith here fell to the else-branch and set
    // `Access-Control-Allow-Origin: *` on it. MEASURED with a valid
    // x-admin-secret: /api/ADMIN/stats and /API/ADMIN/STATS both returned the
    // real stats body (totalUsers, verifiedUsers, …) with ACAO `*`, so any web
    // page could read admin PII cross-origin. The gate has to agree with the
    // router it is protecting.
    if (req.path.toLowerCase().startsWith("/api/admin/")) {
      // Admin returns user PII and is gated by x-admin-secret. Don't expose it to
      // arbitrary internet origins via "*"; allow cross-origin calls only from the
      // first-party local (Electron) client or explicitly allowlisted origins.
      if (origin && (isLocalClientOrigin(origin) || corsAllowlist.includes(origin))) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "x-admin-secret");
      }
    } else if (process.env.IS_ELECTRON === "true") {
      // SR-57. `*` is harmless on the hosted site, where every private route
      // needs a bearer token — /api/games there is 401 without one (verified
      // against production). The DESKTOP is the opposite: it authenticates
      // nothing, because `resolveGameOwner` hands any caller the `local-owner`
      // identity, so /api/games answers 200 with the user's whole library and
      // POST /api/games writes to it. The same `*` in front of that means any
      // page the user visits while the app is running can read and modify
      // their saved games with a plain cross-origin fetch to
      // http://127.0.0.1:14321 — no token to steal, no prompt, nothing on
      // screen. MEASURED: GET with `Origin: https://evil.example` returned
      // `Access-Control-Allow-Origin: *` and 521 bytes of game data; POST
      // created a game owned by local-owner.
      //
      // Loopback binding is not the boundary here. It stops another MACHINE,
      // not another ORIGIN in the user's own browser — that is exactly what
      // CORS is for, and `*` switches it off. The app's own renderer is a
      // loopback origin, so it keeps working; the rule is the same one the
      // admin branch above already uses.
      // SR-59. "Loopback" is too wide, and it was measured to be: with
      // `isLocalClientOrigin` alone, http://127.0.0.1:5173,
      // http://localhost:8080 and https://localhost:443 were each echoed back,
      // so a Vite dev server, a Jupyter notebook, or any other local app or
      // page the user runs could read the whole saved-game library. The
      // renderer does not need that latitude: it is loaded with
      // `mainWindow.loadURL('http://127.0.0.1:<port>')` and `getApiUrl`
      // returns a RELATIVE path in local mode, so its requests are
      // same-origin and carry no Origin header at all (they fall through
      // untouched — no ACAO is needed for a same-origin request).
      //
      // The bound port is not a constant (the EADDRINUSE walk moves it), so
      // the app's own origin is derived from the REQUEST's Host rather than
      // hardcoded: same-origin means origin.host === host. That stays correct
      // whatever port the walk lands on, and cannot be spoofed into echoing a
      // FOREIGN origin — a request from evil.example carries the app's Host
      // and evil.example's Origin, which do not match.
      // The Host guard above has already rejected anything that is not a
      // loopback literal, so comparing against it is safe here. The SCHEME is
      // compared too: the app's renderer is loaded over plain http, and
      // `https://127.0.0.1:<port>` is a DIFFERENT origin that was being echoed
      // because only `.host` was checked (reviewer finding, 2026-09-20).
      const sameOriginAsApp = (() => {
        if (!origin || !req.headers.host) return false;
        try {
          const u = new URL(origin);
          return u.host === req.headers.host && u.protocol === "http:";
        } catch { return false; }
      })();
      if (origin && (sameOriginAsApp || corsAllowlist.includes(origin))) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-admin-secret");
      }
    } else {
      if (corsAllowlist.length === 0) {
        res.setHeader("Access-Control-Allow-Origin", "*");
      } else if (origin && corsAllowlist.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      // PATCH is how the client updates a saved game in place (scenario keep,
      // rename); leaving it out of the preflight answer breaks those calls for
      // every cross-origin client (the Electron app) while the same-origin
      // website works — the failure reads as "couldn't reach the server".
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-admin-secret");
    }

    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }
    next();
  });

  // Every /api/auth field is a string when present. Each route did
  // `email.trim()` / `verifyPassword(password, ...)` / `safeEqual(stored, code)`
  // on whatever JSON arrived, so `{"email":5}` or `{"password":{}}` answered
  // 500 "Internal server error" on login, register, verify, forgot, reset and
  // delete-confirm (live, sweep 1). A malformed field is the client's error.
  const authFieldsAreStrings = (b: unknown): boolean => {
    if (b === null || typeof b !== "object" || Array.isArray(b)) return false;
    const r = b as Record<string, unknown>;
    return ["username", "email", "password", "code", "newPassword"].every((f) => r[f] == null || typeof r[f] === "string");
  };
  app.use("/api/auth", (req, res, next) => {
    if (req.method !== "POST" || req.body === undefined || authFieldsAreStrings(req.body)) return next();
    res.status(400).json({ error: "Invalid request." });
  });

  // Hosted: every route that reads or writes accounts/games needs a store this
  // process has read (see `requireGcsStore`). Mounted after CORS so a 503 is
  // still readable cross-origin; OPTIONS never reaches here.
  app.use(["/api/admin", "/api/auth", "/api/games"], requireGcsStore);

  // ── Admin Stats API ────────────────────────────────────────────────────────
  app.get("/api/admin/stats", rateLimit("admin", 10, 60_000), asyncHandler(async (req, res) => {
    const secret = req.headers["x-admin-secret"] as string;
    // Fail closed: reject when ADMIN_SECRET is unconfigured or the header is
    // missing — otherwise an unset env makes `undefined !== undefined` false and
    // the check passes, exposing all-user PII to an unauthenticated caller.
    if (!process.env.ADMIN_SECRET || !secret || !safeEqual(secret, process.env.ADMIN_SECRET)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    // Hosted, the games are counted off one listing of their objects.
    let stored: Map<string, number> | null = null;
    if (accountGames) {
      try { stored = await accountGames.counts(); } catch (err) {
        console.error("Admin stats: listing the saved-game objects failed:", err);
        res.setHeader("Retry-After", "30");
        return res.status(503).json({ error: "Saved-game counts are temporarily unavailable. Please try again shortly." });
      }
    }
    const db = loadDB();
    const gamesOf = (u: User) => (stored ? [u.id, ...(u.mergedFrom ?? [])].reduce((n, k) => n + (stored.get(k) ?? 0), 0) : db.games.filter(g => g.userId === u.id).length);
    const now = Date.now();
    const day = 86400000;
    const signupsToday = db.users.filter(u => {
      // Use verificationCodeExpires as a rough creation timestamp proxy
      // (set to now + 10min on register, so creation ≈ expires - 10min)
      const created = u.verificationCodeExpires - 10 * 60 * 1000;
      return created > now - day;
    }).length;
    const signupsThisWeek = db.users.filter(u => {
      const created = u.verificationCodeExpires - 10 * 60 * 1000;
      return created > now - 7 * day;
    }).length;
    res.json({
      totalUsers: db.users.length,
      verifiedUsers: db.users.filter(u => u.isVerified).length,
      unverifiedUsers: db.users.filter(u => !u.isVerified).length,
      totalGames: stored ? [...stored.values()].reduce((a, b) => a + b, 0) : db.games.length,
      signupsToday,
      signupsThisWeek,
      users: db.users.map(u => ({
        username: u.username,
        email: u.email,
        isVerified: u.isVerified,
        gamesCount: gamesOf(u),
      })),
    });
  }));

  // ── Authentication API ─────────────────────────────────────────────────────

  // Express API health check
  app.get("/api/health", (req, res) => {
    // pid lets a test's boot() confirm it is talking to the child it spawned,
    // not a stray process another agent left listening on the same port.
    // `capabilities` is how the CLIENT decides whether to show a
    // flag-gated action at all — no auth, no DB read, no rate limit, read at
    // request time (same style as the flag itself) so a flag flip is visible
    // on the very next probe. `scenarioRegen` additionally requires
    // `canInvent()`: showing the button when the process could never invent
    // anything (no credentials, no bank) would only ever produce the
    // 200-with-null-scenario `no-key` response.
    // backendVersion: this deploy's OWN package.json version (see
    // BACKEND_VERSION above) — deliberately distinct from /api/version's
    // desktop-release metadata, and the signal src/e2e/live-smoke.mjs's
    // deploy-verify gate uses to tell a fresh backend deploy from a stale
    // one when the frontend asset hash hasn't changed.
    res.json({ status: "ok", pid: process.pid, backendVersion: BACKEND_VERSION, capabilities: { scenarioRegen: scenarioRegenEnabled() && canInvent() } });
  });

  // Latest desktop app version — written to GCS by the release CI alongside the DMG.
  // The installed Electron app polls this to decide whether to prompt for an update.
  app.get("/api/version", rateLimit("version", 60, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    try {
      if (!process.env.ELECTRON_USER_DATA_PATH && GCS_BUCKET) {
        const { Storage } = await import('@google-cloud/storage');
        const file = new Storage().bucket(GCS_BUCKET).file('app-version.json');
        // Deadlined: this is the route the INSTALLED desktop app polls to
        // decide whether to prompt for an update. Without one, a GCS that
        // accepts the socket and never answers hangs the request forever
        // rather than failing it. A breach lands in the catch below, so the
        // client sees the same 500 it already sees on any GCS failure.
        const [exists] = await withDeadline(file.exists(), 'app-version.json exists()');
        if (exists) {
          const [content] = await withDeadline(file.download(), 'app-version.json download()');
          res.setHeader('Cache-Control', 'no-store');
          return res.type('application/json').send(content.toString('utf-8'));
        }
      }
      return res.json({ version: null });
    } catch (error: any) {
      console.error("Error reading app version:", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  }));

  // ── Report API ─────────────────────────────────────────────────────────────
  // Grounded LLM analysis with deterministic fallback. The client renders model
  // prose only when validation passes; a refusal, truncation, or hallucination
  // degrades to the existing deterministic panel rather than showing something
  // wrong. That makes the fallback path exercised in normal operation.
  app.post("/api/report", rateLimit("report", 20, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    const payoffs = cleanPayoffs(req.body?.payoffs);
    const scenario = cleanScenario(req.body?.scenario);
    if (!payoffs) {
      return res.status(400).json({ error: "Invalid payoff matrix." });
    }

    // NASH_PAYOFF_TEMPLATE=1 — PROTOTYPE, default OFF. Rung 3 of the constraint
    // ladder: render the mathematical sentences of ORDINARY games from the
    // solver, exactly as tie games already are, and let the model supply only
    // the scenario. Built so the tradeoff can be MEASURED rather than argued:
    // across twelve adversarial rounds the templated surface produced one
    // defect ever while free prose plateaued at 2-4%. Adopting this is a
    // product decision — it trades some of the model's voice for that
    // guarantee — so it stays behind a flag until that decision is made.
    if (process.env.NASH_PAYOFF_TEMPLATE === '1') {
      const p2 = payoffs;
      const isTie = p2.a11 === p2.a21 || p2.a12 === p2.a22 || p2.b11 === p2.b12 || p2.b21 === p2.b22;
      if (!isTie && req.body?.scenarioOnly !== true) {
        let invented: SuggestedScenario | null = null;
        // `scenarioIsUsable`, NOT the truthiness of `scenario`.
        //
        // `cleanScenario` returns an OBJECT when ANY of name/row1/row2/col1/
        // col2/description is non-empty, so `!scenario` treated a game with
        // nothing but a NAME as "the user already has a scenario". Every other
        // site in the codebase asks `scenarioIsUsable` — all four labels, or a
        // description of >=12 words — including `scenarioBlock`, the
        // `scenarioOnly` path, and the client's own post-save regen guard.
        // So a scenario that was "supplied" here was "unusable" everywhere
        // else, and rung 3 then neither used it nor replaced it.
        //
        // REACHED IN FOUR CLICKS ON THE DEFAULT SAVE PATH: the save dialog
        // requires only a name, and the server itself manufactures a
        // description ("Custom payoff matrix saved by <username>") below. So a
        // user who saves a game with just a name got generic Row/Col prose and
        // no story on every explain, forever — while the same request at rung 0
        // reaches scenarioBlock's "Nothing usable: let the model invent one"
        // and gets a story. The fix must therefore test USABILITY, not
        // presence.
        const supplied = scenarioIsUsable(scenario);
        // RED-CLOUD-6/002: undefined unless the model ladder was fully
        // exhausted and `inventScreenedScenario`'s own last-resort bank draw
        // is what actually supplied `invented` — see that function's comment.
        let inventedSource: 'bank-fallback' | undefined;
        if (!supplied && canInvent()) {
          try {
            // Screened AND rerolled, exactly like the other two paths. Under
            // rung 3 the scenario must also be CLAIM-FREE: the solver states
            // the mathematics, so a description that asserts anything decidable
            // is both unnecessary and the only remaining defect surface (T1
            // measured it at 11.4%).
            const drawn2 = await inventScreenedScenario(
              payoffs,
              (reason) => console.warn(`[report] rung-3 scenario dropped: ${reason}`),
              undefined,
              false,
              clientGoneSignal(res),
            );
            invented = drawn2.scenario;
            inventedSource = drawn2.scenarioSource;
          } catch { invented = null; }
        }
        // Labels follow USABILITY too. A name-only scenario is truthy, so
        // `scenario ?? invented` kept selecting it and rendered the prose in
        // Row/Col even once a fully-labelled story had been invented beside it.
        const labels2 = supplied ? scenario : (invented ?? scenario);
        const truth2 = computeAllNE(payoffs);
        // ONE pass, used twice. The comment below says the claims are "derived
        // in the SAME pass as the prose so the two cannot drift" — and the code
        // called tieProseFull twice, so that was true only because the function
        // happens to be pure. Bind it and the comment is a guarantee instead of
        // a coincidence.
        const rendered2 = tieProseFull(payoffs, labels2 ?? null);
        return res.json({
          source: 'template',
          report: {
            claimedEquilibria: truth2.map((n) => ({ type: n.type, x: n.x, y: n.y })),
            prose: rendered2.prose,
            // The renderer declares what it asserts, derived in the SAME pass as
            // the prose so the two cannot drift. Was `null`, which made the
            // DETERMINISTIC surface less verifiable than the model's.
            proseClaims: rendered2.claims,
            suggestedScenario: supplied ? undefined : invented ?? undefined,
            // Undefined on every ordinary model-drawn or user-supplied
            // scenario; 'bank-fallback' only on the residual reroll-ladder
            // exhaustion RED-CLOUD-6/002 measured (~1.6% of invention draws).
            scenarioSource: supplied ? undefined : inventedSource,
          },
          groundTruth: truth2,
          validation: null,
        });
      }
    }

    // Tie-game policy, set by NASH_LLM_TIES:
    //   '0'        — withhold LLM prose entirely (the deterministic panel
    //                explains ties and continua exactly). Both models
    //                concentrate their residual errors here (rounds L1/L2/C1,
    //                and L4: 7 of 17 tie prose surfaces wrong).
    //   'template' — render the mathematical sentences from the solver and let
    //                the model supply only the scenario.
    // Anything else sends tie games to the model like any other game.
    const tiePolicy = process.env.NASH_LLM_TIES;
    if (tiePolicy === '0' || tiePolicy === 'template') {
      const p = payoffs;
      const tie = p.a11 === p.a21 || p.a12 === p.a22 || p.b11 === p.b12 || p.b21 === p.b22;
      if (tie) {
        // NASH_LLM_TIES=template: the model's DECLARATIONS on tie games are
        // reliably exact (round L4: every declared claim true) while its free
        // prose is not (7 of 17 tie prose surfaces wrong). So the mathematical
        // sentences are rendered from the solver and the model is asked only
        // for a scenario — the work it does well (L4 stories: 46/46 correct).
        if (tiePolicy === 'template') {
          // A supplied scenario is the user's own game description: the
          // non-tie path never replaces it, and neither may this one. Only
          // invent when nothing was supplied. (Round C14 draw 60: a `let
          // scenario` here shadowed the request's scenario, so a user who
          // supplied "Night Shift / Day Shift" was shown a mathematically
          // perfect paragraph about options that were not in their game.)
          let invented: SuggestedScenario | null = null;
          let inventFailure: string | undefined;
          // RED-CLOUD-6/002: see the non-tie branch's own comment.
          let inventedSourceTie: 'bank-fallback' | undefined;
          // Usability, not presence — the same predicate the non-tie branch and
          // every other site now use.
          const suppliedTie = scenarioIsUsable(scenario);
          if (!suppliedTie && canInvent()) {
            try {
              // Screened AND rerolled through the shared draw. The screening
              // half of this was unified in #56 and its comment (kept below)
              // already claimed parity; the RETRY half was not, and this was
              // the branch left without one. Same button, same user, same
              // model: 1.30% of tie-game presses of "New AI scenario" returned
              // no story against 0.00% of non-tie presses, z=6.3 at n=3000 per
              // cell — decided entirely by whether the matrix happens to
              // contain a payoff tie, which the user never sees.
              //
              // The screen itself: the declarations gate, the CLAIM-FREE
              // screen, AND the label-aware direction/dependence checks over
              // the free description. C15 draw 56's story denied a payoff tie
              // that the template paragraph beside it stated aloud.
              //
              // The claim-free screen was MISSING here until 2026-08-29, while
              // this comment already claimed parity. Every claim-free rule —
              // the payoff rules, "in response", "before B chooses" — silently
              // did not apply to tie games, which are 12.7% of a random sample.
              // Found by adversarial round #2: "The shop owner chooses between
              // Open Records and Restrict Records when responding to the
              // review" shipped on a tie game (b11 = b12 = -1) even though the
              // screen drops that exact description.
              const drawn = await inventScreenedScenario(
                payoffs,
                (reason) => console.warn(`[report] tie-path scenario dropped: ${reason}`),
                undefined,
                false,
                clientGoneSignal(res),
              );
              invented = drawn.scenario;
              inventFailure = drawn.failure;
              inventedSourceTie = drawn.scenarioSource;
            } catch { invented = null; }
          }
          // Labels for the rendered sentences: the user's own scenario when it
          // is USABLE, an invented one otherwise.
          const labels = suppliedTie ? scenario : (invented ?? scenario);
          if (req.body?.scenarioOnly === true) {
            // The reason must name what actually happened. This reported
            // 'validation-failed' for a provider error, an unparseable draw,
            // and for NO CREDENTIALS AT ALL — the non-tie path on the same
            // server correctly says 'no-key' for the last of those. Not
            // user-visible today, because the client prints one fixed string
            // whatever it receives, but it is the envelope's contract and an
            // eval reading it would be misled.
            return res.json(invented
              ? { scenario: invented, scenarioSource: inventedSourceTie }
              : {
                  scenario: null,
                  failure: suppliedTie ? 'scenario-supplied'
                    : !canInvent() ? 'no-key'
                    : (inventFailure ?? 'validation-failed'),
                });
          }
          const truth = computeAllNE(payoffs);
          // One pass, used twice — see the note on the non-tie branch.
          const rendered = tieProseFull(payoffs, labels ?? null);
          return res.json({
            source: 'template',
            report: {
              claimedEquilibria: truth.map((n) => ({ type: n.type, x: n.x, y: n.y })),
              prose: rendered.prose,
              proseClaims: rendered.claims,
              // Never offer a replacement the user did not ask for.
              suggestedScenario: suppliedTie ? undefined : invented ?? undefined,
              scenarioSource: suppliedTie ? undefined : inventedSourceTie,
            },
            groundTruth: truth,
            validation: null,
          });
        }
        if (req.body?.scenarioOnly === true) return res.json({ scenario: null, failure: 'tie-game' });
        return res.json({
          source: 'deterministic',
          report: null,
          groundTruth: computeAllNE(payoffs),
          validation: null,
          fallbackReason: 'tie-game',
        });
      }
    }

    // The slim path behind "New AI scenario": the explanation on screen is
    // already validated, so only a fresh STORY is wanted — ~300 output
    // tokens instead of ~650, roughly halving that button's latency and its
    // retry. Same story-claims gate, one retry, suggestion withheld on a
    // double failure. Never cached: freshness is the request.
    if (req.body?.scenarioOnly === true) {
      if (!canInvent()) {
        return res.json({ scenario: null, failure: "no-key" });
      }
      // The tie path already refuses to replace a scenario the user supplied;
      // the ordinary path did not, so scenarioOnly handed back a substitute
      // (round T2). Never offer a replacement the user did not ask for.
      if (scenarioIsUsable(scenario)) {
        return res.json({ scenario: null, failure: "scenario-supplied" });
      }
      // ONE shared draw with the other two paths. The screening half of this
      // was unified in #56 and the comment below records why; the RETRY and the
      // NASH_SCENARIO_CHECKS opt-out were left behind, and the reroll that used
      // to live here inline is now the shared instrument every branch uses.
      //
      // The original note, still the reason the shared screen exists:
      // The claim-free screen belongs here too, and its absence was the single
      // biggest hole in the scenario surface. The rung-3 report path and the
      // tie path both called it; this path did not, so it dropped the digit
      // rule and all six CLAIMY rules — and then retried, meaning the LOOSEST
      // gate was the one that got two draws while the strictest got one.
      // What made it user-visible is that the split is on the MATRIX, not on
      // the button. Ties are 12.7% of a random sample, so roughly 87% of clicks
      // on that button took the weaker path — same button, same user, same
      // model, different screening because of something about the matrix the
      // user never sees.
      // Measured before changing it: 4 of 4 known positives the report path
      // rejects sailed through here, including a real "Col1 or Col2" draw that
      // was rejected in the wild on the other path. Cost of parity across 890
      // stored draws: 2 newly withheld, 0.23%.
      //
      // The reroll's own measurement, unchanged: a draw that never came back at
      // all (`max-tokens`) used to get no second chance, at 7.5% of calls once
      // the stakes hint lengthened the prompt (9 of 120 vs 0 of 120 without it,
      // p=0.0033). Roughly one click in thirteen.
      const { scenario: invented, failure, scenarioSource } = await inventScreenedScenario(
        payoffs,
        (reason) => console.warn(`[report] scenarioOnly scenario dropped: ${reason}`),
        undefined,
        false,
        clientGoneSignal(res),
      );
      return res.json({ scenario: invented, failure: invented ? null : (failure ?? "error"), scenarioSource });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // EVERYTHING BELOW THIS LINE IS UNREACHABLE IN PRODUCTION. Read this before
    // trusting anything in it.
    //
    // Production sets NASH_PAYOFF_TEMPLATE=1 and NASH_LLM_TIES=template
    // (cloudbuild.yaml for the site, electron-main.cjs for the desktop), and
    // those two flags PARTITION the input space: every request returns from the
    // rung-3 branch, the tie branch, or the scenarioOnly branch above. PROVEN
    // ON THE WIRE by RED-PIPELINE rather than by reading — seven requests
    // covering every shape (plain, bypassCache, an identical repeat, tie,
    // scenarioOnly on tie and non-tie, and a fully usable supplied scenario)
    // produced six provider calls, and all six were the SCENARIO call. Zero
    // report calls.
    //
    // FOUR GUARANTEES ARE THEREFORE BELIEVED AND NOT HELD:
    //   * `generateReport`, `validateReport`, `validateProseClaims`, the
    //     rank-and-replace retry, `orphanedLabels` and `proseClaimsFailed` are
    //     all unreachable.
    //   * `source: 'llm'` and `source: 'deterministic'` are unreachable, so
    //     EVERY `fallbackReason` is unreachable — including 'no-key'. On an
    //     unkeyed deploy the client is never told there is no model; it just
    //     gets a template report with no story.
    //   * App.tsx's `source === 'llm' && validation?.ok === true` clause, and
    //     with it the client's whole untrusted-envelope rendering, is dead.
    //   * The report cache that lived here was DELETED (BLUE-LOOP-CLOUD-22):
    //     written only under `source === 'llm'`, it never served, and no test
    //     could fail on its key. Clients still send `bypassCache`; it is ignored.
    //
    // NOT DELETED ON PURPOSE: rung 2 (model states the payoffs, solver still
    // states the equilibria) is on the roadmap and will need all of it.
    // Labelled instead, because the cost of this code is not that it runs — it
    // is that four guarantees look live to anyone reading the file.
    // ─────────────────────────────────────────────────────────────────────────

    const groundTruth = computeAllNE(payoffs);

    // No key for the configured model's provider: local Electron mode, or an
    // unkeyed deploy. Not an error — fall through to the deterministic report.
    if (!hasCredentials(DEFAULT_MODEL)) {
      const envelope: ReportEnvelope = {
        source: "deterministic",
        report: null,
        validation: null,
        groundTruth,
        fallbackReason: "no-key",
      };
      return res.json(envelope);
    }

    // Model is server-controlled on purpose — a client-supplied model would let
    // anyone bill the expensive one. The eval sweep calls generateReport
    // directly, so it varies the model without this route needing to accept it.
    // Flags-off only (production never reaches here): a provider that never
    // answered held this request past the client's own give-up. Same budget
    // and client-gone abort as the scenario draws; both calls share it.
    const reportSignal = AbortSignal.any([clientGoneSignal(res), AbortSignal.timeout(SCENARIO_REQUEST_BUDGET_MS)]);
    let { report, failure } = await generateReport(payoffs, { model: DEFAULT_MODEL, scenario, reasoning: REPORT_REASONING, systemPrompt: LOCAL_PROMPT, signal: reportSignal });

    // The prompt already forbids inventing a story for a game that has one,
    // but that is an instruction, not a guarantee — models drift. Enforce it:
    // when a usable scenario was supplied, drop any suggestion so the client
    // is never offered a replacement it didn't ask for. A user who WANTS a
    // fresh invention asks for one by omitting the scenario from the request.
    if (report?.suggestedScenario && scenarioIsUsable(scenario)) {
      report.suggestedScenario = null;
    }

    // Declared-claims gates — the scenario's story (storyClaims) and the
    // prose's action statements (proseClaims), each checked as lookups the
    // way geometryClaims are. ONE retry covers both (never more than two
    // model calls per request); the second report replaces the first only
    // when it scores strictly better. Final consequences differ by artifact:
    // a bad story costs the suggestion (it would otherwise be prefilled into
    // the save form and persisted), bad prose actions cost the prose itself —
    // demoted to the deterministic panel below, exactly like a hallucinated
    // equilibrium, because "right numbers, wrong words" is still wrong.
    // Per-gate opt-outs mirror NASH_PROSE_CHECKS so each gate's effect is
    // measurable in isolation. The eval sweep calls generateReport directly
    // and never crosses either gate.
    // RED-MATH-8/002: was `computeIndifference(payoffs).any` (full
    // indifference only), while report.ts's grounding payload and
    // nashValidator.ts's validateReport both already switched to
    // `hasEquilibriumContinuum` for this exact question (RED-MATH-7/001,
    // #101). All three now agree — see the note on `validateReport`'s own
    // `degenerate` in nashValidator.ts for why a mismatch here is a
    // structural gate bug, not a model-quality signal.
    const degenerate = hasEquilibriumContinuum(payoffs);
    const scenarioGateOn = process.env.NASH_SCENARIO_CHECKS !== '0';
    const proseGateOn = process.env.NASH_PROSE_ACTION_CHECKS !== '0';
    // Label-aware direction check (opt-in, NASH_DIRECTION_CHECKS=1): reads
    // the sentences themselves — "X is better / prefers X … against Y" — in
    // the game's option words and verifies direction and strictness. Closes
    // the "true declaration, wrong words" gap the declared-claims gates
    // cannot see (observed on both the cloud and the local model).
    const directionOn = process.env.NASH_DIRECTION_CHECKS === '1';
    const assess = (r: NonNullable<typeof report>) => {
      const scenarioOk = !scenarioGateOn || !r.suggestedScenario
        || (validateScenario(r.suggestedScenario, payoffs).ok
          && (!directionOn || validateProseDirections(r.suggestedScenario.description ?? '', r.suggestedScenario, payoffs).length === 0));
      // Run even when proseClaims is null: the undeclared-comparison screen
      // is exactly for prose that makes claims while declaring nothing.
      const proseLabels = scenarioIsUsable(scenario) ? scenario : r.suggestedScenario;
      const proseOk = !proseGateOn
        || (validateProseClaims(r.proseClaims ?? null, r.prose ?? '', payoffs, groundTruth, degenerate, directionOn ? proseLabels ?? null : undefined).ok
          && (!directionOn || validateProseDirections(r.prose ?? '', proseLabels ?? null, payoffs).length === 0));
      // Prose outranks the optional story when choosing between candidates.
      return { scenarioOk, proseOk, rank: (proseOk ? 2 : 0) + (scenarioOk ? 1 : 0) };
    };
    let proseClaimsFailed = false;
    let orphanedLabels = false;
    if (report) {
      let gates = assess(report);
      if (gates.rank < 3) {
        console.warn(`[report] declared-claims gate failed (scenarioOk=${gates.scenarioOk}, proseOk=${gates.proseOk}) — retrying once`);
        const second = await generateReport(payoffs, { model: DEFAULT_MODEL, scenario, reasoning: REPORT_REASONING, systemPrompt: LOCAL_PROMPT, signal: reportSignal });
        if (second.report) {
          // Same enforcement as the first attempt: never offer a replacement
          // scenario the user didn't ask for.
          if (second.report.suggestedScenario && scenarioIsUsable(scenario)) {
            second.report.suggestedScenario = null;
          }
          const g2 = assess(second.report);
          if (g2.rank > gates.rank) {
            ({ report, failure } = second);
            gates = g2;
          }
        }
        if (report && !gates.scenarioOk) {
          // The story is dropped, but the prose may be WRITTEN in its option
          // names — round C14 draw 21 shipped "A uses Issue statement with
          // probability 0.95 …" with no scenario on screen to say what an
          // Issue statement is. An explanation about options the reader cannot
          // see is withheld, the same as any other unshowable prose.
          const dropped = report.suggestedScenario;
          const names = [dropped?.row1, dropped?.row2, dropped?.col1, dropped?.col2]
            .map((n) => (n ?? '').trim()).filter((n) => n.length > 2);
          const prose = report.prose ?? '';
          if (names.some((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(prose))) {
            orphanedLabels = true;
          }
          report.suggestedScenario = null;
        }
        proseClaimsFailed = !gates.proseOk;
      }
    }

    if (!report) {
      const envelope: ReportEnvelope = {
        source: "deterministic",
        report: null,
        validation: null,
        groundTruth,
        // 'aborted' (budget spent or client gone) is reported as 'error': the
        // envelope's fallbackReason union has no 'aborted'.
        fallbackReason: (failure === "aborted" ? "error" : failure) ?? "error",
      };
      return res.json(envelope);
    }

    const validation = validateReport(report, payoffs);
    // proseClaimsFailed outranks a passing validation: the numeric checks
    // can all be green while the declared actions contradict the solver
    // ("right numbers, wrong words") — that prose is withheld the same way
    // a hallucinated equilibrium is.
    const envelope: ReportEnvelope = orphanedLabels
      ? {
          source: "deterministic",
          report,
          validation,
          groundTruth,
          fallbackReason: "orphaned-labels",
        }
      : proseClaimsFailed
      ? {
          source: "deterministic",
          report,
          validation,
          groundTruth,
          fallbackReason: "prose-claims-failed",
        }
      : validation.ok
      ? { source: "llm", report, validation, groundTruth }
      : {
          source: "deterministic",
          report,
          validation,
          groundTruth,
          fallbackReason: "validation-failed",
        };
    return res.json(envelope);
  }));

  // ── Scenario regenerate API (FEATURE-REGEN, flag NASH_SCENARIO_REGEN,
  //    default OFF) ───────────────────────────────────────────────────────────
  //
  // A saved/custom game's payoffs never move; this asks for a NEW description
  // + option labels + colour labelling for the SAME matrix, through the
  // identical `inventScreenedScenario` ladder every other invention site uses
  // (cloud: model + bounded rerolls + bank fallback; desktop: bank first,
  // never the cloud) — plus the ONE extra reject-and-reroll rule threaded in
  // above: the draw must not be the same story as `current`. Nothing here is
  // persisted; the client's existing POST /api/games / PATCH /api/games/:id
  // still owns saving, with every clamp/strip/ownership check unchanged. Not
  // a new screening site — `src/scenariopaths.contract.test.ts` polices that
  // this route calls `inventScreenedScenario` and does not roll its own gate.
  //
  // Same rate-limit LABEL as `/api/report` (`"report"`) — deliberately: a
  // regenerate is a model call exactly like Explain/New AI scenario, so it
  // shares that one honest 20/min hosted budget rather than opening a second,
  // uncounted door to the same provider. Lifted on desktop like every
  // `hosted-only` limit. No auth: nothing is read from or written to the DB.
  // CodeRabbit finding: the flag gate used to live INSIDE the handler, after
  // `rateLimit(...)` had already run — so with the flag off, a burst of 21+
  // requests to this disabled route still consumed that client's shared
  // "report" bucket (429 on the 21st, before the handler ever got to return
  // the real 404), quietly starving their `/api/report` budget for a route
  // that does not even exist yet. This tiny middleware runs BEFORE
  // rateLimit, so a disabled route always answers 404 and never touches the
  // shared bucket at all.
  // Same reasoning extended to the OTHER permanent condition. `canInvent()`
  // false is not transient: no burst of retries makes a key appear. Gated
  // after `rateLimit` it cost the shared budget and, on the 21st call in a
  // minute, replaced the honest permanent answer with "wait a minute and try
  // again" — advice that can never come true. Both permanent answers now come
  // before the limiter, so neither touches the provider's bucket.
  const requireScenarioRegen: express.RequestHandler = (req, res, next) => {
    if (!scenarioRegenEnabled()) return res.status(404).json({ error: "Not enabled." });
    if (!canInvent()) return res.json({ scenario: null, failure: "no-key" });
    next();
  };
  app.post("/api/scenario/regenerate", requireScenarioRegen, rateLimit("report", 20, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    const payoffs = cleanPayoffs(req.body?.payoffs);
    if (!payoffs) {
      return res.status(400).json({ error: "Invalid payoff matrix." });
    }
    // `current`: the dialog's OWN live fields, clamped/stripped exactly like
    // every other scenario input — used ONLY to avoid repeating this story
    // (name/description equality, and on desktop the bank domain it came
    // from). Never used to shape the prompt beyond that, never persisted.
    const current = cleanScenario(req.body?.current);
    const avoid = current
      ? { name: current.name, description: current.description, domain: bankDomainFor(current) }
      : undefined;
    const { scenario, failure, scenarioSource } = await inventScreenedScenario(
      payoffs,
      (reason) => console.warn(`[regen] scenario dropped: ${reason}`),
      avoid,
      true,
      clientGoneSignal(res),
    );
    // Apply the same response clamp as any client-supplied scenario before the
    // preview sees it. This is what keeps bank and cloud nouns on one safe wire
    // shape even if a future caller bypasses the model's structured schema.
    const cleanedScenario = cleanScenario(scenario, { actorNouns: true });
    console.log(`[regen] served source=${scenarioSource ?? (scenario ? 'model' : 'none')} desktop=${process.env.IS_ELECTRON === 'true'}`);
    return res.json({ scenario: cleanedScenario ?? null, failure: cleanedScenario ? null : (failure ?? "error"), scenarioSource });
  }));

  // ── Feedback API ───────────────────────────────────────────────────────────
  app.post("/api/feedback", rateLimit("feedback", 10, 60_000), asyncHandler(async (req, res) => {
    const { message, email, rating } = req.body;

    const trimmedMessage = typeof message === "string" ? message.trim() : "";
    if (!trimmedMessage) {
      return res.status(400).json({ error: "Feedback message cannot be empty." });
    }
    if (trimmedMessage.length > 5000) {
      return res.status(400).json({ error: "Feedback message is too long (max 5000 characters)." });
    }

    // Email is optional; validate only if the user chose to attach one.
    let fromEmail: string | null = null;
    if (email && typeof email === "string" && email.trim()) {
      const candidate = email.trim();
      if (candidate.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
        return res.status(400).json({ error: "Please enter a valid email address or leave it blank to stay anonymous." });
      }
      fromEmail = candidate;
    }

    // Rating is optional; clamp to 1–5 if present.
    let ratingValue: number | null = null;
    if (rating !== undefined && rating !== null && rating !== 0) {
      // Number() throws on an object with no usable toString/valueOf (sweep 16: a 500).
      const r = typeof rating === "number" || typeof rating === "string" ? Math.round(Number(rating)) : NaN;
      if (!Number.isNaN(r) && r >= 1 && r <= 5) ratingValue = r;
    }

    const poolWait = takeMail("feedback");
    if (poolWait > 0) return mailRefused(res, poolWait, "feedback");
    try {
      await sendFeedbackEmail(trimmedMessage, ratingValue, fromEmail);
      return res.json({
        success: true,
        message: fromEmail
          ? "Thank you! Your feedback has been sent — we may reach out at the email you provided."
          : "Thank you! Your anonymous feedback has been sent.",
      });
    } catch (err: any) {
      console.error("Failed to send feedback:", err);
      return res.status(500).json({ error: "Could not send feedback. Please try again later." });
    }
  }));

  // Serve compiled DMG file. Content-Length above the sized-response cap is
  // handled by setContentLengthIfUnderCloudRunLimit (module scope, above) —
  // reconciled from two independent fixes (this branch's own root-cause
  // finding, RED-DESKTOP-4/003, and PR #89's live hotfix) into ONE
  // implementation per the director's call; see that function's own comment.
  app.get("/api/download/dmg", rateLimit("dmg", 10, 60_000), asyncHandler(async (req, res) => {
    try {
      // In Cloud Run, stream from GCS
      if (!process.env.ELECTRON_USER_DATA_PATH && GCS_BUCKET) {
        const { Storage } = await import('@google-cloud/storage');
        const file = new Storage().bucket(GCS_BUCKET).file('Nash Equilibrium Simulator.dmg');
        // Deadlined for the same reason as every other awaited GCS call (see
        // `withDeadline`): a backend that accepts the socket and never answers
        // would otherwise hold this request open forever. The stream below is
        // NOT deadlined — it is piped, not awaited, and already has its own
        // 'error' handler; a long download is legitimate, a long await is not.
        const [exists] = await withDeadline(file.exists(), 'dmg exists()');
        if (exists) {
          // getMetadata() before piping: without it the response carries no
          // Content-Length, so the browser shows an unknown-size download with
          // no progress bar/ETA for a ~120MB file, and a client that reads
          // Content-Length to detect a truncated transfer (curl -C -, some
          // download managers) cannot tell a good download from a dropped one.
          // Verified live against production (revision 00194-fxz):
          // `curl -r 0-0` got a full 200 stream with no Content-Length, no
          // Accept-Ranges, no Content-Range — the range request was silently
          // ignored. `size` comes back as a STRING from the GCS JSON API.
          const [metadata] = await withDeadline(file.getMetadata(), 'dmg getMetadata()');
          const size = metadata.size !== undefined && metadata.size !== null
            ? parseInt(String(metadata.size), 10) : null;
          // A release (gcloud storage cp) replaces the object: a resume across it spliced v1's head onto v2's
          // tail, and one landing between getMetadata() and the read sent v2's bytes under v1's length
          // (sweep 24). The strong ETag is the generation and the read is pinned to it (a stale pin 404s ->
          // 500); If-Match / If-Range compare strongly, so a W/ tag or a date never matches (RFC 9110 §13.1).
          const etag = metadata.generation ? `"${metadata.generation}"` : undefined;
          const ifMatch = req.headers['if-match'];
          if (ifMatch !== undefined && !ifMatch.split(',').some((t) => t.trim() === '*' || t.trim() === etag)) return res.status(412).end();
          const pinned = file.bucket.file(file.name, { generation: metadata.generation });

          if (etag) res.setHeader('ETag', etag);
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Disposition', 'attachment; filename="Nash Equilibrium Simulator.dmg"');
          if (size !== null && Number.isFinite(size)) res.setHeader('Accept-Ranges', 'bytes');

          // DownloadModal.tsx does a HEAD request first, specifically to
          // check existence/size WITHOUT downloading. Express dispatches
          // HEAD to this same GET handler (there is no separate route), so
          // without this guard every "just checking" HEAD probe opened a
          // real GCS read stream and piped it into the response — wasted
          // GCS egress for a request whose whole point was to avoid a
          // download. HEAD gets exactly the headers a GET would send, no
          // stream ever created.
          if (req.method === 'HEAD') {
            if (size !== null && Number.isFinite(size)) res.setHeader('Content-Length', String(size));
            res.status(200).end();
            return;
          }

          const streamAndPipe = (range?: { start: number; end: number }) => {
            const stream = range ? pinned.createReadStream(range) : pinned.createReadStream();
            stream.on('error', (err) => {
              console.error("Error streaming DMG from GCS:", err);
              if (!res.headersSent) {
                // The download's headers are already set: a JSON 500 must not go out as an octet-stream attachment.
                for (const h of ['Content-Type', 'Content-Disposition', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag']) res.removeHeader(h);
                res.status(500).json({ error: "Internal Server Error" });
              }
              else res.destroy();
            });
            // pipe() never ends the SOURCE when the client drops: every aborted download kept its
            // GCS read open and paused for the process's life (sweep 22: 120 of 120, still open 130 s on).
            // Gone already (during the awaits above): the lazy read is destroyed before it requests.
            onClientGone(res, () => stream.destroy());
            stream.pipe(res);
          };

          // RESUMABLE DOWNLOADS: a dropped connection on a ~120MB file
          // otherwise means starting over. `Range: bytes=start-end`,
          // `bytes=start-` (open-ended), and `bytes=-N` (last N bytes) are
          // the three forms curl/browsers/download managers actually send.
          const ifRange = req.get('if-range');
          const rangeHeader = size !== null && (ifRange === undefined || ifRange.trim() === etag) ? req.headers.range : undefined;
          const m = typeof rangeHeader === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
          if (m && (m[1] !== '' || m[2] !== '') && size !== null) {
            let start: number, end: number;
            if (m[1] === '') {
              const suffixLen = parseInt(m[2], 10);
              start = Math.max(0, size - suffixLen);
              end = size - 1;
            } else {
              start = parseInt(m[1], 10);
              // RFC 9110 §14.1.2: an explicit last-byte-pos AT OR PAST the
              // object's length is not an error — it means "to the end of
              // the representation," clamped to size-1. Only a first-byte-
              // pos beyond the object's length is unsatisfiable (416).
              // CodeRabbit caught this: `bytes=0-999999` on a 7500-byte
              // object was rejected 416 instead of served as the whole file.
              end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
            }
            const validRange = Number.isFinite(start) && Number.isFinite(end)
              && start >= 0 && start < size && start <= end;
            if (!validRange) {
              res.setHeader('Content-Range', `bytes */${size}`);
              return res.status(416).end();
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
            setContentLengthIfUnderCloudRunLimit(res, end - start + 1);
            streamAndPipe({ start, end });
            return;
          }

          if (size !== null && Number.isFinite(size)) setContentLengthIfUnderCloudRunLimit(res, size);
          streamAndPipe();
          return;
        }
      }

      // Local / Electron: look in dist-electron/
      const distElectronPath = path.join(process.cwd(), "dist-electron");
      if (fs.existsSync(distElectronPath)) {
        const files = fs.readdirSync(distElectronPath);
        const dmgFile = files.find(f => f.toLowerCase().endsWith(".dmg"));
        if (dmgFile) {
          return res.download(path.join(distElectronPath, dmgFile), dmgFile);
        }
      }

      return res.status(404).json({
        error: "DMG Not Found",
        message: "No compiled macOS .dmg file found. You can package this app locally by running 'npm run electron:dist' on your Mac."
      });
    } catch (error: any) {
      console.error("Error serving DMG:", error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  }));

  // Register Endpoint
  app.post("/api/auth/register", rateLimit("register", 8, 60_000), asyncHandler(async (req, res) => {
    const { username, email, password } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({ error: "Username, email, and password are required." });
    }
    const usernameTrimmed = cleanUsername(username);
    if (!usernameTrimmed) {
      return res.status(400).json({ error: "Username is required." });
    }

    // Password validation: At least 8 characters, with at least one uppercase and one lowercase letter
    const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z]).{8,}$/;
    if (!passwordRegex.test(password)) {
      return res.status(400).json({
        error: "Password must be at least 8 characters long and contain at least one uppercase and one lowercase letter."
      });
    }

    const emailTrimmed = emailKey(email);
    // One mailbox (the input[type=email] shape): nodemailer read "a@x, b@y",
    // "<b@y>" or a CRLF "Bcc:" as more recipients, so one sign-up mailed its
    // code to addresses the account does not own (sweep 6).
    if (emailTrimmed.length > 254 || !EMAIL_SHAPE.test(emailTrimmed)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }
    const isElectron = !!process.env.ELECTRON_USER_DATA_PATH;
    // Hashed BEFORE the store is read (nothing below awaits until the row is written) and only where a row takes it:
    // a hosted re-register of a pending address stores no password. A row that left meanwhile is a 503 (no hash to store).
    const passwordHash = isElectron || !findByEmail(loadDB().users, emailTrimmed) ? await hashPassword(password) : "";
    const db = loadDB();

    // Check for duplicate username (case-insensitive)
    const usernameTaken = db.users.find(
      u => usernameKey(u.username) === usernameKey(usernameTrimmed)
        && emailKey(u.email) !== emailTrimmed
    );
    if (usernameTaken) {
      return res.status(400).json({ error: "That username is already taken. Please choose a different one." });
    }

    // Check if user exists using trimmed, lowercased comparison
    const existingUser = findByEmail(db.users, emailTrimmed);
    if (!existingUser && !passwordHash) throw new ServerBusy();
    if (existingUser) {
      if (existingUser.isVerified) {
        return res.status(400).json({ error: "An account with this email already exists." });
      }

      // If we are in Electron local mode, mark them verified instantly and save
      if (isElectron) {
        const verified = { ...existingUser, isVerified: true, username: usernameTrimmed, passwordHash };
        if (!saveDB({ users: db.users.map((u) => (u === existingUser ? verified : u)), games: db.games })) {
          return res.status(500).json({ error: "Could not create your account: nothing was saved. Please try again." });
        }
        return res.json({
          success: true,
          message: "Local account created successfully! You are ready to log in.",
          autoVerified: true
        });
      }

      // Pending on the website: re-send the code, never the credentials. Verify
      // sets the password and name of whoever holds the code (the mailbox), so
      // a stranger's re-register changes nothing, and a live code is re-sent,
      // not replaced, so it cannot kill the owner's code or reset its attempts.
      // Every resend (live, expired or locked code) waits out the cooldown:
      // locking a code with 5 wrong tries then re-registering mailed again. A
      // live code is already in the inbox: send the user on to enter it (a 429
      // there left the owner stuck on the form while an attacker re-registered).
      const live = !!existingUser.verificationCode && existingUser.verificationCodeExpires >= Date.now();
      const wait = mailCooldownLeft("verification", emailTrimmed);
      if (wait > 0) {
        if (live) {
          return res.json({ success: true, email: emailTrimmed, via: "smtp", previewUrl: null,
            message: "A code for this email was sent less than a minute ago. Enter the 6-digit code from your inbox; if nothing arrives, register again in a minute." });
        }
        setRetryAfter(res, wait);
        return res.status(429).json({ error: "A code for this email went out less than a minute ago. Please try again in a minute." });
      }
      const poolWait = takeMail("signup", emailTrimmed);
      if (poolWait > 0) {
        releaseCodeMail("verification", emailTrimmed); // nothing went out
        return mailRefused(res, poolWait, "verification emails");
      }
      const updatedCode = live ? existingUser.verificationCode : makeCode();
      if (!live) {
        existingUser.verificationCode = updatedCode;
        existingUser.verificationCodeExpires = Date.now() + 10 * 60 * 1000; // 10 minutes
        existingUser.verificationCodeAttempts = undefined; // fresh code → fresh attempt budget
        saveDB(db);
      }

      let emailResult;
      let emailErrorMsg = null;
      try {
        emailResult = await sendVerificationEmail(emailTrimmed, updatedCode, usernameTrimmed);
      } catch (err: any) {
        emailErrorMsg = err.message;
      }

      if (emailErrorMsg) {
        releaseCodeMail("verification", emailTrimmed); // nothing went out: do not make them wait
        return res.status(500).json({ error: verificationEmailFailure(emailErrorMsg) });
      }

      return res.json({
        success: true,
        message: live
          ? "This email is waiting for verification. We sent its 6-digit code to your email address again."
          : "Unverified user exists. Sent a new 6-digit verification code to your email address.",
        email: emailTrimmed,
        via: emailResult?.via || "smtp",
        previewUrl: emailResult?.previewUrl || null
      });
    }

    // Direct verified path for local Electron apps
    if (isElectron) {
      const newUser: User = {
        id: makeId("u"),
        username: usernameTrimmed,
        email: emailTrimmed,
        passwordHash,
        isVerified: true,
        verificationCode: "",
        verificationCodeExpires: 0
      };
      if (!saveDB({ users: [...db.users, newUser], games: db.games })) {
        return res.status(500).json({ error: "Could not create your account: nothing was saved. Please try again." });
      }
      return res.json({
        success: true,
        message: "Local account created successfully! You are ready to log in.",
        autoVerified: true
      });
    }

    // Every verification mail, first or resend, takes the address's slot: a
    // swept (e.g. locked) row must not buy a fresh mail inside the minute.
    const wait = mailCooldownLeft("verification", emailTrimmed);
    if (wait > 0) {
      setRetryAfter(res, wait);
      return res.status(429).json({ error: "A code for this email went out less than a minute ago. Please try again in a minute." });
    }
    const verificationCode = makeCode();
    // Pending rows now survive a failed send (no rollback), so each new sign-up
    // sweeps pending rows whose code died an hour ago and own no games: db.json
    // cannot grow without bound from abandoned or junk registrations (sweep 6).
    const stale = Date.now() - PENDING_TTL_MS;
    // Hosted, who owns games is known from the objects (null until listed: sweep nothing).
    const owners = accountGames ? accountGames.knownOwners() : new Set(db.games.map((g) => g.userId));
    const kept = owners === null ? db.users
      : db.users.filter((u) => u.isVerified || owners.has(u.id) || !(u.verificationCodeExpires < stale));
    const newUser: User = {
      id: makeId("u"),
      username: usernameTrimmed,
      email: emailTrimmed,
      passwordHash,
      isVerified: false,
      verificationCode,
      verificationCodeExpires: Date.now() + 10 * 60 * 1000
    };

    // The sweep and the new row are ONE write, budgeted and counted together: the
    // sweep alone was invisible to both, so a sign-up that shrank a full store was
    // 507 and the swept bytes stayed on the counter (sweep 17).
    const users = [...kept, newUser];
    const userDelta = rowsDelta(db.users, users);
    if (growsPastBudget(userDelta)) {
      releaseCodeMail("verification", emailTrimmed); // nothing went out
      return res.status(507).json({ error: "New sign-ups are paused because account storage is full. Please try again later." });
    }
    const poolWait = takeMail("signup", emailTrimmed); // before the row: a refused sign-up writes nothing
    if (poolWait > 0) {
      releaseCodeMail("verification", emailTrimmed);
      return mailRefused(res, poolWait, "verification emails");
    }
    db.users = users;
    saveDB(db);
    if (dbBytes >= 0) dbBytes += userDelta;

    let emailResult;
    let emailErrorMsg = null;
    try {
      emailResult = await sendVerificationEmail(emailTrimmed, verificationCode, usernameTrimmed);
    } catch (err: any) {
      emailErrorMsg = err.message;
    }

    if (emailErrorMsg) {
      // The pending row stays: a retry now re-sends its code instead of being
      // blocked, so the old rollback's reason is gone, and it deleted the row a
      // retry had just been told to verify (sweep 6). The slot is handed back.
      releaseCodeMail("verification", emailTrimmed);
      return res.status(500).json({ error: verificationEmailFailure(emailErrorMsg) });
    }

    res.json({
      success: true,
      message: "Registration successful! A 6-digit confirmation code has been sent to your email address.",
      email: emailTrimmed,
      via: emailResult?.via || "smtp",
      previewUrl: emailResult?.previewUrl || null
    });
  }));

  // Verify Endpoint
  app.post("/api/auth/verify", rateLimit("verify", 12, 60_000), asyncHandler(async (req, res) => {
    const { email, code, password, username } = req.body;
    // Hosted: the code proves the mailbox, so its holder's password (and name)
    // become the account's. Verifying whatever the LAST registrant stored let a
    // stranger's re-register take the owner's code (pre-hijack, sweeps 4-6).
    // Desktop auto-verifies on register; its legacy pending path is unchanged.
    const hosted = !process.env.ELECTRON_USER_DATA_PATH;
    if (!email || !code || (hosted && !password)) {
      return res.status(400).json({ error: hosted ? "Email, verification code and password are required." : "Email and verification code are required." });
    }

    const emailTrimmed = emailKey(email);
    // The password work runs first, off the event loop; every check below reads the store as it is after it,
    // and a row whose hash changed meanwhile is a 503 (never a decision or a write on a stale row, sweep 17).
    const before = findByIdentifier(loadDB().users, emailTrimmed);
    const stored = hosted && before && !before.isVerified ? before.passwordHash : null;
    const same = stored !== null && await verifyPassword(password, stored);
    const newHash = stored !== null && !same ? await hashPassword(password) : null;
    const db = loadDB();
    // Login's lookup: a username login's 403 opens this screen with the
    // username as `email`, which used to dead-end in a 404 here.
    const found = findByIdentifier(db.users, emailTrimmed);
    if (stored !== null && (found?.id !== before?.id || found?.passwordHash !== stored)) throw new ServerBusy();
    const userIndex = found ? db.users.indexOf(found) : -1;

    if (userIndex === -1) {
      return res.status(404).json({ error: "No pending registration found for this email." });
    }

    const user = db.users[userIndex];

    if (user.isVerified) {
      return res.status(400).json({ error: "Email is already verified." });
    }

    if (user.verificationCodeExpires < Date.now()) {
      return res.status(400).json({ error: "Verification code has expired. Please register again to get a new code." });
    }

    // A new password (not the stored one: someone else registered this email
    // first) meets the register policy and comes with a name, never keeping a
    // stranger's pick. The UI always has both: register sends them, and
    // login's 403 path sends the stored password. Checked before any attempt.
    const name = hosted ? cleanUsername(username) : "";
    const newPassword = hosted && !same;
    if (newPassword && !/^(?=.*[a-z])(?=.*[A-Z]).{8,}$/.test(password)) {
      return res.status(400).json({
        error: "Password must be at least 8 characters long and contain at least one uppercase and one lowercase letter."
      });
    }
    if (newPassword && !name) {
      return res.status(400).json({ error: "Please choose a username for your account." });
    }
    if (name && db.users.some((u) => u.id !== user.id && usernameKey(u.username) === usernameKey(name))) {
      return res.status(400).json({ error: "That username is already taken. Please choose a different one." });
    }

    const verifyCheck = verifyOneTimeCode(user, "verification", code);
    if (!verifyCheck.ok) {
      saveDB(db);
      return res.status(400).json({
        error: verifyCheck.locked
          ? "Too many incorrect attempts. Please register again to get a new code."
          : "Incorrect verification code."
      });
    }

    // Mark verified — in memory only once it is on disk (STRUCT-DESKTOP-19's order).
    const owned = { ...(newPassword && newHash ? { passwordHash: newHash } : {}), ...(name ? { username: name } : {}) };
    const verified = { ...user, ...owned, isVerified: true };
    if (!saveDB({ users: db.users.map((u) => (u === user ? verified : u)), games: db.games })) {
      return res.status(500).json({ error: "Could not verify your account: nothing was saved. Please try again." });
    }

    res.json({
      success: true,
      message: "Email verified successfully! You can now log in.",
      username: verified.username
    });
  }));

  // Login Endpoint
  app.post("/api/auth/login", rateLimit("login", 10, 60_000), asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: "Email/username and password are required." });
    }

    const identifier = emailKey(email);
    const candidate = findByIdentifier(loadDB().users, identifier);
    // Always run pbkdf2 (against a dummy hash on a miss) so a non-existent
    // account isn't revealed by a faster response — see DUMMY_PASSWORD_HASH.
    const stored = candidate ? candidate.passwordHash : DUMMY_PASSWORD_HASH;
    const passwordOk = await verifyPassword(password, stored);
    const upgrade = candidate && passwordOk && needsPasswordRehash(stored) ? await hashPassword(password) : null;
    // Read again after the hash: a row that changed hands, password or existence meanwhile is a 503, never a stale sign-in.
    const db = loadDB();
    const fresh = findByIdentifier(db.users, identifier);
    if (fresh?.id !== candidate?.id || (fresh && fresh.passwordHash !== stored)) throw new ServerBusy();
    const user = fresh && passwordOk ? fresh : null;

    if (!user) {
      return res.status(401).json({ error: "Invalid email/username or password." });
    }

    if (!user.isVerified) {
      return res.status(403).json({
        error: "Please complete email verification first.",
        needVerification: true,
        email: user.email
      });
    }

    if (upgrade) {
      user.passwordHash = upgrade;
      saveDB(db);
    }
    // Signing in never moves games by itself. Until RED-DESKTOP-11/001 this
    // called adoptLocalGames() unconditionally, so on a shared machine every
    // game saved without an account went to whichever account logged in NEXT —
    // a brand-new one included — silently and for good. The response now only
    // says how many such games exist; the client asks the user, and
    // POST /api/games/adopt-local moves them on their explicit say-so.
    const localGames = countLocalGames(db);

    res.json({
      success: true,
      token: createAuthToken(user),
      user: {
        id: user.id,
        username: user.username,
        email: user.email
      },
      localGames
    });
  }));

  // Get Current Session
  app.get("/api/auth/me", rateLimit("me", 60, 60_000), (req, res) => {
    const user = getAuthUser(req);

    if (!user) {
      return res.status(401).json({ error: "Invalid session." });
    }

    res.json({
      id: user.id,
      username: user.username,
      email: user.email
    });
  });

  // Forgot Password — send recovery code to email
  app.post("/api/auth/forgot-password", rateLimit("forgot", 6, 60_000), asyncHandler(async (req, res) => {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: "Email address is required." });
    }

    const emailTrimmed = emailKey(email);
    if (emailTrimmed.length > 254 || !EMAIL_SHAPE.test(emailTrimmed)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }
    const db = loadDB();
    const user = findByEmail(db.users, emailTrimmed);

    // Always return a success-looking response to prevent email enumeration
    const isElectron = !!process.env.ELECTRON_USER_DATA_PATH;
    if (!user || !user.isVerified) {
      return res.json({
        success: true,
        message: "If an account with that email exists, a recovery code has been sent."
      });
    }

    // One recovery mail per address per minute (no inbox flood). Register
    // already tells whether an address has an account, so this adds no oracle.
    const wait = isElectron ? 0 : mailCooldownLeft("recovery", emailTrimmed);
    if (wait > 0) {
      if (user.recoveryCode && (user.recoveryCodeExpires ?? 0) >= Date.now()) {
        return res.json({ success: true, message: "A recovery code went out less than a minute ago. Enter the 6-digit code from your inbox." });
      }
      setRetryAfter(res, wait);
      return res.status(429).json({ error: "A recovery code went out less than a minute ago. Please try again in a minute." });
    }

    const poolWait = takeMail("recovery", emailTrimmed);
    if (poolWait > 0) {
      releaseCodeMail("recovery", emailTrimmed);
      return mailRefused(res, poolWait, "recovery emails");
    }
    const recoveryCode = makeCode();
    const withCode = { ...user, recoveryCode, recoveryCodeExpires: Date.now() + 10 * 60 * 1000, recoveryCodeAttempts: undefined };
    if (!saveDB({ users: db.users.map((u) => (u === user ? withCode : u)), games: db.games })) {
      return res.status(500).json({ error: "Could not start the password reset: nothing was saved. Please try again." });
    }

    let emailErrorMsg = null;

    if (!isElectron) {
      try {
        await sendRecoveryEmail(emailTrimmed, recoveryCode);
      } catch (err: any) {
        emailErrorMsg = err.message;
      }
    }

    if (emailErrorMsg && !isElectron) {
      releaseCodeMail("recovery", emailTrimmed);
      return res.status(500).json({ error: "Could not send recovery email. Please try again later." });
    }

    return res.json({
      success: true,
      message: isElectron
        ? `Recovery code generated locally. Use code: ${recoveryCode}`
        : "A 6-digit recovery code has been sent to your email address.",
      ...(isElectron ? { recoveryCode } : {})
    });
  }));

  // Reset Password — verify code and set new password
  app.post("/api/auth/reset-password", rateLimit("reset", 8, 60_000), asyncHandler(async (req, res) => {
    const { email, code, newPassword } = req.body;
    if (!email || !code || !newPassword) {
      return res.status(400).json({ error: "Email, recovery code, and new password are required." });
    }

    const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z]).{8,}$/;
    if (!passwordRegex.test(newPassword)) {
      return res.status(400).json({
        error: "Password must be at least 8 characters long and contain at least one uppercase and one lowercase letter."
      });
    }

    const emailTrimmed = emailKey(email);
    // Hashed BEFORE the store is read: nothing below awaits, so the code check and the write see one store.
    const passwordHash = await hashPassword(newPassword);
    const db = loadDB();
    const user = findByEmail(db.users, emailTrimmed);

    if (!user) {
      return res.status(404).json({ error: "No account found for this email." });
    }

    if (!user.recoveryCode || !user.recoveryCodeExpires) {
      return res.status(400).json({ error: "No active recovery request found. Please request a new code." });
    }

    if (user.recoveryCodeExpires < Date.now()) {
      return res.status(400).json({ error: "Recovery code has expired. Please request a new one." });
    }

    const recoveryCheck = verifyOneTimeCode(user, "recovery", code);
    if (!recoveryCheck.ok) {
      saveDB(db);
      return res.status(400).json({
        error: recoveryCheck.locked
          ? "Too many incorrect attempts. Please request a new recovery code."
          : "Incorrect recovery code."
      });
    }

    // STRUCT-DESKTOP-19: "you can now log in with your new password" is a
    // claim about what is on DISK, and it used to be made whatever happened to
    // the write. On an unwritable data directory the new hash lived only in
    // this process: the next launch refused the new password and accepted the
    // OLD one — the password the user reset precisely because they wanted it
    // dead — and the sessions this bumps `tokenVersion` to kill came back with
    // it. `_gen/d19b4-resetpassword-false-success.mjs` walks exactly that.
    // Same shape as delete-confirm: a CANDIDATE, committed only once written.
    const updated: User = {
      ...user,
      passwordHash,
      recoveryCode: undefined,
      recoveryCodeExpires: undefined,
      tokenVersion: (user.tokenVersion ?? 0) + 1, // invalidate existing sessions
    };
    if (!saveDB({ users: db.users.map(u => (u.id === user.id ? updated : u)), games: db.games })) {
      return res.status(500).json({
        error: "Your password could not be changed — nothing was written, so your OLD password still works. Please try again."
      });
    }

    res.json({ success: true, message: "Password reset successfully! You can now log in with your new password." });
  }));

  // Request account deletion code
  app.post("/api/auth/delete-request", rateLimit("delete-request", 6, 60_000), asyncHandler(async (req, res) => {
    const db = loadDB();
    const user = getAuthUser(req);

    if (!user) {
      return res.status(401).json({ error: "Invalid session." });
    }
    const poolWait = takeMail("delete", emailKey(user.email));
    if (poolWait > 0) return mailRefused(res, poolWait, "confirmation emails");

    const deleteCode = makeCode();
    const withCode = { ...user, deleteCode, deleteCodeExpires: Date.now() + 10 * 60 * 1000, deleteCodeAttempts: undefined };
    if (!saveDB({ users: db.users.map((u) => (u.id === user.id ? withCode : u)), games: db.games })) {
      return res.status(500).json({ error: "Could not start the account deletion: nothing was saved. Please try again." });
    }

    let emailErrorMsg = null;
    try {
      await sendDeleteEmail(user.email, deleteCode, user.username);
    } catch (err: any) {
      emailErrorMsg = err.message;
    }

    const isElectron = !!process.env.ELECTRON_USER_DATA_PATH;
    if (emailErrorMsg && !isElectron) {
      return res.status(500).json({ error: "Could not send deletion confirmation email. Please try again later." });
    }

    return res.json({
      success: true,
      message: isElectron && emailErrorMsg
        ? `A security confirmation code was generated locally: Enter code ${deleteCode} below.`
        : "A 6-digit confirmation security code has been sent to your email address.",
      ...(isElectron ? { deleteCode } : {})
    });
  }));

  // Verify deletion code and delete account
  app.post("/api/auth/delete-confirm", rateLimit("delete-confirm", 8, 60_000), asyncHandler(async (req, res) => {
    const { code } = req.body;

    if (!code) {
      return res.status(400).json({ error: "Verification code is required." });
    }

    const db = loadDB();
    const authUser = getAuthUser(req);
    const userIndex = authUser ? db.users.findIndex(u => u.id === authUser.id) : -1;

    if (userIndex === -1) {
      return res.status(401).json({ error: "Invalid session or user not found." });
    }

    const user = db.users[userIndex];

    if (!user.deleteCode || !user.deleteCodeExpires) {
      return res.status(400).json({ error: "No active deletion request found for this account." });
    }

    if (user.deleteCodeExpires < Date.now()) {
      return res.status(400).json({ error: "Deletion confirmation code has expired. Please request a new one." });
    }

    const deleteCheck = verifyOneTimeCode(user, "delete", code);
    if (!deleteCheck.ok) {
      saveDB(db);
      return res.status(400).json({
        error: deleteCheck.locked
          ? "Too many incorrect attempts. Please request a new confirmation code."
          : "Incorrect verification code."
      });
    }

    const userEmail = emailKey(user.email);

    // STRUCT-DESKTOP-19: this is the one route that promises destruction, so
    // it is the one route that must never report a write it did not make.
    // It used to mutate the shared in-memory database in place, call `saveDB`
    // without reading its boolean, and answer "successfully deleted from our
    // records" unconditionally. With an unwritable data directory that 200 was
    // a lie in both directions at once: nothing was removed from disk, and the
    // running process behaved as though the account were gone (its own
    // `/api/auth/me` answered 401) until the next launch brought the account
    // and every saved game back. `_gen/d19b3-deleteconfirm-false-destruction.mjs`
    // walks that end to end. The post-deletion database is now a CANDIDATE
    // that `saveDB` commits only after the bytes land, and a failure says so.
    // Both wipes come from the same snapshot: every user record sharing this id
    // or this email address, and the games of EVERY one of them (sweep 22, S1-2:
    // a second row's games outlived it, orphaned, under "all ... deleted").
    let gone = new Set(db.users.filter(u => emailKey(u.email) === userEmail || u.id === user.id).map(u => u.id));
    if (accountGames) {
      // Hosted: the games are objects of their own, tombstoned FIRST (each
      // behind any write already queued for it), while this process refuses
      // new game writes for these accounts (`accountGames.deleting`), so none
      // is re-created under an account about to disappear. On a failure the
      // rows stay: deleting them with objects left would strand games nobody
      // could delete.
      try {
        // Every account the deletion covers, re-read after each await (#208), with
        // any fold or duplicate row a sync brings in meanwhile (Sweep 24).
        gone = await tombstoneAccounts(u => emailKey(u.email) === userEmail || u.id === user.id);
      } catch (err) {
        // Some tombstones may have landed (a write past its deadline can still land), so the
        // account may be part-way deleted: the retry (the code is still valid) or the account's
        // next games request (finishAccountDeletion) completes it. Never "nothing was removed".
        console.error("Account deletion: tombstoning the saved-game objects failed; the deletion is unfinished:", err);
        res.setHeader("Retry-After", "30");
        return res.status(503).json({
          error: "We could not finish deleting your account right now. Please try again in a moment."
        });
      }
    }
    const fresh = loadDB();
    const remaining: DB = {
      users: fresh.users.filter(u => !gone.has(u.id)),
      games: fresh.games.filter(g => !gone.has(g.userId)),
    };

    if (!saveDB(remaining)) {
      return res.status(500).json({
        error: "Your account could not be deleted right now — nothing was removed and your saved games are untouched. Please try again."
      });
    }

    res.json({
      success: true,
      message: "Your account and all saved game profiles have been successfully deleted from our records."
    });
  }));

  // ── Desktop recovery hint ───────────────────────────────────────────────────
  // Unauthenticated `GET /api/games` returns 200 [] both for a brand-new
  // install (never used) AND for a real pre-existing account that saved games
  // before `local-owner` shipped — the two are indistinguishable from that
  // response alone, and there is nothing else in the app that would tell a
  // returning user "sign in to see your other games." This endpoint answers
  // exactly one boolean, computed without ever exposing which account, what
  // its games are, or anything else pre-auth — safe to call from the empty
  // state before the user has proven who they are.
  app.get("/api/auth/desktop-hint", rateLimit("desktop-hint", 30, 60_000), (req, res) => {
    if (!isDesktop()) return res.json({ hasOtherAccounts: false });
    const db = loadDB();
    const hasOtherAccounts = db.users.some((u) =>
      u.id !== LOCAL_OWNER_ID && db.games.some((g) => g.userId === u.id));
    res.json({ hasOtherAccounts });
  });

  // ── Custom Saved Games API ─────────────────────────────────────────────────

  // Get User's Custom Games
  app.get("/api/games", rateLimit("games-read", 60, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    const user = resolveGameOwner(req);
    if (!user) {
      return res.status(401).json({ error: "Invalid or expired session." });
    }

    if (accountGames) {
      try {
        const parts = await accountGames.snapshot(accountKeys(user), res.locals.gcsWaitUntil ?? performance.now() + 2_000);
        if (parts.some((p) => p.deleted)) return accountWasDeleted(res, user);
        return res.json(parts.flatMap((p) => p.games));
      } catch (err) {
        return accountGamesUnavailable(res, err, "Saved games are temporarily unavailable. Please try again shortly.");
      }
    }

    const db = loadDB();
    const userGames = db.games.filter(g => g.userId === user.id);
    res.json(userGames);
  }));

  // Create/Save a Custom Game
  app.post("/api/games", rateLimit("games-write", 20, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    const user = resolveGameOwner(req);
    if (!user) {
      return res.status(401).json({ error: "Invalid or expired session." });
    }

    const { name, description, payoffs } = req.body;
    const cleanName = cleanText(name, 80);
    const cleanDescription = cleanText(description, 800);
    const cleanMatrix = cleanPayoffs(payoffs);
    if (!cleanName || !cleanMatrix) {
      return res.status(400).json({ error: "Game name and payoffs matrix are required." });
    }
    // RED-APP-9/002: the client mints this once per Save-dialog submission
    // and resends the same value on every retry — bounded and type-checked
    // defensively since it comes straight off the request body, but nothing
    // more elaborate than a plain string is needed (this is a same-user
    // dedupe key, not a security token).
    const rawRequestId = req.body?.clientRequestId;
    const clientRequestId = typeof rawRequestId === "string" && rawRequestId.length > 0 && rawRequestId.length <= 100
      ? rawRequestId
      : undefined;

    if (accountGames) {
      if (accountGames.deleting(user.id)) return res.status(409).json({ error: "This account is being deleted." });
      const keys = accountKeys(user);
      try {
        // Games of a folded duplicate count toward this account's limits.
        const others = keys.length > 1 ? await accountGames.snapshot(keys.slice(1), res.locals.gcsWaitUntil ?? 0) : [];
        const otherCount = others.reduce((n, p) => n + p.games.length, 0), otherBytes = others.reduce((n, p) => n + p.bytes, 0);
        const story = () => ({
          name: cleanName,
          description: cleanDescription || `Custom payoff matrix saved by ${user.username}`,
          payoffs: cleanMatrix,
          ...cleanLabels(req.body),
          ...cleanColorTerms(req.body, true),
        });
        const id = makeId("g"), createdAt = new Date().toISOString();
        // Applied to the object as it stands when its write goes out (a 412
        // re-applies it to the re-read object), so the clientRequestId retry
        // check and the limit see every write that landed before it. Its own
        // id found there is this request's write, landed: never a second row
        // (Sweep 31: a re-apply after a lost answer appended it twice).
        const outcome = await accountGames.mutate<RouteOutcome>(user.id, (games) => {
          const existing = games.find((g) => g.id === id || (clientRequestId !== undefined && g.clientRequestId === clientRequestId));
          if (existing) {
            const updated: SavedGame = { ...existing, ...story() };
            return { games: games.map((g) => (g === existing ? updated : g)), result: { status: 200, body: { success: true, message: "Game saved successfully!", game: updated } } };
          }
          if (games.length + otherCount >= MAX_GAMES_PER_USER) {
            return { result: { status: 409, body: { error: `You have reached the ${MAX_GAMES_PER_USER} saved-game limit. Delete a saved game to save a new one.` } } };
          }
          const newGame: SavedGame = { id, userId: user.id, ...story(), createdAt, ...(clientRequestId ? { clientRequestId } : {}) };
          return { games: [...games, newGame], result: { status: 200, body: { success: true, message: "Game saved successfully!", game: newGame } } };
        }, { extraBytes: otherBytes });
        if (outcome === ACCOUNT_FULL) return res.status(413).json({ error: ACCOUNT_GAMES_FULL });
        if (outcome === ACCOUNT_GONE) return accountWasDeleted(res, user); // its deletion reached the object
        return res.status(outcome.status).json(outcome.body);
      } catch (err) {
        return accountGamesUnavailable(res, err, "Could not save your changes. Please try again.");
      }
    }

    // The ENTIRE read-build-save sequence is serialized (see
    // serializeGameWrite's own comment): `loadDB()` happens INSIDE the
    // queued function so it reads whatever the most recently queued write
    // actually committed, not a snapshot taken before this request had to
    // wait its turn — including the idempotency check below, so two
    // concurrent retries of the SAME clientRequestId can never both pass it
    // and create two rows.
    await serializeGameWrite(async () => {
      const db = loadDB();

      // A retry of a request whose response the client never saw (dropped
      // connection after the server already committed the row) must return
      // the ORIGINAL row, not create a second one. Scoped to this user only
      // — the id is client-chosen and unauthenticated users can't reach this
      // route at all, but there is no reason to let one user's key collide
      // with another's.
      if (clientRequestId) {
        const existing = db.games.find(g => g.userId === user.id && g.clientRequestId === clientRequestId);
        if (existing) {
          // Same attempt, retried. The user may have EDITED the form between
          // the dropped response and the retry (director probe 2026-09-05:
          // rename, retry -> the original row came back and the UI showed a
          // name the user had already changed), so the retry's content wins:
          // the row is updated in place — never duplicated, never stale.
          const updated: SavedGame = {
            ...existing,
            name: cleanName,
            description: cleanDescription || `Custom payoff matrix saved by ${user.username}`,
            payoffs: cleanMatrix,
            ...cleanLabels(req.body),
            ...cleanColorTerms(req.body, true)
          };
          if (!(await saveDBOrFail(db.games.map(g => (g.id === existing.id ? updated : g)), res))) return;
          res.json({
            success: true,
            message: "Game saved successfully!",
            game: updated
          });
          return;
        }
      }

      if (!isDesktop() && db.games.filter((g) => g.userId === user.id).length >= MAX_GAMES_PER_USER) {
        return res.status(409).json({ error: `You have reached the ${MAX_GAMES_PER_USER} saved-game limit. Delete a saved game to save a new one.` });
      }
      const newGame: SavedGame = {
        id: makeId("g"),
        userId: user.id,
        name: cleanName,
        description: cleanDescription || `Custom payoff matrix saved by ${user.username}`,
        payoffs: cleanMatrix,
        createdAt: new Date().toISOString(),
        ...cleanLabels(req.body),
        ...cleanColorTerms(req.body, true),
        ...(clientRequestId ? { clientRequestId } : {})
      };

      // A NEW games array, not a push onto the live `db.games` (==
      // inMemoryDb's own array) — saveDBOrFail only commits this candidate
      // to inMemoryDb on a CONFIRMED write, so a failure must find nothing
      // already mutated to roll back FROM. `users` is NOT part of this
      // candidate (saveDBAwaited reads it fresh at write/commit time) — see
      // its own comment for why a users SNAPSHOT here would race a
      // concurrent, unserialized account write.
      if (!(await saveDBOrFail([...db.games, newGame], res))) return;

      res.json({
        success: true,
        message: "Game saved successfully!",
        game: newGame
      });
    });
  }));

  // Update a Custom Game's story (name / description / option labels).
  //
  // Exists so an invented scenario can be kept ON the game the user already
  // saved. Without it the only way to retain a scenario was to save a second
  // copy of the same matrix, and the original would keep getting a freshly
  // invented story on every explanation.
  //
  // Payoffs are deliberately NOT updatable here: changing them would silently
  // invalidate the description, which is the exact mismatch this feature exists
  // to prevent. Editing a matrix stays a save-as-new operation.
  app.patch("/api/games/:id", rateLimit("games-write", 20, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    const user = resolveGameOwner(req);
    if (!user) {
      return res.status(401).json({ error: "Invalid or expired session." });
    }

    // The edit dialog sends every field, so it opts into clearing; the
    // save-this-scenario path sends only what it means to change.
    const allowClear = req.body?.allowClear === true;
    const nextName = cleanText(req.body?.name, 80);
    const nextDescription = cleanText(req.body?.description, 800);
    const nextLabels = cleanLabels(req.body, allowClear);
    const nextTerms = cleanColorTerms(req.body, allowClear);
    // Labels count as an update in their own right. Keeping an invented
    // scenario means writing its four option names onto the game, and that has
    // to be a valid PATCH on its own — otherwise a scenario whose description
    // came back empty would be rejected as "nothing to update" and the labels
    // would be lost with it.
    if (!nextName && !nextDescription && Object.keys(nextLabels).length === 0
        && Object.keys(nextTerms).length === 0) {
      return res.status(400).json({ error: "Nothing to update." });
    }

    // The edit applied to a stored game: a NEW object (never the stored one
    // mutated), or null when its highlights changed under it (409 below).
    const HIGHLIGHTS_CHANGED = "This description's highlights changed on another device or tab. "
      + "Reopen Edit to see the latest before saving again.";
    const patched = (game: SavedGame): SavedGame | null => {
      // A NEW game object and a NEW games array — never mutate `game` (a
      // live reference into inMemoryDb.games) in place, or a failed write
      // would have nothing left to roll back FROM (saveDBAwaited's own
      // comment).
      const updatedGame: SavedGame = { ...game };
      if (nextName) updatedGame.name = nextName;
      // Description follows the same rule as the labels: normally an empty
      // value means "not supplied", but an edit that deliberately empties
      // the box must be able to remove the text.
      if (nextDescription || (allowClear && "description" in req.body)) updatedGame.description = nextDescription;
      Object.assign(updatedGame, nextLabels);
      // Colour terms are paired against the STORED other side when only one
      // array is sent (the Edit dialog sends only what changed, RED-APP-10/001),
      // so a phrase can never end up owned by both players and a tab that
      // changed only B never clobbers another tab's change to A.
      const hasA = "colorTermsA" in (req.body ?? {});
      const hasB = "colorTermsB" in (req.body ?? {});
      if (hasA || hasB) {
        const storedA = game.colorTermsA ?? [];
        const storedB = game.colorTermsB ?? [];
        const pair = cleanUserColorTermPair(
          hasA ? req.body.colorTermsA : storedA,
          hasB ? req.body.colorTermsB : storedB,
        );
        // An explicitly submitted side is written even when the pairing empties
        // it (every B term already owned by A) — the client asked for exactly
        // that; only an absent, empty or invalid submission without allowClear
        // leaves the stored value alone (CodeRabbit, #126).
        const explicitA = hasA && cleanUserColorTerms(req.body.colorTermsA).length > 0;
        const explicitB = hasB && cleanUserColorTerms(req.body.colorTermsB).length > 0;
        // RED-REGEN-7/001: this pairing was built to resolve ONE request's own
        // two fields against each other (including the deliberate case just
        // above — a single request naming BOTH fields, whose own two
        // submissions collide, still writes the emptied side; the client's
        // own chip-picker keeps its two lists mutually exclusive already, so
        // that shape is a same-request self-collision, not this defect).
        // Two independent tabs, each sending only the field it means to
        // change, replay the exact same pairing across requests that never
        // saw each other — the "stored other side" read here can be a
        // DIFFERENT tab's commit made after this request's own snapshot was
        // taken. Scoped to exactly that: the OTHER side must be the one that
        // came from STORAGE (absent from this request), not from this same
        // body. Two silent-corruption shapes follow, and both must refuse
        // (409) instead of writing:
        // (a) a side this request never mentioned would be REWRITTEN anyway
        //     ("wolf" arrives on A, B was never named, but B's already-stored
        //     "Wolf" now collides and would be wiped);
        // (b) a side this request explicitly submitted is silently emptied by
        //     a collision with the OTHER side's STORED value, when that other
        //     side was not part of this request either (the tie always
        //     resolves in favour of colorTermsA, so only B — the second
        //     argument above — can actually be emptied this way; A is checked
        //     too so the guard still holds if the argument order ever changes).
        const sameTerms = (x: readonly string[], y: readonly string[]) =>
          x.length === y.length && x.every((v, i) => v === y[i]);
        const untouchedAChanged = !hasA && !sameTerms(pair.a, cleanUserColorTerms(storedA));
        const untouchedBChanged = !hasB && !sameTerms(pair.b, cleanUserColorTerms(storedB));
        const explicitAEmptiedByStoredB = !hasB && hasA && explicitA && pair.a.length === 0;
        const explicitBEmptiedByStoredA = !hasA && hasB && explicitB && pair.b.length === 0;
        if (untouchedAChanged || untouchedBChanged || explicitAEmptiedByStoredB || explicitBEmptiedByStoredA) {
          return null;
        }
        if (!hasA || explicitA || pair.a.length > 0 || allowClear) updatedGame.colorTermsA = pair.a;
        if (!hasB || explicitB || pair.b.length > 0 || allowClear) updatedGame.colorTermsB = pair.b;
      }
      return updatedGame;
    };

    if (accountGames) {
      if (accountGames.deleting(user.id)) return res.status(409).json({ error: "This account is being deleted." });
      const keys = accountKeys(user);
      try {
        const parts = await accountGames.snapshot(keys, res.locals.gcsWaitUntil ?? 0);
        // Another account's game is simply not in this account's objects: 404,
        // which also says nothing about whether that id exists.
        const at = parts.find((p) => p.games.some((g) => g.id === req.params.id)) ?? parts[0];
        const otherBytes = parts.filter((p) => p !== at).reduce((n, p) => n + p.bytes, 0);
        const outcome = await accountGames.mutate<RouteOutcome>(at.key, (games) => {
          const game = games.find((g) => g.id === req.params.id);
          if (!game) return { result: { status: 404, body: { error: "Game not found." } } };
          const updatedGame = patched(game);
          if (!updatedGame) return { result: { status: 409, body: { error: HIGHLIGHTS_CHANGED } } };
          return { games: games.map((g) => (g === game ? updatedGame : g)), result: { status: 200, body: { success: true, message: "Game updated.", game: updatedGame } } };
        }, { extraBytes: otherBytes });
        if (outcome === ACCOUNT_FULL) return res.status(413).json({ error: ACCOUNT_GAMES_FULL });
        if (outcome === ACCOUNT_GONE) return accountWasDeleted(res, user); // its deletion reached the object
        return res.status(outcome.status).json(outcome.body);
      } catch (err) {
        return accountGamesUnavailable(res, err, "Could not save your changes. Please try again.");
      }
    }

    // The ENTIRE read-find-build-save sequence is serialized (see
    // serializeGameWrite's own comment) — including the not-found/ownership
    // checks, which must read whatever the most recently queued write
    // committed, not a snapshot from before this request waited its turn.
    await serializeGameWrite(async () => {
      const db = loadDB();
      const game = db.games.find(g => g.id === req.params.id);
      if (!game) {
        return res.status(404).json({ error: "Game not found." });
      }
      if (game.userId !== user.id) {
        return res.status(403).json({ error: "You are not authorized to edit this game." });
      }
      const updatedGame = patched(game);
      if (!updatedGame) return res.status(409).json({ error: HIGHLIGHTS_CHANGED });
      // `users` is NOT part of this candidate — see saveDBAwaited's own
      // comment for why a users snapshot here would race a concurrent,
      // unserialized account write.
      const candidateGames = db.games.map((g) => (g.id === updatedGame.id ? updatedGame : g));
      if (!(await saveDBOrFail(candidateGames, res))) return;

      res.json({ success: true, message: "Game updated.", game: updatedGame });
    });
  }));

  // Delete a Custom Game
  // Move the games saved on this device without an account into the signed-in
  // account. Explicit and user-initiated (see adoptLocalGames). Desktop only:
  // the hosted service has no local owner, so the route does not exist there.
  app.post("/api/games/adopt-local", rateLimit("games-adopt", 10, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    if (!isDesktop()) {
      return res.status(404).json({ error: "Not found." });
    }
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: "Sign in to move the games saved on this device into an account." });
    }
    // Serialized with every other game write: the move reads and rewrites the
    // whole games array, and a concurrent save must not be lost under it. The
    // database is read INSIDE the queued function so it sees the last commit.
    await serializeGameWrite(async () => {
      const db = loadDB();
      const { games, adopted } = adoptLocalGames(db, user.id);
      // A failed write answers with THIS route's message, not saveDBOrFail's
      // generic "Could not save your changes": RED-DESKTOP-12/001 — on the one
      // failure the dialog is built to survive (a read-only or full user-data
      // dir), the user was told a save failed and never that their games were
      // still safe on the device, which is the whole point of refusing.
      if (adopted && !(await saveDBAwaited(games))) {
        return res.status(500).json({
          error: "Could not move them: this device refused the write (is its storage read-only or full?). "
            + "Your games are still saved on this device; try again once it can be written.",
        });
      }
      if (adopted) console.log(`[games] ${user.id} moved ${adopted} local game(s) into their account`);
      res.json({ success: true, adopted });
    });
  }));

  app.delete("/api/games/:id", rateLimit("games-delete", 30, 60_000, 'hosted-only'), asyncHandler(async (req, res) => {
    const user = resolveGameOwner(req);
    if (!user) {
      // OPUS-REVIEW-DESKTOP16 N4: was "Unauthorized access." — the only one
      // of the 4 game routes with different wording, and App.tsx alerts it
      // verbatim with no sign-in affordance. Unified with GET/POST/PATCH so
      // the message is the same regardless of which route hit it.
      return res.status(401).json({ error: "Invalid or expired session." });
    }
    const gameId = req.params.id;

    if (accountGames) {
      if (accountGames.deleting(user.id)) return res.status(409).json({ error: "This account is being deleted." });
      try {
        const parts = await accountGames.snapshot(accountKeys(user), res.locals.gcsWaitUntil ?? 0);
        const at = parts.find((p) => p.games.some((g) => g.id === gameId)) ?? parts[0];
        const outcome = await accountGames.mutate<RouteOutcome>(at.key, (games) => {
          const rest = withoutFirstGame(games, gameId);
          if (rest === null) return { result: { status: 404, body: { error: "Game not found." } } };
          return { games: rest, result: { status: 200, body: { success: true, message: "Game deleted successfully." } } };
        });
        if (outcome === ACCOUNT_FULL) return res.status(413).json({ error: ACCOUNT_GAMES_FULL });
        if (outcome === ACCOUNT_GONE) return accountWasDeleted(res, user); // its deletion reached the object
        return res.status(outcome.status).json(outcome.body);
      } catch (err) {
        return accountGamesUnavailable(res, err, "Could not save your changes. Please try again.");
      }
    }

    // The ENTIRE read-find-save sequence is serialized (see
    // serializeGameWrite's own comment) — including the not-found/ownership
    // checks, which must read whatever the most recently queued write
    // committed, not a snapshot from before this request waited its turn.
    await serializeGameWrite(async () => {
      const db = loadDB();
      const gameIndex = db.games.findIndex(g => g.id === gameId);
      if (gameIndex === -1) {
        return res.status(404).json({ error: "Game not found." });
      }

      const game = db.games[gameIndex];
      if (game.userId !== user.id) {
        return res.status(403).json({ error: "You are not authorized to delete this game." });
      }

      // A NEW games array (filter, not splice on the live one) — a failed
      // write must leave inMemoryDb's own array undisturbed. `users` is NOT
      // part of this candidate — see saveDBAwaited's own comment for why a
      // users snapshot here would race a concurrent, unserialized account
      // write.
      if (!(await saveDBOrFail(db.games.filter((_, i) => i !== gameIndex), res))) return;

      res.json({
        success: true,
        message: "Game deleted successfully."
      });
    });
  }));


  // ── Vite / Frontend static file host ───────────────────────────────────────

  // Keep unknown API routes inside the API contract in every server mode.
  // This must be registered before Vite's development middleware as well as
  // before the production SPA fallback: Vite's appType:"spa" history handler
  // otherwise answers a typo such as /api/scenarios with index.html and 200.
  app.use('/api', (req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // Vite middleware for development.
  //
  // IS_ELECTRON is the second condition, and it is the load-bearing one. The
  // dev branch was gated on NODE_ENV alone, which the PACKAGED app inherits
  // from whatever environment launched it; electron-main.cjs overwrites it at
  // line 183, so the only thing standing between a shipped desktop app and a
  // live Vite dev server was the ordering of one assignment. MEASURED against
  // the real dist/server.cjs under the packaged condition with
  // NODE_ENV=development: it booted Vite and served a shell carrying
  // @vite/client and @react-refresh. The whole dev toolchain is in the asar
  // (vite, rollup, tailwind, babel) plus esbuild's 9.9MB native binary
  // unpacked and executable, so the branch works rather than failing shut.
  // A desktop build has no src/ tree to serve and never wants this.
  if (process.env.NODE_ENV !== "production" && process.env.IS_ELECTRON !== "true") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // In production, only serve frontend if dist files exist (optional)
    // In packaged Electron, process.cwd() is not the app folder — use __dirname
    // (server.cjs lives inside dist/, so __dirname IS the dist folder)
    const distPath = process.env.ELECTRON_USER_DATA_PATH
      ? __dirname
      : path.join(process.cwd(), 'dist');
    if (fs.existsSync(path.join(distPath, 'index.html'))) {
      // The BACKEND BUNDLE lives in this same directory (the comment above says
      // so: __dirname IS dist/), so express.static was publishing it. MEASURED
      // on the live site: GET /server.cjs returned 1,566,939 bytes of the real
      // server — every route, every check, 19 internal /api paths. No secret is
      // in it (`--packages=external`, config comes from env), which is why this
      // is source disclosure rather than a credential leak. Same door as
      // RED-CLOUD-21/001, which removed the .map and left the .cjs beside it.
      // Refuse it before the static mount; the SPA fallback then answers.
      // Compare the RESOLVED FILE, not the request string. My first spelling
      // tested `req.path` against /^\/server\.cjs(\.map)?$/ and six shapes
      // walked straight past it while serve-static still delivered 1.5MB:
      //   //server.cjs  /SERVER.CJS  /Server.cjs  /server%2Ecjs  /%73erver.cjs
      //   /\server.cjs
      // because serve-static percent-decodes, normalises, and sits on a
      // case-insensitive filesystem. So decode and resolve exactly as `send`
      // does, then refuse by identity: the file this bundle IS. `realpathSync`
      // collapses case and any link, and the basename check below still holds
      // if the bundle is not on disk under that exact name.
      const forbiddenFiles = new Set<string>();
      for (const name of ['server.cjs', 'server.cjs.map']) {
        const p = path.join(distPath, name);
        forbiddenFiles.add(path.resolve(p).toLowerCase());
        try { forbiddenFiles.add(fs.realpathSync(p).toLowerCase()); } catch { /* absent is fine */ }
      }
      app.use((req, res, next) => {
        let decoded: string;
        try { decoded = decodeURIComponent(req.path); } catch { decoded = req.path; }
        // Windows-style separators reach the filesystem as separators too.
        const candidate = path.resolve(distPath, '.' + decoded.replace(/\\/g, '/'));
        // Resolve the REQUEST too: express.static follows symlinks, so an alias
        // inside dist/ pointing at the bundle would be served under its own
        // name (reviewer, hotfix-live-exposures-22). Compare both spellings.
        let real = candidate;
        try { real = fs.realpathSync(candidate); } catch { /* absent: static will 404 */ }
        if (forbiddenFiles.has(candidate.toLowerCase()) || forbiddenFiles.has(real.toLowerCase())) {
          res.status(404).json({ error: "Not found" });
          return;
        }
        next();
      });
      // Hosted: hashed assets are immutable, and a JS/CSS with build-time siblings (scripts/precompress.mjs)
      // goes out as .br/.gz. Cloud Run's front end compresses nothing: the page shipped 4.66 MB raw at
      // max-age=0 (sweep 27). The boot listing is also the traversal check. q is honoured: the higher q wins,
      // a tie goes to br, `*` covers an unlisted coding, q=0 refuses; otherwise identity. Desktop unchanged.
      if (process.env.IS_ELECTRON !== "true") {
        const assetDir = path.join(distPath, 'assets');
        const listed = new Set(fs.existsSync(assetDir) ? fs.readdirSync(assetDir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name) : []);
        app.get('/assets/:file', (req, res, next) => {
          const file = req.params.file;
          // The exact spelling only: the router also matches another case and a trailing slash.
          if (!listed.has(file) || req.path !== `/assets/${file}`) return next();
          // send keeps a preset Cache-Control; every error answer below resets it to no-store.
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          const br = listed.has(`${file}.br`), gz = listed.has(`${file}.gz`);
          if (!br && !gz) return next();
          res.vary('Accept-Encoding');
          const coding = pickCoding(String(req.headers['accept-encoding'] ?? ''), br, gz);
          if (!coding) return next();
          res.type(path.extname(file)).setHeader('Content-Encoding', coding);
          // sendFile owns ETag/304/HEAD/Range. A 412/416 is the answer for the coding asked for (the error
          // handler's JSON); only a sibling gone since boot (404) falls through to the raw file, its headers removed.
          res.sendFile(`${file}.${coding === 'br' ? 'br' : 'gz'}`, { root: assetDir }, (err) => {
            // Express's own sendFile triage: a client gone mid-send is not an error.
            const e = err as (NodeJS.ErrnoException & { status?: number }) | undefined;
            if (!e || e.code === 'ECONNABORTED' || e.syscall === 'write') return;
            if (e.status !== 404 || res.headersSent) return next(e);
            for (const h of ['Content-Encoding', 'Content-Type', 'ETag', 'Last-Modified']) res.removeHeader(h);
            next();
          });
        });
      }
      // No directory redirect: serve-static echoes the raw target, so /\evil.example/%2e%2e/assets answered
      // 301 Location /\evil.example/%2e%2e/assets/, which a browser reads as https://evil.example/ (sweep 22).
      // dist/'s one directory, assets/, is a 404 either way.
      app.use(express.static(distPath, { redirect: false }));
      // A hashed asset not on disk is a 404, not the SPA shell as 200 text/html: a chunk that never uploaded
      // passed the live smoke and handed the browser HTML for its script (sweep 25). no-store: no cache keeps
      // the 404 for a chunk still uploading. /assets only; every other miss keeps the SPA fallback below.
      app.use('/assets', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.status(404).json({ error: "Not found" }); });
      app.get('*', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    } else {
      // No frontend files - just serve API
      console.log("Frontend files not found, serving API-only mode");
      // Fallback 404 for unknown routes (after API routes)
      app.use((req, res) => {
        res.status(404).json({ error: "Not found" });
      });
    }
  }

  // Global Express error-handling middleware (RED-DESKTOP-6/001). Registered
  // LAST, after every route and the static/404 fallback above, which is where
  // Express requires a 4-arg handler to live to be recognised as an error
  // handler at all. Every `asyncHandler`-wrapped route funnels its rejections
  // here via `next(err)`; a plain synchronous handler that throws lands here
  // through Express's own built-in behavior. One logged, generic 500 instead
  // of a hung/reset connection and a crashed or silently poisoned process.
  const logUnhandled = (err: unknown, req: express.Request) =>
    console.error(`Unhandled error on ${req.method} ${req.path}:`, err instanceof Error ? (err.stack || err.message) : String(err));
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      // A response already started streaming; Express's own guidance is to
      // delegate to the default handler rather than try to send a second one.
      logUnhandled(err, req);
      next(err);
      return;
    }
    // body-parser (express.json's own middleware, ahead of every route) rejects
    // a malformed or oversized request body with a genuine client-facing HTTP
    // status attached as `err.status`/`err.statusCode` — 413 for a body over the
    // configured limit ("entity.too.large"), 400 for unparseable JSON
    // ("entity.parse.failed"). Before this catch-all existed, Express's own
    // built-in error handler read that status straight through. A bare
    // `res.status(500)` here would silently turn every one of those into a
    // generic server error — caught by api.test.mjs's own regression check
    // ("a 200kb request body -> 413"), which went 500 the first time this
    // handler shipped without this carve-out. Only trust a 4xx (never a
    // spoofed/mistaken 5xx or something out of range) from upstream
    // middleware; anything else still collapses to a logged, generic 500.
    // The answer is this handler's own JSON: send sets the asset's type, validators and year-long cache before
    // its 412/416 (a JSON 412 went out as application/javascript: res.json keeps a preset type), and the /assets
    // route sets its coding (sweep 27).
    for (const h of ["Content-Type", "Content-Encoding", "ETag", "Last-Modified"]) res.removeHeader(h);
    res.setHeader("Cache-Control", "no-store");
    const upstreamStatus = (err as { status?: unknown; statusCode?: unknown } | null | undefined)?.status
      ?? (err as { status?: unknown; statusCode?: unknown } | null | undefined)?.statusCode;
    // Not logged: the client's own error, and body-parser's message echoes its
    // raw bytes (a newline in a bad body forged a separate log line, sweep 16).
    if (err instanceof ServerBusy) {
      setRetryAfter(res, 5_000);
      res.status(503).json({ error: "The server is busy right now. Please try again in a few seconds." });
      return;
    }
    if (typeof upstreamStatus === "number" && upstreamStatus >= 400 && upstreamStatus < 500) {
      res.status(upstreamStatus).json({ error: "Invalid request." });
      return;
    }
    logUnhandled(err, req);
    res.status(500).json({ error: "Internal server error." });
  });


  // Dynamic port assignment with automatic fallback in case of port collisions
  const startListening = (port: number) => {
    // BIND HOST IS A DEFECT FIX, not a preference.
    //
    // On macOS, bind(0.0.0.0:P) SUCCEEDS while another process holds
    // 127.0.0.1:P — no EADDRINUSE — and the more specific bind then wins every
    // loopback connection. In the desktop app that had two consequences. The
    // API was reachable from the LOCAL NETWORK: verified against a running
    // installed copy, http://<lan-ip>:14321/ answered 200, and on a build with
    // the offline model bundled a POST to /api/report from another machine
    // returned a freshly invented scenario. CORS is irrelevant there; a direct
    // request is not a browser. And the port-retry loop below could
    // "successfully" bind a port another local server already owned, log
    // nothing, and leave the window talking to that other server.
    //
    // Binding the loopback at the SAME specificity makes the kernel refuse the
    // second bind, so the retry actually advances. Cloud Run must still bind
    // 0.0.0.0 or the container is unreachable, hence the gate on IS_ELECTRON.
    const host = process.env.IS_ELECTRON === 'true' ? '127.0.0.1' : '0.0.0.0';
    const serverInstance = app.listen(port, host, () => {
      console.log(`Express server running on http://${host}:${port}`);
      // From here on, a request-path failure should be logged and survived,
      // not treated as a startup failure. See `handleFatalAsync` above.
      serverListening = true;
      if (process.env.IS_ELECTRON === 'true') {
        (global as any).expressPort = port;
        if ((global as any).onExpressListening) {
          (global as any).onExpressListening(port);
        }
      }
    });

    serverInstance.on('error', (err: any) => {
      if (err.code === 'EADDRINUSE') {
        console.log(`Port ${port} is already in use. Retrying with port ${port + 1}...`);
        if (process.env.IS_ELECTRON === 'true') {
          startListening(port + 1);
        } else {
          console.error(`EADDRINUSE: Port ${port} is occupied.`);
          process.exit(1);
        }
      } else {
        console.error("Server bind error:", err);
      }
    });
  };

  const initialPort = parseInt(process.env.PORT || "3000", 10);
  // A `false` return means `initDB`/`loadDBFromFile` already reported the
  // failure (see their own comments) — stop here: never call `app.listen`
  // on a DB we refused to trust.
  if (!(await initDB())) return;
  // Legacy accounts store passwords as reversible base64 (pre-pbkdf2). They're
  // upgraded on next successful login, but dormant rows stay plaintext-equivalent
  // if db.json/GCS leaks. Counted AFTER initDB: it used to run before the load,
  // on an empty database, so it could never fire.
  // '' is no password at all (the desktop local owner), not a reversible one.
  const legacyPwCount = loadDB().users.filter(u => u.passwordHash !== '' && needsPasswordRehash(u.passwordHash)).length;
  if (legacyPwCount > 0) {
    console.warn(`SECURITY: ${legacyPwCount} account(s) still use legacy (reversible) password hashes. Consider forcing a password reset for these users.`);
  }
  startListening(initialPort);
}

startServer();
