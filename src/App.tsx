/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect, useLayoutEffect, useReducer, useRef, useCallback } from 'react';
import { GamePayoffs, SimState, PresetGame, NashEquilibrium, PathSegment, ReportEnvelope, type SuggestedScenario } from './types';
import {
  PRESETS,
  EA,
  EB,
  r3,
  computeAllNE,
  describeContinua,
  computeIndifference,
  doStep,
  buildPolyStr,
  generateRandomGame,
  hasEquilibriumContinuum as computeHasEquilibriumContinuum,
  splitEquilibriaByContinuum,
  continuumSettledDescription,
  fmtProb,
  fmtProbFixed,
  resolveProfile,
  shownPoint,
  texProb,
  // The ONE string->number conversion for typed fields. Nothing in this file may
  // call parseFloat / parseInt / Number / valueAsNumber on user-supplied text:
  // two defects came from call sites each answering "is this a number?" for
  // themselves — a pasted U+2212 minus lost on blur, and x0 = 0 discarded by a
  // falsy-zero fallback. src/test.ts asserts no such call site survives.
  commitPayoffInput,
  commitPayoffs,
  commitStartCoordinate,
  parseNumericInput,
  containsAmbiguousComma,
  numericInputProblem,
  commitStepSize,
  commitStepSizeField,
  commitNumericField,
  PAYOFF_RANGE,
  START_RANGE,
  STEP_SIZE_RANGE,
  commitStepIndex,
  precomputeThinHistory,
  replayToStep,
  type ThinSnapshot,
  fmtPayoff,
  payoffTexRhs,
} from './utils/gameEngine';
import { FeedbackBox } from './components/FeedbackBox';
import { PlotlyView } from './components/PlotlyView';
import { indifferenceLines, neValues } from './components/equilibriumPanel';
import { cleanText, clampGraphemeSafe, wouldExceedGraphemeBudget } from './utils/textSafety';
import { safeGetItem, safeSetItem, safeRemoveItem } from './utils/safeStorage';
import { resolveReportFetchTimeoutMs } from './utils/fetchTimeout';
import { accountVerdict, createAccountApi, describeRequestFailure, type AccountApi } from './utils/apiClient';
import { isForgotPasswordSuccess, isLoginSuccess, isRegisterSuccess, isResetPasswordSuccess, isVerifySuccess } from './utils/authResponses';
import { isSavedGameResponseRecord } from './utils/savedGameResponse';
import { labelFor } from './utils/a11y';
import { Walkthrough, type TourStep } from './components/Walkthrough';
import { CAMERA, TRACE, moveCamera } from './components/PlotlyView';
import { ModalSurface, ModalRegistry, useModalTabTrap, firstVisible } from './components/ModalSurface';
import {
  Play,
  Pause,
  RotateCcw,
  SkipForward,
  ChevronLeft,
  ChevronUp,
  ChevronDown,
  BookOpen,
  Sliders,
  Award,
  Terminal,
  Compass,
  CheckCircle2,
  Lock,
  AlertTriangle,
  User,
  LogIn,
  LogOut,
  Plus,
  Pencil,
  Key,
  Mail,
  Info,
  Check,
  X,
  UserCheck,
  Sun,
  Moon,
  Menu,
  Download,
  MessageSquare,
  Star,
  Send,
  Sparkles,
  ShieldCheck,
  Maximize2,
  Minimize2
} from 'lucide-react';

import { MenuDrawer } from './components/MenuDrawer';
import { SavedGamesList, formatSavedGames } from './components/SavedGamesList';
import { ColorCoded } from './components/ColorCoded';
import { chipPaintStates, colorTermKey, colorTermsFor, crossPlayerUserTerms, descriptionColorTerms, dialogBaseColorTerms, mergeDescriptionTerms, optionLabelTerms, regenKeptColorTerms, regenPreviewColorTerms } from './utils/colorTerms';
import { generatedFillIsSafe, type GeneratedFill } from './utils/generateFill';
import { saveFormReducer, EMPTY_SAVE_FORM, type LabelKey, type SaveFormState } from './utils/saveFormModel';
// aliased: `generateNote` is also the name of the state holding the rendered text.
import { generateNote as renderGenerateNote, keptFieldsOf } from './utils/generateNote';
import {
  regenKeyEquals,
  regenResponseIsCurrent,
  keepFill,
  shouldReplaceName,
  regenErrorFromResponse,
  cleanPreview,
  regenDroppedNote,
  REGEN_ERROR_MESSAGES,
  REGEN_ANNOUNCE,
  type RegenKey,
  type RegenPreview,
  type ShadowedChip,
  type RegenErrorKind,
  previewIsUsable,} from './utils/scenarioRegen';
import { DescriptionEditor } from './components/DescriptionEditor';
import { DownloadModal } from './components/DownloadModal';
import { OtherAccountsNotice } from './components/OtherAccountsNotice';
import { AdminDashboard } from './components/AdminDashboard';
import katex from 'katex';

type AuthMode = 'login' | 'register' | 'verify' | 'forgot' | 'reset-password';

/**
 * Authorization for the report refresh earned by a suggested scenario. The
 * board/game identity is necessary, but not sufficient: two Save dialogs for
 * the same matrix (or two Edit opens for the same game) are still different
 * user actions. The dialog-session nonce survives only the intended auth
 * detour and is retired by every other close/cancel path.
 */
type ExplanationSessionKey = {
  dialogSessionId: number;
  regenKey: RegenKey;
};

/**
 * RED-APP-7/004: the four option-label inputs' native `maxLength={40}`
 * enforced the same 40-unit budget as the server, but by raw UTF-16 code
 * unit count with NO grapheme awareness — a typed/pasted ZWJ emoji sequence
 * (or anything astral) straddling the 40th unit got cut mid-grapheme
 * client-side, before the server's already-grapheme-safe `cleanLabels`
 * clamp ever saw the original, un-truncated string. Enforced here instead,
 * in `onChange`, with the exact same boundary logic the server uses
 * (`clampGraphemeSafe`, shared via `src/utils/textSafety.ts` so the two
 * can never drift apart again).
 */
const clampLabelInput = (v: string) => clampGraphemeSafe(v, 40);
/** Why a numeric field refused to commit — one message per cause (RED-DESKTOP-9/002, RED-APP-10/002). */
const NUMERIC_INPUT_HINTS: Record<'comma' | 'not-one-number', string> = {
  comma: 'Use a dot for decimals, not a comma.',
  'not-one-number': 'One number per field.',
};
/**
 * RED-APP-21/001: the third cause. A parseable but out-of-range number used to
 * be the one problem class with no hint — the clamped value went straight into
 * the live game while the box kept the typed text, so the surface and the cell
 * showed different numbers until blur. The range is read from the shared
 * constant so the message cannot drift from what the field actually clamps to.
 */
const rangeHint = (range: { label: string }) => `Range: ${range.label}.`;
const numericFieldHint = (
  problem: 'comma' | 'not-one-number' | 'out-of-range',
  range: { label: string },
) => (problem === 'out-of-range' ? rangeHint(range) : NUMERIC_INPUT_HINTS[problem]);

/**
 * RED-APP-8/002 + RED-APP-8/003: the `onChange`-based clamp above (#101's
 * fix for RED-APP-7/004) introduced two NEW regressions relative to the
 * native `maxLength` it replaced — both from the same root cause, an
 * unconditional post-hoc React state rewrite of a value the browser itself
 * already produced:
 *
 *  - 002: a native `input` event fires on EVERY keystroke of an open IME
 *    composition (CJK/JP/KR), not just on commit. Clamping mid-composition
 *    fights the IME — the DOM value stops growing while the composition's
 *    own internal buffer keeps growing, desyncing the two.
 *  - 003: the FIRST time the clamp actually narrows a value, the browser's
 *    native Undo (Cmd/Ctrl+Z) goes permanently inert for that field —
 *    writing a DIFFERENT string back into a controlled input breaks the
 *    correspondence between the undo stack and the displayed value.
 *
 * Both are closed by moving enforcement from `onChange` (after the browser
 * has already committed the edit) to `onBeforeInput` (before it has):
 * `preventDefault()` here stops the browser from performing an insertion
 * that would push the value over the grapheme-safe budget, so the browser's
 * OWN undo-stack-tracked edit either happens (value stays ≤40 units, exactly
 * what a real edit produced) or never happens at all (no `input` event, no
 * `onChange`, nothing for undo to have to reconcile).
 *
 * `insertCompositionText` — every keystroke of an OPEN composition — is
 * defined by the spec as NOT cancelable, so `preventDefault()` here is a
 * silent no-op for it: composition passes through completely untouched,
 * matching native `maxLength`'s own deferred-enforcement behavior. The
 * eventual COMMITTED string (compositionend) still needs a clamp, since
 * `onBeforeInput` never saw it coming — `onChange`'s clamp stays, but now
 * skips while `e.nativeEvent.isComposing` is true (only the OLD unconditional
 * form was the bug) so it never touches a value mid-composition, only the
 * final committed one.
 */
function clampLabelBeforeInput(e: React.FormEvent<HTMLInputElement>): void {
  const ne = e.nativeEvent as InputEvent;
  if (ne.isComposing) return; // not cancelable anyway — let composition through untouched
  const target = e.target as HTMLInputElement;
  // RED-APP-9/003: the boundary math itself (read the prospective value,
  // compare it to its own grapheme-safe clamp) now lives once in
  // `wouldExceedGraphemeBudget` (src/utils/textSafety.ts), shared with the
  // Game Name inputs (same 40-unit budget, reusing THIS function directly)
  // and the Description textarea (DescriptionEditor.tsx's own
  // onBeforeInput, at its own maxLength) — a second hand-copied
  // implementation is exactly the kind of drift this codebase has been
  // burned by before.
  if (wouldExceedGraphemeBudget(target, ne.data, 40)) {
    e.preventDefault();
  }
}

/**
 * True while an element's content is wider than its box.
 *
 * Drives the ONE rule both scroll boxes below need: a region that scrolls has
 * to be keyboard-operable (WCAG 2.1.1), and a region that fits must not become
 * a tab stop that does nothing. Measured, not guessed from a media query, so it
 * stays correct at any zoom.
 */
function useOverflowsX(deps: unknown) {
  const ref = useRef<HTMLElement | null>(null);
  const [scrollable, setScrollable] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => setScrollable(el.scrollWidth > el.clientWidth + 1);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [deps]);
  return { ref, scrollable };
}

// Typeset LaTeX inline via KaTeX (self-hosted, works offline).
// KaTeX sets `white-space: nowrap`, so an expression is one unbreakable box: at
// narrow widths / high zoom it pushed the DOCUMENT wider than the viewport,
// which fails WCAG 1.4.10 reflow. Scrolling inside its own box does not.
function MathTex({ tex, className }: { tex: string; className?: string }) {
  const html = useMemo(
    () => katex.renderToString(tex, { throwOnError: false }),
    [tex]
  );
  // A box that scrolls must be operable from the keyboard (WCAG 2.1.1) — but a
  // box that fits must NOT become a tab stop, or the desktop tab order grows 12
  // stops that do nothing. So the stop tracks the measured overflow.
  //
  // Deliberately NO aria-label: KaTeX already renders a MathML copy that is the
  // real accessible path, and labelling the wrapper REPLACED it — the measured
  // accessible name became the literal string "\mathbb{E}[A]".
  const { ref, scrollable } = useOverflowsX(html);
  return (
    <span
      ref={ref as React.RefObject<HTMLSpanElement>}
      tabIndex={scrollable ? 0 : undefined}
      role={scrollable ? 'region' : undefined}
      className={`inline-block min-w-0 max-w-full overflow-x-auto align-bottom focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-300 dark:focus-visible:ring-accent-700 rounded${className ? ` ${className}` : ''}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/**
 * Color player-relevant phrases in model- or user-written PLAIN TEXT.
 *
 * Built-in preset descriptions carry trusted app-authored HTML spans, but the
 * AI explanation and user descriptions are rendered as text precisely so they
 * cannot inject markup. This applies the same player-a / player-b coloring as
 * a deterministic post-pass: known terms are matched (case-insensitively, at
 * word boundaries, longest first) and wrapped in React elements — the text
 * itself is never interpreted as HTML.
 */
// ColorCoded moved to its own component so the workspace-center library
// (MenuDrawer) can color saved-game text with the exact same rules.

/**
 * Is this report envelope one we may show and prefill from?
 *
 * TWO call sites ask this and they had DRIFTED, which is the whole bug. The
 * display path was taught about 'template' when the rung-3 flag shipped; the
 * "generate a new game" dialog was not, and kept requiring source === 'llm'.
 * Production runs rung 3, which NEVER emits 'llm' — so that dialog threw away
 * a perfectly good scenario on every single generation and told the user "the
 * AI scenario isn't available right now". Not intermittent: 100%, since the
 * flag flip.
 *
 * 'template' envelopes carry NO validation object, and that is correct rather
 * than missing: their sentences are rendered from the solver, so there are no
 * model claims left to check, and the scenario they carry was already put
 * through validateScenario + scenarioIsClaimFree + the direction checks
 * SERVER-SIDE before being included. Requiring `validation.ok` of them asks for
 * a receipt from a gate that had nothing to weigh.
 *
 * One predicate, so the next rung cannot desynchronise them again.
 */
export function envelopeIsTrustworthy(env: ReportEnvelope | null | undefined): boolean {
  if (!env?.report) return false;
  if (env.source === 'template') return true;
  return env.source === 'llm' && env.validation?.ok === true;
}

/**
 * A legend swatch drawn as a shape, not typed as an emoji.
 *
 * The legend used 🔴 🔵 🟣 for three of its entries. Emoji are rendered by the
 * PLATFORM's font, so they carried a shading and outline nothing on the plot
 * has, they changed appearance between macOS, Windows and Android, and none of
 * them could take the app's own colours in dark mode. The purple one was also
 * simply WRONG: a mixed equilibrium is drawn on the plot as a DIAMOND, exactly
 * like a pure one, and only the colour distinguishes them — so the legend was
 * teaching a reader to look for a circle that is not there.
 *
 * Every shape here mirrors what Plotly actually draws: a diamond for both
 * equilibrium kinds, a dashed rectangle for the domain and corridor boxes, an
 * open ring for the translucent ghost markers, a rule for the move paths, and
 * a soft-cornered patch for a payoff SURFACE — a surface is a sheet, so a patch
 * reads truer than a sphere ever did.
 *
 * Everything is stroked and filled with `currentColor`, so each entry inherits
 * the colour token its own text already uses and both themes come out right
 * without a second palette to keep in step.
 */
function LegendSwatch({ shape }: { shape: 'surface' | 'diamond' | 'ring' | 'dashed' | 'line' }) {
  const common = { width: 11, height: 11, viewBox: '0 0 12 12', 'aria-hidden': true as const,
    className: 'shrink-0 overflow-visible' };
  switch (shape) {
    case 'surface':
      // A patch of sheet, lightly translucent like the plotted surfaces.
      return <svg {...common}><rect x="0.5" y="1.5" width="11" height="9" rx="2" fill="currentColor" opacity="0.85" /></svg>;
    case 'diamond':
      // The plot draws BOTH equilibrium kinds as diamonds; colour is the only
      // difference, which is why this shape is shared.
      return <svg {...common}><path d="M6 0.5 11.5 6 6 11.5 0.5 6Z" fill="currentColor" /></svg>;
    case 'ring':
      // Ghost markers are translucent and hollow-reading on the plot.
      return <svg {...common}><circle cx="6" cy="6" r="4.25" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>;
    case 'dashed':
      return <svg {...common}><rect x="1" y="1" width="10" height="10" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.6 2" /></svg>;
    case 'line':
    default:
      return <svg {...common}><line x1="0.5" y1="6" x2="11.5" y2="6" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>;
  }
}

/**
 * Structural equality on the 8 payoff numbers — the whole content of a
 * `GamePayoffs`. Used ONLY to detect whether the game changed out from under
 * an in-flight `/api/report` request (RED-APP-3 finding 001): the matrix on
 * screen and the request's own captured payoffs are the same object only
 * within one render, so this compares by VALUE, never by reference.
 */
export function payoffsEqual(a: GamePayoffs, b: GamePayoffs): boolean {
  return a.a11 === b.a11 && a.a12 === b.a12 && a.a21 === b.a21 && a.a22 === b.a22
      && a.b11 === b.b11 && a.b12 === b.b12 && a.b21 === b.b21 && a.b22 === b.b22;
}

// useModalTabTrap/firstVisible/focusAfterDialog/getModalFocusables moved to
// components/ModalSurface.tsx (round14 structural pass) — imported above.
// round15 (BLUE-MODAL-15): the local-games offer and the expand-log overlay
// now go through <ModalSurface> too — every dialog in the app does.

/**
 * RED-APP-6/003: `fetch(getApiUrl('/api/report'), ...)` had no `signal`
 * anywhere in this file (a whole-file grep for `AbortController`/`signal:`
 * returned zero matches). A CLOSED connection (killed server, refusing
 * proxy) already rejects promptly and the existing `catch` handles it fine;
 * a STALLED one — a captive portal, a hung reverse proxy, a flaky link that
 * drops packets without a RST — neither resolves nor rejects, ever, and
 * nothing forced it to. 22s comfortably exceeds this app's own measured
 * report latency (low single-digit seconds; session history) while slightly
 * exceeding the server's own scenario-draw deadline (`SCENARIO_DEADLINE_MS`,
 * 20s default, server.ts) per the finding's own guidance ("match or slightly
 * exceed" the server side), and still bounds a genuinely stuck request. The abort surfaces as a
 * `DOMException` named `AbortError` in the caller's `catch`, distinguishable
 * from an ordinary network failure so the UI can say which happened.
 *
 * CodeRabbit finding (this branch): `fetch()`'s own promise resolves once
 * RESPONSE HEADERS arrive, not once the body is fully read — a first draft
 * cleared the abort timer in a `.finally()` chained directly onto the
 * `fetch()` call, which fires the instant headers land, BEFORE the caller
 * ever calls `res.json()`. A connection that answers promptly with headers
 * and then stalls mid-body (the exact "flaky link" case this fix exists
 * for) would leave `res.json()` pending with no timer left to abort it.
 * The timer must stay armed until the CALLER finishes reading the body, so
 * `clear()` is returned separately and called from the caller's own
 * `finally` block, alongside its other per-request cleanup.
 */
// CI's smoke suite can compile a shorter timeout into its throwaway test
// bundle so the two stalled-request wording checks do not each spend 22 real
// seconds. Ordinary local and production builds leave the variable unset and
// therefore exercise the shipping 22-second value. This is intentionally a
// Vite build-time variable: dist/ is static, so a server-process environment
// variable cannot change code that is already running in the browser.
const REPORT_FETCH_TIMEOUT_MS = resolveReportFetchTimeoutMs(
  typeof import.meta.env === 'undefined'
    ? undefined
    : import.meta.env.VITE_E2E_FETCH_TIMEOUT_MS,
);

// `timeoutMs` defaults to REPORT_FETCH_TIMEOUT_MS; exported and parameterized
// only so src/fetchtimeout.test.ts can exercise the real logic with a short
// timeout against a real (stalled-body) HTTP server, instead of waiting out
// the full 22s or re-deriving the logic in a second, drifting copy.
export function fetchWithTimeout(
  url: string,
  init: RequestInit,
  controller: AbortController,
  timeoutMs: number = REPORT_FETCH_TIMEOUT_MS,
): { promise: Promise<Response>; clear: () => void } {
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { promise: fetch(url, { ...init, signal: controller.signal }), clear: () => clearTimeout(timer) };
}

export default function App() {
  const isElectron = typeof window !== 'undefined' && window.navigator?.userAgent?.toLowerCase().includes('electron');
  const isElectronMac = isElectron && window.navigator?.userAgent?.toLowerCase().includes('mac');
  // Touch devices (phones + tablets) get the compact 2-row header; desktops get the flex row
  const isTouchDevice = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;

  // ── Fullscreen detection (Electron macOS — hide traffic-light spacer when fullscreen) ──
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    if (!isElectronMac) return;
    const handler = (e: Event) => setIsFullscreen((e as CustomEvent).detail as boolean);
    window.addEventListener('electron-fullscreen-change', handler);
    return () => window.removeEventListener('electron-fullscreen-change', handler);
  }, [isElectronMac]);

  // ── Web display scale ────────────────────────────────────────────────────
  // The site historically rendered at 133% via a non-standard `zoom` hack.
  // Scaling the root font-size instead scales every rem-based size (text,
  // spacing, panels) together without breaking Plotly's pointer hit-testing.
  // 125% on top of the 15px type-scale base matches the old effective sizes.
  useEffect(() => {
    if (!isElectron) {
      document.documentElement.style.fontSize = '125%';
    }
  }, [isElectron]);

  // ── Theme State ────────────────────────────────────────────────────────────
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    return safeGetItem('nash_sim_theme') === 'dark';
  });

  useEffect(() => {
    // RED-APP-8/004: this effect fires unconditionally on first mount, so an
    // unguarded setItem throwing here (a real QuotaExceededError, e.g. old
    // Safari private mode) used to blank the ENTIRE app with no error
    // boundary to catch it. The in-memory darkMode state and the classList
    // toggle below still do the visible work; persistence is best-effort.
    if (darkMode) {
      document.documentElement.classList.add('dark');
      safeSetItem('nash_sim_theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      safeSetItem('nash_sim_theme', 'light');
    }
    // Desktop app: keep the NATIVE window background in step with the theme.
    // It is what shows through when a drag-resize outpaces the repaint, so a
    // stale value flashes a white strip in dark mode. Colors mirror the page
    // root (bg-slate-50 / dark:bg-slate-950). No-op in the browser.
    (window as { nashDesktop?: { setBackgroundColor: (c: string) => void } })
      .nashDesktop?.setBackgroundColor(darkMode ? '#020617' : '#f8fafc');
  }, [darkMode]);

  // ── Authentication & Saved Games States ────────────────────────────────────
  const [dbMode, setDbMode] = useState<'local' | 'cloud'>(() => {
    return (safeGetItem('nash_sim_db_mode') as 'local' | 'cloud') || 'local';
  });
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(() => {
    const cached = safeGetItem('nash_sim_api_base');
    if (cached && (cached.includes('ais-pre-') || cached.includes('243079162760') || cached.includes('988056159702') || cached.includes('194708291738'))) {
      safeSetItem('nash_sim_api_base', 'https://nash-equilibrium-simulator.com');
      return 'https://nash-equilibrium-simulator.com';
    }
    return cached || 'https://nash-equilibrium-simulator.com';
  });

  const getApiUrl = (path: string) => {
    if (isElectron && dbMode === 'cloud') {
      const base = apiBaseUrl.trim().replace(/\/$/, '');
      return `${base || 'https://nash-equilibrium-simulator.com'}${path}`;
    }
    return path;
  };

  const [authToken, setAuthToken] = useState<string | null>(() => {
    const key = (safeGetItem('nash_sim_db_mode') || 'local') === 'cloud' ? 'nash_sim_token_cloud' : 'nash_sim_token_local';
    return safeGetItem(key) || safeGetItem('nash_sim_token');
  });

  // RED-DESKTOP-10/001: the desktop app's LOCAL database has a server-side
  // owner (`ensureLocalOwner`, IS_ELECTRON) — no account, no token. Every gate
  // below that used to ask "is there a token?" asks "is there an owner?"; the
  // Authorization header is sent only when a token exists. 70b140f shipped the
  // server half and the Save button's visibility; the submit/list/edit/delete
  // paths still demanded a token, so every desktop save failed with a sign-in
  // message and saved games never listed.
  const localOwnerMode = isElectron && dbMode === 'local' && !authToken;
  const canOwnGames = !!authToken || localOwnerMode;
  const gamesFetchSeqRef = useRef(0);
  // CodeRabbit on #163 (src/App.tsx:466): readable from inside an async
  // fetch continuation, same pattern as `payoffsRef` below — a response for
  // a request sent under an OLD token must not clear whatever CURRENT token
  // is now committed (e.g. the user re-authenticated while that request was
  // still in flight). Kept in sync wherever `authToken` commits, regardless
  // of which of the two setters (`updateAuthToken`, `handleSwitchDbMode`)
  // changed it.
  const authTokenRef = useRef(authToken);
  useLayoutEffect(() => { authTokenRef.current = authToken; });
  // RED-DESKTOP-18/001 (+ CodeRabbit CLI on its fix): the request CONTEXT a
  // games-route response must still match before a handler acts on it. The
  // token alone cannot tell contexts apart — both database modes can be
  // signed out (token null in each), yet the mode decides which server
  // (`getApiUrl`) and which library the response belongs to. Bumped whenever
  // identity, mode or API base commits; a handler captures the value before
  // its fetch and discards any response whose generation has moved on
  // (identity changes are covered: `authToken` is a dependency).
  const gamesContextGenRef = useRef(0);
  useLayoutEffect(() => { gamesContextGenRef.current += 1; }, [authToken, apiBaseUrl, dbMode]);

  const updateAuthToken = (token: string | null) => {
    setAuthToken(token);
    const key = dbMode === 'cloud' ? 'nash_sim_token_cloud' : 'nash_sim_token_local';
    if (token) {
      safeSetItem(key, token);
    } else {
      safeRemoveItem(key);
      safeRemoveItem('nash_sim_token'); // clear legacy as well
    }
  };

  /**
   * WHERE THE DEAD-SESSION RULE LIVES NOW (STRUCT-DESKTOP-19).
   *
   * It used to be this component's `handleDeadSessionResponse(res,
   * requestToken)`, which each account-scoped call site had to remember to
   * call — and every round found the site that had not:
   * RED-DESKTOP-16/001 (GET had no check at all), CodeRabbit on #163 (a 401
   * for an OLD token cleared the CURRENT one), RED-DESKTOP-18/001 (DELETE
   * acted on a previous context's response), RED-DESKTOP-19/001 (adopt-local
   * never called it), STRUCT-DESKTOP-19/001 (`/api/auth/me` treated EVERY
   * failure as a dead session and DELETED the stored token), and
   * STRUCT-DESKTOP-19/002 (a second, weaker copy in the menu drawer).
   *
   * A rule a caller can forget is not a rule. It now lives in
   * `src/utils/apiClient.ts`, which owns the URL, the credential, the
   * deadline, the body read and the verdict, and hands each call site a
   * result it did not compute: `stale`, `sessionDied`, `sessionCleared`.
   * `src/apiclient.contract.test.ts` fails the build if a request outside
   * that module attaches a credential.
   *
   * Stable for the life of the component: every moving part is read through a
   * ref at request time, so `api` can sit in a `useCallback` dependency list
   * without re-creating the callback on every render (which would re-fire the
   * effects that depend on it).
   */
  const getApiUrlRef = useRef(getApiUrl);
  useLayoutEffect(() => { getApiUrlRef.current = getApiUrl; });
  const updateAuthTokenRef = useRef(updateAuthToken);
  useLayoutEffect(() => { updateAuthTokenRef.current = updateAuthToken; });
  const api = useMemo(() => createAccountApi({
    getApiUrl: (p) => getApiUrlRef.current(p),
    currentToken: () => authTokenRef.current,
    currentGen: () => gamesContextGenRef.current,
    clearSession: () => updateAuthTokenRef.current(null),
    fetchWithTimeout,
  }), []);

  const handleSwitchDbMode = (mode: 'local' | 'cloud') => {
    setDbMode(mode);
    safeSetItem('nash_sim_db_mode', mode);
    const key = mode === 'cloud' ? 'nash_sim_token_cloud' : 'nash_sim_token_local';
    const savedToken = safeGetItem(key);
    setAuthToken(savedToken);

    // Reset basic session users or load correct data
    if (!savedToken) {
      setUser(null);
      setUserCustomGames([]);
    }
  };

  const [user, setUser] = useState<{ id: string; username: string; email: string } | null>(null);
  const [userCustomGames, setUserCustomGames] = useState<any[]>([]);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isDownloadModalOpen, setIsDownloadModalOpen] = useState(false);
  const [isAdminOpen, setIsAdminOpen] = useState(false);

  // Auth Modal States
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>('login');
  /**
   * A dialog session ends when the Account surface closes, reopens, or moves
   * to another auth flow. A request key also ends the previous continuation
   * when a new submit starts. Both are refs so the predicate passed to the
   * account client observes the latest session even after an await.
   */
  const authDialogSessionRef = useRef(0);
  const authRequestKeyRef = useRef(0);
  // Games saved on this device without an account, offered to the user who
  // just signed in (RED-DESKTOP-11/001: the server used to move them into
  // whichever account logged in next, unasked). null = nothing to offer.
  const [localGamesOffer, setLocalGamesOffer] = useState<{ count: number; token: string } | null>(null);
  const [localGamesBusy, setLocalGamesBusy] = useState(false);
  const [localGamesError, setLocalGamesError] = useState('');

  // Save Game Modal States
  const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);
  /**
   * STRUCT-REGEN-19/001: the save form is ONE value with ONE reconcile rule
   * (src/utils/saveFormModel.ts). Name, description, the four option labels and
   * the user's colour chips always describe one story written for one board, so
   * a writer cannot replace four fifths of it and leave the rest — which is how
   * an abandoned draft's chips ended up saved under a brand-new AI story. The
   * reads below are derived; every write is an action.
   */
  const [saveForm, dispatchSaveForm] = useReducer(saveFormReducer, EMPTY_SAVE_FORM);
  const saveName = saveForm.name;
  const saveDesc = saveForm.desc;
  const saveLabels = saveForm.labels;
  const saveTerms = saveForm.terms;
  const setSaveName = (v: string) => dispatchSaveForm({ type: 'typed', field: 'name', value: v });
  const setSaveDesc = (v: string) => dispatchSaveForm({ type: 'typed', field: 'desc', value: v });
  const setSaveLabel = (field: LabelKey, v: string) => dispatchSaveForm({ type: 'typedLabel', field, value: v });
  const setSaveTerms = (t: { a: string[]; b: string[] }) => dispatchSaveForm({ type: 'typedTerms', a: t.a, b: t.b });
  // "Generate a game for me" inside the save modal: which equilibrium
  // structure to roll, whether a roll+AI-description round trip is in flight,
  // and the outcome line shown under the controls.
  const [generateKind, setGenerateKind] = useState<'pure' | 'mixed'>('pure');
  const [generateLoading, setGenerateLoading] = useState(false);
  const [generateNote, setGenerateNote] = useState('');
  // State disables the rendered controls; the ref closes the same-tick gap
  // before React can render that state. The generation id also makes an old
  // report response inert after the Save dialog is explicitly cancelled.
  const generateGameInFlightRef = useRef(false);
  const generateGameGenerationRef = useRef(0);
  // CodeRabbit (H3 exact diff): cancellation must abort the Generate fetch
  // itself, not only invalidate its response — a stalled request otherwise
  // stays pending (and keeps server work alive to its deadline) across
  // Cancel / auth-dismiss cycles. Same pattern as regenControllerRef.
  const generateControllerRef = useRef<AbortController | null>(null);

  // Edit dialog for an already-saved game. Separate state from the save dialog
  // rather than shared: the two are open in different situations and reusing
  // one set of fields would let a half-typed new game leak into an edit.
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editGameId, setEditGameId] = useState<string | null>(null);
  /**
   * STRUCT-REGEN-19/004: the Edit dialog's form is the SAME five pieces as the
   * Save dialog's — name, description, four option labels, the user's colour
   * chips — describing ONE story, so it is the SAME reducer
   * (src/utils/saveFormModel.ts). Its `boardKey` is the saved game's id: the
   * thing the story is written for.
   *
   * It used to be four independent useStates plus a name-baseline ref, and it
   * broke exactly the way the Save form did: "Save this scenario with the game"
   * on an ALREADY-SAVED game replaced the description and all four option names
   * with a brand-new AI story and left the game's own colour chips in place —
   * chips that described the text just replaced. `handleEditGameSubmit` then
   * diffed those chips against `editOriginalRef` (the same values), so the PATCH
   * omitted them, the server kept them, and the stored record named highlight
   * phrases absent from its own description. One story, one action, and that
   * cannot be written.
   */
  const [editForm, dispatchEditForm] = useReducer(saveFormReducer, EMPTY_SAVE_FORM);
  const editName = editForm.name;
  const editDesc = editForm.desc;
  const editLabels = editForm.labels;
  const editTerms = editForm.terms;
  const setEditName = (v: string) => dispatchEditForm({ type: 'typed', field: 'name', value: v });
  const setEditDesc = (v: string) => dispatchEditForm({ type: 'typed', field: 'desc', value: v });
  const setEditLabel = (field: LabelKey, v: string) => dispatchEditForm({ type: 'typedLabel', field, value: v });
  const setEditTerms = (t: { a: string[]; b: string[] }) => dispatchEditForm({ type: 'typedTerms', a: t.a, b: t.b });
  /**
   * Mirror for the 409 recovery's continuation (CodeRabbit on #142): the dialog
   * can close, or open another game, while the refetch is in flight. It mirrors
   * the WHOLE form, not just the terms (STRUCT-REGEN-19/010 needs the live
   * description too), and uses `useLayoutEffect` for the same reason
   * `saveFormRef` does — see its comment: a passive effect leaves a window after
   * the commit in which the ref is stale, and an async response can land in it.
   */
  const editFormRef = useRef(editForm);
  useLayoutEffect(() => { editFormRef.current = editForm; }, [editForm]);
  // A monotonically increasing token: every open, close or switch of game
  // starts a new edit session (CodeRabbit on #142 — comparing the game id alone
  // let a continuation from a CLOSED-then-REOPENED session of the same game
  // through).
  const editSessionRef = useRef(0);
  // CodeRabbit on #158 (director-verified regression on f3ca711): a
  // submit's `finally` now SKIPS `setEditLoading(false)` once its session is
  // stale (the whole point of the guard) — but nothing else ever cleared it,
  // so a request left in flight when the dialog closed left `editLoading`
  // stuck true forever, disabling the NEXT session's Save Changes button.
  // A session's loading flag belongs to the session: reset it here, at the
  // ONE place every open/close/game-switch already passes through, rather
  // than at each of the several `setIsEditModalOpen(true)` call sites.
  useEffect(() => { editSessionRef.current += 1; setEditLoading(false); }, [isEditModalOpen, editGameId]);
  const [editError, setEditError] = useState('');
  // RED-DESKTOP-15/001: whether `editError` is actually the "sign in" case —
  // set ONLY where the failure is known to be auth-shaped (the pre-flight
  // `!canOwnGames` check, or a response's `res.status === 401`), never
  // derived from `!authToken` at render time. A local owner's `authToken` is
  // always null, so that predicate mislabeled every non-auth failure
  // (network drop, validation, 404, 409) as "please sign in".
  //
  // OPUS-REVIEW-DESKTOP N6: this flag is NEVER reset by the many places that
  // clear `editError`/`saveError` back to '' (dialog open/close/retry) — only
  // the MESSAGE is cleared there. That is safe ONLY because of an invariant
  // every call site must keep: the flag is read ONLY behind a non-empty
  // message (`{editError && (editErrorNeedsAuth ? … )}` / the `saveError`
  // equivalent), and every site that sets a non-empty message sets this flag
  // in the SAME statement (src/localowner.test.ts asserts both, and mutation-
  // tests the pairing). A future edit that renders on the flag ALONE, or
  // that adds a new non-empty setter without its paired flag call, would
  // silently reintroduce a stale `true` from a previous, unrelated failure.
  const [editErrorNeedsAuth, setEditErrorNeedsAuth] = useState(false);
  const [editLoading, setEditLoading] = useState(false);
  // Synchronous owner for an Edit PATCH. The loading state disables visible
  // controls; this ref also closes the same-tick submit/cancel boundary.
  const editInFlightRef = useRef(false);
  const [saveError, setSaveError] = useState('');
  // Same invariant as `editErrorNeedsAuth` above (never reset alone; always
  // set alongside a non-empty `saveError`; read only behind one).
  const [saveErrorNeedsAuth, setSaveErrorNeedsAuth] = useState(false);
  const [saveLoading, setSaveLoading] = useState(false);
  // Synchronous owner for a Save POST. Unlike state, this closes the gap in
  // which another control can run before React paints saveLoading=true.
  const saveInFlightRef = useRef(false);
  /**
   * OPUS-REVIEW-DESKTOP17 F1: "this dialog session already tried as the
   * account holder and was refused" as its OWN state, independent of
   * `saveError`/`editError` and their `NeedsAuth` flags — those are reset by
   * every validation/network/409 branch (by design, for THEIR job: keeping a
   * stale message off an unrelated new error), which used to also silently
   * un-gate a still-dead session the moment ANY of those fired (clearing the
   * name and clicking "Save on this device instead" was one path in; a
   * failed local save was another). Set ONLY on a genuine 401 for that
   * dialog; cleared ONLY by that dialog's own successful submit (signed in
   * for real, or the explicit device choice) or by a successful sign-in
   * resuming it — never by a validation message. Gate, button label and the
   * banner's own persistence (N1: survives a dialog close+reopen) all read
   * THIS, not the resettable pair.
   */
  const [deadSession, setDeadSession] = useState<'save' | 'edit' | null>(null);
  /**
   * Set when the visitor jumps from the save modal to sign in. The save modal
   * has to CLOSE for that jump (both modals sit at the same z-index, z-[65],
   * so the later-rendered save dialog would paint over the auth dialog), and
   * this is what brings it back — fields intact — the moment a token lands.
   * Cleared whenever the auth modal is dismissed without signing in.
   */
  const resumeSaveAfterAuthRef = useRef(false);
  /**
   * RED-APP-7/001: the Edit dialog's own analogue of `resumeSaveAfterAuthRef`
   * — set when a mid-session token expiry (or any other 401) sends the user
   * from the Edit dialog to Sign In. Same reason for existing: the Edit and
   * Auth dialogs sit at the same z-index (z-[65]), so Edit has to CLOSE for
   * the jump, and this is what reopens it — editName/editDesc/editLabels/
   * editTerms are untouched by the close (they live in their own state, not
   * reset on close), so the user's typed text is exactly as they left it.
   * Cleared whenever the auth modal is dismissed without signing in.
   */
  const resumeEditAfterAuthRef = useRef(false);
  /**
   * RED-DESKTOP-17/002: the ONE place a dialog is sent to Sign In because
   * ITS OWN attempt was refused for authentication. Consulted by BOTH
   * submit handlers (before their fetch — a needs-auth session must not
   * silently resubmit as someone else, e.g. the local owner) and by both
   * banners' own "Sign In / Sign Up" buttons, so the two paths can never
   * diverge on what "sign in now" means for this dialog.
   */
  const beginNeedsAuthSignIn = (kind: 'save' | 'edit') => {
    if (kind === 'save') { resumeSaveAfterAuthRef.current = true; setIsSaveModalOpen(false); }
    else { resumeEditAfterAuthRef.current = true; setIsEditModalOpen(false); }
    openAuthModal('login');
  };
  // A board/game key alone is not a dialog session: reopening Save for the same
  // payoffs, or reopening Edit for the same id, must never inherit an old
  // report-refresh authorization. Auth resume deliberately keeps this nonce;
  // every fresh open and every user cancellation gets another one (or clears
  // it) synchronously.
  const explanationDialogSessionSeqRef = useRef(0);
  const saveDialogSessionRef = useRef<number | null>(null);
  const editDialogSessionRef = useRef<number | null>(null);
  const regenExplanationAfterSaveRef = useRef<ExplanationSessionKey | null>(null);
  const nextExplanationDialogSession = () => {
    explanationDialogSessionSeqRef.current += 1;
    return explanationDialogSessionSeqRef.current;
  };
  const beginSaveDialogSession = () => {
    // A POST cannot be recalled once submitted. Keep its dialog, request id,
    // and form ownership until the response is reconciled; otherwise a hidden
    // server commit followed by a fresh idempotency key can create a duplicate.
    if (saveInFlightRef.current) {
      return saveDialogSessionRef.current ?? explanationDialogSessionSeqRef.current;
    }
    const id = nextExplanationDialogSession();
    // A new Save story is not a retry of an older POST. Clearing the request
    // id makes that response stale in both the client callback and catch path;
    // clearing loading releases the new session's controls while the stale
    // request's finally is deliberately forbidden from touching them.
    saveRequestIdRef.current = null;
    saveInFlightRef.current = false;
    setSaveLoading(false);
    saveDialogSessionRef.current = id;
    editDialogSessionRef.current = null;
    regenExplanationAfterSaveRef.current = null;
    return id;
  };
  const beginEditDialogSession = () => {
    if (editInFlightRef.current) {
      return editDialogSessionRef.current ?? explanationDialogSessionSeqRef.current;
    }
    const id = nextExplanationDialogSession();
    editDialogSessionRef.current = id;
    saveDialogSessionRef.current = null;
    regenExplanationAfterSaveRef.current = null;
    return id;
  };
  const abandonExplanationDialogSession = () => {
    regenExplanationAfterSaveRef.current = null;
    saveDialogSessionRef.current = null;
    editDialogSessionRef.current = null;
  };
  const cancelSaveDialog = () => {
    // A submitted POST may already be committed server-side and cannot be
    // cancelled safely. Keep the dialog and idempotency key until its result is
    // reconciled; only pre-submit/generation work is truly cancellable.
    if (saveInFlightRef.current) return;
    saveRequestIdRef.current = null;
    saveInFlightRef.current = false;
    setSaveLoading(false);
    generateGameGenerationRef.current += 1;
    generateGameInFlightRef.current = false;
    generateControllerRef.current?.abort();
    generateControllerRef.current = null;
    setGenerateLoading(false);
    abandonExplanationDialogSession();
    setIsSaveModalOpen(false);
    setSaveError('');
  };
  const cancelEditDialog = () => {
    // Like Save, a PATCH may already have committed. Do not hide a write whose
    // result still needs to be reflected in the list and success/error state.
    if (editInFlightRef.current) return;
    editSessionRef.current += 1;
    setEditLoading(false);
    abandonExplanationDialogSession();
    setIsEditModalOpen(false);
    setEditError('');
  };
  /**
   * OPUS-REVIEW-DESKTOP17 N3: dismissing the Account dialog WITHOUT signing
   * in used to just clear both resume refs, stranding an Edit in progress —
   * its own banner promises "Your changes will stay right here", but
   * `openEditGame`'s re-prefill (the only way the normal "Edit" button
   * reopens it) overwrites whatever the user had typed with the stored
   * game's saved values the next time they click Edit. `editName`/`editDesc`/
   * `editLabels`/`editTerms` are untouched by the dialog closing (their own
   * state, not reset here), so reopening it directly — bypassing
   * `openEditGame` — restores exactly what the user left it with. Save has
   * no equivalent restore: its own dialog is not reopened here, matching
   * the reviewed scope (N3 is Edit-only).
   */
  const dismissAuthModal = () => {
    invalidateAuthDialogSession();
    setIsAuthModalOpen(false);
    setAuthError('');
    setAuthSuccess('');
    const abandoningSave = resumeSaveAfterAuthRef.current;
    resumeSaveAfterAuthRef.current = false;
    if (abandoningSave) {
      generateGameGenerationRef.current += 1;
      generateGameInFlightRef.current = false;
      generateControllerRef.current?.abort();
      generateControllerRef.current = null;
      setGenerateLoading(false);
    }
    // Auth dismissal is an explicit abandonment. In particular, a later
    // ordinary Save/Edit on the same board must not spend this authorization.
    abandonExplanationDialogSession();
    if (resumeEditAfterAuthRef.current) {
      resumeEditAfterAuthRef.current = false;
      // N3 reopens Edit with the user's typed fields, but it is a NEW dialog
      // session now; no report refresh may ride through the dismissal.
      beginEditDialogSession();
      setIsEditModalOpen(true);
    }
  };
  // The prefilled scenario only earns a refreshed explanation if THIS dialog's
  // save succeeds. Both the board key and the dialog nonce must match, and the
  // one-shot authorization is consumed before the caller starts the refresh.
  const consumeRegenExplanationAfterSave = (
    submittedKey: RegenKey,
    submittedSessionId: number | null,
  ): boolean => {
    const pendingKey = regenExplanationAfterSaveRef.current;
    regenExplanationAfterSaveRef.current = null;
    return !!pendingKey
      && submittedSessionId !== null
      && pendingKey.dialogSessionId === submittedSessionId
      && regenKeyEquals(pendingKey.regenKey, submittedKey);
  };
  /**
   * RED-APP-9/002: one id per Save-dialog SUBMISSION ATTEMPT (not per
   * keystroke, not per dialog open) — minted lazily on the first submit
   * inside `handleSaveGameSubmit`, then reused unchanged on every retry
   * (including the resume-after-re-auth path at the effect just below,
   * which reopens the SAME in-progress save rather than starting a new
   * one) so a dropped response followed by a retry sends the server the
   * same idempotency key both times. Reset to null wherever a dialog open
   * means "start saving something new" (a fresh "Save Preset" click, or
   * "Save this scenario with the game") so that case mints its own id
   * rather than colliding with a previous, unrelated save.
   */
  const saveRequestIdRef = useRef<string | null>(null);
  useEffect(() => {
    // Watching the token rather than any one success handler means the save
    // modal comes back regardless of which path produced the sign-in (login,
    // or register + verification).
    //
    // cr review (CLI): a fresh, valid token means the user is signed in for
    // real, REGARDLESS of which path produced it — clearing `deadSession`
    // only inside the two resume branches missed every OTHER way to sign in
    // (the header's own "Sign In / Sign Up" button, e.g., after Cancelling a
    // gated dialog instead of using its banner). Left uncleared, a stale
    // `deadSession` would keep routing an already-signed-in user's NEXT
    // Save/Edit attempt straight back to the Account dialog, forever.
    if (authToken) setDeadSession(null);
    if (authToken && resumeSaveAfterAuthRef.current) {
      resumeSaveAfterAuthRef.current = false;
      setSaveError('');
      // RED-REGEN-13/001: the board may have changed while the sign-in was
      // up (Cancel, edit, sign in from the header) — same reconciliation as
      // a fresh open, because it IS the same one.
      openSaveFormForBoard();
      setIsSaveModalOpen(true);
    }
    if (authToken && resumeEditAfterAuthRef.current) {
      resumeEditAfterAuthRef.current = false;
      setEditError('');
      setIsEditModalOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authToken]);

  /**
   * The save form's CURRENT name/description/labels, readable from async code.
   *
   * `handleGenerateGame` awaits a report call (2-6s against the live model)
   * before deciding whether to prefill these fields. Reading `saveName` /
   * `saveDesc` / `saveLabels` through the function's own closure would see
   * them as of the CLICK, not as of whenever the await resolves — so text the
   * user types DURING the wait would not be seen as "already there" and could
   * still be silently overwritten. Kept in sync on every render instead.
   *
   * `useLayoutEffect`, NOT `useEffect` (CodeRabbit finding, PR #87 re-review
   * — same shape as `payoffsRef` above). A PASSIVE effect runs asynchronously
   * after paint, so there is a real window — between React committing a
   * keystroke's state update and that effect actually running — during which
   * `saveFormRef.current` is STALE. If `handleGenerateGame`'s report
   * response happens to resolve inside that window, it reads the OLD field
   * values and can approve overwriting text the user just typed, which is
   * exactly the class of bug this ref exists to close. `useLayoutEffect`
   * fires synchronously right after the commit, before the browser paints and
   * long before any network response can possibly resolve, so there is no
   * window left for an async callback to land in.
   */
  const saveFormRef = useRef(saveForm);
  useLayoutEffect(() => {
    saveFormRef.current = saveForm;
  }, [saveForm]);
  /**
   * The option names the dialog itself prefilled FROM THE BOARD, or null once any
   * of them is the user's own (STRUCT-REGEN-19/005). `generatedFillIsSafe` needs
   * this because the app writes into the save form from TWO places, not one: a
   * Generate fill, and the prefill `openSaveFormForBoard` does on every open.
   * Knowing only the first was a shipped defect — every preset carries option
   * names, so the very first Generate click read them as the user's own typing,
   * refused to fill, and told the user it had "kept the name/description/option
   * names you'd already typed" (verified against origin/main 0.0.197). The
   * reducer is the one thing that knows which they are: `provenance.labels` is
   * 'from-board' until the first keystroke flips it to 'typed'. So this reads
   * that, rather than re-deriving "did the user type this" from the strings.
   */
  const boardLabelsIfAppsOwn = (f: SaveFormState) => (f.provenance.labels === 'from-board' ? f.labels : null);
  /**
   * What the LAST successful Generate call itself wrote into the save form —
   * `null` until the first fill. Lets a re-roll ("Generate" clicked again,
   * fields still holding the PREVIOUS AI story untouched) recognise its own
   * prior output as safe to replace, while text the user typed by hand is not.
   */
  const lastGeneratedFillRef = useRef<GeneratedFill | null>(null);

  /**
   * "Regenerate scenario" (FEATURE-REGEN, flag `NASH_SCENARIO_REGEN`): ask the
   * model for a NEW description + option labels + colour labelling for the
   * SAME payoff matrix, preview it in the dialog it was asked from, Keep or
   * Discard. Payoffs are never touched by this feature — see
   * `src/utils/scenarioRegen.ts` for the pure predicates this state machine
   * is built from.
   *
   * `capabilities.scenarioRegen` gates VISIBILITY only (the server 404s the
   * route independently when the flag is off) — probed once per API base so
   * a desktop app pointed at a different server (dbMode/apiBaseUrl) re-checks.
   */
  const [capabilities, setCapabilities] = useState<{ scenarioRegen: boolean }>({ scenarioRegen: false });
  useEffect(() => {
    let cancelled = false;
    fetch(getApiUrl('/api/health'))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!cancelled) setCapabilities(j?.capabilities ?? { scenarioRegen: false }); })
      .catch(() => { if (!cancelled) setCapabilities({ scenarioRegen: false }); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dbMode, apiBaseUrl]);

  const [regen, setRegen] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    preview: RegenPreview | null;
    error: RegenErrorKind | null;
    note: string;
    /** STRUCT-REGEN-19/003c: the dialog session this outcome was drawn FOR. A
     *  preview is shown, and Keepable, only while that session is the one on
     *  screen (`regenView`), so an outcome stranded by a session that ended some
     *  other way — a needs-auth jump the user then cancelled leaves the reset
     *  effect below unable to fire — can never be offered against another board. */
    key: RegenKey | null;
  }>({ status: 'idle', preview: null, error: null, note: '', key: null });
  // SEPARATE from requestGenerationRef (see the doc comment on that ref
  // above): bumping the shared counter from a dialog would leave an
  // in-flight "Explain this game" spinner permanently stuck, because its own
  // `finally` only clears loading when its generation is still current.
  const regenGenerationRef = useRef(0);
  // Same-tick double-click / Enter-repeat idempotence — a ref because it must
  // be readable synchronously inside the handler's own first line, before any
  // state update has committed.
  const regenInFlightRef = useRef(false);
  const regenControllerRef = useRef<AbortController | null>(null);
  // Focus restore target after Keep/Discard unmounts the preview card. Only
  // one dialog is ever open at a time, so one ref suffices.
  const regenButtonRef = useRef<HTMLButtonElement>(null);
  /**
   * The game the dialog CURRENTLY showing is for, mirrored every render (same
   * `useLayoutEffect`-before-paint trick as `payoffsRef`) so an async regen
   * response can tell — synchronously, with no stale closure — whether it
   * still describes what's on screen. `null` when neither dialog is open.
   */
  const regenCurrentKeyRef = useRef<RegenKey | null>(null);
  // `currentDialogKey` (the ONE definition of "which dialog session is on
  // screen") is declared right after `payoffs`, which it reads; this ref is
  // filled from it before paint, and `regenView` gates on the same value.
  useLayoutEffect(() => {
    regenCurrentKeyRef.current = currentDialogKey;
  });
  /**
   * DIRECTOR'S DECISION (2026-09-03): Keep replaces the game NAME too, unless
   * the user typed into the name field during this dialog session. "Typed"
   * is decided the same way `generatedFillIsSafe` decides a field is safe to
   * overwrite: each baseline ref below holds the last value that was NOT
   * typed by the user (blank on a fresh dialog, the existing game's name on
   * Edit, or whatever a prefill/Generate/Keep itself just wrote) — every site
   * that programmatically sets a name field updates the matching baseline in
   * the SAME statement, so the two can never drift. If the live field still
   * equals its baseline, the user never touched it and Keep may replace it;
   * the moment it differs, the user's own typing wins and Keep leaves it.
   */
  // (the save form's name baseline lives in `saveForm.nameBaseline` — see
  //  src/utils/saveFormModel.ts; the Edit dialog keeps its own ref below)
  /**
   * RED-REGEN-13/001: the board the Save form's text was written FOR. The
   * dialog's name / description / actor nouns used to survive a close, a
   * payoff change and a reopen unchanged (only the labels were re-prefilled),
   * so a story kept for matrix P1 was saved against matrix P2 — the app's own
   * validateProseDirectionsDetailed flags 4/4 directional claims backwards
   * against the matrix it is persisted with. Every path that opens the Save
   * dialog reconciles the form with the CURRENT board: same board, the draft
   * stays; different board, the text is cleared (labels are re-prefilled by
   * the caller as before). Null after a successful save (the fields are blank).
   */
  const boardKeyOf = (p: GamePayoffs) => JSON.stringify([p.a11, p.a12, p.a21, p.a22, p.b11, p.b12, p.b21, p.b22]);
  /**
   * Every path that OPENS the save dialog goes through here (RED-REGEN-13/001,
   * RED-REGEN-14/001, STRUCT-REGEN-19/001). The decision — keep a draft written
   * for this same board, labels and chips included, or discard it whole and take
   * the board's own option names — is the reducer's `openForBoard`, so it is one
   * rule rather than one per call site.
   */
  const openSaveFormForBoard = () => {
    dispatchSaveForm({
      type: 'openForBoard',
      boardKey: boardKeyOf(payoffs),
      // Read from scenarioForReport, not activeLabels, because the latter
      // substitutes the literal "Row 1" and prefilling that would save a
      // placeholder as if it were a real label.
      presetLabels: {
        row1: scenarioForReport?.row1 ?? '', row2: scenarioForReport?.row2 ?? '',
        col1: scenarioForReport?.col1 ?? '', col2: scenarioForReport?.col2 ?? '',
      },
    });
  };
  // (the Edit form's name baseline lives in `editForm.nameBaseline` — same
  //  field, same rule, as the Save form's; see src/utils/saveFormModel.ts)

  // Feedback Modal States
  const [isFeedbackOpen, setIsFeedbackOpen] = useState(false);
  const [feedbackText, setFeedbackText] = useState('');
  const [feedbackEmail, setFeedbackEmail] = useState('');
  const [feedbackRating, setFeedbackRating] = useState(0);
  const [feedbackHoverRating, setFeedbackHoverRating] = useState(0);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [feedbackError, setFeedbackError] = useState('');
  const [feedbackSuccess, setFeedbackSuccess] = useState('');
  const feedbackSubmittedRef = useRef(false);
  const feedbackLastClosedRef = useRef(0);

  // Auth Inputs
  const [authUsername, setAuthUsername] = useState('');
  // The name typed on the register path, sent with the code (the code holder
  // names the account); '' when verify was reached from login's 403.
  const verifyNameRef = useRef('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authConfirmPassword, setAuthConfirmPassword] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [authError, setAuthError] = useState('');
  const [authSuccess, setAuthSuccess] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  const invalidateAuthDialogSession = () => {
    authDialogSessionRef.current += 1;
    authRequestKeyRef.current += 1;
    // Closing or changing flow must release this session's disabled submit
    // button immediately. An old request's finally is keyed below and cannot
    // release a newer session after this point.
    setAuthLoading(false);
  };

  const changeAuthMode = (mode: AuthMode, options: { clearCode?: boolean; clearPasswords?: boolean } = {}) => {
    invalidateAuthDialogSession();
    setAuthError('');
    setAuthSuccess('');
    if (options.clearCode) setAuthCode('');
    if (options.clearPasswords) {
      setAuthPassword('');
      setAuthConfirmPassword('');
    }
    setAuthMode(mode);
  };

  const openAuthModal = (mode: AuthMode = 'login') => {
    changeAuthMode(mode);
    setIsAuthModalOpen(true);
  };

  const closeAuthModalAfterSuccess = () => {
    // Keep the Save/Edit resume refs intact; the auth request itself is still
    // invalidated so a late continuation cannot act after this close.
    invalidateAuthDialogSession();
    setIsAuthModalOpen(false);
  };

  const beginAuthRequest = () => {
    const session = authDialogSessionRef.current;
    const requestKey = ++authRequestKeyRef.current;
    const isCurrent = () => authDialogSessionRef.current === session && authRequestKeyRef.current === requestKey;
    return {
      isStale: () => !isCurrent(),
      finish: () => { if (isCurrent()) setAuthLoading(false); },
    };
  };

  // Fetch Session User and Games
  useEffect(() => {
    if (!authToken) { setUser(null); return; }
    let cancelled = false;
    void (async () => {
      const res = await api.request('/api/auth/me');
      if (cancelled || res.stale) return;
      // `dataParsed` matters as much as `ok`: a 200 whose body did not parse
      // (a captive portal's HTML, a truncated response) would commit `{}` as
      // the signed-in identity and render a user with no name. Save and Edit
      // have always required both; so does this (CodeRabbit CLI on this branch).
      if (res.ok && res.dataParsed) { setUser(res.data); return; }
      // Either way the identity is unconfirmed, so nothing may keep claiming
      // one: a database-mode switch re-runs this probe with a DIFFERENT stored
      // token, and leaving `user` set would show the previous account's name in
      // the header under the new session's credential.
      setUser(null);
      if (res.sessionDied) return;
      /**
       * STRUCT-DESKTOP-19/001: everything that is NOT a 401 lands here, and
       * before this fix it ran `updateAuthToken(null)` — which does not merely
       * forget the token, it DELETES it from localStorage. So a transient 503
       * while the backend redeployed, or one launch of the desktop app in
       * cloud mode with no network (the shell is served by the app's own local
       * server, so it loads fine while `/api/auth/me` cannot be reached),
       * signed the user out permanently: the credential was gone when
       * connectivity came back. The sibling route has said the right thing
       * since #142 — "a failed request is not an empty library" — and the same
       * holds of the credential itself. An unverifiable session is kept, not
       * destroyed; `user` stays unset until a launch that can actually reach
       * the server, so nothing downstream claims an identity we did not
       * confirm. Harness: `_gen/d19a2-cloudmode-offline-session-loss.mjs`.
       */
    })();
    return () => { cancelled = true; };
  }, [authToken, dbMode, apiBaseUrl, api]);

  /**
   * RED-APP-9/001: a 404 from PATCH/DELETE /api/games/:id (another tab,
   * profile, or device already deleted the row) is the server telling this
   * client, authoritatively, that its local list is stale — before this fix
   * neither failure path acted on that, so a deleted game's row stayed a
   * permanent phantom until a full reload. Both 404 handlers below call this
   * SAME re-fetch the initial-mount effect uses, so "the list has been
   * refreshed" is never just a local filter guessing at the truth — it is
   * grounded in a fresh server read every time.
   */
  /** The user chose to move this device's no-account games into their account. */
  const adoptLocalGames = async () => {
    if (!localGamesOffer || localGamesBusy) return;
    setLocalGamesBusy(true);
    setLocalGamesError('');
    const requestToken = localGamesOffer.token;
    try {
      // Bounded like the report request (RED-APP-6/003): a stalled connection
      // must not leave the dialog's buttons disabled forever (CodeRabbit on
      // #132) — the client owns the deadline and the body read. The token
      // travels explicitly: this runs right after sign-in, before the
      // authToken state is guaranteed to have caught up.
      const res = await api.request('/api/games/adopt-local', { method: 'POST', token: requestToken });
      if (res.stale) return;
      // RED-DESKTOP-20/002 family sweep: a 2xx response whose body was not
      // the backend's JSON is not evidence that the device games moved.
      if (res.kind !== 'response' || (res.ok && (!res.dataParsed || res.data?.success !== true))) {
        setLocalGamesError(res.kind === 'timeout'
          ? 'The server did not answer in time. Your games are still on this device.'
          : 'Connection error. Your games are still on this device.');
        return;
      }
      const data = res.data;
      if (!res.ok) {
        // RED-DESKTOP-19/001: this was the one account-scoped route that never
        // told the shared dead-session helper about its 401, so a session the
        // server had already killed kept the header claiming "signed in" while
        // the dialog said "Sign in to move…". The offer's token IS the login
        // token, so the helper clears the same session the other routes do;
        // the offer closes with it (it is re-offered at the next sign-in).
        // CodeRabbit (#176, twice): a 401 for a token that is no longer current
        // (the user signed in again while this request was in flight) is stale —
        // the helper leaves the new session alone, and so must this branch:
        // only the offer that still carries THIS request's token is closed.
        // STRUCT-DESKTOP-19: `sessionCleared` IS "the 401 was for the token
        // that is still committed" — the client decides it before it clears,
        // so this branch no longer has to reason about when `authTokenRef`
        // catches up.
        if (res.sessionDied) {
          if (res.sessionCleared) {
            setLocalGamesOffer(prev => (prev && prev.token === requestToken ? null : prev));
            setLogEntries(prev => [...prev, 'Your session ended before the move. Your games are still on this device; sign in again to move them.']);
          }
          return;
        }
        // Whatever the server said, the user must hear that nothing was lost
        // (RED-DESKTOP-12/001: a generic server message reached the dialog
        // verbatim and the reassurance below was never shown).
        const said = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : `The move failed (status ${res.status}).`;
        setLocalGamesError(/still (saved )?on this device/i.test(said) ? said : `${said} Your games are still on this device.`);
        return;
      }
      const moved = typeof data.adopted === 'number' && Number.isInteger(data.adopted) ? data.adopted : 0;
      setLogEntries(prev => [...prev, `✓ Moved ${moved} saved game${moved === 1 ? '' : 's'} from this device into your account.`]);
      setLocalGamesOffer(null);
      await refetchUserGames();
    } finally {
      setLocalGamesBusy(false);
    }
  };

  const refetchUserGames = useCallback(async (): Promise<any[] | undefined> => {
    if (!canOwnGames) { gamesFetchSeqRef.current += 1; setUserCustomGames([]); return undefined; }
    // Only the NEWEST request may write the list: a database-mode or owner
    // switch re-fetches at once, and the earlier request's late response must
    // not overwrite the current list with the other database's rows
    // (CodeRabbit, RED-DESKTOP-10/001 review).
    const seq = ++gamesFetchSeqRef.current;
    try {
      // STRUCT-DESKTOP-19: the token this request attaches, the dead-session
      // rule and the stale-context rule all live in the client now
      // (src/utils/apiClient.ts) — this site states only what the LIST does.
      const res = await api.request('/api/games');
      if (res.stale) return undefined;
      // OPUS-REVIEW-DESKTOP16 N3: a 401 here means the session died (dead
      // token) — unlike a transient 500 (the #142 guard right below, which
      // must NOT wipe the list), a dead session's list genuinely is not this
      // identity's any more, so it is cleared, not left stale. Guarded by
      // `seq` like the success path, so a stale late 401 can't clobber a
      // newer request's still-in-flight result.
      // `unauthorized`, not `sessionDied`: on the desktop this request often
      // attaches no token at all, and a 401 there still means these rows are
      // not this caller's to show.
      if (res.unauthorized) {
        if (seq === gamesFetchSeqRef.current) setUserCustomGames([]);
        return undefined;
      }
      // A failed request is not an empty library (CodeRabbit on #142): a
      // transient 500 during the 409 recovery must not wipe the saved list.
      // `kind !== 'response'` (offline, timeout) is the same story.
      // Same rule for the library, and one more: `res.data` is `{}` when the
      // body did not parse, and committing that replaces the ARRAY every
      // renderer maps over (CodeRabbit CLI on this branch).
      if (!res.ok || !res.dataParsed || !Array.isArray(res.data)) return undefined;
      const rows = res.data;
      if (seq !== gamesFetchSeqRef.current) return undefined;
      setUserCustomGames(rows);
      // RED-REGEN-8/002: the 409 branch needs the FRESH row right away, not
      // just whenever this state update is next read — returning it lets the
      // caller build the dialog's new baseline from the same response.
      return rows;
    } catch (err) {
      console.error('Error fetching custom games:', err);
      return undefined;
    }
    // dbMode: a desktop database switch can keep the same token and base URL
    // while changing where /api/games resolves (CodeRabbit, #119).
  }, [authToken, apiBaseUrl, dbMode, canOwnGames, api]);

  useEffect(() => {
    if ((authToken && user) || localOwnerMode) {
      void refetchUserGames();
    } else {
      // Clearing the list also retires any request still in flight, or its late
      // response would repopulate the list in the new mode (CodeRabbit, #123).
      gamesFetchSeqRef.current += 1;
      setUserCustomGames([]);
    }
  }, [authToken, user, dbMode, apiBaseUrl, refetchUserGames, localOwnerMode]);

  // ── Preset Selector State ──────────────────────────────────────────────────
  const [activePreset, setActivePreset] = useState<string>('bos');

  // ── Payoff Values State ────────────────────────────────────────────────────
  const [payoffs, setPayoffs] = useState<GamePayoffs>({
    a11: 2, b11: 1, a12: 0, b12: 0,
    a21: 0, b21: 0, a22: 1, b22: 2,
  });

  const currentDialogKey = useMemo<RegenKey | null>(() => (
    isEditModalOpen && editGameId
      ? { kind: 'edit', gameId: editGameId }
      : isSaveModalOpen
      ? { kind: 'save', payoffs }
      : null
  ), [isEditModalOpen, editGameId, isSaveModalOpen, payoffs]);
  // Always the LATEST payoffs, readable from inside an async callback whose
  // own closure captured an OLDER value. RED-APP-3 finding 001:
  // `fetchLlmExplanation`'s closure captures `payoffs` at the moment the
  // button was clicked; by the time a slow `/api/report` response lands, the
  // component may have re-rendered several times with a DIFFERENT game on
  // screen, and that closure has no way to see it. A ref updated on every
  // render is the standard way to give an async callback a window onto
  // "now" instead of "when I started".
  //
  // Written from `useLayoutEffect`, NOT assigned directly in the render
  // body (CodeRabbit finding, this branch): writing to a ref DURING render
  // is a React purity violation — a render that is started but never
  // committed (React can and does throw away speculative renders) would
  // still have mutated `payoffsRef.current`, leaving it holding payoffs
  // that were never actually shown. `useLayoutEffect` fires synchronously
  // right after a render COMMITS, before the browser paints and long before
  // any network response can possibly resolve, so it closes the same gap
  // `fetchLlmExplanation` needs without ever running from a discarded
  // render.
  const payoffsRef = useRef(payoffs);
  useLayoutEffect(() => { payoffsRef.current = payoffs; });

  // CodeRabbit finding on this branch (App.tsx:924): payoff-value equality
  // alone is not a sufficient identity check for a report request. Two
  // saved games can share IDENTICAL payoff numbers while being different
  // games (different labels/description) -- payoffsEqual alone would treat
  // a stale response for game A as still valid once the user switches to a
  // same-matrix game B. And two requests fired for the SAME game (e.g. two
  // quick "Regenerate" clicks) can resolve out of order -- the FIRST
  // request's late response could overwrite the SECOND (more recent, more
  // wanted) one even though both are technically "for this game".
  //
  // A monotonic generation counter closes both: bumped whenever the
  // report's underlying identity changes (the payoffs-change effect below)
  // AND at the start of every individual request (fetchLlmExplanation),
  // so two requests for the SAME unchanged game still get different
  // numbers -- the later one always wins regardless of arrival order, and
  // a stale request compares its captured number against the LATEST one,
  // not just the latest NUMBERS. Kept alongside payoffsEqual, not instead
  // of it -- belt and braces: a bug in the bump logic would leave
  // payoffsEqual as a second, independent line of defense against the
  // cross-game case finding 001 already covers.
  const requestGenerationRef = useRef(0);
  // RED-APP-7/002: fetchFreshScenario used to share requestGenerationRef with
  // fetchLlmExplanation. The two buttons are not disabled by the same
  // condition ("New AI scenario" checks `llmLoading || scenarioLoading`;
  // "Regenerate" checked `llmLoading` only), so a real user could click
  // Regenerate while a scenario invention was in flight -- that click bumped
  // the SHARED counter, and the stale scenario request's own `finally`
  // (`myGeneration === requestGenerationRef.current`) then never matched
  // again, so `scenarioLoading` stuck `true` forever, even after the
  // request it was guarding had long since settled. Same fix shape as
  // `regenGenerationRef` above (a save-triggered regeneration must not
  // permanently stick "Explain this game"'s own spinner): a SEPARATE
  // counter, so bumping one request kind's generation can never defeat the
  // other kind's own `finally`. Both counters are still bumped together by
  // the payoffs-change effect below, so a game switch invalidates BOTH.
  const scenarioGenerationRef = useRef(0);
  // RED-APP-6/003: fetchLlmExplanation/fetchFreshScenario had no
  // AbortController anywhere -- a request that neither resolves nor rejects
  // (a stalled connection, not a closed one -- a captive portal or a hung
  // reverse proxy, as opposed to a killed server, which `fetch` already
  // rejects promptly) left `llmLoading`/`scenarioLoading` stuck `true`
  // forever, with no timer anywhere to force it back. Every in-flight
  // report-family controller is tracked here so the payoffs-change effect
  // below (and unmount) can abort whatever is still outstanding, instead of
  // only relying on the generation check to make a late response inert.
  const inFlightReportControllersRef = useRef<Set<AbortController>>(new Set());

  const [rawPayoffs, setRawPayoffs] = useState<Record<keyof GamePayoffs, string>>({
    a11: '2', b11: '1', a12: '0', b12: '0',
    a21: '0', b21: '0', a22: '1', b22: '2',
  });

  // RED-DESKTOP-9/002: a comma is REJECTED, not reinterpreted or silently
  // truncated to its leading digits (parseNumericInput's containsAmbiguousComma
  // guard) — the cell keeps whatever value the game already holds and this
  // hint tells the user why, instead of the field silently substituting a
  // different, plausible-looking number with no visible sign anything went
  // wrong.
  //
  // CodeRabbit (CLI, this branch): tracks WHICH field raised it, not just a
  // bare message — a hint from cell A must not be cleared by an unrelated
  // valid edit to cell B (the field is still sitting on its rejected comma
  // text either way), and must not survive a whole-matrix replacement
  // (handleLoadPreset / handleGenerateGame both reset it explicitly).
  const [payoffInputHint, setPayoffInputHint] = useState<{ field: keyof GamePayoffs; message: string } | null>(null);
  // Same treatment for the step-size box (director hardening after RED-DESKTOP-9/002:
  // the one other typed decimal field). A comma is rejected with the same hint, and the
  // value in force is put back to what it was when the box was focused — the comma-free
  // prefix ("5" of "5,5") has already committed (clamped to 0.999) before the comma exists.
  const [stepInputHint, setStepInputHint] = useState<string | null>(null);
  /** RED-APP-21/001: same hint contract as the matrix cells, per axis. */
  const [startInputHint, setStartInputHint] = useState<{ axis: 'x' | 'y'; message: string } | null>(null);
  const stepFieldSnapshotRef = useRef<number | null>(null);

  /**
   * RED-DESKTOP-9/002, second half. The comma guard in `updatePayoffField`
   * refuses a string that CONTAINS a comma — but the user types one character
   * at a time, so the comma-free PREFIX of "3,5" (the "3") has already gone
   * through the ordinary branch and committed: payoff changed, preset flipped
   * to "custom", run reset, plot redrawn — all before the comma ever appears.
   * The first version of this fix reverted the DISPLAY to `payoffs[field]` on
   * blur, which by then was that already-committed leading digit; its e2e
   * check passed only because the fixture's cell happened to hold 3 already.
   *
   * So the pre-edit state is captured here, on FOCUS (before any keystroke of
   * this edit session can run), and restored — payoff AND active preset — the
   * moment the field turns ambiguous, then again on blur. What cannot be
   * undone is a run the leading digit already reset; that is the ordinary
   * consequence of typing a digit into the matrix, and it is visible.
   */
  const payoffFieldSnapshotRef = useRef<Partial<Record<keyof GamePayoffs, { value: number; preset: string }>>>({});
  const handlePayoffFocus = (field: keyof GamePayoffs) => {
    payoffFieldSnapshotRef.current[field] = { value: payoffs[field], preset: activePreset };
  };
  /** Put the GAME back to what it held when this cell was focused, if a comma-free prefix moved it. */
  const restorePreEditPayoff = (field: keyof GamePayoffs) => {
    const snap = payoffFieldSnapshotRef.current[field];
    if (!snap || payoffs[field] === snap.value) return;
    const restored: GamePayoffs = { ...payoffs, [field]: snap.value };
    setPayoffs(restored);
    setActivePreset(snap.preset);
    setInitialized(false);
    // Writer contract (src/test.ts, testPayoffsWritersAllInvalidate): every
    // payoff writer resets a live run. The leading digit's own commit already
    // did, so this is a no-op in practice; kept so the invariant holds by
    // construction rather than by argument.
    if (runCtx) handleReset(restored);
    else if (simState.discoveredMixedX !== null) handleReset(restored);   // see updatePayoffField (P5)
  };

  // Timer ref to reset empty/partial inputs to "0" after 2 seconds of inaction
  const inactiveTimersRef = useRef<Record<string, any>>({});

  useEffect(() => {
    return () => {
      if (inactiveTimersRef.current) {
        Object.values(inactiveTimersRef.current).forEach(clearTimeout);
      }
    };
  }, []);

  // ── Simulation Settings State ──────────────────────────────────────────────
  const [firstMover, setFirstMover] = useState<'A' | 'B'>('A');
  /**
   * The parameters the CURRENT simState was produced with.
   *
   * Every panel that narrates a FINISHED run must read these, never live React
   * state. Two defects came from the gap: editing a matrix cell repointed the
   * geometry while the run stayed frozen, and clicking "Player B" under Who
   * moves first rewrote the history of a run A had already completed — the box
   * said "Player B moved first and realised 1.000" over a log that still read
   * "Player A moves first", and the report committed to the opposite corner
   * from the one the box named. Guarding each control that WRITES this state
   * missed the mover toggle; guarding the READ covers every control at once,
   * including ones added later.
   */
  const [runCtx, setRunCtx] = useState<{
    payoffs: GamePayoffs; firstMover: 'A' | 'B'; shrinkStep: number;
    stepMode: 'shrink' | 'regret'; allNE: NashEquilibrium[]; committedNE: NashEquilibrium | null;
  } | null>(null);
  const [trackingMode, setTrackingMode] = useState<'A' | 'B' | 'both'>('A');
  const [shrinkStep, setShrinkStep] = useState<number>(0.1);
  const [shrinkStepRaw, setShrinkStepRaw] = useState<string>('0.100');
  // Convergence method: fixed domain-shrink/bisection vs opponent's-regret stepping
  const [stepMode, setStepMode] = useState<'shrink' | 'regret'>('shrink');
  const [speed, setSpeed] = useState<number>(5);

  // Initial Coordinates States
  const [x0, setX0] = useState<string>('0.217');
  const [y0, setY0] = useState<string>('0.217');

  // Custom stepper for the start-point fields (replaces the native spinners)
  const stepStartPoint = (axis: 'x' | 'y', dir: 1 | -1) => {
    const base = commitStartCoordinate(axis === 'x' ? x0 : y0);
    const next = Math.max(0, Math.min(1, r3(base + dir * 0.01)));
    // not-a-rendering: canonicalising the INPUT FIELD's own text after the
    // stepper already rounded to the 3-dp grid — not a display of a computed
    // probability (which goes through fmtProbFixed).
    (axis === 'x' ? setX0 : setY0)(next.toFixed(3));
    setInitialized(false);
  };

  /**
   * Write the COMMITTED start coordinate back into the field.
   *
   * Patch 1 gave every numeric field one parser, but only three of its four
   * sites also wrote the committed value back. The matrix cells canonicalise on
   * blur, the step-size box canonicalises on blur, and the x0/y0 SPINNER
   * canonicalises (stepStartPoint already rounds and calls setX0) — but typing
   * into x0/y0 did not, so the field kept the raw string forever while every
   * computation used the clamped value. Typing "2" into a box whose own
   * attributes say max="1.0" left it reading 2 while the readout showed 1.000
   * and the log opened "Start (1.000, 0.217)"; clearing it left an invisible
   * 0.217 the user never typed. Three panels, two start points, no correction
   * on screen.
   */
  const commitStartField = (axis: 'x' | 'y') => {
    const raw = axis === 'x' ? x0 : y0;
    const committed = commitStartCoordinate(raw);
    // Rewrite ONLY when the box MISREPRESENTS the value the run will use.
    // Comparing against the formatted string instead rewrote "0.5" to "0.500" —
    // same value, different text — which changes x0, which fires the [x0, y0]
    // re-freeze effect, which resets the run. A blur that changed nothing would
    // then wipe a finished run. That is the same hazard handlePayoffBlur guards
    // with its value inequality; this is its sibling, and it was mine.
    if (parseNumericInput(raw) !== committed) {
      // not-a-rendering: rewriting the INPUT FIELD when it misrepresents the
      // committed value; the readout beside it formats through fmtProbFixed.
      // Off the 3-dp grid the box states the committed 6-dp value itself: "0.123" for
      // "0.12345678" would move the run 4.6e-4 off what was typed (F14).
      (axis === 'x' ? setX0 : setY0)(committed === r3(committed) ? committed.toFixed(3) : String(committed));
    }
    // RED-APP-21/001: blur has made the box agree with what the run will use,
    // so this axis's range hint has nothing left to warn about.
    setStartInputHint((prev) => (prev?.axis === axis ? null : prev));
  };

  /**
   * RED-APP-21/001: what a typed start coordinate means for the SIM.
   * Out of range, the run must not quietly adopt the clamped number while the
   * box shows the typed one (typing "2" moved the markers to 1.000 and opened
   * the log "Start (1.000, …)" beside a box reading 2). The freeze below holds
   * until blur canonicalises the text, and the hint says why.
   */
  const startFieldProblem = (raw: string) =>
    commitNumericField(raw, START_RANGE, { fallback: 0.217 }).problem;

  // Initialize simulation running flag
  const [initialized, setInitialized] = useState<boolean>(false);

  // ── Core Simulator State ───────────────────────────────────────────────────
  const [simState, setSimState] = useState<SimState>({
    cx: 0.217,
    cy: 0.217,
    exactX: 0.217,
    exactY: 0.217,
    calcX: 0.217,
    calcY: 0.217,
    displayX: 0.217,
    displayY: 0.217,
    startX: 0.217,
    startY: 0.217,
    domainLo: 0,
    domainHi: 1,
    domXLo: 0,
    domXHi: 1,
    domYLo: 0,
    domYHi: 1,
    stratX: 0.217,
    stratY: 0.217,
    cycleCount: 0,
    visitedPositions: [],
    ghostVisitedPositions: [],
    discoveredMixedX: null,
    discoveredMixedY: null,
    foundAxis: null,
    running: false,
    converged: false,
    stepCount: 0,
    pathSegmentsA: [{
      xs: [0.217], ys: [0.217], zs: [EA(0.217, 0.217, {
        a11: 2, b11: 1, a12: 0, b12: 0,
        a21: 0, b21: 0, a22: 1, b22: 2,
      })], mover: 'A'
    }],
    pathSegmentsB: [{
      xs: [0.217], ys: [0.217], zs: [EB(0.217, 0.217, {
        a11: 2, b11: 1, a12: 0, b12: 0,
        a21: 0, b21: 0, a22: 1, b22: 2,
      })], mover: 'A'
    }],
    phase1PtsA: null, phase1PtsB: null,
    ghostPathSegmentsA: [],
    ghostPathSegmentsB: [],
    cyclePattern: null, bisecting: false,
    bisectGoodLo: 0, bisectGoodHi: 1, bisectBadLo: 0, bisectBadHi: 1,
    ghostCyclePattern: null, ghostBisecting: false,
    ghostBisectGoodLo: 0, ghostBisectGoodHi: 1, ghostBisectBadLo: 0, ghostBisectBadHi: 1
  });

  const [logEntries, setLogEntries] = useState<string[]>([
    'Set starting point and first mover, then click Run or Step.'
  ]);

  // ── Timeline state ─────────────────────────────────────────────────────────
  const [thinHistory, setThinHistory] = useState<ThinSnapshot[]>([]);
  // Whether the precompute hit its step cap instead of converging. Without this
  // the UI showed a full progress bar and a disabled Step button, which reads as
  // "finished" — the run had simply been cut off.
  const [runTruncated, setRunTruncated] = useState<boolean>(false);
  const thinHistoryRef = useRef<ThinSnapshot[]>([]);
  const scrubPosRef = useRef<number>(0);
  const initStateRef = useRef<SimState | null>(null);
  const simStateRef = useRef<SimState>(simState);
  useEffect(() => { simStateRef.current = simState; }, [simState]);

  // Single snapshot saved when the first NE coordinate is discovered
  const [neSnapshot, setNeSnapshot] = useState<SimState | null>(null);
  const neSnapshotRef = useRef<SimState | null>(null);

  const [jumpInput, setJumpInput] = useState<string>('');

  const logsContainerRef = useRef<HTMLDivElement>(null);
  // The expanded overlay renders a SECOND copy of the log, so it needs its own
  // ref — a single ref would be overwritten by whichever copy mounted last and
  // the auto-scroll would silently follow the wrong one.
  const logsExpandedRef = useRef<HTMLDivElement>(null);
  const [logExpanded, setLogExpanded] = useState(false);
  // RED-APP-16/004: "is this container currently scrolled to its own
  // bottom" for each log copy, kept current only by real scroll events
  // (handleLogScroll) — see the auto-scroll effect below for why this must
  // be a ref updated on `scroll`, not a value re-derived when a line lands.
  const LOG_BOTTOM_TOLERANCE_PX = 4;
  const logStuckRef = useRef<{ inline: boolean; expanded: boolean }>({ inline: true, expanded: true });
  const handleLogScroll = useCallback((key: 'inline' | 'expanded') => (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    logStuckRef.current[key] = el.scrollHeight - el.scrollTop - el.clientHeight <= LOG_BOTTOM_TOLERANCE_PX;
  }, []);
  // CodeRabbit CLI (this review): the inline log's container is NOT stable
  // across a render — `logBelow` (declared below) toggles which of two
  // mutually exclusive branches renders it, so App.tsx's own layout switch
  // unmounts the old container and mounts a brand-new one (native
  // scrollTop=0) with nothing to correct it until the NEXT appended line.
  // A callback ref fires the moment the new node mounts, so a bottom-pinned
  // user (logStuckRef.current.inline already true, carried over in the ref
  // object across the swap) is restored to the bottom immediately — but,
  // UNLIKE mountLogRegion below, this does NOT force logStuckRef.current
  // .inline to true on every mount: this remount is not a user-initiated
  // "open" the way expanding the log is, and a user who had scrolled AWAY
  // from the bottom when the layout happened to flip (e.g. the run
  // converged mid-read) must not be snapped back to the bottom by the very
  // re-render that is not about the log at all — that would reopen
  // RED-APP-16/004 through a different door.
  const mountInlineLogRegion = useCallback((el: HTMLDivElement | null) => {
    logsContainerRef.current = el;
    if (el && logStuckRef.current.inline) el.scrollTop = el.scrollHeight;
  }, []);
  /** The "Expand log" button — <ModalSurface>'s opener-tracking already
   *  restores focus here on close via a real click/Enter; kept as the JSX
   *  ref target, not read by any effect any more. */
  const expandLogButtonRef = useRef<HTMLButtonElement>(null);

  // Account, Save, Edit, Feedback, the drawer, the local-games offer and the
  // expand-log overlay all render through <ModalSurface> now (round14+15
  // structural pass) — it owns the ref, the Tab trap, Escape and the registry.
  // RED-APP-12/001: signing in (or out) swaps the header's account controls —
  // the Sign-In button a dialog had just handed focus back to is unmounted, and
  // the browser drops focus to <body> without firing any event (the "focus
  // fixup" rule). After the swap, if focus was lost and the control the user
  // last touched is gone, hand it to the new account controls.
  // RED-APP-13/002 (round14): guarded by the registry — this effect is only
  // for the HEADER's own Sign-In<->Log-out swap, but it used to fire (and
  // steal focus) on every `user` change even while Save/Edit's OWN 401
  // branch cleared the token with their dialog still open, landing focus on
  // a header control hidden under that dialog's backdrop. No-op while any
  // ModalSurface is registered open.
  useEffect(() => {
    if (ModalRegistry.isAnyOpen()) return;
    if (document.activeElement !== document.body) return;
    firstVisible('[data-focus-fallback="account"] button, [data-focus-fallback="account"]')?.focus();
  }, [user]);

  // RED-APP-16/004: pin to the bottom only when the user was ALREADY at the
  // bottom (within LOG_BOTTOM_TOLERANCE_PX) at the moment a line arrives —
  // not unconditionally, which used to yank a user-set scroll position back
  // down on every appended entry (inline AND expanded log; mouse, keyboard
  // and scrollbar scrolling all reproduced it). Tracked in a REF, updated
  // only by a real `scroll` event (handleLogScroll, on both containers) —
  // recomputing "was I at the bottom" from the DOM inside this same effect
  // would read the NEW scrollHeight after React has already grown it for
  // the appended lines, so the old position could never look like "the
  // bottom" again even for a user who never moved. A scroll event does not
  // fire just because content grew below the fold, so the ref keeps
  // reflecting the last REAL scroll (or the initial/reopen default below)
  // exactly through the append that would otherwise have overwritten it.
  useEffect(() => {
    const targets: Array<['inline' | 'expanded', HTMLDivElement | null]> = [
      ['inline', logsContainerRef.current],
      ['expanded', logsExpandedRef.current],
    ];
    for (const [key, container] of targets) {
      if (container && logStuckRef.current[key]) container.scrollTop = container.scrollHeight;
    }
  }, [logEntries, logExpanded]);

  // RED-APP-4 / RED-APP-6/002 / RED-APP-7/003 (round15: converted to
  // <ModalSurface id="expand-log">): the Tab trap, Escape (stopping it from
  // also reaching Walkthrough.tsx's own independent `window`-level listener),
  // and focus-return to the opener on close are now ALL <ModalSurface>'s job
  // — see docs/MODAL-SURFACE.md. Open-time focus is NOT: ModalSurface's own
  // default (first focusable — the Collapse button) is a plain DIV effect
  // measured to WIN over a JS-set `autoFocus` prop on a non-form element (a
  // `<div>` does not get React's or the browser's native autofocus behavior
  // — that is form-element-only), so this dialog keeps its own override.
  // NOT a `[logExpanded]`-keyed effect: `<ModalSurface>` mounts in TWO
  // commits (it renders nothing until its OWN registration layout effect
  // flips `active` true), so an effect keyed on `logExpanded` fires in the
  // FIRST commit, before this ref even exists (`logsExpandedRef.current` is
  // still null then) — measured directly (a mutation, effectively). The
  // STABLE ref callback below (`useCallback`, empty deps — an inline arrow
  // here would be a NEW function every render and re-focus/re-scroll the log
  // region on every log line while the dialog stays open, stealing focus and
  // fighting a scroll position the user set themselves) fires the moment the
  // node actually mounts (in the SECOND commit's commit phase, strictly
  // before any passive effect of that commit runs), so ModalSurface's own
  // open-time-focus effect finds focus already inside the dialog and
  // correctly no-ops — the same mechanism Feedback's `autoFocus` textarea
  // relies on, just triggered by ref attachment instead of the (form-
  // element-only) `autoFocus` prop.
  //
  // OPUS-REVIEW-MODAL FIX-BEFORE-MERGE 2: the pre-existing auto-scroll effect
  // a few lines up (`[logEntries, logExpanded]`) sets `logsExpandedRef
  // .current.scrollTop` — but that ref is populated by THIS callback, on the
  // SAME two-commit-mount timing that broke the old focus effect. On open
  // that effect's `logExpanded` dependency changes in the FIRST commit,
  // before this ref exists, so it silently no-ops there and never re-runs
  // (nothing else in its deps changes) — the log opened at the TOP, not
  // scrolled to the newest lines. Scrolling here, in the same callback that
  // already solved this exact ordering problem for focus, closes it for
  // real.
  const mountLogRegion = useCallback((el: HTMLDivElement | null) => {
    logsExpandedRef.current = el;
    if (el) {
      // RED-APP-16/004: every (re)mount is a fresh open of the dialog, so
      // the expanded copy starts "at the bottom" again regardless of
      // whatever the PREVIOUS mount's scroll position left in the ref.
      logStuckRef.current.expanded = true;
      el.scrollTop = el.scrollHeight;
      el.focus();
    }
  }, []);

  // ── Simulation-log placement ───────────────────────────────────────────────
  // The log lives in the right column with an explicit height so its bottom lines
  // up with the bottom of the "Simulation Coordinates & Parameters" panel in the
  // left column. We size it to the room between the report panel's bottom and the
  // params panel's bottom (minus the column gap). Once converged, the Equilibrium
  // Reached box can grow tall enough that this room collapses; when it drops below
  // the height the log needs to render, we move it to a full-width band below.
  const paramsPanelRef = useRef<HTMLDivElement>(null);
  const reportPanelRef = useRef<HTMLDivElement>(null);
  const [logBelow, setLogBelow] = useState(false);
  const [inlineLogHeight, setInlineLogHeight] = useState<number | null>(null);
  /**
   * The smallest inline log worth rendering, in REM so it tracks the responsive
   * root font-size — the same reason columnGap is derived rather than hardcoded.
   *
   * This is a real floor, not a taste threshold. The card cannot render shorter
   * than its own chrome (padding + header + gap) plus the console's minimum box,
   * and that box does not shrink to nothing: `flex-1 min-h-0` lets the console's
   * CONTENT reach zero height, but its padding and borders still occupy space —
   * 42px at a 20px root.
   *
   * The previous value was 120px, floored with Math.max so the card could be
   * assigned a height SMALLER than the panel's own minimum. At 1512x945 that
   * produced a 101px card: 50px padding + 24px header + 15px gap left about 9px
   * for a box that cannot go below 42, and the log spilled 29px out through the
   * bottom of its card. The escape hatch to the full-width band never fired,
   * because the threshold was below the height at which rendering breaks.
   */
  const MIN_LOG_REM = 9;

  useLayoutEffect(() => {
    const measure = () => {
      const params = paramsPanelRef.current;
      const report = reportPanelRef.current;
      // Side-by-side only at lg; stacked layout doesn't need bottom-alignment.
      const sideBySide = window.matchMedia('(min-width: 1024px)').matches;
      if (!params || !report || !sideBySide) {
        setLogBelow(false);
        setInlineLogHeight(null);
        return;
      }
      // The flex gap above the log (`gap-6` = 1.5rem) scales with the root
      // font-size, which is responsive (e.g. 20px on the web layout, 16px in the
      // Electron window). Derive it from the live root font-size instead of
      // hardcoding 24px, otherwise the log's bottom drifts below the params panel
      // whenever the root font-size isn't 16px.
      const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const columnGap = remPx * 1.5;
      const room = params.getBoundingClientRect().bottom - report.getBoundingClientRect().bottom;
      // Drop to the full-width band whenever the room is gone — regardless of
      // WHY it is gone. This used to also require simState.converged, on the
      // assumption that only the "Equilibrium Reached" box could grow the report
      // panel that far, and that box only appears after convergence. The LLM
      // explanation broke that assumption: a long explanation, or the invented
      // scenario card, makes the report tall before the simulation is ever run.
      // The old condition then could not fire, and the log was clamped to the
      // 90px floor — a squashed stub holding a single line.
      // `room` spans from the report's bottom to the params' bottom; the log's own
      // header + padding sit inside that, so the scroll area gets the remainder.
      const inlineHeight = room - columnGap;
      // Compare the height the card would ACTUALLY get against the height it
      // needs. The old test compared `room` to a constant and then clamped with
      // Math.max, which could hand the card a height it cannot render in — the
      // clamp defeated the very check it was part of.
      if (inlineHeight < remPx * MIN_LOG_REM) {
        setLogBelow(true);
        setInlineLogHeight(null);
        return;
      }
      setLogBelow(false);
      setInlineLogHeight(inlineHeight);
    };
    let cancelled = false;
    const safeMeasure = () => { if (!cancelled) measure(); };
    measure();
    const ro = new ResizeObserver(measure);
    if (paramsPanelRef.current) ro.observe(paramsPanelRef.current);
    if (reportPanelRef.current) ro.observe(reportPanelRef.current);
    window.addEventListener('resize', measure);
    // A ResizeObserver only fires on element SIZE changes, not POSITION shifts.
    // On initial open, the 3D Plotly chart renders asynchronously above the
    // report panel and pushes it down (a position change), and web fonts can
    // reflow the panels — neither re-triggers the observer, so the first measure
    // is stale until the user resizes the window (which is why full-screening
    // "fixes" the alignment). Re-measure once those settle.
    const raf = requestAnimationFrame(() => requestAnimationFrame(safeMeasure));
    const settleTimers = [setTimeout(safeMeasure, 250), setTimeout(safeMeasure, 800)];
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(safeMeasure).catch(() => {});
    }
    return () => {
      cancelled = true;
      ro.disconnect();
      window.removeEventListener('resize', measure);
      cancelAnimationFrame(raf);
      settleTimers.forEach(clearTimeout);
    };
  }, [simState.converged, simState.exactX, simState.exactY, logEntries]);

  // ── Memoized Nash Equilibria ───────────────────────────────────────────────
  const allNE = useMemo<NashEquilibrium[]>(() => {
    return computeAllNE(payoffs);
  }, [payoffs]);

  const indifferenceStatus = useMemo(() => computeIndifference(payoffs), [payoffs]);

  // Equilibrium CONTINUA. computeAllNE enumerates corners plus the interior
  // mixed point, which is the whole truth only when no player has a weak best
  // reply; with a payoff tie the equilibrium set is often a whole edge, and on
  // ~3 of every 4 tie games the corner list alone under-reports it. `allNE`
  // itself stays untouched — the simulation's best-response dynamics
  // (doStep, precomputeThinHistory) must keep the full corner list — only the
  // DISPLAY of it (this panel's bullet list, below, and the plot's markers in
  // plotting.ts) is split so a point already covered by a continuum is never
  // ALSO shown as its own separate "Pure/Mixed NE" (RED-MATH-9/002: on every
  // continuum-having game in a 200k sweep, at least one corner computeAllNE
  // lists sits inside the same rectangle the continuum marker already
  // covers).
  const continua = useMemo(() => describeContinua(payoffs), [payoffs]);
  // The subset of `allNE` NOT already covered by a continuum component — the
  // only ones that deserve their own separate bullet/diamond. Reuses the
  // SAME split `report.ts`'s grounding payload already uses (RED-MATH-8/001),
  // so "which points are stray" can never be answered differently here than
  // in the payload.
  const strayNE = useMemo(() => splitEquilibriaByContinuum(payoffs).stray, [payoffs]);

  // ── Grounded LLM explanation ───────────────────────────────────────────────
  // On demand, never reactive: payoffs change on every slider drag, so fetching
  // per change would fire a model call per keystroke. The user asks for it.
  const [llmEnvelope, setLlmEnvelope] = useState<ReportEnvelope | null>(null);
  // The scenario whose NOUNS actually appear in `llmEnvelope.report.prose`,
  // captured the moment that prose was written — NOT read live off
  // `llmEnvelope.report.suggestedScenario`. RED-PUBLIC C: "New AI scenario"
  // (fetchFreshScenario) deliberately swaps `suggestedScenario` for a
  // brand-new draw while leaving `prose` untouched (its own comment: "only a
  // fresh STORY is wanted... the prose stays put"). Reading the LIVE
  // suggestedScenario for that unchanged prose's highlight terms meant the
  // nouns actually IN the text silently lost their colour the moment a new
  // suggestion arrived, while terms from a story the prose never mentions
  // got added instead — colouring text for the wrong scenario. This snapshot
  // is what the prose was ACTUALLY generated from, and fetchFreshScenario
  // must never touch it.
  const [proseScenario, setProseScenario] = useState<SuggestedScenario | null>(null);
  // Whether the game ACTUALLY has a payoff tie, for the provenance line in the
  // report panel. That line used to assert a tie unconditionally, which was true
  // only while the tie path alone produced `source === 'template'`;
  // NASH_PAYOFF_TEMPLATE=1 routes every game there.
  const hasPayoffTie = payoffs.a11 === payoffs.a21 || payoffs.a12 === payoffs.a22
    || payoffs.b11 === payoffs.b12 || payoffs.b21 === payoffs.b22;
  // The category narrative below asserts structure ("exactly one pure NE",
  // "always converges to the unique attractor") that a CONTINUUM contradicts.
  // It gated on `computeIndifference`, which only detects a FULLY flat player,
  // so a PARTIAL tie walked straight through: on a=[[-2,-2],[-2,-1]],
  // b=[[-2,-1],[-1,-2]] the set is x in [0, 0.5] at y=1 and (0.3, 1) has zero
  // regret for both players, so "always converge to the unique" is false while
  // the continuum is listed three lines above. This is the ONE shared test
  // (gameEngine.ts's `hasEquilibriumContinuum`) tieProse.ts, report.ts's
  // grounding payload, and nashValidator.ts's validateReport all now use —
  // RED-MATH-8/002 found nashValidator.ts still on the old, narrower test.
  const hasEquilibriumContinuum = computeHasEquilibriumContinuum(payoffs);
  const [llmLoading, setLlmLoading] = useState(false);
  // Tracked separately: without it a failed request clears the envelope and
  // renders identically to "never asked", so the user cannot tell a dead
  // request from an untouched panel.
  const [llmError, setLlmError] = useState(false);
  // Distinguishes "the request timed out" from "the request failed fast" --
  // RED-APP-6/003 asks for honest, specific wording rather than a single
  // generic failure message covering both.
  const [llmTimedOut, setLlmTimedOut] = useState(false);
  // "New AI scenario" while a validated explanation is on screen uses the
  // slim scenario-only endpoint (about half the tokens and latency of a full
  // report) and swaps just the suggestion card — its own loading flag keeps
  // the prose visible during the wait.
  const [scenarioLoading, setScenarioLoading] = useState(false);

  // Model prose renders ONLY when the server validated it against the solver.
  // Every other outcome — refusal, truncation, rate limit, hallucinated
  // equilibrium, or no API key at all — leaves the deterministic report above as
  // the only answer shown. The fallback is the default, not the exception.
  // 'template' reports (tie games under NASH_LLM_TIES=template) carry no
  // validation object because there is nothing to validate: their sentences are
  // rendered from the solver, so they are grounded by construction rather than
  // by a gate. They display like a verified report.
  const llmVerified = envelopeIsTrustworthy(llmEnvelope);

  // Any edit to the game invalidates prose written about the previous one.
  // Also bumps requestGenerationRef (any in-flight request becomes stale the
  // instant this fires) and clears the loading flags -- CodeRabbit's second
  // point on the same finding: without this, switching away from a game
  // with a slow request in flight left "Explain this game" / "New AI
  // scenario" permanently disabled for the NEWLY selected game, because
  // only the (now-superseded) old request's own `finally` block was ever
  // going to clear them.
  useEffect(() => {
    requestGenerationRef.current += 1;
    scenarioGenerationRef.current += 1;
    setLlmEnvelope(null); setLlmError(false); setProseScenario(null);
    setLlmLoading(false); setScenarioLoading(false); setLlmTimedOut(false);
  }, [payoffs]);

  // RED-APP-6/003: abort whatever report-family request was in flight for the
  // PREVIOUS game -- a SEPARATE effect (not folded into the one above) so its
  // cleanup fires on the same [payoffs] schedule (right before the next
  // change, and on unmount) without disturbing the state-clearing effect's
  // own shape. The generation check in fetchLlmExplanation/fetchFreshScenario
  // already makes a late response inert; this additionally stops the network
  // work itself and frees the abort timer early instead of leaving it to fire
  // on its own.
  useEffect(() => {
    return () => {
      inFlightReportControllersRef.current.forEach((c) => c.abort());
      inFlightReportControllersRef.current.clear();
    };
  }, [payoffs]);

  /**
   * Keep an invented scenario ON the game, labels and all.
   *
   * The four option labels are the half that makes reuse reliable.
   * `scenarioIsUsable` accepts four labels OR a description of at least twelve
   * words, and only the labels are unconditionally sufficient — a terse
   * description silently falls under the word threshold and triggers a fresh
   * invention next time, which would make the text the user just kept a dead
   * letter.
   *
   * They used to be crammed into the description as a sentence ("A chooses
   * between X and Y…") because SavedGame had nowhere to put them. It does now,
   * so they go in the label fields, where the UI can show them as the matrix
   * headers too. The sentence survives only as a fallback for a suggestion that
   * arrives with labels missing.
   */
  const useSuggestedScenario = async (sc: SuggestedScenario) => {
    const hasAllLabels = [sc.row1, sc.row2, sc.col1, sc.col2].every(Boolean);
    // Only when the labels have no field of their own to live in. With all four
    // present they are saved structurally and the description stays prose.
    //
    // THE FALLBACK USED TO INTERPOLATE THE HOLE IT EXISTS TO COVER (RED 1 F11).
    // This branch runs precisely when a label is MISSING, and it then wrote
    // `${sc.col2}` into the sentence regardless — so the draw that emitted col1
    // plus invented keys day1/day2 saved the user the sentence "B chooses
    // between Night Work and undefined." The branch written to handle the
    // missing-label case was the one that printed it.
    //
    // Built per PAIR now, so a partial draw keeps whatever it actually supplied.
    // Note what is deliberately NOT done: the guard below was
    // `[row1,row2,col1,col2].some(Boolean)`, and tightening THAT to
    // `hasAllLabels` would have silently dropped the labels a partial draw did
    // provide — trading a visible "undefined" for invisible data loss, which is
    // the worse of the two failures because nothing on screen reveals it.
    const pair = (who: string, a?: string, b?: string) =>
      a && b ? `${who} chooses between ${a} and ${b}` : '';
    const parts = hasAllLabels
      ? []
      : [pair('A', sc.row1, sc.row2), pair('B', sc.col1, sc.col2)].filter(Boolean);
    const description = `${sc.description ?? ''}${parts.length ? ` ${parts.join('; ')}.` : ''}`.trim();
    // Already a saved game of this user's: route the suggestion through the
    // EDIT dialog prefilled, exactly like the save-as-new path routes through
    // the save dialog — the user reviews and can rewrite any of it before it
    // lands (Daniel's call: keeping a scenario should never skip the editable
    // form). The PATCH happens in handleEditGameSubmit as with any other edit,
    // and the explanation regenerates there from what was actually submitted.
    const existing = userCustomGames.find((g) => g.id === activePreset);
    if (existing && authToken) {
      const prefillName = (sc.name ?? existing.name).slice(0, 40);
      setEditGameId(existing.id);
      editOriginalRef.current = {
        name: existing.name ?? '', description: existing.description ?? '',
        row1: existing.row1Label ?? '', row2: existing.row2Label ?? '', col1: existing.col1Label ?? '', col2: existing.col2Label ?? '',
        a: existing.colorTermsA ?? [], b: existing.colorTermsB ?? [],
      };
      // STRUCT-REGEN-19/004: ONE story arrives, so all five pieces move together
      // and the name-replace baseline moves with the name in the same statement.
      // No `terms`: the game's own chips described the description this AI story
      // is replacing, and carrying them across is what persisted a record naming
      // highlight phrases its own text did not contain. (It also subsumes
      // CodeRabbit #126 — the chips can no longer be a PREVIOUS dialog's either.)
      dispatchEditForm({
        type: 'story',
        boardKey: existing.id,
        name: prefillName,
        desc: description.slice(0, 800),
        labels: {
          row1: sc.row1 ?? '', row2: sc.row2 ?? '',
          col1: sc.col1 ?? '', col2: sc.col2 ?? '',
        },
        // Merged with #182 (STRUCT-CLOUD-19/001): the suggestion's own actor
        // nouns ride along as chips — they are in this description by
        // construction (the served story passed the attributable screen) — but
        // the game's EXISTING chips do not: they described the text this story
        // replaces (STRUCT-REGEN-19/004). Nouns only, so a story whose only
        // term for a player is its actor noun still colours that player.
        terms: regenKeptColorTerms(sc.actorA ?? [], sc.actorB ?? [], [], [], description.slice(0, 800)),
      });
      setEditError('');
      const dialogSessionId = beginEditDialogSession();
      regenExplanationAfterSaveRef.current = {
        dialogSessionId,
        regenKey: { kind: 'edit', gameId: existing.id },
      };
      setIsEditModalOpen(true);
      return;
    }

    // Preset or unsaved matrix: there is nothing to patch, so route through the
    // existing save-as-new flow with the story prefilled. Clamped to the
    // textarea/server limit: prefilling PAST maxLength locks the field (a
    // controlled textarea over its cap rejects every keystroke). The Name
    // field needs the SAME clamp its sibling branch above already has
    // (RED-APP-6/005): `maxLength` on the `<input>` only bounds what a user
    // TYPES, not a value set programmatically, so an AI-invented name over 40
    // characters would otherwise land in the field verbatim — visibly past
    // the limit the field claims (and correctly enforces for typing) to cap.
    const prefillName = (sc.name ?? '').slice(0, 40);
    // STRUCT-REGEN-19/001: ONE story arrives, so all five pieces move together
    // and the board it was written for is recorded in the same statement. This
    // site used to write four of them and stamp the board key itself, which left
    // an abandoned draft's colour chips under a brand-new AI description AND
    // disarmed the reconcile that would have cleared them — the saved record
    // then named highlight phrases absent from its own text.
    const prefillLabels = {
      row1: sc.row1 ?? '', row2: sc.row2 ?? '',
      col1: sc.col1 ?? '', col2: sc.col2 ?? '',
    };
    dispatchSaveForm({
      type: 'story',
      boardKey: boardKeyOf(payoffs),
      name: prefillName,
      desc: description.slice(0, 800),
      labels: prefillLabels,
      // Merged with #182 (STRUCT-CLOUD-19/001): the card's actor nouns become
      // the save's chips (same merge Keep uses; no previous dialog's chips).
      terms: regenKeptColorTerms(sc.actorA ?? [], sc.actorB ?? [], [], [], description.slice(0, 800)),
    });
    // OPUS-REVIEW-184/F1, and the same rule keepRegen states below: a story the
    // APP wrote is generated text, so it goes in the ref that answers "did the
    // app write this?". Without it the form's provenance said 'generated' while
    // `generatedFillIsSafe` — which compares VALUES against this ref — still
    // treated the fields as the user's, so "…or generate a new game" was blocked
    // by text nobody typed and the note named none of it. That made "Clear the
    // name to let the AI fill the form" a false instruction (clearing the name
    // left the prefilled description blocking) and made the empty-list branch
    // reachable. Every `story` written into the SAVE form now records this in the
    // same block, which is what payoffhonesty's ledger pins.
    lastGeneratedFillRef.current = {
      name: prefillName,
      desc: description.slice(0, 800),
      row1: prefillLabels.row1, row2: prefillLabels.row2,
      col1: prefillLabels.col1, col2: prefillLabels.col2,
    };
    setSaveError('');
    const dialogSessionId = beginSaveDialogSession();
    regenExplanationAfterSaveRef.current = {
      dialogSessionId,
      regenKey: { kind: 'save', payoffs },
    };
    setIsSaveModalOpen(true);
  };

  /**
   * `freshScenario` is the user OPTING IN to a brand-new invented story: the
   * request simply omits the scenario, so the model writes as if the game had
   * none and returns its invention in suggestedScenario — which the UI then
   * offers, never applies. The default path always sends the scenario, and the
   * server hard-drops any suggestion the model returns despite one being
   * supplied, so an existing description is only ever replaced by choice.
   *
   * `scenarioOverride` exists for the moment a scenario was JUST saved:
   * scenarioForReport is a memo of the previous render, so a regeneration
   * fired from the same handler would send the stale (usually absent)
   * scenario and ask for another invention instead of using the one the user
   * kept. The caller hands the fresh scenario explicitly.
   */
  const fetchLlmExplanation = async (
    freshScenario = false,
    scenarioOverride?: { name?: string; row1?: string; row2?: string; col1?: string; col2?: string; description?: string },
  ) => {
    // Snapshot: the payoffs this SPECIFIC request describes. Not just the
    // closure's own `payoffs` read later — that would be the same frozen
    // value the bug already reads — an explicit local so the intent (compare
    // "what I asked about" against "what's on screen now") reads plainly at
    // the call site below.
    const requestPayoffs = payoffs;
    // Bump-then-capture, not just read: two calls for the SAME game (e.g.
    // "Regenerate" clicked twice before the first response lands) must get
    // DIFFERENT generation numbers so the later call always wins regardless
    // of which response arrives first -- reading without bumping would give
    // both calls the identical number whenever the payoffs never changed
    // between them, and an out-of-order resolution would then pass this
    // check exactly like the bug it exists to close. The payoffs-change
    // effect ALSO bumps this (see its declaration), so a game switch
    // invalidates an in-flight request even with no new call at all.
    const myGeneration = (requestGenerationRef.current += 1);
    setLlmLoading(true);
    setLlmError(false);
    setLlmTimedOut(false);
    // RED-APP-6/003: tracked so a payoffs change (or unmount) can abort this
    // specific request; removed in `finally` below regardless of outcome.
    const controller = new AbortController();
    inFlightReportControllersRef.current.add(controller);
    // See fetchWithTimeout's docstring: `clear()` must not run until the
    // BODY is also read, so it is called from this function's own `finally`
    // below, not chained onto the fetch promise itself.
    const { promise: fetchPromise, clear: clearReportTimeout } = fetchWithTimeout(getApiUrl('/api/report'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        freshScenario
          ? { payoffs: requestPayoffs, bypassCache: true }
          : { payoffs: requestPayoffs, scenario: scenarioOverride ?? scenarioForReport, ...(llmEnvelope ? { bypassCache: true } : {}) },
      ),
    }, controller);
    try {
      // bypassCache: an explicit re-request (Regenerate, or any fresh
      // invention) must roll a new report; a FIRST explain is the cache's
      // customer — identical preset matrices serve instantly.
      const res = await fetchPromise;
      if (!res.ok) throw new Error(String(res.status));
      const envelope = (await res.json()) as ReportEnvelope;
      // RED-APP-3 finding 001: the user may have switched to a DIFFERENT
      // game while this (possibly slow — reports have hung for minutes in
      // this app's own history) request was in flight. `payoffsRef.current`
      // is always the LATEST payoffs, unlike this closure's own `payoffs` /
      // `requestPayoffs`, which are frozen at the moment this function was
      // called. A mismatch means the response describes a game that is no
      // longer on screen — showing it as "verified against the solver"
      // would verify the WRONG game, so it is dropped silently. The
      // `[payoffs]` effect has already cleared `llmEnvelope`/`proseScenario`
      // for whatever IS on screen now; this only stops the stale response
      // from overwriting that a moment later.
      if (myGeneration !== requestGenerationRef.current || !payoffsEqual(requestPayoffs, payoffsRef.current)) return;
      setLlmEnvelope(envelope);
      // Snapshot the scenario THIS prose was generated from — see the
      // proseScenario declaration above. Every fresh fetch here writes new
      // prose, so this always tracks it; only fetchFreshScenario (which
      // writes no new prose) must skip this line.
      setProseScenario(envelope.report?.suggestedScenario ?? null);
    } catch (err) {
      // Offline, unreachable server, a non-2xx, or (RED-APP-6/003) a client-
      // side timeout abort. The deterministic report above still stands; we
      // just say so instead of failing silently — but only for the game
      // this request was actually about. A request for an ABANDONED game
      // failing after the user switched away must not paint "No verified
      // explanation available" over whatever game is on screen now, when
      // nothing was ever asked about IT — same staleness guard as the
      // success path above, same reason.
      if (myGeneration !== requestGenerationRef.current || !payoffsEqual(requestPayoffs, payoffsRef.current)) return;
      setLlmEnvelope(null);
      setProseScenario(null);
      setLlmError(true);
      setLlmTimedOut(err instanceof DOMException && err.name === 'AbortError');
    } finally {
      clearReportTimeout();
      inFlightReportControllersRef.current.delete(controller);
      // Only the request that is still CURRENT clears the loading flag --
      // a superseded request's finally must not clobber a newer request's
      // still-in-flight spinner (the payoffs-change effect above already
      // cleared it immediately on the actual game switch, for the case
      // where nothing newer was fired).
      if (myGeneration === requestGenerationRef.current) setLlmLoading(false);
    }
  };

  /**
   * "New AI scenario" — slim path. With a validated explanation already on
   * screen, only a fresh STORY is wanted: the scenario-only endpoint returns
   * it in roughly half the time of a full report, and the suggestion card is
   * swapped in place while the prose stays put. Without a verified envelope
   * (nothing on screen to keep) it falls back to the full fresh-invention
   * report, exactly as before.
   */
  const fetchFreshScenario = async () => {
    if (!llmVerified || !llmEnvelope?.report) return fetchLlmExplanation(true);
    // CodeRabbit finding (this branch, on the fixup commit): this function
    // had NO staleness guard of its own. The `prev?.report` check in the
    // updater below only proves SOME report exists when the response
    // lands -- not that it is the SAME game's report. Sequence that slips
    // through unguarded: user is on game A, clicks "New AI scenario"
    // (this request fires for A); switches to game B (the payoffs effect
    // clears llmEnvelope); asks for game B's own explanation (llmEnvelope
    // now HAS a report again -- B's); THEN this stale request for A
    // resolves, `prev?.report` is truthy (it's B's), and A's invented
    // scenario gets merged into B's envelope. Same class of bug as
    // fetchLlmExplanation (finding 001 / App.tsx:924), same fix: snapshot
    // the identity this request was fired for, and require it to still
    // match before touching state.
    const requestPayoffs = payoffs;
    // RED-APP-7/002: this request's OWN generation counter (see
    // scenarioGenerationRef's declaration) -- a concurrent Regenerate click
    // (fetchLlmExplanation) bumps requestGenerationRef, not this one, so it
    // can no longer defeat this function's own `finally` below.
    const myGeneration = (scenarioGenerationRef.current += 1);
    setScenarioLoading(true);
    // RED-APP-6/003: same no-timeout defect as fetchLlmExplanation, same fix.
    const controller = new AbortController();
    inFlightReportControllersRef.current.add(controller);
    // See fetchWithTimeout's docstring: `clear()` runs from this function's
    // own `finally` below, after the body is read, not chained onto fetch.
    const { promise: fetchPromise, clear: clearReportTimeout } = fetchWithTimeout(getApiUrl('/api/report'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payoffs: requestPayoffs, scenarioOnly: true }),
    }, controller);
    try {
      const res = await fetchPromise;
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { scenario: SuggestedScenario | null };
      if (myGeneration !== scenarioGenerationRef.current || !payoffsEqual(requestPayoffs, payoffsRef.current)) {
        // Stale: the user has since switched games. Neither the scenario
        // NOR a "couldn't invent" log line belongs on whatever is on
        // screen now -- both would be about a game that is no longer
        // there to have an opinion about.
        return;
      }
      if (data.scenario) {
        setLlmEnvelope((prev) =>
          prev?.report ? { ...prev, report: { ...prev.report, suggestedScenario: data.scenario } } : prev);
      } else {
        setLogEntries((prev) => [...prev, "✗ Couldn't invent a verified scenario just now — try again."]);
      }
    } catch (err) {
      if (myGeneration !== scenarioGenerationRef.current || !payoffsEqual(requestPayoffs, payoffsRef.current)) return;
      const timedOut = err instanceof DOMException && err.name === 'AbortError';
      setLogEntries((prev) => [...prev, timedOut
        ? "✗ Inventing a new scenario is taking longer than expected — try again."
        : "✗ Couldn't reach the server for a new scenario."]);
    } finally {
      clearReportTimeout();
      inFlightReportControllersRef.current.delete(controller);
      // Same reasoning as fetchLlmExplanation's finally: only the request
      // that is still current may clear the loading flag. RED-APP-7/002:
      // "current" is now judged against THIS function's own counter, not the
      // one Regenerate/Explain bumps.
      if (myGeneration === scenarioGenerationRef.current) setScenarioLoading(false);
    }
  };

  const pureNEs = useMemo<NashEquilibrium[]>(() => {
    return allNE.filter((n) => n.type === 'pure');
  }, [allNE]);

  const mixedNE = useMemo<NashEquilibrium | undefined>(() => {
    return allNE.find((n) => n.type === 'mixed');
  }, [allNE]);

  // Player-committed pure equilibrium under turn priority
  const committedNE = useMemo<NashEquilibrium | null>(() => {
    if (pureNEs.length === 0) return null;
    if (pureNEs.length === 1) return pureNEs[0];

    // Multi-pure NE: Mover selects their preferred choice
    return pureNEs.reduce((best, ne) => {
      const myScore = firstMover === 'A' ? ne.eA : ne.eB;
      const bestScore = firstMover === 'A' ? best.eA : best.eB;
      return myScore > bestScore ? ne : best;
    });
  }, [pureNEs, firstMover]);

  /**
   * The run parameters, mirrored into a ref.
   *
   * `handleStep`'s init branch reads eight pieces of live React state to build
   * and precompute a run. Any caller SCHEDULED BEFORE those values change
   * captures the pre-update closure and stages the wrong run.
   *
   * The tour's "Watch the leans flatten" step does exactly that: its onEnter
   * calls changeStepMode('regret') and then
   * `tourDefer(() => handleStep(true), 350)`. The timer is created in the same
   * tick as the setState, so it can NEVER observe the new mode — it is stale by
   * construction, not by racing. On the normal path the mode is already 'regret'
   * by then and the stale value happens to be right, which is why this was
   * invisible; a visitor who touches the method button once on the previous step
   * makes it wrong. The panel, the step-size label, the help text and the plot
   * caption all said Opponent Regret while the staged run was Domain Shrink:
   * denominator 58 and first-find 37 instead of 30 and 24, with the regret
   * strategy lines not drawn at all under a caption saying to watch them flatten.
   *
   * A ref is the fix rather than a dependency array because the staleness is in
   * a TIMER, not in an effect: reading current values at call time is exactly
   * what a deferred caller needs, and it immunises every future tourDefer too.
   */
  const runParamsRef = useRef({ payoffs, firstMover, shrinkStep, stepMode, allNE, committedNE, x0, y0 });
  useEffect(() => {
    runParamsRef.current = { payoffs, firstMover, shrinkStep, stepMode, allNE, committedNE, x0, y0 };
  });

  // Expected equations text
  const eqAStr = useMemo(() => {
    return buildPolyStr(
      payoffs.a11 - payoffs.a12 - payoffs.a21 + payoffs.a22,
      payoffs.a12 - payoffs.a22,
      payoffs.a21 - payoffs.a22,
      payoffs.a22
    );
  }, [payoffs]);

  const eqBStr = useMemo(() => {
    return buildPolyStr(
      payoffs.b11 - payoffs.b12 - payoffs.b21 + payoffs.b22,
      payoffs.b12 - payoffs.b22,
      payoffs.b21 - payoffs.b22,
      payoffs.b22
    );
  }, [payoffs]);

  // Nearest calculated equilibrium details for final report
  const nearestNE = useMemo<NashEquilibrium | null>(() => {
    if (allNE.length === 0) return null;
    return allNE.reduce((best, ne) => {
      const d = Math.hypot(ne.x - simState.exactX, ne.y - simState.exactY);   // not the r3 cx/cy (S10/S12)
      const dBest = Math.hypot(best.x - simState.exactX, best.y - simState.exactY);
      return d < dBest ? ne : best;
    }, allNE[0]);
  }, [allNE, simState.exactX, simState.exactY]);

  // The converged box's solution concept comes from the REALISED profile, never
  // from `nearestNE` — that is the *nearest* equilibrium and can be arbitrarily
  // far from where the run actually stopped. Two earlier defects in this same
  // box came from borrowing its identity (the eA payoff, then the mover noun);
  // this is the third: "Pure Strategy Nash Equilibrium Reached" printed above
  // x*=1.000, y*=0.500 on a continuum where B is mixing 50/50.
  // Resolve back to the solver's EXACT coordinates before naming anything.
  // simState.cx/cy are r3-collapsed inside doStep, so asking them "is this a
  // vertex?" answered yes for a mixed equilibrium at 0.99955 and printed PURE
  // on a game with no pure equilibrium.
  const resolved = useMemo(
    () => resolveProfile(payoffs, simState),
    [payoffs, simState]
  );
  // The realtime readout boxes print this point: the same one the sphere, the Step/━━ lines and x* show (S10).
  const shown = useMemo(() => shownPoint(payoffs, simState), [payoffs, simState]);
  const realisedConcept = resolved.concept;

  // RED-MATH-9/001/CodeRabbit: whether the settled point (resolved.x/y) lies
  // ON an equilibrium continuum — computed ONCE and shared by the aria-live
  // announcement below AND the visible "Nash Equilibrium Reached" banner
  // heading, so the two channels can never disagree about the same
  // convergence. `realisedConcept` alone is NOT a reliable continuum signal:
  // a continuum can settle exactly at a CORNER (both coordinates vertices,
  // e.g. the full-flat-payoffs case where all 4 corners are also on the one
  // continuum) — realisedConcept says 'pure' there, yet the point is still
  // one of infinitely many, not a discrete finding.
  const continuumDescAtSettled = useMemo(
    () => continuumSettledDescription(payoffs, resolved.x, resolved.y),
    [payoffs, resolved.x, resolved.y]
  );

  // A finished run is STALE the moment the game or the turn order it ran under
  // changes. Gating the box here covers every control at once — the matrix
  // editor, the first-mover toggle, and anything added later — rather than
  // relying on each writer remembering to reset.
  const runStale = !runCtx
    || runCtx.firstMover !== firstMover
    || (Object.keys(runCtx.payoffs) as (keyof GamePayoffs)[]).some((k) => runCtx.payoffs[k] !== payoffs[k]);

  // The equilibrium panel's two indifference equations, and the labels above
  // them ("A indifferent:" / "A strictly prefers:").
  //
  // Which players are ACTUALLY indifferent here: a continuum point is "mixed"
  // but only ONE player is indifferent on it; printing both indifference
  // equations asserted E[Row 1] = 3.783 ≈ E[Row 2] = -0.698.
  //
  // Evaluated at `resolved` — the SAME exact coordinates the x*/y*/E[A]/E[B]
  // row above it uses. Reading `simState.cx`/`cy` here instead made the panel
  // contradict itself within one box: those are r3-collapsed by `doStep`, so on
  // the Search Game preset the headline said E[A] = 0.667 while the line under
  // it asserted "A indifferent: E[Row 1] = 0.666 ≈ E[Row 2] = 0.667" — a
  // difference that exists only because 1/3 was read as 0.333. At a mixed
  // equilibrium E[A], E[Row 1] and E[Row 2] are the same number by definition.
  const lines = useMemo(
    () => indifferenceLines(payoffs, resolved.x, resolved.y),
    [payoffs, resolved.x, resolved.y]
  );



  /**
   * The ONE writer of `firstMover`.
   *
   * Turn order is part of a run's rules. Changing it left the timeline controls
   * replaying the old mover's run beside a report that had already flipped to
   * the new mover's committed corner: on Battle of the Sexes the report said
   * "Player B initiates and commits to Pure NE (Row2, Col2)" while the log still
   * read "Player A moves first", the markers sat on (Row1, Col1) and the pill
   * still certified "✓ Converged".
   *
   * Deliberately NOT a useEffect on `firstMover`: the guided tour re-asserts the
   * mover on every act entry (enterDilemmaAct, enterMixedAct), and an effect
   * would fire there and wipe tour state mid-act. It would also fire only when
   * the value actually changed, i.e. only for a visitor who toggled mid-tour —
   * intermittently, in the one case nobody tests.
   *
   * The early return keeps those re-assertions a true no-op in the common case,
   * and when the mover HAS genuinely changed, resetting is what the tour's own
   * comment already claims happens ("a changed value triggers the re-freeze
   * reset") — true for x0/y0 via their effect, and silently false here until now.
   */
  const changeFirstMover = (next: 'A' | 'B') => {
    if (next === firstMover) return;
    setFirstMover(next);
    setInitialized(false);
    if (runCtx) handleReset();
  };

  /**
   * The ONE writer of `stepMode`, for the same reason as changeFirstMover.
   *
   * The convergence method is the third control that defines a run's rules,
   * after the matrix and the turn order. Both steppers pass `fc.stepMode` from
   * the frozen run context, so switching method mid-run left the button visibly
   * active while every subsequent Step continued under the OLD method. Nothing
   * false was printed — which is exactly what made it worth fixing: the control
   * silently had no effect, and the user had no way to tell "this did nothing"
   * from "this did something I cannot see".
   *
   * Same shape as changeFirstMover, and the same reason it is not a useEffect:
   * the tour re-asserts the method on almost every step of the mixed act, and
   * the unchanged-value early return keeps those re-assertions true no-ops.
   */
  const changeStepMode = (next: 'shrink' | 'regret') => {
    if (next === stepMode) return;
    setStepMode(next);
    setInitialized(false);
    if (runCtx) handleReset();
  };

  // ── Interactive Single-Step Engine ─────────────────────────────────────────
  const handleStep = (startRunningAfter = false) => {
    if (!initialized) {
      // Read the run parameters from the ref, never from this closure: a
      // deferred caller (the tour's tourDefer staging) holds a closure from
      // before its own onEnter's setState committed.
      const rp = runParamsRef.current;
      const { payoffs, firstMover, shrinkStep, stepMode, allNE, committedNE } = rp;
      // `parseFloat(x0) || 0.217` treated a legitimate 0 as a missing value: x0 = 0
      // (advertised by the input's own min="0.0", and where the down button lands
      // from 0.010) ran from 0.217, and the log opened "Start (0.217, 0.500)"
      // above a box still reading 0.
      const startValX = commitStartCoordinate(rp.x0);
      const startValY = commitStartCoordinate(rp.y0);

      const initSegA = { xs: [startValX], ys: [startValY], zs: [EA(startValX, startValY, payoffs)], mover: 'A' as const };
      const initSegB = { xs: [startValX], ys: [startValY], zs: [EB(startValX, startValY, payoffs)], mover: 'A' as const };

      const initState: SimState = {
        ...simState,
        cx: startValX, cy: startValY,
        exactX: startValX, exactY: startValY,
        calcX: startValX, calcY: startValY,
        displayX: startValX, displayY: startValY,
        startX: startValX, startY: startValY,
        domainLo: 0, domainHi: 1, domXLo: 0, domXHi: 1, domYLo: 0, domYHi: 1, stratX: startValX, stratY: startValY, cycleCount: 0,
        visitedPositions: [], ghostVisitedPositions: [],
        discoveredMixedX: null, discoveredMixedY: null, foundAxis: null,
        running: false, converged: false, stepCount: 0,
        pathSegmentsA: [initSegA], pathSegmentsB: [initSegB],
        phase1PtsA: null, phase1PtsB: null,
        ghostPathSegmentsA: [], ghostPathSegmentsB: [],
        cyclePattern: null, bisecting: false,
        bisectGoodLo: 0, bisectGoodHi: 1, bisectBadLo: 0, bisectBadHi: 1,
        ghostCyclePattern: null, ghostBisecting: false,
        ghostBisectGoodLo: 0, ghostBisectGoodHi: 1, ghostBisectBadLo: 0, ghostBisectBadHi: 1
      };

      setInitialized(true);
      setRunCtx({ payoffs, firstMover, shrinkStep, stepMode, allNE, committedNE });
      // STRUCT-MATH-19/001: fmtProbFixed, not `.toFixed(3)`. `commitStartCoordinate`
      // clamps to [0,1] but does not quantise to the 3-dp grid, so a typed 0.0004
      // opened the log "Start (0.000, 0.217)" — a PURE strategy asserted for a
      // strictly interior probability, while the panel said "less than 0.001".
      setLogEntries([`Start (${fmtProbFixed(startValX)}, ${fmtProbFixed(startValY)}) — Player ${firstMover} moves first`]);
      initStateRef.current = initState;
      neSnapshotRef.current = null;
      setNeSnapshot(null);
      setJumpInput('');

      // Pre-compute thin snapshots — used for total step count and NE snapshot
      const { snaps, neState, truncated } = precomputeThinHistory(initState, payoffs, firstMover, shrinkStep, allNE, committedNE, stepMode);
      setRunTruncated(truncated);
      thinHistoryRef.current = snaps;
      setThinHistory(snaps);
      if (neState) {
        neSnapshotRef.current = neState;
        setNeSnapshot(neState);
      }

      // Do the first actual step incrementally
      const next: SimState = {
        ...initState,
        visitedPositions: [], ghostVisitedPositions: [],
        pathSegmentsA: [{ ...initSegA, xs: [...initSegA.xs], ys: [...initSegA.ys], zs: [...initSegA.zs] }],
        pathSegmentsB: [{ ...initSegB, xs: [...initSegB.xs], ys: [...initSegB.ys], zs: [...initSegB.zs] }],
        phase1PtsA: null, phase1PtsB: null,
    ghostPathSegmentsA: [], ghostPathSegmentsB: []
      };
      const stepLogs: string[] = [];
      doStep(payoffs, next, firstMover, shrinkStep, allNE, committedNE,
        (msg) => stepLogs.push(msg), () => {}, () => { next.running = false; }, stepMode);
      if (!next.converged) next.running = startRunningAfter;

      simStateRef.current = next;
      setSimState(next);
      scrubPosRef.current = 1;

      if (stepLogs.length > 0) {
        setLogEntries(prev => {
          let updated = [...prev];
          if (updated.length === 1 && updated[0].startsWith('Set starting')) updated = [];
          return [...updated, ...stepLogs];
        });
      }
      return;
    }

    // Subsequent step — incremental doStep on live simState
    const prev = simStateRef.current;
    if (prev.converged || scrubPosRef.current >= thinHistoryRef.current.length - 1) return;

    const next: SimState = {
      ...prev,
      visitedPositions: [...prev.visitedPositions],
      ghostVisitedPositions: [...prev.ghostVisitedPositions],
      pathSegmentsA: prev.pathSegmentsA.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
      pathSegmentsB: prev.pathSegmentsB.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
      ghostPathSegmentsA: prev.ghostPathSegmentsA.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
      ghostPathSegmentsB: prev.ghostPathSegmentsB.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] }))
    };
    const stepLogs: string[] = [];
    // ONE source of truth for the whole run, forward and backward. Freezing the
    // replay while the forward stepper read LIVE controls let a run change its
    // own rules mid-flight: the step-size box (the only control that never
    // called setInitialized) altered dynamics on a run already in progress,
    // while the precomputed history — which drives the progress denominator and
    // the Step button — still described the abandoned trajectory. The app
    // printed "Equilibrium reached" and disabled Step at a profile where a
    // player gained 4 by switching.
    const fc = runCtx ?? { payoffs, firstMover, shrinkStep, stepMode, allNE, committedNE };
    doStep(fc.payoffs, next, fc.firstMover, fc.shrinkStep, fc.allNE, fc.committedNE,
      (msg) => stepLogs.push(msg), () => {}, () => { next.running = false; }, fc.stepMode);

    simStateRef.current = next;
    setSimState(next);
    const nextPos = scrubPosRef.current + 1;
    scrubPosRef.current = nextPos;
    if (stepLogs.length > 0) setLogEntries(prev => [...prev, ...stepLogs]);
  };

  // A timer step's position, log lines and ref advance only once a commit carries it. Its
  // arrays are fresh, so identity is the test: a pause spread on top ({...next, running:false})
  // still carries it; a dropped step never commits and the next timer overwrites it.
  const pendingStepRef = useRef<{ next: SimState; pos: number; logs: string[] } | null>(null);
  useLayoutEffect(() => {
    const step = pendingStepRef.current;
    if (!step || simState.pathSegmentsA !== step.next.pathSegmentsA) return;
    pendingStepRef.current = null;
    simStateRef.current = simState;
    scrubPosRef.current = step.pos;
    if (step.logs.length > 0) setLogEntries((prev) => [...prev, ...step.logs]);
  }, [simState]);

  // Recursive play runner trigger
  useEffect(() => {
    if (!simState.running) return;

    const thin = thinHistoryRef.current;
    if (thin.length > 0 && scrubPosRef.current >= thin.length - 1) {
      setSimState(prev => ({ ...prev, running: false }));
      return;
    }

    const intervalMs = Math.max(30, Math.round(550 / speed));
    const timer = setTimeout(() => {
      const pos = scrubPosRef.current;
      const snaps = thinHistoryRef.current;
      if (snaps.length === 0 || pos >= snaps.length - 1) {
        setSimState(prev => ({ ...prev, running: false }));
        return;
      }
      const prev = simStateRef.current;
      const next: SimState = {
        ...prev,
        visitedPositions: [...prev.visitedPositions],
        ghostVisitedPositions: [...prev.ghostVisitedPositions],
        pathSegmentsA: prev.pathSegmentsA.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
        pathSegmentsB: prev.pathSegmentsB.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
        ghostPathSegmentsA: prev.ghostPathSegmentsA.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] })),
        ghostPathSegmentsB: prev.ghostPathSegmentsB.map((s): PathSegment => ({ ...s, xs: [...s.xs], ys: [...s.ys], zs: [...s.zs] }))
      };
      const stepLogs: string[] = [];
      const fc = runCtx ?? { payoffs, firstMover, shrinkStep, stepMode, allNE, committedNE };
      doStep(fc.payoffs, next, fc.firstMover, fc.shrinkStep, fc.allNE, fc.committedNE,
        (msg) => stepLogs.push(msg), () => {}, () => { next.running = false; }, fc.stepMode);
      // Invariant: a step never lands on a paused run. A pause queued before this timer fired
      // (zoom, Pause, exhausted history, the tour's first-find stop, a jump) may not have
      // rendered on a slow frame, so `prev` can still say running. So the step applies only if,
      // in update order, the state is still running on the step it was built from; its ref,
      // position and log advance in the layout effect above, only once a commit carries it.
      pendingStepRef.current = { next, pos: pos + 1, logs: stepLogs };
      setSimState((cur) => (cur.running && cur.stepCount === prev.stepCount ? next : cur));
    }, intervalMs);

    return () => clearTimeout(timer);
  }, [simState.running, simState.stepCount, speed]);

  // ── Authentication & Custom Game Handlers ──────────────────────────────────
  const handleLogout = () => {
    updateAuthToken(null);
    setUser(null);
    setUserCustomGames([]);
    setActivePreset('bos');
    setLogEntries(['Logged out successfully.']);
  };

  /**
   * Open the edit dialog for a saved game, prefilled with what it already says.
   *
   * Until now a saved game was write-once: the only way to fix a name, a
   * description or an option label was to delete the game and save it again,
   * which loses the id every explanation is keyed to.
   */
  /**
   * The record as it was when the Edit dialog opened. RED-APP-10/001: the
   * dialog used to PATCH every field, so two tabs editing DIFFERENT fields of
   * the same game clobbered each other (last writer wins per RECORD). Sending
   * only the fields that changed makes it last-writer-wins per FIELD, which is
   * what two people editing two things expect. Same-field races stay
   * last-writer-wins by design.
   */
  const editOriginalRef = useRef<{ name: string; description: string; row1: string; row2: string; col1: string; col2: string; a: string[]; b: string[] } | null>(null);
  const openEditGame = (game: any) => {
    beginEditDialogSession();
    setEditGameId(game.id);
    editOriginalRef.current = {
      name: game.name ?? '', description: game.description ?? '',
      row1: game.row1Label ?? '', row2: game.row2Label ?? '', col1: game.col1Label ?? '', col2: game.col2Label ?? '',
      a: game.colorTermsA ?? [], b: game.colorTermsB ?? [],
    };
    // The saved game IS one story: its five pieces load together, and the name
    // on screen is the SAVED name, not user typing — so it becomes the baseline
    // and Keep may replace it (director's decision) as long as the user leaves
    // it alone (STRUCT-REGEN-19/004).
    dispatchEditForm({
      type: 'story',
      boardKey: game.id,
      name: game.name ?? '',
      desc: game.description ?? '',
      labels: {
        row1: game.row1Label ?? '', row2: game.row2Label ?? '',
        col1: game.col1Label ?? '', col2: game.col2Label ?? '',
      },
      terms: { a: game.colorTermsA ?? [], b: game.colorTermsB ?? [] },
    });
    setEditError('');
    // A different game must never inherit another game's regen preview.
    regenGenerationRef.current += 1;
    regenControllerRef.current?.abort();
    regenInFlightRef.current = false;
    setRegen({ status: 'idle', preview: null, error: null, note: '', key: null });
    setIsEditModalOpen(true);
  };

  const handleEditGameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editGameId) return;
    if (editInFlightRef.current) return;
    // OPUS-REVIEW-DESKTOP17 F1: reads `deadSession`, not `editError &&
    // editErrorNeedsAuth` (that pair is reset by validation below, which is
    // exactly the hole this closes) — checked first, matching Save's
    // ordering, and persists across a close+reopen (N1).
    if (deadSession === 'edit') { beginNeedsAuthSignIn('edit'); return; }
    // CodeRabbit on #158 (outside-diff, 73e5fba): a silent no-op here left the
    // dialog open with no feedback if the token died (401) WHILE it was open —
    // the user edits and resubmits, canOwnGames is now false, and nothing
    // happens. Same shape as the Save preflight (handleSaveGameSubmit, below): surface the invitation.
    if (!canOwnGames) {
      setEditError('Sign in or create an account to save changes.');
      setEditErrorNeedsAuth(true);
      return;
    }
    if (!cleanText(editName)) { setEditError('Please enter a game name.'); setEditErrorNeedsAuth(false); return; }
    const orig = editOriginalRef.current;
    const same = (x: readonly string[], y: readonly string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
    const editPatchBody: Record<string, unknown> = { allowClear: true };
    const want = {
      name: cleanText(editName), description: cleanText(editDesc),
      row1Label: cleanText(editLabels.row1), row2Label: cleanText(editLabels.row2),
      col1Label: cleanText(editLabels.col1), col2Label: cleanText(editLabels.col2),
    };
    if (!orig || want.name !== orig.name) editPatchBody.name = want.name;
    if (!orig || want.description !== orig.description) editPatchBody.description = want.description;
    if (!orig || want.row1Label !== orig.row1) editPatchBody.row1Label = want.row1Label;
    if (!orig || want.row2Label !== orig.row2) editPatchBody.row2Label = want.row2Label;
    if (!orig || want.col1Label !== orig.col1) editPatchBody.col1Label = want.col1Label;
    if (!orig || want.col2Label !== orig.col2) editPatchBody.col2Label = want.col2Label;
    // Each colour-term array on its own: a tab that changed only B must not
    // resend a stale A (CodeRabbit, #126); the server pairs a lone array
    // against the stored other side.
    if (!orig || !same(editTerms.a, orig.a)) editPatchBody.colorTermsA = editTerms.a;
    if (!orig || !same(editTerms.b, orig.b)) editPatchBody.colorTermsB = editTerms.b;
    if (Object.keys(editPatchBody).length === 1) {
      // Nothing changed: no request, nothing to clobber, dialog just closes.
      setEditError('');
      cancelEditDialog();
      return;
    }
    editInFlightRef.current = true;
    setEditError('');
    setEditLoading(true);
    // CodeRabbit on #158 (outside-diff, 9a71dce): a late response from a
    // PREVIOUS dialog session (submitted, closed, reopened — possibly on a
    // different game) used to paint its error/needsAuth/loading into the
    // NEW session — a stale 401 could show a sign-in invitation over an
    // unrelated Edit attempt. Captured once, before any mutation this call
    // might make, so `finally` sees the same verdict as the response branch.
    const editSessionAtSubmit = editSessionRef.current;
    let staleSession = false;
    try {
      // STRUCT-DESKTOP-19: one client owns the credential, the deadline, the
      // body read and the session verdict; this site owns only the dialog's
      // own staleness (a close/reopen is a new session) and what each status
      // means for the FORM.
      const res = await api.request(`/api/games/${editGameId}`, {
        method: 'PATCH',
        // Only the fields that CHANGED since the dialog opened (RED-APP-10/001);
        // a cleared field is a change and goes out as '' under allowClear.
        // cleanText, not .trim() alone: RED-PUBLIC D (src/utils/textSafety.ts).
        json: editPatchBody,
        isStale: () => editSessionRef.current !== editSessionAtSubmit,
      });
      staleSession = res.stale;
      if (staleSession) return;
      const data = res.data;
      // A 2xx body is a successful write only when the backend's explicit
      // acknowledgement parsed as JSON. A captive portal or proxy can return
      // 200 with HTML, `{}`, or `{ success: false }`; none may consume the
      // one-shot explanation authorization or close this dialog as saved.
      if (res.kind !== 'response' || (res.ok && (!res.dataParsed || res.data?.success !== true))) {
        setEditError('Network error. Failed to update game.');
        setEditErrorNeedsAuth(false);
        return;
      }
      const savedGame = isSavedGameResponseRecord(data?.game) && data.game.id === editGameId
        ? data.game
        : null;
      if (res.ok && !savedGame) {
        setEditError('Network error. Failed to update game.');
        setEditErrorNeedsAuth(false);
        return;
      }
      if (res.ok) {
        // A successful PATCH only ever happens signed in for real — resolves
        // any dead-session state this dialog was carrying.
        setDeadSession((d) => (d === 'edit' ? null : d));
        setUserCustomGames((prev) => prev.map((g) => (g.id === editGameId ? savedGame : g)));
        setIsEditModalOpen(false);
        setLogEntries((prev) => [...prev, `✓ Updated "${savedGame.name}".`]);
        // The explanation was written about the OLD story, so it no longer
        // describes what the panel now says. A kept-scenario save goes one
        // step further than clearing: it regenerates from the fields as
        // submitted (the user may have rewritten the AI's draft in this
        // dialog), passed explicitly because scenarioForReport won't see the
        // update until the next render. Guard mirrors scenarioIsUsable so an
        // emptied-out form clears rather than triggering a fresh invention.
        if (consumeRegenExplanationAfterSave(
          { kind: 'edit', gameId: editGameId },
          editDialogSessionRef.current,
        )) {
          const labels = [editLabels.row1, editLabels.row2, editLabels.col1, editLabels.col2].map((l) => cleanText(l));
          const desc = cleanText(editDesc);
          if (labels.every(Boolean) || desc.split(/\s+/).length >= 12) {
            void fetchLlmExplanation(false, {
              name: cleanText(editName) || undefined,
              row1: labels[0] || undefined, row2: labels[1] || undefined,
              col1: labels[2] || undefined, col2: labels[3] || undefined,
              description: desc || undefined,
            });
          } else {
            setLlmEnvelope(null);
          }
        } else {
          setLlmEnvelope(null);
        }
      } else if (res.status === 404) {
        // RED-APP-9/001: the game this dialog is editing was already deleted
        // elsewhere (another tab/profile/device) — the server's 404 is
        // authoritative, so prune the phantom row and re-fetch rather than
        // just surfacing the error string and leaving the stale row in
        // place. The dialog itself is left OPEN (same as any other failed
        // submit) so the user can read the message and Cancel; by the time
        // they do, the underlying list is already correct — no reload
        // needed. If the deleted game was the one currently loaded on the
        // board, fall back the same way the Delete button already does
        // (handleLoadPreset('bos')) rather than leaving the matrix pointed
        // at a saved-game id that no longer resolves to anything.
        setUserCustomGames((prev) => prev.filter((g) => g.id !== editGameId));
        if (activePreset === editGameId) handleLoadPreset('bos');
        void refetchUserGames();
        setEditError('This game was deleted elsewhere; the list has been refreshed.');
        setEditErrorNeedsAuth(false);
      } else if (res.status === 409) {
        // RED-REGEN-8/002 + RED-APP-12/002: a 409 means another tab/device's
        // colour-term edit collided with this one. The server's own message
        // says "Reopen Edit to see the latest" — but the dialog's list was
        // never refetched, so a literal reopen showed the SAME stale chips
        // (same 409, forever) and, if it went through `openEditGame` at all,
        // stomped the user's own not-yet-saved description/labels/chips too.
        // Refetch here, in place, and merge in ONLY the side(s) the user has
        // not touched in THIS dialog session — never drop what they typed,
        // never silently resolve the collision by picking a winner.
        const sessionAtSubmit = editSessionRef.current;
        const rows = await refetchUserGames();
        // The dialog may have closed, reopened or moved to another game
        // meanwhile: then this continuation belongs to a dead session and must
        // change nothing (session token, not game id — a reopen of the same
        // game is a new session too). Also updates the OUTER `staleSession`
        // flag `finally` reads, or a session change during THIS second await
        // would still incorrectly clear the new session's editLoading.
        if (editSessionRef.current !== sessionAtSubmit) { staleSession = true; return; }
        const fresh = rows?.find((g) => g.id === editGameId);
        if (fresh && orig) {
          const freshA: string[] = fresh.colorTermsA ?? [];
          const freshB: string[] = fresh.colorTermsB ?? [];
          // Judge "untouched" against the terms as they are NOW, not as
          // captured before the await (a chip added during the refetch counts).
          const nowTerms = editFormRef.current.terms;
          const untouchedA = same(nowTerms.a, orig.a);
          const untouchedB = same(nowTerms.b, orig.b);
          const adoptedA = untouchedA && !same(freshA, orig.a);
          const adoptedB = untouchedB && !same(freshB, orig.b);
          // The terms as the dialog will hold them after this continuation:
          // adopted sides take the fresh value, the rest stay as they are NOW.
          const afterA = adoptedA ? freshA : nowTerms.a;
          const afterB = adoptedB ? freshB : nowTerms.b;
          if (adoptedA || adoptedB) {
            // OPUS-REVIEW-184/S3: its OWN action. `typedTerms` would have said the
            // user typed another device's chips, and `keptFieldsOf` now depends on
            // provenance being true.
            dispatchEditForm({ type: 'adoptedTerms', a: afterA, b: afterB });
            // Keep the mirror current before React re-renders (CodeRabbit CLI):
            // nothing below may read a pre-adoption snapshot.
            editFormRef.current = {
              ...editFormRef.current,
              terms: { a: afterA, b: afterB },
              provenance: { ...editFormRef.current.provenance, terms: 'adopted' },
            };
          }
          // Re-baseline only the side(s) just adopted — a side the user HAS
          // typed into keeps its OLD baseline, so the next Save still submits
          // their own edit as an explicit change (same-field races stay
          // last-writer-wins by design, matching the existing PATCH comment
          // above). Name/description/labels are untouched here: the 409
          // guard is scoped to colour terms (server.ts), and this dialog's
          // per-field diff already leaves any field the user never typed
          // into out of the next PATCH body regardless of this baseline.
          editOriginalRef.current = {
            ...orig,
            a: adoptedA ? freshA : orig.a,
            b: adoptedB ? freshB : orig.b,
          };
          const changed = [adoptedA && 'Player A', adoptedB && 'Player B'].filter(Boolean) as string[];
          // RED-REGEN-9/001: the adoption itself can create a chip-vs-chip
          // collision with the user's OWN chip (A "wolf" vs adopted B
          // "Wolf"), and the server keeps refusing (409) until one of them
          // goes — but a SECOND Save adopts nothing new, so the message used
          // to fall back to the server's generic "Reopen Edit" advice, which
          // RED-REGEN-8/002 already proved unhelpful. Name the colliding
          // phrase on every 409 while it is still there.
          // STRUCT-REGEN-19/010: the phrases just adopted were written against
          // ANOTHER device's description; this dialog may hold one the user
          // rewrote, or the AI's replacement from "Save this scenario with the
          // game". A chip that paints nothing is not silent anywhere else in
          // this app (RED-REGEN-14/002 / `regenDroppedNote`), and the app put
          // these chips here. Which ones paint is asked of `chipPaintStates`,
          // the same pass the chips and ColorCoded render from — never a second
          // rule — and the sentence is `orphanedNote`, the same one Keep uses.
          // OPUS-REVIEW-184/S2: judged against the FULL merged list this dialog
          // renders with — the chips PLUS the game's own option labels — because
          // the phrase that takes an adopted chip's colour is usually one of those
          // labels, and a plan built from the chips alone can never see it.
          // Composed exactly as `DescriptionEditor` and `keepFill` compose it.
          const live = editFormRef.current;
          const merged = mergeDescriptionTerms(
            dialogBaseColorTerms(live.labels), afterA, afterB, optionLabelTerms(live.labels),
          );
          const paints = chipPaintStates(live.desc, merged.a, merged.b);
          const stateOf = (t: string, side: 'a' | 'b') => paints[side].get(colorTermKey(t));
          // Only the sides the app itself just adopted: a chip the USER placed
          // that paints nothing is their own edit, and the chip already says so.
          // A chip neutralised by the OTHER player's option label is dropped from
          // `merged` by mergeDescriptionTerms, so `stateOf` is undefined — it
          // paints nothing either way and must not be silent (CodeRabbit, #184).
          const inert = (terms: readonly string[], side: 'a' | 'b') =>
            terms.filter((t) => (stateOf(t, side)?.state ?? 'absent') === 'absent');
          const shadowedOn = (terms: readonly string[], side: 'a' | 'b'): ShadowedChip[] =>
            terms.flatMap((t) => {
              const st = stateOf(t, side);
              return st && st.state === 'shadowed' ? [{ term: t, by: st.by, bySide: st.bySide }] : [];
            });
          const inertA = adoptedA ? inert(afterA, 'a') : [];
          const inertB = adoptedB ? inert(afterB, 'b') : [];
          const shadA = adoptedA ? shadowedOn(afterA, 'a') : [];
          const shadB = adoptedB ? shadowedOn(afterB, 'b') : [];
          // The same composer Keep uses, so the two paths cannot word this differently.
          const chipNote = regenDroppedNote(
            { a: [], b: [] }, { a: inertA, b: inertB }, { a: shadA, b: shadB }, 'this description',
          );
          const colliding = crossPlayerUserTerms(afterA, afterB);
          const collisionNote = colliding.length > 0
            ? `${colliding.map((t) => `"${t}"`).join(', ')} ${colliding.length === 1 ? 'is' : 'are'} highlighted for both players; one phrase can belong to only one player, so remove it from Player A or Player B, then save again.`
            : '';
          const orphanTail = chipNote ? ` ${chipNote}` : '';
          setEditError(
            changed.length > 0
              ? `Another device changed ${changed.join(' and ')}'s highlights; they are shown now — adjust and save again.${collisionNote ? ` ${collisionNote}` : ''}${orphanTail}`
              : collisionNote
                ? `Not saved: ${collisionNote}${orphanTail}`
                : (data.error || 'Failed to update game.'),
          );
          setEditErrorNeedsAuth(false);
        } else {
          setEditError(data.error || 'Failed to update game.');
          setEditErrorNeedsAuth(false);
        }
      } else {
        // RED-APP-7/001: a validly-signed but EXPIRED token dies mid-session
        // (the tab stayed open past AUTH_TOKEN_TTL_MS) without React ever
        // being told — `authToken` state kept the dead token, so the header
        // still read "Log out" and this dialog had no re-auth affordance at
        // all. Clearing it here on any 401 makes the app's own state agree
        // with the server's; the header flips to "Sign in".
        // RED-DESKTOP-15/001: the invitation render now follows THIS actual
        // 401, not `!authToken` — a local owner's token is always falsy, so
        // that predicate fired for every failure reason, not just this one.
        // OPUS-REVIEW-DESKTOP16 N3 / STRUCT-DESKTOP-19: the verdict comes from
        // the ONE client, which already applied the stale-token rule and
        // cleared the session if that was the right thing to do.
        // `unauthorized`, not `sessionDied`: the gate asks whether the SERVER
        // demanded an account, which it does whether or not this request
        // carried a token — a signed-out desktop user's 401 must still offer
        // the way in (e2e §78's close-and-reopen block).
        const wasAuthFailure = res.unauthorized;
        setEditError(data.error || 'Failed to update game.');
        setEditErrorNeedsAuth(wasAuthFailure);
        // OPUS-REVIEW-DESKTOP17 F1: the gate reads THIS, never reset by a
        // later validation branch the way editErrorNeedsAuth is.
        if (wasAuthFailure) setDeadSession('edit');
      }
    } catch {
      // Defensive net: the client reports a connection failure, never throws.
      staleSession = editSessionRef.current !== editSessionAtSubmit;
      if (staleSession) return;
      setEditError('Network error. Failed to update game.');
      setEditErrorNeedsAuth(false);
    } finally {
      // The shared client also reports stale when auth/mode context changes.
      // The synchronous write owner belongs to this request and is always
      // released when it settles. Loading belongs to the dialog session: a
      // genuinely newer session owns its own UI state and must not be touched.
      editInFlightRef.current = false;
      if (!staleSession || editSessionRef.current === editSessionAtSubmit) {
        setEditLoading(false);
      }
    }
  };

  // RED-APP-11/003: one request per game at a time. A rapid double-click
  // while offline fired two DELETEs and stacked two identical blocking
  // alerts; the ref decides synchronously, the state disables the button.
  const deletingGamesRef = useRef<Set<string>>(new Set());
  const [deletingGameIds, setDeletingGameIds] = useState<string[]>([]);
  /**
   * RED-APP-12/001(e): deleting a row removed the focused Delete button and
   * left keyboard focus on <body>. Focus moves to the neighbouring row's first
   * control, else the list's own landmark.
   */
  const focusAfterRowRemoved = (rowEl: HTMLElement | null) => {
    const neighbour = (rowEl?.nextElementSibling ?? rowEl?.previousElementSibling) as HTMLElement | null;
    // The landmark the row lived in (the sidebar list, or the menu drawer's
    // list — CodeRabbit on #141: a drawer deletion must not hand focus to
    // the page underneath the still-open drawer), read before it is gone.
    const landmark = rowEl?.closest('[data-focus-fallback]')?.getAttribute('data-focus-fallback') ?? 'saved-games';
    requestAnimationFrame(() => {
      const target = (neighbour && neighbour.isConnected ? neighbour.querySelector<HTMLElement>('button') : null)
        ?? firstVisible(`[data-focus-fallback="${landmark}"] button, [data-focus-fallback="${landmark}"]`)
        ?? firstVisible('[data-focus-home]');
      target?.focus();
    });
  };
  const handleDeleteGame = async (gameId: string, rowEl: HTMLElement | null = null) => {
    if (!canOwnGames) return;
    if (deletingGamesRef.current.has(gameId)) return;
    deletingGamesRef.current.add(gameId);
    setDeletingGameIds(Array.from(deletingGamesRef.current));
    try {
      // STRUCT-DESKTOP-19: the client captures the token AND the request
      // context before the fetch, reads the body, and only then reports
      // `stale` — so this handler no longer keeps its own copies of either.
      const res = await api.request(`/api/games/${gameId}`, { method: 'DELETE' });
      // RED-DESKTOP-18/001: a DELETE that was in flight under a PREVIOUS
      // context (the user signed out and back in as a different account, or
      // switched database mode, while it was held) is not this context's
      // business, whatever it says: its 401 used to alert "Invalid or
      // expired session." to the account that is validly signed in, and
      // refreshing the list from here would run this handler's stale closure
      // (the OLD token, the OLD mode's server) — a 401 there cleared the
      // current account's list; a 404 there would load the other mode's
      // rows. Discard it outright, exactly as Save/Edit skip a stale-session
      // response; `finally` still releases the row's deleting state.
      if (res.stale) return;
      // RED-DESKTOP-20/002: `ok` alone is not proof that the backend
      // processed the delete. A captive portal can answer DELETE with 200
      // HTML; the account client exposes that as `dataParsed: false`. Match
      // Save/Edit's contract and leave the row in place unless a successful
      // response also carried the backend's JSON acknowledgement.
      if (res.kind !== 'response' || (res.ok && (!res.dataParsed || res.data?.success !== true))) {
        alert('Network error. Failed to delete game. Check your connection and try again.');
        return;
      }
      if (res.ok) {
        setUserCustomGames(prev => prev.filter(g => g.id !== gameId));
        if (activePreset === gameId) {
          handleLoadPreset('bos');
        }
        setLogEntries(prev => [...prev, `🗑 Deleted custom game.`]);
        focusAfterRowRemoved(rowEl);
      } else if (res.status === 404) {
        // RED-APP-9/001: clicking Delete on a game someone else already
        // deleted used to re-alert "Game not found." forever — the row was
        // never removed from `userCustomGames`, so the exact same phantom
        // reappeared the instant the alert was dismissed. The server's 404
        // is authoritative here: prune it and re-fetch, same fallback as a
        // normal successful delete if it was the active game.
        setUserCustomGames(prev => prev.filter(g => g.id !== gameId));
        if (activePreset === gameId) {
          handleLoadPreset('bos');
        }
        void refetchUserGames();
        focusAfterRowRemoved(rowEl);
        alert('This game was deleted elsewhere; the list has been refreshed.');
      } else {
        // RED-APP-7/001: same dead-token cleanup as Save/Edit — an expired
        // token must not keep asserting "signed in" (header, Save/Edit's own
        // re-auth affordances) after the server has stopped honoring it.
        // OPUS-REVIEW-DESKTOP16 N3/N4: routed through the shared helper (also
        // used by GET/POST/PATCH); the server now answers this case with the
        // same "Invalid or expired session." wording the other three routes
        // use (server.ts's DELETE handler, was "Unauthorized access.").
        // STRUCT-DESKTOP-19: the client reads the body BEFORE judging
        // staleness (the context can move on during that second await —
        // CodeRabbit CLI on #169's fix) and applies the dead-session rule
        // only after that gate, which is exactly the ordering
        // OPUS-REVIEW-169/A required: a gate placed AFTER the token is
        // cleared can never fire, and the legitimate "Invalid or expired
        // session." alert then never showed.
        alert(res.data.error || 'Failed to delete game.');
      }
    } catch {
      // RED-APP-10/003: offline, the click used to do nothing visible at all.
      // The alert IS the report (no console noise: Save/Edit report the same
      // way) — the client reports a connection failure rather than throwing,
      // so this is now a defensive net for an unexpected throw above.
      alert('Network error. Failed to delete game. Check your connection and try again.');
    } finally {
      deletingGamesRef.current.delete(gameId);
      setDeletingGameIds(Array.from(deletingGamesRef.current));
    }
  };

  // Stale-note guard: reopening the save modal should not resurrect the
  // outcome line from a generation done minutes ago.
  useEffect(() => {
    if (isSaveModalOpen) setGenerateNote('');
    // Both dialogs closed without saving: a later unrelated save or edit must
    // not fire the kept-scenario regeneration. The sign-in detour is the
    // exception — the save modal closes for auth and comes back to finish the
    // same save, so the flag rides along with resumeSaveAfterAuthRef (and,
    // RED-APP-7/001, the same for the Edit dialog's own detour and
    // resumeEditAfterAuthRef). (A successful submit consumes the flag itself
    // before closing, so this only ever cancels.)
    else if (!isEditModalOpen && !resumeSaveAfterAuthRef.current && !resumeEditAfterAuthRef.current) {
      regenExplanationAfterSaveRef.current = null;
      saveDialogSessionRef.current = null;
      editDialogSessionRef.current = null;
    }
  }, [isSaveModalOpen, isEditModalOpen]);

  // Regen preview reset: BOTH dialogs closed (not the sign-in detour, which
  // must preserve an in-progress preview exactly like it preserves the typed
  // fields) means any in-flight or ready regen belongs to a dialog that no
  // longer exists. Bumping the generation here — not just on the next open —
  // is what makes a slow response land nowhere even if the SAME game's Edit
  // dialog is reopened before the response arrives (a fresh open bumps again
  // regardless, so this is redundant-but-cheap insurance for the gap between
  // close and reopen).
  useEffect(() => {
    if (!isSaveModalOpen && !isEditModalOpen && !resumeSaveAfterAuthRef.current && !resumeEditAfterAuthRef.current) {
      regenGenerationRef.current += 1;
      regenControllerRef.current?.abort();
      regenInFlightRef.current = false;
      setRegen({ status: 'idle', preview: null, error: null, note: '', key: null });
    }
  }, [isSaveModalOpen, isEditModalOpen]);

  /**
   * Roll a fresh random game with the chosen equilibrium structure, put it on
   * the board, then ask the AI to invent a scenario for it (the same
   * omit-the-scenario request "New AI scenario" uses) and prefill the save
   * form with the invention. The matrix is applied BEFORE the model call and
   * kept even if that call fails — the game is real either way; only the
   * story is best-effort.
   *
   * THE FORM PREFILL NEVER DESTROYS TYPED TEXT (RED-APP-4, round 4). This used
   * to overwrite `saveName`/`saveDesc`/`saveLabels` unconditionally on every
   * successful call, with no guard for whether the user had already typed
   * into the very form Generate sits inside — reproduced 1/1 against the live
   * site: type a name/description/labels by hand, click Generate once, and
   * they were gone with no undo. The invented story is now applied ONLY when
   * every one of those six fields is either still empty, or still holds
   * exactly what a PRIOR Generate call itself wrote (a re-roll recognising its
   * own earlier output is fine to replace) — never text the user typed. If
   * any field has been hand-edited, none of the six are touched; the matrix
   * still rolls (it was never the field this defect was about), and the note
   * says so instead of silently doing nothing.
   */
  const handleGenerateGame = async () => {
    if (generateGameInFlightRef.current || saveInFlightRef.current || saveLoading) return;
    generateGameInFlightRef.current = true;
    const myGeneration = (generateGameGenerationRef.current += 1);
    // Abort any request a PREVIOUS Generate session left pending (its Cancel
    // path could not abort what did not exist yet), then own this one.
    generateControllerRef.current?.abort();
    const generateController = new AbortController();
    generateControllerRef.current = generateController;
    setGenerateLoading(true);
    setGenerateNote('');
    setSaveError('');
    // A new matrix is a new Save-dialog story. Even if the user later returns
    // to the old payoffs, the prefill that earned a refresh is no longer this
    // dialog session's story.
    beginSaveDialogSession();
    // Same reasoning as handleLoadPreset: a fresh matrix makes any per-cell
    // rejected-comma hint stale (CodeRabbit, this branch).
    setPayoffInputHint(null);
    // Generate rolls a NEW MATRIX — any regen preview (or in-flight regen
    // request) was for the OLD one and must not survive it, same as the
    // dialog-close reset above. The button itself is also hidden while
    // generateLoading (see the JSX), so this only ever clears a preview
    // that was already sitting there from before this click.
    regenGenerationRef.current += 1;
    regenControllerRef.current?.abort();
    regenInFlightRef.current = false;
    setRegen({ status: 'idle', preview: null, error: null, note: '', key: null });
    const g = generateRandomGame(generateKind);
    // Mirror handleLoadPreset: board payoffs, their editable string twins,
    // preset highlight off, sim rebuilt from the start point.
    setActivePreset('custom');
    // Both halves through the SAME commit function. Writing payoffs as raw
    // numbers and rawPayoffs as String(v) left the two agreeing only while every
    // incoming value already satisfied v === clamp(-100,100,r3(v)) — an invariant
    // enforced in server.ts, on the far side of an HTTP boundary. A game saved
    // before that clamp existed would make blur silently rewrite the matrix.
    const gc = commitPayoffs(g);
    setPayoffs(gc);
    setRawPayoffs(rawOf(gc));
    handleReset();
    // RED-REGEN-13/001 + OPUS-REVIEW-171/N1: the board is now `gc`. Text the
    // form holds for the OLD board is stale — unless the user typed or edited it
    // (the all-or-nothing safety rule below keeps that and the note says so).
    // Decided HERE, before the report call, so what the form keeps never
    // depends on whether that call succeeds; and keyed on `gc` (what is on the
    // board), not `g`.
    const boardKey = boardKeyOf(gc);
    // `keepUserText` is the all-or-nothing judgement; the reducer applies it.
    // Generated (or empty) text was written for the OLD board, so all six fields
    // go, option names included (CodeRabbit on #171: a P2 save with P1's option
    // names otherwise). The user's own text stays and now belongs to THIS board,
    // so a close-and-reopen keeps it (CodeRabbit on #171) — and a failed or
    // pending report request changes nothing about either.
    const keepUserText = !generatedFillIsSafe(saveFormRef.current, lastGeneratedFillRef.current, boardLabelsIfAppsOwn(saveFormRef.current));
    // OPUS-REVIEW-184/NIT: the LIVE form, not this render's closure — every other
    // read in this handler uses the ref for the reason at saveFormRef's declaration.
    if (saveFormRef.current.boardKey !== boardKey && !keepUserText) lastGeneratedFillRef.current = null;
    const boardAction = { type: 'boardChanged', boardKey, keepUserText } as const;
    // STRUCT-REGEN-19/006: how many of the user's colour highlights this click
    // discards, asked of the REDUCER (which decides it) rather than re-derived
    // here — a second copy of that decision is how the note came to be silent
    // about the one thing it destroys. `saveFormReducer` is pure, so running it
    // to read the answer costs nothing and cannot drift from the dispatch below.
    const chipsBefore = saveFormRef.current.terms.a.length + saveFormRef.current.terms.b.length;
    const afterBoard = saveFormReducer(saveFormRef.current, boardAction);
    const chipsRemoved = chipsBefore - (afterBoard.terms.a.length + afterBoard.terms.b.length);
    dispatchSaveForm(boardAction);
    const kindLabel = generateKind === 'mixed' ? 'mixed-strategy' : 'pure-strategy';
    let generateClearReportTimeout: (() => void) | null = null;
    try {
      const { promise, clear: clearNow } = fetchWithTimeout(getApiUrl('/api/report'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payoffs: g }),
      }, generateController);
      generateClearReportTimeout = clearNow;
      const res = await promise;
      if (!res.ok) throw new Error(String(res.status));
      const env = (await res.json()) as ReportEnvelope;
      if (myGeneration !== generateGameGenerationRef.current) return;
      // Prefill only from a validated invention — an unvalidated story could
      // contradict the very equilibria the user just asked for.
      const sc = envelopeIsTrustworthy(env) ? env.report?.suggestedScenario : null;
      if (sc) {
        const gen: GeneratedFill = {
          name: (sc.name ?? '').slice(0, 40),
          desc: (sc.description ?? '').slice(0, 800),
          row1: sc.row1 ?? '', row2: sc.row2 ?? '',
          col1: sc.col1 ?? '', col2: sc.col2 ?? '',
        };
        // Read the LIVE form values, not this closure's — the user may have
        // typed during the await above (see the doc comment on saveFormRef).
        const safe = generatedFillIsSafe(saveFormRef.current, lastGeneratedFillRef.current, boardLabelsIfAppsOwn(saveFormRef.current));
        if (safe) {
          dispatchSaveForm({
            type: 'story',
            boardKey,
            name: gen.name,
            desc: gen.desc,
            labels: { row1: gen.row1, row2: gen.row2, col1: gen.col1, col2: gen.col2 },
          });
          lastGeneratedFillRef.current = gen;
          // A `story` clears the chips too, and this branch can be reached with
          // chips still on the form: `keepUserText` was decided BEFORE the report
          // call, and the user may have cleared their text during it, so the
          // reconcile above kept the chips and this fill is about to take them.
          // Read the live ref (that is what it is for) rather than trusting the
          // count taken at reconcile time — a note that undercounts is the same
          // silence STRUCT-REGEN-19/006 removed.
          setGenerateNote(renderGenerateNote(generateKind, { outcome: 'filled' },
            chipsRemoved + saveFormRef.current.terms.a.length + saveFormRef.current.terms.b.length));
        } else {
          // STRUCT-REGEN-19/008: what the sentence may claim it kept is read
          // off the form model itself, live, at the moment the note is printed
          // — never a fixed list of all four fields.
          setGenerateNote(renderGenerateNote(
            generateKind, { outcome: 'kept', kept: keptFieldsOf(saveFormRef.current) }, chipsRemoved));
        }
      } else {
        setGenerateNote(renderGenerateNote(generateKind, { outcome: 'unavailable' }, chipsRemoved));
      }
      setLogEntries((prev) => [...prev, `✓ Generated a random game with a ${kindLabel} equilibrium.`]);
    } catch {
      // An aborted request is a cancelled one, not a failure: its response is
      // stale by construction (cancellation bumped the generation first), so
      // the staleness gate below drops it silently — same contract as the
      // regen catch path.
      if (myGeneration !== generateGameGenerationRef.current) return;
      setGenerateNote(renderGenerateNote(generateKind, { outcome: 'unavailable' }, chipsRemoved));
      setLogEntries((prev) => [...prev, `✓ Generated a random game with a ${kindLabel} equilibrium (AI description unavailable).`]);
    } finally {
      // CodeRabbit: the timeout must stay armed through the BODY read too —
      // headers can arrive and then stall; clear() belongs in finally, past
      // every exit (success, throw, and the staleness returns).
      generateClearReportTimeout?.();
      if (myGeneration === generateGameGenerationRef.current) {
        generateGameInFlightRef.current = false;
        setGenerateLoading(false);
      }
    }
  };

  /**
   * RED-DESKTOP-17/002: `localConfirmed` is the ONLY way past the needs-auth
   * gate below — set by the "Save on this device instead" button, which
   * calls this directly (bypassing the gate on purpose: clicking it IS the
   * decision the gate exists to require). `e` is null on that path (no form
   * event to prevent); the ordinary submit passes its real FormEvent.
   */
  const handleSaveGameSubmit = async (e: React.FormEvent | null, opts?: { localConfirmed?: boolean }) => {
    e?.preventDefault();
    // Refs close both same-tick windows before either loading state renders.
    // Save and Generate must never own and rewrite this form concurrently.
    if (saveInFlightRef.current || generateGameInFlightRef.current) return;
    const localConfirmed = opts?.localConfirmed ?? false;
    // OPUS-REVIEW-DESKTOP17 F1: reads `deadSession`, not `saveError &&
    // saveErrorNeedsAuth` (that pair is reset by the empty-name check below,
    // which is exactly the hole this closes) — persists across a close+
    // reopen (N1). `localConfirmed` is the one deliberate bypass.
    if (!localConfirmed && deadSession === 'save') { beginNeedsAuthSignIn('save'); return; }
    if (!cleanText(saveName)) {
      setSaveError('Please enter a game name.');
      setSaveErrorNeedsAuth(false);
      return;
    }
    // Signed out: don't send a doomed request whose 401 surfaces as the
    // baffling "Invalid or expired session." — say what to actually do.
    // The banner renders this case as an invitation with a Sign In button,
    // not an error (see the saveErrorNeedsAuth branch at the saveError render).
    if (!canOwnGames) {
      setSaveError('Sign in or create an account to save this game.');
      setSaveErrorNeedsAuth(true);
      return;
    }
    saveInFlightRef.current = true;
    setSaveError('');
    setSaveLoading(true);
    // RED-APP-9/002: minted ONCE per save attempt and reused on every retry
    // (a dropped response after the server already wrote the row must not
    // read as "a new save" the second time) — see the ref's own doc comment.
    if (!saveRequestIdRef.current) saveRequestIdRef.current = crypto.randomUUID();
    const clientRequestId = saveRequestIdRef.current;
    // CodeRabbit on #158 (outside-diff, 9a71dce): a late response from a
    // PREVIOUS dialog session (submitted, closed, reopened) used to paint
    // its error/needsAuth/loading into the NEW session — a stale 401 could
    // now show a sign-in invitation over an unrelated Save attempt.
    // Captured once, at the moment the outcome is known, so the success
    // branch's own `saveRequestIdRef.current = null` (below) cannot flip
    // this verdict for `finally`.
    let staleSession = false;
    // OPUS-REVIEW-DESKTOP17 F1/N2 reads this below: the token the request
    // ACTUALLY attached, reported back by the client rather than re-read.
    let requestToken: string | null = null;
    try {
      const res = await api.request('/api/games', {
        method: 'POST',
        // `saveRequestIdRef` is reset on every fresh open (and on success), so
        // a mismatch means this response belongs to a session already gone.
        isStale: () => saveRequestIdRef.current !== clientRequestId,
        json: {
          // cleanText, not .trim() alone: RED-PUBLIC D — see the matching
          // comment in handleEditGameSubmit above.
          name: cleanText(saveName),
          description: cleanText(saveDesc),
          payoffs,
          row1Label: cleanText(saveLabels.row1),
          row2Label: cleanText(saveLabels.row2),
          col1Label: cleanText(saveLabels.col1),
          col2Label: cleanText(saveLabels.col2),
          // The user's own highlights. Deliberately NOT part of the scenario
          // sent to the model — they colour this description and nothing else.
          colorTermsA: saveTerms.a,
          colorTermsB: saveTerms.b,
          clientRequestId
        },
      });
      requestToken = res.requestToken;
      staleSession = res.stale;
      if (staleSession) return;
      const data = res.data;
      // A 2xx body is a successful write only when the backend's explicit
      // acknowledgement parsed as JSON. A captive portal or proxy can return
      // 200 with HTML, `{}`, or `{ success: false }`; none may consume the
      // one-shot explanation authorization or close this dialog as saved.
      if (res.kind !== 'response' || (res.ok && (!res.dataParsed || res.data?.success !== true))) {
        setSaveError('Network error. Failed to save game.');
        setSaveErrorNeedsAuth(false);
        return;
      }
      // CodeRabbit on #189 (outside-diff, 25dfd6a): shape alone is not
      // identity. The server echoes the submitted clientRequestId in the row
      // it wrote (server.ts:4404), so a successful response for a DIFFERENT
      // game must not be appended or spend this session's authorization —
      // the same identity rule Edit applies via `data.game.id === editGameId`.
      const savedGame = isSavedGameResponseRecord(data?.game) && data.game.clientRequestId === clientRequestId
        ? data.game
        : null;
      if (res.ok && !savedGame) {
        setSaveError('Network error. Failed to save game.');
        setSaveErrorNeedsAuth(false);
        return;
      }
      if (res.ok) {
        // A successful POST only ever happens signed in for real, or via the
        // explicit device choice — resolves any dead-session state this
        // dialog was carrying.
        setDeadSession((d) => (d === 'save' ? null : d));
        // This attempt is done (successfully) — the NEXT Save Preset click
        // is a new attempt and must mint its own id, not reuse this one.
        saveRequestIdRef.current = null;
        setUserCustomGames(prev => [...prev, savedGame]);
        setActivePreset(savedGame.id);
        // Kept-scenario saves rewrite the explanation in the story's terms.
        // Values captured from the submitted form (the user may have edited
        // the prefill) BEFORE the field clears below. The usability guard
        // mirrors the server's scenarioIsUsable — four labels or a real
        // description — because sending an unusable scenario would trigger a
        // fresh invention, the opposite of "use what I just saved".
        if (consumeRegenExplanationAfterSave(
          { kind: 'save', payoffs },
          saveDialogSessionRef.current,
        )) {
          const labels = [saveLabels.row1, saveLabels.row2, saveLabels.col1, saveLabels.col2].map((l) => cleanText(l));
          const desc = cleanText(saveDesc);
          const usable = labels.every(Boolean) || desc.split(/\s+/).length >= 12;
          if (usable) {
            void fetchLlmExplanation(false, {
              name: cleanText(saveName) || undefined,
              row1: labels[0] || undefined, row2: labels[1] || undefined,
              col1: labels[2] || undefined, col2: labels[3] || undefined,
              description: desc || undefined,
            });
          }
        }
        setIsSaveModalOpen(false);
        // Blank form, no board, no chips, no name baseline — one action
        // (RED-REGEN-13/001, STRUCT-REGEN-19/001).
        dispatchSaveForm({ type: 'saved' });
        // The fields are blank again, so any earlier Generate fill is spent —
        // the empty-field branch of handleGenerateGame's guard already covers
        // this, but clearing the ref too keeps it from describing content that
        // no longer exists.
        lastGeneratedFillRef.current = null;
        // OPUS-REVIEW-DESKTOP17 F1/N2: derived from where the request
        // ACTUALLY went (`requestToken`, captured before the fetch) rather
        // than from `localConfirmed` — a request with no Authorization
        // header always lands under local-owner regardless of which button
        // sent it, and `localConfirmed` alone could describe a save that,
        // in a rotated-token edge case, actually landed under the account.
        setLogEntries(prev => [...prev, (!requestToken && isElectron && dbMode === 'local')
          ? `✓ Saved custom game "${savedGame.name}" to this device's local library — sign in to move it to your account.`
          : `✓ Saved custom game "${savedGame.name}" successfully!`]);
      } else {
        // RED-APP-7/001: same dead-token cleanup as Edit/Delete — see that
        // comment. `authToken` was truthy but dead, so this branch's own
        // `saveError` text ("Invalid or expired session.") used to always
        // take the bare-rose-error render below rather than the friendly
        // invitation one, even though its own wording is exactly the case
        // that branch exists for.
        // RED-DESKTOP-15/001: the invitation now follows THIS actual 401,
        // not `!authToken` — a local owner's token is always falsy, so that
        // predicate fired for every failure reason (network, validation),
        // not just an expired session.
        // OPUS-REVIEW-DESKTOP16 N3 / STRUCT-DESKTOP-19: the verdict comes
        // from the ONE client, which already applied the stale-token rule and
        // cleared the session if that was the right thing to do.
        // `unauthorized`, not `sessionDied`: the gate asks whether the SERVER
        // demanded an account, which it does whether or not this request
        // carried a token — a signed-out desktop user's 401 must still offer
        // the way in (e2e §78's close-and-reopen block).
        const wasAuthFailure = res.unauthorized;
        setSaveError(data.error || 'Failed to save game.');
        setSaveErrorNeedsAuth(wasAuthFailure);
        // OPUS-REVIEW-DESKTOP17 F1: the gate reads THIS, never reset by a
        // later validation branch the way saveErrorNeedsAuth is.
        if (wasAuthFailure) setDeadSession('save');
      }
    } catch {
      // Defensive net: the client reports a connection failure, never throws.
      staleSession = saveRequestIdRef.current !== clientRequestId;
      if (staleSession) return;
      setSaveError('Network error. Failed to save game.');
      setSaveErrorNeedsAuth(false);
    } finally {
      // `res.stale` can mean the auth/mode context changed, not only that this
      // Save session was retired. Release the controls when this request still
      // owns them; success is non-stale even though it clears the id above.
      if (!staleSession || saveRequestIdRef.current === clientRequestId) {
        saveInFlightRef.current = false;
        setSaveLoading(false);
      }
    }
  };

  /**
   * "Regenerate scenario" — ask the model for a NEW description + option
   * labels + colour labelling for the SAME payoff matrix, from either dialog.
   * Never persists anything; never touches the six form fields itself (only
   * `keepRegen` does that, and only on Keep). See the `regen` state's own
   * doc comment above for the staleness/idempotence machinery this leans on.
   */
  const handleRegenerateScenario = async (key: RegenKey) => {
    // Idempotent double-click / Enter-repeat: same tick, so a ref (not state,
    // which would not have committed yet) is the only thing that can gate it.
    if (regenInFlightRef.current) return;
    regenInFlightRef.current = true;
    const myGen = (regenGenerationRef.current += 1);
    setRegen({ status: 'loading', preview: null, error: null, note: REGEN_ANNOUNCE.loading, key });

    const requestPayoffs = key.kind === 'edit'
      ? userCustomGames.find((g) => g.id === key.gameId)?.payoffs
      : key.payoffs;
    if (!requestPayoffs) {
      // The game vanished (deleted from another tab, say) between opening
      // the dialog and clicking Regenerate. BLUE-LOOP-REGEN-21: this used to
      // reuse 'network', which blamed the scenario service for a row that was
      // deleted — reproduced at the UI on the documented Save-Changes-404
      // path, which prunes the row and leaves this dialog open.
      if (myGen === regenGenerationRef.current) {
        regenInFlightRef.current = false;
        setRegen({ status: 'error', preview: null, error: 'game-gone', note: REGEN_ERROR_MESSAGES['game-gone'](), key });
      }
      return;
    }
    // `current`: the DIALOG'S live fields (not the last-saved record), sent
    // ONLY so the server can avoid repeating this exact story — never used
    // to shape the prompt beyond that, and never persisted by this route.
    const current = key.kind === 'edit'
      ? { name: cleanText(editName), description: cleanText(editDesc) }
      : { name: cleanText(saveName), description: cleanText(saveDesc) };

    const controller = new AbortController();
    regenControllerRef.current = controller;
    const { promise, clear } = fetchWithTimeout(getApiUrl('/api/scenario/regenerate'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payoffs: requestPayoffs, current }),
    }, controller);

    let status: number | null = null;
    // `failure` is read by `regenErrorFromResponse`: a 200 with `scenario:null`
    // is a retriable draw failure or a persistent no-credentials server, and
    // only this field tells them apart (RED-REGEN-21/002).
    // `error`/`failure` are `unknown`, not `string`: this object comes from
    // `res.json()`, so nothing has checked its shape. Declaring `error: string`
    // told the type system a lie and hid the missing guard on the one template
    // that interpolates it (BLUE-LOOP-REGEN-21) — `serverSaid` now checks it.
    let body: { scenario?: RegenPreview | null; error?: unknown; failure?: unknown } | null = null;
    let caught: unknown = null;
    try {
      const res = await promise;
      status = res.status;
      body = await res.json().catch(() => null);
    } catch (err) {
      caught = err;
    } finally {
      clear();
    }

    // Staleness: a later click/open/close bumped the generation, OR the
    // dialog now shows a different game than this request was for (Edit A
    // -> Escape -> Edit B; or the Save dialog's matrix changed under it via
    // Generate), OR — the fallback a bare generation check would miss —
    // BOTH dialogs are now closed, so there is no current game at all.
    // `regenCurrentKeyRef.current` is `null` in exactly that case, and
    // `regenResponseIsCurrent` requires an actual `RegenKey` to compare
    // against, so a `null` here must drop the response rather than default
    // to "current" (defaulting to `key` itself would make every response
    // trivially match its own request, defeating the check precisely when
    // the dialog has closed). Drop entirely — no note, no state change.
    const currentKey = regenCurrentKeyRef.current;
    if (!currentKey || !regenResponseIsCurrent({
      myGen, currentGen: regenGenerationRef.current, requestKey: key, currentKey,
    })) {
      if (myGen === regenGenerationRef.current) regenInFlightRef.current = false;
      return;
    }
    regenInFlightRef.current = false;

    const cleaned = status === 200 && body?.scenario ? cleanPreview(body.scenario) : null;
    // A draw that did not survive the trust boundary (a non-ours upstream can
    // send any JSON) has no story to show: route it to the honest transient
    // kind instead of rendering an empty preview card or throwing here.
    if (cleaned && previewIsUsable(cleaned)) {
      setRegen({ status: 'ready', preview: cleaned, error: null, note: REGEN_ANNOUNCE.ready, key });
    } else {
      const kind = regenErrorFromResponse(status, body ?? null, caught);
      setRegen({ status: 'error', preview: null, error: kind, note: REGEN_ERROR_MESSAGES[kind](body?.error), key });
    }
  };

  /** Keep: fill the dialog's form fields from the preview. Persisting is
   *  still the existing Save / Save Changes submit — nothing here writes to
   *  the server, so every clamp/cleanText/cleanLabels/cleanColorTerms the
   *  submit already runs still applies unchanged. */
  const keepRegen = (key: RegenKey) => {
    // STRUCT-REGEN-19/003c: only the session the draw was made for may Keep it.
    if (!regen.preview || !regen.key || !regenKeyEquals(regen.key, key)) return;
    const baseline = key.kind === 'edit' ? editForm.nameBaseline : saveForm.nameBaseline;
    const liveName = key.kind === 'edit' ? editName : saveName;
    const replaceName = shouldReplaceName(liveName !== baseline);
    // The user's EXISTING chips for whichever dialog Keep is running in — Keep
    // never destroys them (RED-REGEN/001); `keepFill` only ADDS any actor
    // nouns the draw itself supplies.
    const existingTerms = key.kind === 'edit' ? editTerms : saveTerms;
    const kept = keepFill(regen.preview, replaceName, existingTerms);
    if (key.kind === 'edit') {
      // One story, one action — the name baseline moves with it, exactly as in
      // the save branch below (STRUCT-REGEN-19/001, /004).
      dispatchEditForm({
        type: 'story',
        boardKey: editGameId ?? '',
        name: kept.name,
        desc: kept.desc,
        labels: kept.labels,
        terms: kept.terms,
      });
    } else {
      // One story, one action — the name baseline moves with it, so the two
      // can never drift (STRUCT-REGEN-19/001).
      dispatchSaveForm({
        type: 'story',
        boardKey: boardKeyOf(payoffs),
        name: kept.name,
        desc: kept.desc,
        labels: kept.labels,
        terms: kept.terms,
      });
      // OPUS-REVIEW-171/N1: a kept draw is GENERATED text, not the user's own —
      // "…or generate a new game" may replace it (unedited) exactly as it may
      // replace its own previous fill, instead of keeping a story written for
      // the old board and telling the user it was "text you'd already typed".
      lastGeneratedFillRef.current = {
        // ONLY what the Keep itself wrote. `kept.name` is undefined exactly when
        // the user had typed the name (`shouldReplaceName(liveName !== baseline)`
        // is false in that case and only that case), and the old fallback put the
        // USER's text in here — telling the next Generate that the app had written
        // it, so the all-or-nothing rule let a fresh fill overwrite a hand-typed
        // name. That is RED-APP-4 re-opened through a door it does not watch
        // (STRUCT-REGEN-19/007, live: "My careful title" -> "Trail Watch").
        // '' is the right record: this ref answers "did the APP write this?", and
        // for that field the answer is no.
        name: kept.name ?? '',
        desc: kept.desc,
        row1: kept.labels.row1, row2: kept.labels.row2, col1: kept.labels.col1, col2: kept.labels.col2,
      };
    }
    // RED-REGEN-11/001: a draw's own actor noun silently truncated by the
    // per-side cap must say so, same as a manual highlight already does —
    // `dropNote` is null on every draw that fit, which is the common case.
    const dropNote = regenDroppedNote(kept.dropped, kept.orphaned, kept.shadowed);
    const keptNote = key.kind === 'edit' ? REGEN_ANNOUNCE.keptEdit : REGEN_ANNOUNCE.keptSave;
    setRegen({
      status: 'idle', preview: null, error: null,
      note: dropNote ? `${dropNote} ${keptNote}` : keptNote,
      key,
    });
    regenButtonRef.current?.focus();
  };

  /** Discard: clear the preview only. The six fields and the colour chips
   *  were never written to, so there is nothing to undo. */
  const discardRegen = () => {
    setRegen({ status: 'idle', preview: null, error: null, note: REGEN_ANNOUNCE.discarded, key: regen.key });
    regenButtonRef.current?.focus();
  };

  const openFeedback = () => {
    setFeedbackError('');
    setFeedbackSuccess('');
    setIsFeedbackOpen(true);
  };

  const closeFeedback = () => {
    setIsFeedbackOpen(false);
    feedbackLastClosedRef.current = Date.now();
  };

  const handleFeedbackSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!feedbackText.trim()) {
      setFeedbackError('Please enter your feedback before sending.');
      return;
    }
    setFeedbackError('');
    setFeedbackSuccess('');
    setFeedbackLoading(true);
    try {
      const res = await fetch(getApiUrl('/api/feedback'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: feedbackText.trim(),
          email: feedbackEmail.trim() || undefined,
          rating: feedbackRating || undefined
        })
      });
      const data = await res.json();
      if (res.ok) {
        feedbackSubmittedRef.current = true;
        setFeedbackSuccess(data.message || 'Thank you! Your feedback has been sent.');
        setFeedbackText('');
        setFeedbackEmail('');
        setFeedbackRating(0);
        setFeedbackHoverRating(0);
      } else {
        setFeedbackError(data.error || 'Failed to send feedback.');
      }
    } catch (err) {
      setFeedbackError('Network error. Failed to send feedback. Please try again.');
    } finally {
      setFeedbackLoading(false);
    }
  };

  // round15: the local-games offer renders through <ModalSurface> now (see
  // below) — Escape, its stopPropagation against Walkthrough.tsx's own
  // `window`-level listener, the Tab trap and the registry are its job.
  // `onClose` below still gates the close on `!localGamesBusy`, same as this
  // effect used to: "leave them on this device" is never fired mid-move.

  /**
   * RED-APP-5 finding 004 (round 5): no `aria-live`/`role="status"`/
   * `role="log"` existed ANYWHERE in the app (confirmed by a whole-file grep
   * returning zero matches) — a screen-reader user running a simulation got
   * no announcement that a run started, paused, or converged; they would
   * have to manually re-navigate to the log or the report area to find out.
   *
   * Deliberately NOT `aria-live` on the log container itself (`role="region"
   * aria-label="Simulation log"` above, unchanged): that fills with a new
   * line on every discovery step of a run — often dozens per second on the
   * tab-wedge fixture — and announcing each one would drown a screen-reader
   * user in noise. Instead, a single hidden `aria-live="polite"` region
   * tracks the run's PHASE (idle / running / paused / converged) and is
   * updated only on a phase TRANSITION, via the `prevPhaseRef` guard below —
   * so it speaks once per state change, never once per log line.
   *
   * The converged phase reuses the SAME gate the "Nash Equilibrium Reached"
   * banner itself uses (`simState.converged && simState.convergedIsNE !==
   * false && !runStale && nearestNE`) — see that block's own comment on why
   * `converged` alone (STATIONARY, not "is an equilibrium") is not enough —
   * so the announcement and the visible banner can never disagree about
   * whether convergence happened.
   */
  const [liveStatus, setLiveStatus] = useState('');
  const prevSimPhaseRef = useRef<'idle' | 'running' | 'paused' | 'converged' | 'settled'>('idle');
  useEffect(() => {
    const isConverged = simState.converged && simState.convergedIsNE !== false && !runStale && !!nearestNE;
    // A run can go STATIONARY at a point that is NOT a Nash equilibrium
    // (`convergedIsNE === false` — regret exceeds tolerance for some player),
    // which the visible "Settled (not an NE)" pill announces unconditionally
    // on `simState.converged` alone (RED-APP-6/001) — gated the same way here,
    // so the live region can never fall through to the generic 'paused' phase
    // (and its "Simulation paused." text, identical to a manual Pause click)
    // for a run that in fact finished, just not at an equilibrium.
    const isSettledNotNE = simState.converged && simState.convergedIsNE === false;
    const phase: typeof prevSimPhaseRef.current = isConverged
      ? 'converged'
      : isSettledNotNE
        ? 'settled'
        : simState.running
          ? 'running'
          : simState.stepCount > 0 ? 'paused' : 'idle';
    if (phase === prevSimPhaseRef.current) return;
    prevSimPhaseRef.current = phase;
    if (phase === 'running') setLiveStatus('Simulation running.');
    else if (phase === 'paused') setLiveStatus('Simulation paused.');
    else if (phase === 'converged') {
      // RED-MATH-9/001: this used to say "Pure"/"Mixed strategy Nash
      // equilibrium reached" unconditionally — the ONLY channel a
      // screen-reader user watching a run (rather than reading the static
      // report panel afterward) gets, and it never mentioned that the
      // settled point can be one of infinitely many on an equilibrium
      // continuum (very often nothing but the run's own arbitrary start
      // value). Shares `continuumDescAtSettled` (computed once, above) with
      // the visible "Nash Equilibrium Reached" banner heading, so this
      // announcement can never disagree with the panel's own continuum
      // bullet OR with what a sighted user reads on screen at the same
      // moment.
      setLiveStatus(continuumDescAtSettled
        ? `Settled on the equilibrium continuum at x=${fmtProb(resolved.x)}, y=${fmtProb(resolved.y)}: ${continuumDescAtSettled}`
        : `${realisedConcept === 'mixed' ? 'Mixed' : 'Pure'} strategy Nash equilibrium reached.`);
    } else if (phase === 'settled') {
      setLiveStatus('Simulation settled — not a Nash equilibrium.');
    } else setLiveStatus('');
  }, [simState.running, simState.converged, simState.convergedIsNE, simState.stepCount,
      runStale, nearestNE, realisedConcept, payoffs, resolved.x, resolved.y, continuumDescAtSettled]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthSuccess('');
    setAuthLoading(true);

    if (authMode === 'login') {
      if (!authEmail || !authPassword) {
        setAuthError('Email and password are required.');
        setAuthLoading(false);
        return;
      }
      const authRequest = beginAuthRequest();
      try {
        const res = await api.request('/api/auth/login', {
          method: 'POST', token: null, json: { email: authEmail, password: authPassword },
          isStale: authRequest.isStale,
        });
        const data = res.data;

        if (res.stale) return;
        // RED-APP-21/003: ONE verdict, ok-before-body. A 500 with an empty body
        // used to read 'Connection error.' — the offline copy, status dropped.
        // The needVerification redirect is checked first: it is a SUCCESS path
        // for the user (go verify), not a failure to word.
        const verdict = accountVerdict(res, { failure: 'Invalid credentials.', badSuccessShape: !isLoginSuccess(data) });
        if (verdict.outcome === 'error' && res.kind === 'response' && !res.ok && data?.needVerification) {
          verifyNameRef.current = '';
          changeAuthMode('verify');
          setAuthSuccess('Please complete email verification first.');
        } else if (verdict.outcome === 'error') {
          // A parsed 2xx body still has to describe the server's login shape:
          // do not close the dialog or claim an identity for partial JSON.
          setAuthError(verdict.message);
        } else if (res.ok) {
          updateAuthToken(data.token);
          closeAuthModalAfterSuccess();
          setAuthEmail('');
          setAuthPassword('');
          setLogEntries(prev => [...prev, `✓ Welcome back, @${data.user.username}! Connected to server database.`]);
          // Desktop only: the server reports how many games were saved on this
          // device without an account. Nothing moves until the user says so.
          // Server JSON, not a typed field: accept only an integer count.
          const localGames: unknown = data.localGames;
          if (isElectron && typeof localGames === 'number' && Number.isInteger(localGames) && localGames > 0) {
            setLocalGamesError('');
            setLocalGamesOffer({ count: localGames, token: data.token });
          }
        }
      } catch {
        setAuthError('Connection error.');
      } finally {
        authRequest.finish();
      }
    } else if (authMode === 'register') {
      if (!authUsername || !authEmail || !authPassword || !authConfirmPassword) {
        setAuthError('All registration fields are required.');
        setAuthLoading(false);
        return;
      }

      // Client-side validations
      if (authPassword !== authConfirmPassword) {
        setAuthError('Passwords do not match. Please ensure both fields are identical.');
        setAuthLoading(false);
        return;
      }

      const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z]).{8,}$/;
      if (!passwordRegex.test(authPassword)) {
        setAuthError('Password must be at least 8 characters long and contain at least one uppercase and one lowercase letter.');
        setAuthLoading(false);
        return;
      }

      const authRequest = beginAuthRequest();
      try {
        const res = await api.request('/api/auth/register', {
          method: 'POST', token: null, json: { username: authUsername, email: authEmail, password: authPassword },
          isStale: authRequest.isStale,
        });
        const data = res.data;

        if (res.stale) return;
        const verdict = accountVerdict(res, { failure: 'Registration failed.', badSuccessShape: !isRegisterSuccess(data) });
        if (verdict.outcome === 'error') {
          setAuthError(verdict.message);
        } else if (res.ok) {
          if (data.autoVerified) {
            changeAuthMode('login');
            setAuthSuccess(data.message || 'Account created successfully inside local database! You are ready to log in.');
          } else {
            verifyNameRef.current = authUsername;
            changeAuthMode('verify');
            setAuthSuccess(data.message || 'Registration successful! A 6-digit confirmation code has been sent to your email address.');
            if (data.verificationCode) {
              setAuthCode(data.verificationCode);
            }
          }
        }
      } catch {
        setAuthError('Connection error.');
      } finally {
        authRequest.finish();
      }
    } else if (authMode === 'verify') {
      if (!authCode) {
        setAuthError('Please enter the 6-digit confirmation code.');
        setAuthLoading(false);
        return;
      }
      const authRequest = beginAuthRequest();
      try {
        const res = await api.request('/api/auth/verify', {
          method: 'POST', token: null, json: { email: authEmail, code: authCode, password: authPassword, username: verifyNameRef.current || undefined },
          isStale: authRequest.isStale,
        });
        const data = res.data;

        if (res.stale) return;
        const verdict = accountVerdict(res, { failure: 'Incorrect confirmation code.', badSuccessShape: !isVerifySuccess(data) });
        if (verdict.outcome === 'error') {
          setAuthError(verdict.message);
        } else if (res.ok) {
          changeAuthMode('login');
          setAuthSuccess('Account verified successfully! You can now log in.');
          setAuthCode('');
        }
      } catch {
        setAuthError('Connection error.');
      } finally {
        authRequest.finish();
      }
    } else if (authMode === 'forgot') {
      if (!authEmail) {
        setAuthError('Please enter your email address.');
        setAuthLoading(false);
        return;
      }
      const authRequest = beginAuthRequest();
      try {
        const res = await api.request('/api/auth/forgot-password', {
          method: 'POST', token: null, json: { email: authEmail },
          isStale: authRequest.isStale,
        });
        const data = res.data;

        if (res.stale) return;
        const verdict = accountVerdict(res, { failure: 'Failed to send recovery code.', badSuccessShape: !isForgotPasswordSuccess(data) });
        if (verdict.outcome === 'error') {
          setAuthError(verdict.message);
        } else if (res.ok) {
          changeAuthMode('reset-password');
          setAuthSuccess(data.message || 'Recovery code sent! Check your email.');
          if (data.recoveryCode) setAuthCode(data.recoveryCode);
        }
      } catch {
        setAuthError('Connection error.');
      } finally {
        authRequest.finish();
      }
    } else if (authMode === 'reset-password') {
      if (!authCode || !authPassword || !authConfirmPassword) {
        setAuthError('Recovery code, new password, and confirmation are all required.');
        setAuthLoading(false);
        return;
      }
      if (authPassword !== authConfirmPassword) {
        setAuthError('Passwords do not match.');
        setAuthLoading(false);
        return;
      }
      const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z]).{8,}$/;
      if (!passwordRegex.test(authPassword)) {
        setAuthError('Password must be at least 8 characters long and contain at least one uppercase and one lowercase letter.');
        setAuthLoading(false);
        return;
      }
      const authRequest = beginAuthRequest();
      try {
        const res = await api.request('/api/auth/reset-password', {
          method: 'POST', token: null, json: { email: authEmail, code: authCode, newPassword: authPassword },
          isStale: authRequest.isStale,
        });
        const data = res.data;

        if (res.stale) return;
        const verdict = accountVerdict(res, { failure: 'Failed to reset password.', badSuccessShape: !isResetPasswordSuccess(data) });
        if (verdict.outcome === 'error') {
          setAuthError(verdict.message);
        } else if (res.ok) {
          changeAuthMode('login');
          setAuthSuccess(data.message || 'Password reset successfully! You can now log in.');
          setAuthCode('');
          setAuthPassword('');
          setAuthConfirmPassword('');
        }
      } catch {
        setAuthError('Connection error.');
      } finally {
        authRequest.finish();
      }
    }
  };

  // ── Dynamic Presets Mapping ────────────────────────────────────────────────
  const mergedPresets = useMemo(() => {
    const merged: Record<string, PresetGame> = { ...PRESETS };
    userCustomGames.forEach((g) => {
      // The same door the saved card reads (F4): a legacy 4-dp row must load,
      // and match its story, as the game its card describes.
      const c = commitPayoffs(g.payoffs);
      merged[g.id] = {
        key: g.id,
        name: g.name,
        a11: c.a11, b11: c.b11,
        a12: c.a12, b12: c.b12,
        a21: c.a21, b21: c.b21,
        a22: c.a22, b22: c.b22,
        desc: g.description || '',
        // Saved games carry option labels exactly like presets do. Merging them
        // here rather than reading them separately downstream keeps ONE source
        // of labels, so the headers above the payoff inputs and the nouns sent
        // to the explainer can never disagree about what Row 1 is called.
        row1Label: g.row1Label,
        row2Label: g.row2Label,
        col1Label: g.col1Label,
        col2Label: g.col2Label,
        colorTermsA: g.colorTermsA,
        colorTermsB: g.colorTermsB,
      };
    });
    return merged;
  }, [userCustomGames]);

  // SavedGamesList (BLUE-LIST-14): the ONE mapping from raw saved-game
  // records to display shape, shared with MenuDrawer's Library tab so the
  // two surfaces can never grow different descriptions/color terms again.
  const formattedSavedGames = useMemo(() => formatSavedGames(userCustomGames), [userCustomGames]);

  const selectedPreset = mergedPresets[activePreset];
  const selectedCustomGame = userCustomGames.find((g) => g.id === activePreset);

  // The nouns this game already has. Without them the explainer can only say
  // "Player A plays Row 1" — the Search Game has "Search L"/"Hide R" sitting
  // unused in its preset, and a saved custom game has whatever story the user
  // wrote. The server decides whether it is enough to use or whether to invent
  // one, so this just hands over everything available.
  const scenarioForReport = useMemo(() => {
    const p = mergedPresets[activePreset];
    const custom = userCustomGames.find((g) => g.id === activePreset);
    // Only if the matrix still MATCHES the selected game. Editing the payoffs
    // does not clear activePreset, so without this check a tweaked Battle of the
    // Sexes would still be explained in terms of opera and football — a story
    // those numbers no longer tell. When they diverge, send nothing and let the
    // model invent a scenario that fits what is actually on screen.
    const matches = p
      && p.a11 === payoffs.a11 && p.a12 === payoffs.a12
      && p.a21 === payoffs.a21 && p.a22 === payoffs.a22
      && p.b11 === payoffs.b11 && p.b12 === payoffs.b12
      && p.b21 === payoffs.b21 && p.b22 === payoffs.b22;
    if (!matches) return undefined;

    const sc = {
      name: custom?.name ?? p?.name,
      row1: p?.row1Label,
      row2: p?.row2Label,
      col1: p?.col1Label,
      col2: p?.col2Label,
      description: custom?.description ?? p?.desc,
    };
    return Object.values(sc).some(Boolean) ? sc : undefined;
  }, [activePreset, mergedPresets, userCustomGames, payoffs]);

  /**
   * What to CALL each option in the UI, falling back to "Row 1" / "Col 2".
   *
   * Derived from scenarioForReport rather than read fresh off the preset, so it
   * inherits that memo's matches-the-matrix gate for free: edit the payoffs away
   * from the saved game and the headers revert to generic names in the same
   * instant the explainer stops being told the story. Reading the labels
   * independently would leave "Undercut" sitting above a matrix that is no
   * longer the undercutting game.
   */
  const activeLabels = useMemo(() => ({
    row1: scenarioForReport?.row1 || 'Row 1',
    row2: scenarioForReport?.row2 || 'Row 2',
    col1: scenarioForReport?.col1 || 'Col 1',
    col2: scenarioForReport?.col2 || 'Col 2',
  }), [scenarioForReport]);

  // The matrix keeps a usable width and scrolls in its own box at narrow
  // widths; the tab stop exists only while it actually scrolls.
  const matrixScroll = useOverflowsX(activeLabels);

  /**
   * Terms ColorCoded highlights in AI/user text, per player. Inherits
   * scenarioForReport's matches-the-matrix gate the same way activeLabels
   * does: edit the payoffs away from the preset and the actor nouns stop
   * being colored in the same instant the story stops being sent.
   */
  const colorTerms = useMemo(() => {
    // "Player A"/"Player B" used to be terms here; Daniel had them dropped —
    // with the bare letters already gray, the phrases read as leftover noise.
    // The structural Row/Col terms live in colorTermsFor so the suggestion card
    // and the saved description cannot disagree about how much text is colored.
    const p = scenarioForReport ? mergedPresets[activePreset] : undefined;
    return colorTermsFor(scenarioForReport, p?.actorA ?? [], p?.actorB ?? []);
  }, [scenarioForReport, mergedPresets, activePreset]);

  /**
   * The same terms plus the user's own highlights — for the selected custom
   * game's description card, and ONLY that. `colorTerms` above stays the pair
   * the AI explanation renders with, so a user's highlights can never reach the
   * model's prose.
   *
   * Hoisted out of the JSX because it was called twice there with identical
   * arguments, once for `aTerms` and once for `bTerms`. Two calls that must
   * agree is the same shape as two lists that must agree, one `??` away from
   * the drawer defect this change set exists to remove.
   */
  const descriptionTerms = useMemo(() => descriptionColorTerms(
    scenarioForReport,
    mergedPresets[activePreset]?.actorA ?? [],
    mergedPresets[activePreset]?.actorB ?? [],
    Array.isArray(selectedPreset?.colorTermsA) ? selectedPreset.colorTermsA : [],
    Array.isArray(selectedPreset?.colorTermsB) ? selectedPreset.colorTermsB : [],
  ), [scenarioForReport, mergedPresets, activePreset, selectedPreset]);

  /**
   * The suggestion card's terms — the ONE list, built by the ONE builder.
   *
   * The card shows the exact text the game will hold a click later, so it must
   * show the exact colouring. `regenPreviewColorTerms` is that guarantee made
   * concrete: RED-REGEN/002 introduced it because `colorTermsFor` (one
   * `dropAmbiguous` pass over structural + label + actor terms) and
   * `mergeDescriptionTerms` (which neutralises a USER term that matches the
   * other player's label) disagree about an actor noun colliding with a label —
   * and a saved game's nouns ARE user terms, since `useSuggestedScenario` keeps
   * them as chips. The card therefore renders through the same composition the
   * saved description will. With no nouns the two agree exactly, so this is a
   * strict superset of what the card painted before (STRUCT-CLOUD-19/001).
   *
   * Existing chips are `[]` here because the suggestion has not been saved yet.
   * On the save-as-new path that is exactly what the save will hold; on the
   * edit-an-existing-game path the user's own chips are merged in at save time
   * and can only add colour — except for a chip the user filed under the player
   * who does not own that label, which `mergeDescriptionTerms` neutralises by
   * design and which no gate can predict from here.
   */
  const suggestionCardTerms = useMemo(() => {
    const sc = llmEnvelope?.report?.suggestedScenario;
    if (!sc) return { a: [] as string[], b: [] as string[] };
    return regenPreviewColorTerms(sc, sc.actorA ?? [], sc.actorB ?? [], [], []);
  }, [llmEnvelope]);

  /**
   * The automatic terms each description dialog's PREVIEW merges the user's
   * highlights onto — built from that dialog's own Option Names.
   *
   * Both previews used to be handed `colorTerms`, i.e. the terms of whatever
   * game was selected in the main panel. That is neither the game the dialog is
   * editing nor the labels being typed into the form, and it broke the
   * preview's stated promise in both directions: the save dialog under-coloured
   * (type four new option names, preview one highlight, save four), and the
   * pencil over-coloured, because it opens the edit dialog WITHOUT selecting
   * the row — so the preview borrowed the still-selected game's option names
   * and promised highlights the save then dropped.
   *
   * A pleasant side effect of reading the dialog's own state: the preview now
   * updates as the Option Names are typed, which it never did.
   */
  const saveBaseTerms = useMemo(() => dialogBaseColorTerms(saveLabels), [saveLabels]);
  const editBaseTerms = useMemo(() => dialogBaseColorTerms(editLabels), [editLabels]);
  // RED-REGEN-3/001: the dialog's own RAW option-label text (not the
  // already-ambiguity-resolved base above) — what DescriptionEditor's
  // label-ownership check needs to neutralize a chip that string-matches
  // the OPPOSITE side's label instead of mis-colouring it.
  const saveLabelTerms = useMemo(() => optionLabelTerms(saveLabels), [saveLabels]);
  const editLabelTerms = useMemo(() => optionLabelTerms(editLabels), [editLabels]);
  // Exactly what Keep will store and DescriptionEditor will then render —
  // `regenPreviewColorTerms` is the ONE function both this preview card and
  // the post-Keep saved render compose through (RED-REGEN/002), fed the
  // CURRENT dialog's existing chips so the preview also reflects RED-REGEN/001:
  // Keep never wipes them, it only adds any actor nouns the draw supplies.
  // Only one dialog is ever open at a time, so `isEditModalOpen` alone picks
  // the right existing-chip source.
  /**
   * STRUCT-REGEN-19/003c: what the OPEN dialog may show. An outcome belongs to
   * the dialog session that asked for it; anything else reads as idle. A preview
   * stranded by a session that ended some other way (a needs-auth jump the user
   * then cancelled — `dismissAuthModal` clears the resume ref without reopening
   * the dialog, and the reset effect is keyed on the modal flags, so it never
   * runs) is therefore never offered against whatever board comes next.
   */
  const regenView = useMemo(() => (
    regen.key && currentDialogKey && regenKeyEquals(regen.key, currentDialogKey)
      ? regen
      : { status: 'idle' as const, preview: null, error: null, note: '', key: null }
  ), [regen, currentDialogKey]);

  const regenPreviewTerms = useMemo(() => {
    if (!regenView.preview) return { a: [], b: [] };
    const existing = isEditModalOpen ? editTerms : saveTerms;
    return regenPreviewColorTerms(
      regenView.preview, regenView.preview.actorA ?? [], regenView.preview.actorB ?? [], existing.a, existing.b,
    );
  }, [regenView.preview, isEditModalOpen, editTerms, saveTerms]);


  // A matrix's editable string twin, derived from the COMMITTED matrix
  // (commitPayoffs) — so payoffs and rawPayoffs cannot disagree whatever a
  // preset, a generated game or a saved game supplies.
  const rawOf = (g: GamePayoffs): Record<keyof GamePayoffs, string> => ({
    a11: String(g.a11), b11: String(g.b11), a12: String(g.a12), b12: String(g.b12),
    a21: String(g.a21), b21: String(g.b21), a22: String(g.a22), b22: String(g.b22),
  });

  // ── Preset loader action ───────────────────────────────────────────────────
  const handleLoadPreset = (key: string) => {
    setActivePreset(key);
    // A whole-matrix replacement makes any per-cell rejected-comma hint stale
    // (CodeRabbit, this branch) — the field it was about no longer holds the
    // typed text the hint was explaining.
    setPayoffInputHint(null);
    if (key !== 'custom') {
      const preset = mergedPresets[key];
      if (preset) {
        const payload: GamePayoffs = {
          a11: preset.a11 ?? 0, b11: preset.b11 ?? 0,
          a12: preset.a12 ?? 0, b12: preset.b12 ?? 0,
          a21: preset.a21 ?? 0, b21: preset.b21 ?? 0,
          a22: preset.a22 ?? 0, b22: preset.b22 ?? 0,
        };
        // Same single commit path as the generator and the editor.
        const clamped = commitPayoffs(payload);
        setPayoffs(clamped);
        setRawPayoffs(rawOf(clamped));
      }
    }
    handleReset();
  };

  // ── Reset entire simulation ────────────────────────────────────────────────
  const handleReset = (overridePayoffs?: GamePayoffs) => {
    const rp = overridePayoffs ?? payoffs;
    setRunCtx(null);
    // Same single parser as handleStep — the two must agree on where a run
    // begins, or the markers sit somewhere the run never starts from.
    const startValX = commitStartCoordinate(x0);
    const startValY = commitStartCoordinate(y0);

    const initSegA = { xs: [startValX], ys: [startValY], zs: [EA(startValX, startValY, rp)], mover: 'A' as const };
    const initSegB = { xs: [startValX], ys: [startValY], zs: [EB(startValX, startValY, rp)], mover: 'A' as const };

    setSimState({
      cx: startValX,
      cy: startValY,
      exactX: startValX,
      exactY: startValY,
      calcX: startValX,
      calcY: startValY,
      displayX: startValX,
      displayY: startValY,
      startX: startValX,
      startY: startValY,
      domainLo: 0,
      domainHi: 1,
      domXLo: 0,
      domXHi: 1,
      domYLo: 0,
      domYHi: 1,
      stratX: startValX,
      stratY: startValY,
      cycleCount: 0,
      visitedPositions: [],
      ghostVisitedPositions: [],
      discoveredMixedX: null,
      discoveredMixedY: null,
      foundAxis: null,
      running: false,
      converged: false,
      stepCount: 0,
      pathSegmentsA: [initSegA],
      pathSegmentsB: [initSegB],
      phase1PtsA: null, phase1PtsB: null,
      ghostPathSegmentsA: [],
      ghostPathSegmentsB: [],
      cyclePattern: null, bisecting: false,
      bisectGoodLo: 0, bisectGoodHi: 1, bisectBadLo: 0, bisectBadHi: 1,
      ghostCyclePattern: null, ghostBisecting: false,
      ghostBisectGoodLo: 0, ghostBisectGoodHi: 1, ghostBisectBadLo: 0, ghostBisectBadHi: 1
    });

    setTourPoints((p) => p.filter((q) => q.accent !== 'purple'));   // the callout on a staged equilibrium goes with its lines
    setLogEntries(['Set starting point and first mover, then click Run or Step.']);
    setInitialized(false);
    // A reset is a fresh picture — restart the idle spin immediately, even if
    // earlier graph activity had halted it or its countdown was mid-flight.
    // (Covers preset loads too: handleLoadPreset funnels through here.)
    setTourSpinNonce((n) => n + 1);
    thinHistoryRef.current = [];
    scrubPosRef.current = 0;
    initStateRef.current = null;
    neSnapshotRef.current = null;
    setThinHistory([]);
    setRunTruncated(false);
    setNeSnapshot(null);
    setJumpInput('');
  };

  /**
   * Re-freeze the simulation whenever the start point is edited.
   *
   * Typing a new x0/y0 only cleared `initialized`, which tells the NEXT run to
   * start fresh but leaves the picture showing the OLD position — so the markers
   * sat at the previous start until you pressed Run or Reset, and the number in
   * the box disagreed with the dot on the surface. handleReset rebuilds the
   * frozen, ready-to-run state from the current fields, which is exactly what
   * the edit is asking for.
   *
   * Runs after the state update rather than inside the input handler, because
   * handleReset reads x0/y0 from the render it was created in and would
   * otherwise reset to the value being replaced.
   */
  useEffect(() => {
    // RED-APP-21/001: a field whose text the run cannot use as typed must not
    // move the markers. Typing "2" re-froze the sim at the clamped 1.000 and
    // opened the log "Start (1.000, …)" beside a box still reading 2. The last
    // usable start point stays in force until blur canonicalises the text —
    // which changes x0/y0 and runs this effect again, with the box agreeing.
    if (startFieldProblem(x0) || startFieldProblem(y0)) return;
    handleReset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [x0, y0]);

  // ── Play/Pause toggle ──────────────────────────────────────────────────────
  const togglePlay = () => {
    if (!initialized) {
      handleStep(true);
      return;
    }
    const snaps = thinHistoryRef.current;
    if (snaps.length > 0 && scrubPosRef.current >= snaps.length - 1) {
      setLogEntries(prev => [...prev, '✓ Equilibrium reached. Choose Reset to restart.']);
      return;
    }
    setSimState((prev: SimState) => ({ ...prev, running: !prev.running }));
  };

  /* ── Guided tour ──────────────────────────────────────────────────────────
   *
   * A general introduction to mixed equilibria, staged on a concrete game. The
   * point it exists to land is the one the picture makes and prose usually
   * cannot: a player's equilibrium mixture is computed from the OPPONENT's
   * payoffs, so it holds the opponent indifferent rather than serving the
   * player's own interest.
   *
   * Steps point at live elements by `data-tour`, and a couple of them drive the
   * app so the visitor sees the thing being described rather than reading about
   * it. Shown once, then remembered — the header keeps a control to replay it.
   */
  const [tourOpen, setTourOpen] = useState(false);
  /**
   * Points the tour is currently talking about, drawn on the surfaces with each
   * player's payoff labelled. Empty except while a step is discussing one.
   */
  const [tourPoints, setTourPoints] = useState<{ x: number; y: number; accent?: 'gold' | 'purple' }[]>([]);
  /** Trace names the current tour step wants switched off. Held in state (not
   *  rebuilt inline) so its identity is stable between steps. */
  const [tourHiddenTraces, setTourHiddenTraces] = useState<string[]>([]);
  /** Bumped on every step so the idle spin restarts; and cleared on the one step
   *  that runs the simulation, where a turning camera would fight the markers. */
  const [tourSpinNonce, setTourSpinNonce] = useState(0);
  const [tourSpinAllowed, setTourSpinAllowed] = useState(true);

  /**
   * RED-APP-8/001: distinguishes "never signed in this session" from
   * "was signed in and just got 401'd" (e.g. an expired token cleared by
   * updateAuthToken(null) on a failed Save/Edit/Delete). Without this, the
   * effect below — keyed on every `authToken` transition, not just mount —
   * cannot tell the two apart and reopens the tour mid-session for a visitor
   * who was never anonymous to begin with.
   */
  const everAuthedRef = useRef(!!authToken);

  /**
   * Runs on EVERY load, including a refresh — but not for a signed-in visitor,
   * and not for a visitor whose token merely died mid-session (that visitor
   * already saw the app once; auto-opening the tour on top of their own game
   * would be uninvited, and the tour's first step replaces the active game).
   *
   * Gated on `authToken` rather than on `user`, because the token is read from
   * localStorage synchronously while `user` only arrives after /api/auth/me
   * answers. Waiting for `user` would flash the tour at returning members for a
   * few hundred milliseconds on every page load.
   */
  // Test-facing only (e2e/tour.mjs; no CSS or app code reads it): data-tour-auto says the
  // auto-open decision is made -- 'skip' when it will not open, 'shown' in the commit that
  // opens it. Without it a setup cannot tell "not yet" from "never" on a slow page.
  // State, not a ref: the timer firing while a manually opened tour is showing must still render.
  const [tourAutoFired, setTourAutoFired] = useState(false);
  useEffect(() => {
    if (authToken) {
      everAuthedRef.current = true;
      document.documentElement.dataset.tourAuto = 'skip';
      return;
    }
    if (everAuthedRef.current) { document.documentElement.dataset.tourAuto = 'skip'; return; }
    const t = setTimeout(() => { setTourAutoFired(true); setTourOpen(true); }, 700);
    return () => clearTimeout(t);
  }, [authToken]);
  useLayoutEffect(() => {
    if (tourOpen && tourAutoFired) document.documentElement.dataset.tourAuto = 'shown';
  }, [tourOpen, tourAutoFired]);

  /**
   * Armed only by the tour's run step: stop the simulation the moment either
   * NE coordinate is discovered, so the frame the visitor is left looking at
   * is the first line going flat — and the next step's caption explains the
   * thing that just happened rather than something long past. Watching state
   * rather than hooking the playback loop means it works no matter how the
   * run was started, and clicking Next before the pause fires is fine: the
   * flat-line step stages its own picture anyway.
   */
  const [tourPauseAtFirstFind, setTourPauseAtFirstFind] = useState(false);
  useEffect(() => {
    if (!tourPauseAtFirstFind || !simState.running) return;
    // Fire on the DECLARATION itself. Regret mode now declares coordinates
    // individually, so the moment a coordinate is found is one frame: the log
    // line prints, the corridor collapses, the line snaps level, and the
    // 1st-NE-Coord snapshot points here — pausing on the same frame keeps
    // every indicator telling one story. (An older version watched the
    // rename thresholds because declaration only happened at convergence.)
    if ((simState.discoveredMixedX !== null) !== (simState.discoveredMixedY !== null)) {
      setSimState((prev) => ({ ...prev, running: false }));
    }
  }, [tourPauseAtFirstFind, simState, payoffs]);

  /* Deferred work scheduled by tour steps (delayed handleStep, delayed
   * resume). Every timer goes through tourDefer so that entering ANY step
   * first cancels whatever a previous step left in flight — otherwise a
   * leftover "start running" or "take the first step" callback fires into the
   * frame the NEW step just staged, and what the visitor sees depends on how
   * fast they clicked. Determinism rule: a step's onEnter must fully own
   * everything that happens until the next onEnter. */
  const tourTimersRef = useRef<number[]>([]);
  const tourDefer = (fn: () => void, ms: number) => {
    tourTimersRef.current.push(window.setTimeout(fn, ms));
  };
  const clearTourTimers = () => {
    tourTimersRef.current.forEach((t) => window.clearTimeout(t));
    tourTimersRef.current = [];
  };

  /* Request that the sim be staged AT the first-find frame (the step the
   * "1st NE Coord" button names — 24 on the tour's Penalty Kick run), with an
   * optional resume. Steps 14/15 must show the SAME animation no matter how
   * the visitor arrived — waited out the pause, clicked past it early, or came
   * Back from a later step — so they never reuse whatever the live run left
   * behind: they reset and rebuild through this request instead.
   *
   * It is a state+effect rather than a direct call chain because onEnter's own
   * render can still have initialized=true (entering from a live run): a
   * handleStep captured in THAT closure takes the incremental branch and
   * no-ops against the just-cleared history. The effect below runs after the
   * reset commits, with fresh closures. */
  const [tourFirstFindReq, setTourFirstFindReq] = useState<{ resume: boolean; nonce: number } | null>(null);

  const closeTour = useCallback(() => {
    tourTimersRef.current.forEach((t) => window.clearTimeout(t));
    tourTimersRef.current = [];
    setTourFirstFindReq(null);
    setTourOpen(false);
    setTourPoints([]);
    setTourHiddenTraces([]);
    setTourPauseAtFirstFind(false);
    // Restart the idle spin: the click that closed the tour may have landed
    // inside the plot and taken the wheel, and the effect's deps don't change
    // on tour exit — without a nonce bump the always-on spin would stay dead.
    setTourSpinNonce((n) => n + 1);
    setTourSpinAllowed(true);
    setSpeed(5);
    setShrinkStep(0.1);
    setShrinkStepRaw('0.100');
  }, []);

  /**
   * Rebuilt every render ON PURPOSE — do not memoise this.
   *
   * The steps close over handleReset/handleStep/handleLoadPreset, which in turn
   * read the CURRENT payoffs, start coordinates and equilibria. Wrapping the
   * array in useMemo with an empty dependency list froze the first render's
   * closures, so the "watch greedy play" step ran the simulation against the
   * preset that happened to be loaded at mount (Battle of the Sexes) instead of
   * the game the tour had just switched to. It converged to a corner in three
   * steps and the chase sat motionless — the one step whose entire job is to
   * move. Walkthrough keeps the active index in its own state and keys its
   * effects on step.target, so a fresh array each render costs nothing.
   */
  /**
   * Put the app into the state an act ASSUMES, from whatever state it is in.
   *
   * Act setup used to live only on the first step of each act, which worked
   * going forwards and broke going back: stepping back into the dilemma left
   * the mixed game's payoffs and surfaces on screen, because nothing on those
   * earlier steps ever said "be the Prisoner's Dilemma". Every step now declares
   * its act, so each one is reachable from either direction.
   *
   * The preset is only reloaded when it is actually wrong — reloading on every
   * step would throw away the discovered-equilibrium state that the indifference
   * steps deliberately stage.
   */
  const FROZEN_HIDDEN = [TRACE.startPoint, TRACE.posA, TRACE.posB];

  const enterDilemmaAct = () => {
    // A step owns everything until the next step: kill any delayed
    // handleStep/resume a previous step scheduled, or it fires into the
    // frame this step is about to stage.
    clearTourTimers();
    setTourFirstFindReq(null);
    setTourSpinNonce((n) => n + 1);
    setTourSpinAllowed(true);
    setTourPauseAtFirstFind(false);
    if (activePreset !== 'pd') {
      handleLoadPreset('pd');
    }
    // ALWAYS re-assert the start point and mover — not just on preset switch.
    // The visitor can edit them mid-tour, and a step's animation must not
    // depend on that: same entry, same run, every time. (Setting the same
    // value is a no-op; a changed value triggers the re-freeze reset, which
    // the staged steps do anyway.)
    setX0('0.217');
    setY0('0.217');
    changeFirstMover('A');
    changeStepMode('shrink');
    setTrackingMode('both');
    setTourPoints([]);
    setSimState((prev) => ({ ...prev, discoveredMixedX: null, discoveredMixedY: null, foundAxis: null }));
    setTourHiddenTraces(FROZEN_HIDDEN);
  };

  /**
   * The mixed act, frozen. Position markers stay hidden here for the same reason
   * they do in the dilemma: nothing is running, so a pair of dots parked at the
   * start point is furniture. The final step turns them back on, because there
   * they are the thing being watched.
   */
  const enterMixedAct = (extraHidden: string[] = []) => {
    // Same ownership rule as enterDilemmaAct: cancel anything in flight.
    clearTourTimers();
    setTourFirstFindReq(null);
    setTourSpinNonce((n) => n + 1);
    setTourSpinAllowed(true);
    setTourPauseAtFirstFind(false);
    // λ = 0.3 for the whole act — ONE value, set here and nowhere else. The
    // run, the scrub history, the jump-box replay and the 1st-NE-Coord
    // snapshot all step with the live shrinkStep, so two different λs in the
    // act put the button, the pause and the replay on different timelines
    // (measured: jump-to-47 landed on a converged frame 30 because the replay
    // contracted faster than the history it replayed).
    setShrinkStep(0.3);
    setShrinkStepRaw('0.300');
    if (activePreset !== 'penalty') {
      handleLoadPreset('penalty');
    }
    // ALWAYS re-assert start point and mover, not just on preset switch —
    // mid-tour edits must not change what a step's animation looks like.
    // Far from the equilibrium at (0.1, 0.3), so the chase has distance to
    // run and the position markers start well clear of the NE diamonds.
    setX0('0.800');
    setY0('0.200');
    changeFirstMover('A');
    // Deliberately does NOT set the convergence method. It used to force
    // 'shrink' here, so every step had to re-assert 'regret' or be silently
    // flipped back — which is what happened on the last step and left the
    // visitor in Domain Shrink after the tour ended. Each step now says what it
    // needs, and the method is left alone otherwise.
    setTrackingMode('both');
    setSimState((prev) => ({ ...prev, discoveredMixedX: null, discoveredMixedY: null, foundAxis: null }));
    setTourHiddenTraces([...FROZEN_HIDDEN, ...extraHidden]);
  };

  /** Both mixed coordinates found, with the callout on the crossing. Penalty Kick's own equilibrium, never this render's
   *  `mixedNE`: when the step has just reloaded the preset, that is still the visitor's edited game (P5). */
  const stageMixedNE = () => {
    const { x, y } = computeAllNE(PRESETS.penalty as GamePayoffs).find((n) => n.type === 'mixed')!;
    setSimState((prev) => ({ ...prev, running: false, converged: false, discoveredMixedX: x, discoveredMixedY: y, foundAxis: 'y' }));
    setTourPoints([{ x, y, accent: 'purple' }]);
  };

  const tourSteps: TourStep[] = [
    // ── Act 1: the familiar game ─────────────────────────────────────────────
    // Almost everyone has met the Prisoner's Dilemma, so it costs nothing to
    // explain and buys a reader who already knows the answer — and can therefore
    // check the PICTURE against what they already believe. It also sets up the
    // contrast the rest depends on: its surface never goes level, so there is
    // nothing to balance and no reason to mix.
    {
      target: 'matrix',
      title: 'Start somewhere familiar',
      body:
        'The Prisoner\'s Dilemma. Two suspects, each choosing to stay silent or confess, with no chance to '
        + 'talk first. Look at the four cells: that table is the whole game.',
      onEnter: () => {
        enterDilemmaAct();
        moveCamera(CAMERA.overview, 600);
      },
    },
    {
      target: 'plot',
      title: 'The same game, as a shape',
      body:
        'Here is that table drawn as a surface. Height is what a player expects to earn, and the two floor '
        + 'axes are how often each of them stays silent. The plot draws both players\' surfaces together, '
        + 'so you can see what one choice does to each of them.',
      onEnter: () => {
        enterDilemmaAct();
        moveCamera(CAMERA.overview, 800);
      },
    },
    {
      // Sits between the surface being introduced and the corners being toured,
      // because "where does that shape come from" is the question a reader asks
      // the moment they see it, and every later step leans on the answer.
      target: 'ep',
      title: 'Where the shape comes from',
      body:
        'Each player\'s height is one formula. Take every cell of the table, multiply its payoff by how likely '
        + 'that cell is (x times y for the top-left, and so on for the other three), and add the four up. '
        + 'That single expression in x and y is what gets plotted. It is why the surface is straight along '
        + 'each axis on its own and only bends where the two probabilities multiply together.',
      onEnter: () => {
        enterDilemmaAct();
        moveCamera(CAMERA.overview, 700);
      },
    },
    {
      target: 'plot',
      title: 'The corner where they cooperate',
      body:
        'Swing round to the corner where both stay silent. Both surfaces sit high here, three each, the best '
        + 'combined outcome in the game. Remember this corner.',
      onEnter: () => {
        enterDilemmaAct();
        setTourPoints([{ x: 1, y: 1 }]);
        moveCamera(CAMERA.cornerRow1Col1, 1100);
      },
    },
    {
      target: 'plot',
      title: 'And the corner they actually reach',
      body:
        'Now the opposite corner, where both confess. Both surfaces are lower, one each. This is the '
        + 'equilibrium: the only cell where neither player can improve by changing their mind alone.',
      onEnter: () => {
        enterDilemmaAct();
        setTourPoints([{ x: 0, y: 0 }]);
        moveCamera(CAMERA.cornerRow2Col2, 1300);
      },
    },
    {
      // Targets the PLOT, not the equilibrium readout. The claim here is a
      // comparison between two heights, and pointing at the text panel scrolls
      // the surfaces off screen — leaving the labelled corners, which are the
      // entire evidence for the sentence, invisible.
      target: 'plot',
      title: 'The stable corner is the worse corner',
      body:
        'Both players would rather be at the first corner, and neither can get there. An equilibrium is just '
        + 'the cell where nobody can gain by moving alone. Nothing about that makes it a good outcome, and '
        + 'here it is the worse one.',
      onEnter: () => {
        enterDilemmaAct();
        setTourPoints([{ x: 1, y: 1 }, { x: 0, y: 0 }]);
        moveCamera(CAMERA.overview, 900);
      },
    },

    // ── Act 2: no dominant move, so the surface must go level ────────────────
    {
      target: 'matrix',
      title: 'Now take the dominance away',
      body:
        'A penalty kick: the kicker picks a side to shoot, the goalie picks a side to dive, at the same '
        + 'instant. This time neither side has a move that is always best, and what helps one hurts the '
        + 'other, so no corner can hold still.',
      onEnter: () => {
        enterMixedAct();
        // Shrink here only because the regret renderer would draw strategy lines,
        // and these two steps are introducing the surface, not the method.
        changeStepMode('shrink');
        setTourPoints([]);
        moveCamera(CAMERA.mixedOpen, 900);
      },
    },
    {
      target: 'plot',
      title: 'A surface with a twist in it',
      body:
        'Same kind of picture, different shape. This one runs straight along each axis but bends through a '
        + 'single twist. The twist is where the two players\' choices interact.',
      onEnter: () => {
        enterMixedAct();
        // Shrink here only because the regret renderer would draw strategy lines,
        // and these two steps are introducing the surface, not the method.
        changeStepMode('shrink');
        setTourPoints([]);
        moveCamera(CAMERA.mixedOpen, 900);
      },
    },
    // ── Act 3: regret — teach the lean BEFORE naming it ──────────────────────
    // The order is deliberate: show one leaning line, then both, then give the
    // lean its name at the method toggle, run the search and watch the leans
    // flatten, and only then present flatness as indifference. An earlier cut
    // presented the flat lines first and mentioned "the lean" afterwards — a
    // reference to something the reader had never been shown.
    {
      target: 'plot',
      title: 'A leaning line is an instruction',
      body:
        'Take an example point, away from any equilibrium: both players at an even half-half mix, the marked '
        + 'spot. This line is A\'s payoff as A alone varies their mix, with B held still there. It leans, '
        + 'and a leaning line is an instruction: slide to its high end. The high end is always a corner, '
        + 'all-in on one option, never a blend. As long as the line leans, A wants a corner.',
      onEnter: () => {
        // Regret mode with NOTHING solved: the strategy lines render at the
        // domain midpoints, tilted. B's line is hidden so the first lean is
        // read on its own; running:false because the visitor may arrive here
        // by stepping Back from the run.
        enterMixedAct([TRACE.strategyB]);
        changeStepMode('regret');
        // Full reset, not just running:false — arriving here by stepping Back
        // from the run otherwise keeps its path stripes and corridor residue
        // on screen, burying the one line this step exists to show.
        handleReset();
        // The example point the caption talks through, marked with its payoffs
        // exactly like the dilemma corners were. After a reset the strategy
        // lines are drawn at the domain midpoints, so (0.5, 0.5) is not a
        // stand-in for the example — it IS the point the lines pass through.
        setTourPoints([{ x: 0.5, y: 0.5 }]);
        moveCamera(CAMERA.edgeOn, 1100);
      },
    },
    {
      target: 'plot',
      title: 'The other line leans too',
      body:
        'Through the same marked point, B\'s line does the same job along B\'s own axis. It also leans, so B '
        + 'is pulled to a corner at its own high end. Two leaning lines through one point, two players each '
        + 'pulled away from the middle. Nothing in this picture, so far, would ever produce a mixture.',
      onEnter: () => {
        enterMixedAct();
        changeStepMode('regret');
        handleReset();
        setTourPoints([{ x: 0.5, y: 0.5 }]);
        moveCamera(CAMERA.mixedOpen, 1100);
      },
    },
    {
      target: 'method',
      title: 'The lean has a name',
      body:
        'That lean is Opponent Regret: how much better a player could still do against what the other one is '
        + 'actually playing. The steeper the line, the more is left on the table. This method watches the lean '
        + 'itself, and moves the players step by step so that it shrinks.',
      onEnter: () => {
        enterMixedAct();
        changeStepMode('regret');
        handleReset();
        setTourPoints([]);
      },
    },
    {
      target: 'coords',
      title: 'Each player gets a shrinking corridor',
      body:
        'Every player also carries a boundary: a range of mixes still worth considering. As regret falls, '
        + 'both corridors contract from both sides at once. But they do not finish together.',
      onEnter: () => {
        enterMixedAct();
        changeStepMode('regret');
        handleReset();
        setTourPoints([]);
        moveCamera(CAMERA.topDown, 900);
      },
    },
    {
      // Points at the GRAPH: the run starts itself, so the thing to look at is
      // the lines losing their lean, not the button that started it.
      target: 'plot',
      title: 'Watch the leans flatten',
      body:
        'The search is running. Self-interest alone always points at a corner (the best reply to any opponent '
        + 'mix is a pure strategy, never a blend), so it can never name an interior point. The contracting '
        + 'boundaries carry the search inward instead: both lines flatten together, and the one that began '
        + 'nearer level reaches indifference first. The moment it does, the run pauses.',
      onEnter: () => {
        enterMixedAct();
        changeStepMode('regret');
        setTourPoints([]);
        setTourPauseAtFirstFind(true);
        // 1x so the few-dozen-step run (λ = 0.3, set by enterMixedAct) plays
        // at a readable pace. Restored on tour close.
        setSpeed(1);
        // The markers come back ON here: this is the only step where anything is
        // moving, and they are what the visitor is being asked to watch — and
        // the idle spin stays off for the same reason, including after the run
        // converges, so the result can be read against a still camera.
        setTourHiddenTraces([]);
        setTourSpinAllowed(false);
        // Side-on rather than top-down: the flattening the caption promises is
        // a change in TILT, which a straight-down camera cannot show.
        moveCamera(CAMERA.mixedOpen, 800);
        handleReset();
        tourDefer(() => handleStep(true), 350);
      },
    },
    {
      target: 'plot',
      title: 'The first lean disappears',
      body:
        'The run paused the moment this happened: one line has gone completely flat, and its coordinate is '
        + 'found. No lean means no regret left; every mix now pays that player exactly the same. That is '
        + 'indifference, found rather than declared. The other line still leans, its corridor is still '
        + 'closing, and the search carries on there.',
      onEnter: () => {
        // Unconditional: ALWAYS rebuild the run and jump to the first-find
        // frame — the exact step the pause on the previous step lands on
        // (the run is deterministic, so this IS that frame, contracted
        // corridors and drawn paths included, not a staged lookalike).
        // Earlier versions kept the live frame when the pause had fired and
        // staged an approximation otherwise, which meant what this step
        // showed depended on how fast the visitor clicked.
        enterMixedAct();
        changeStepMode('regret');
        setTourPoints([]);
        setSpeed(1);
        handleReset();
        setTourFirstFindReq({ resume: false, nonce: Date.now() });
        moveCamera(CAMERA.edgeOn, 1100);
      },
    },
    {
      target: 'plot',
      title: 'Now watch the second coordinate',
      body:
        'The first coordinate is locked, and its corridor is closed for good. The run resumes: the other '
        + 'corridor keeps contracting, its line eases the rest of the way down, and the moment it lands '
        + 'flat the second coordinate is discovered too. The equilibrium is now fully found.',
      onEnter: () => {
        // Start EXACTLY at the first-find frame — the same step the
        // "1st NE Coord" button names (24 on this game) — then resume and
        // play to the second discovery. Unconditional rebuild, same as the
        // previous step: earlier versions reused the live run's snapshot
        // when one existed and ran afresh from step 0 otherwise, so clicking
        // past the run early produced a different animation than waiting.
        enterMixedAct();
        changeStepMode('regret');
        setTourPoints([]);
        setTourHiddenTraces([]);
        setTourSpinAllowed(false);
        setSpeed(1);
        handleReset();
        setTourFirstFindReq({ resume: true, nonce: Date.now() });
      },
    },
    {
      target: 'plot',
      title: 'Both flat: the crossing is the equilibrium',
      body:
        'Now the second coordinate locks and the other line lies flat as well. Follow the two flat lines to '
        + 'where they cross in the xy-plane below. That crossing is the mixed Nash equilibrium: no lean '
        + 'left for anyone, so nobody can gain by moving alone.',
      onEnter: () => {
        enterMixedAct();
        changeStepMode('regret');
        handleReset();
        stageMixedNE();
        moveCamera(CAMERA.interior, 1200);
      },
    },
    {
      target: 'ne',
      title: 'The coordinates come out crossed',
      body:
        'The probability that flattens your surface is built from your opponent\'s payoffs. Your own numbers '
        + 'never enter your own equilibrium mix.',
    },
    {
      target: 'ne',
      title: 'Your mixing is for them',
      body:
        'So equilibrium mixing does nothing for you. It is a service you perform for your opponent, holding '
        + 'them perfectly balanced, while their mixing does the same for you.',
      onEnter: () => {
        enterMixedAct();
        changeStepMode('regret');
        handleReset();
        stageMixedNE();
        moveCamera(CAMERA.interior, 700);
      },
    },
    {
      target: 'matrix',
      title: 'Now change the game',
      body:
        'The equilibrium sits exactly where each player\'s own incentive goes quiet. Edit any payoff and watch '
        + 'the flat spot move somewhere new.',
      onEnter: () => {
        enterMixedAct();
        changeStepMode('regret');
        setTourHiddenTraces([]);
        setTourPoints([]);
        moveCamera(CAMERA.overview, 900);
      },
    },
  ];

  // ── Trajectory Backstep ───────────────────────────────────────────────────
  const handleBackstep = () => {
    if (simState.running || !initStateRef.current || simState.stepCount <= 0) return;
    const targetStep = simState.stepCount - 1;
    // Replay the run that ACTUALLY happened. Using the live firstMover made
    // Back teleport onto the other player's trajectory — "Stepped back to step
    // 2" landed on (0,0), a point the displayed run never occupied, while every
    // log line above still read "Player A moves first".
    if (!runCtx) return;
    const replayed = replayToStep(initStateRef.current, targetStep, runCtx.payoffs, runCtx.firstMover,
      runCtx.shrinkStep, runCtx.allNE, runCtx.committedNE, runCtx.stepMode);
    simStateRef.current = replayed;
    setSimState(replayed);
    scrubPosRef.current = targetStep;
    setLogEntries(prev => [...prev, `⏮ Stepped back to step ${targetStep}`]);
  };

  // ── Jump to NE snapshot ────────────────────────────────────────────────────
  const handleJumpToNE = () => {
    const snap = neSnapshotRef.current;
    if (!snap) return;
    const paused = { ...snap, running: false };
    simStateRef.current = paused;
    setSimState(paused);
    scrubPosRef.current = paused.stepCount;
    setJumpInput(String(paused.stepCount));
    setLogEntries(prev => [...prev, `→ Jumped to step ${paused.stepCount} (first NE coordinate found)`]);
  };

  // Fulfil a pending first-find staging request (see the comment at the
  // declaration). Waits for initialized=false so it runs strictly after the
  // requesting step's handleReset — and after the x0/y0 re-freeze effect,
  // which is declared earlier and therefore runs first in the same commit.
  useEffect(() => {
    if (!tourFirstFindReq || initialized) return;
    const { resume } = tourFirstFindReq;
    setTourFirstFindReq(null);
    handleStep(false);   // initialize: precomputes the run + the NE snapshot
    handleJumpToNE();    // land on the first-find frame, paths and all
    if (resume) {
      // A beat on the found frame before it moves, so the viewer can see
      // where the playback picks up from.
      tourDefer(() => setSimState((prev) => ({ ...prev, running: true })), 400);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tourFirstFindReq, initialized]);

  // ── Step-input Jump ────────────────────────────────────────────────────────
  const handleJump = () => {
    if (!initStateRef.current || thinHistoryRef.current.length === 0) return;
    const parsed = commitStepIndex(jumpInput);
    if (parsed === null) return;
    const clamped = Math.max(0, Math.min(thinHistoryRef.current.length - 1, parsed));
    // Same frozen set as Back. This read was missed entirely by the previous
    // fix: "Go to step 3" replayed the CURRENT controls onto the old run's
    // history, landing on points the log four lines above never visited.
    if (!runCtx) return;
    const replayed = replayToStep(initStateRef.current, clamped, runCtx.payoffs, runCtx.firstMover,
      runCtx.shrinkStep, runCtx.allNE, runCtx.committedNE, runCtx.stepMode);
    simStateRef.current = replayed;
    setSimState(replayed);
    scrubPosRef.current = clamped;
    setJumpInput(String(clamped));
    setLogEntries(prev => [...prev, `→ Jumped to step ${clamped} of ${thinHistoryRef.current.length - 1}`]);
  };

  // ── Matrix Editor Input Clamps ─────────────────────────────────────────────
  const updatePayoffField = (field: keyof GamePayoffs, valStr: string) => {
    // RED-DESKTOP-9/002: a comma is REJECTED outright, not reinterpreted and
    // not silently truncated to its leading digits ("3,5" -> 3, "1,000" -> 1
    // via a bare parseFloat) — the box still shows exactly what was typed so
    // the user can see and fix the mistake, but nothing about the GAME
    // commits: no payoff change, no preset flip to "custom", no run reset.
    // The field is left exactly where it was, same as any other unparseable
    // text, and a hint says why.
    // RED-APP-21/001: out-of-range joins them. Typing "150" used to commit the
    // CLAMPED 100 into the live game on that keystroke while the box still read
    // "150" — surface, solver and cell disagreeing on screen for as long as the
    // field stayed focused. Same treatment now, and a hint says why. Blur is
    // unchanged: it still commits the clamped value and rewrites the box to it.
    const { problem } = commitNumericField(valStr, PAYOFF_RANGE, { fallback: 0, quantise: true });
    if (problem) {
      setRawPayoffs((prev) => ({ ...prev, [field]: valStr }));
      setPayoffInputHint({ field, message: numericFieldHint(problem, PAYOFF_RANGE) });
      // The comma-free prefix typed before this comma has already committed;
      // undo that now, not at blur — the plot and the solver must not spend the
      // rest of the edit on a value the user never finished typing.
      restorePreEditPayoff(field);
      return;
    }
    // Clear only a hint THIS field raised — an unrelated valid edit to a
    // different cell must not silently dismiss another cell's still-rejected
    // comma text (CodeRabbit, this branch).
    setPayoffInputHint((prev) => (prev?.field === field ? null : prev));
    setActivePreset('custom');
    setRawPayoffs((prev) => ({ ...prev, [field]: valStr }));

    // One parser, shared with the blur handler. It normalises the minus signs a
    // PDF or Word paste produces — without that the cell displays "−4" while
    // parseFloat returns NaN -> 0, so the matrix on screen and the matrix every
    // panel computes with are different games. Blur used to re-implement this
    // conversion WITHOUT the normalisation and silently reset the cell to 0.
    const clamped = commitPayoffInput(valStr);
    const nextPayoffs = { ...payoffs, [field]: clamped };
    setPayoffs(nextPayoffs);
    setInitialized(false);
    // Editing the matrix invalidates the finished run. handleLoadPreset and
    // handleGenerateGame both reset; the matrix editor did not, so a converged
    // box survived the edit and then recomputed its coordinates against the NEW
    // game while its payoffs, markers and log still described the OLD one —
    // "PURE STRATEGY NASH EQUILIBRIUM REACHED, x*=1, y*=0" above a position
    // marker sitting at (0,0). setInitialized(false) was not enough: the box
    // gates on simState.converged, not on `initialized`.
    // `runCtx !== null` is the direct answer to "is there a live run?"; the old
    // `stepCount > 0` was a proxy that missed the stepCount===0-with-a-live-run
    // state Back and "Go to step 0" produce. Red 14 break 1: Search Game, Run to
    // 49/49, Go to step 0, edit b22 to -4, Go to step 49 -> the app certified
    // "Mixed NE: x=0.333, y=0.333 E[A]=0.667 E[B]=-0.667" for a game whose real
    // equilibrium is (2/3, 1/3), where B gains 4/3 by switching, and whose E[B]
    // there is -2 exactly. The -0.667 was the pre-edit game leaking through.
    if (runCtx) handleReset(nextPayoffs);
    else if (simState.discoveredMixedX !== null) handleReset(nextPayoffs);   // coordinates the tour staged with no run behind them (P5)

    // Cancel any existing inactivity timer for this field
    if (inactiveTimersRef.current[field]) {
      clearTimeout(inactiveTimersRef.current[field]);
    }

    // Set interactive timeout: if user clears the input completely or leaves just a minus/plus sign,
    // reset to "0" after 2 seconds of inaction
    if (valStr === '' || valStr === '-' || valStr === '+' || valStr === '.') {
      inactiveTimersRef.current[field] = setTimeout(() => {
        setRawPayoffs((prev) => {
          if (prev[field] === '' || prev[field] === '-' || prev[field] === '+' || prev[field] === '.') {
            return { ...prev, [field]: '0' };
          }
          return prev;
        });
        setPayoffs((prev: GamePayoffs) => {
          if (prev[field] === 0) {
            return { ...prev, [field]: 0 };
          }
          return prev;
        });
      }, 2000); // 2 seconds of inaction
    }
  };

  const handlePayoffBlur = (field: keyof GamePayoffs) => {
    // Cancel the inactivity timer immediately when blurred
    if (inactiveTimersRef.current[field]) {
      clearTimeout(inactiveTimersRef.current[field]);
    }

    // RED-DESKTOP-9/002: a comma-holding field never committed as typed, so
    // blur reverts the DISPLAYED text to the value the cell held BEFORE this
    // edit began — the focus-time snapshot, NOT `payoffs[field]`, which the
    // comma-free leading digit may already have moved (see
    // `payoffFieldSnapshotRef`) — rather than falling into
    // commitPayoffInput's ordinary unparseable-input path (which commits 0:
    // right for genuine garbage, wrong for "reject the comma, leave the value
    // alone"). The game itself is re-asserted too, in case the change handler
    // never saw the comma arrive one keystroke at a time (a single paste of
    // "3,5" does reach it, but belt and braces costs nothing here). The hint
    // stays up until the user edits the field again.
    if (numericInputProblem(rawPayoffs[field])) {
      const snap = payoffFieldSnapshotRef.current[field];
      restorePreEditPayoff(field);
      setRawPayoffs((prev) => ({ ...prev, [field]: String(snap ? snap.value : payoffs[field]) }));
      return;
    }

    // Blur used to be a SECOND, independently written string->number conversion.
    // It lacked updatePayoffField's minus-sign normalisation, so a pasted "−4"
    // (U+2212) was accepted on change — every panel recomputed and reported the
    // equilibrium for −4 — and was then silently reset to 0 on the way out of
    // the cell, which is what clicking Run does before the run starts.
    //
    // Now there is one parser, and any blur that genuinely CHANGES a payoff goes
    // through the one writer, so it cannot miss the run invalidation either. The
    // inequality matters: without it, merely focusing a cell and leaving would
    // reset a finished run.
    const committed = commitPayoffInput(rawPayoffs[field]);
    const canonical = String(committed);
    if (payoffs[field] !== committed) {
      updatePayoffField(field, canonical);
    } else if (rawPayoffs[field] !== canonical) {
      setRawPayoffs((prev) => ({ ...prev, [field]: canonical }));
      // RED-APP-21/001: this branch corrects the BOX without going through
      // updatePayoffField, so it must clear this field's own hint itself —
      // otherwise typing "150" into a cell already holding 100 left the range
      // hint up beside a box and a game that now agree.
      setPayoffInputHint((prev) => (prev?.field === field ? null : prev));
    }
  };

  // ── Simulation log panel ──────────────────────────────────────────────────
  // Lives in the right column with an explicit height (see the placement effect)
  // so its bottom lines up with the params panel's bottom; when the converged
  // report leaves no room, it drops to a full-width band beneath both columns.
  const useFlexLog = !logBelow && inlineLogHeight != null;

  // Rendered once and used by BOTH the inline panel and the expanded overlay, so
  // the two can never drift apart in colouring or content.
  // Equilibrium lines take the colour of the marker the graph draws for that
  // equilibrium — the pure diamond's green or the mixed diamond's purple — so a
  // reader can match the log to the plot by colour alone. The KIND is read from
  // the run's own final "━━ Pure NE" / "━━ Mixed NE" line when it exists; before
  // convergence it follows the nearest equilibrium, defaulting to mixed because
  // a "✓ coordinate discovered" line is a coordinate of the mixed search.
  const logKind: 'pure' | 'mixed' = logEntries.some((l) => l.includes('━━ Pure NE'))
    ? 'pure'
    : logEntries.some((l) => l.includes('━━ Mixed NE'))
      ? 'mixed'
      : (nearestNE?.type ?? 'mixed');
  const neLineClass = logKind === 'pure'
    ? 'text-ne-pure dark:text-ne-pure'
    : 'text-ne-mixed-marker dark:text-ne-mixed-marker';
  const logLines = logEntries.map((line, idx) => {
    let colClass = 'text-slate-600 dark:text-slate-300';
    if (line.includes('✓')) {
      colClass = `${neLineClass} font-semibold`;
    } else if (line.includes('↺')) {
      if (line.includes('Ghost cycle')) {
        if (line.includes('(A)')) {
          colClass = 'text-rose-500 dark:text-rose-300 font-medium';
        } else if (line.includes('(B)')) {
          colClass = 'text-player-b-600 dark:text-player-b-300 font-medium';
        } else {
          colClass = 'text-amber-600 dark:text-amber-300 font-medium';
        }
      } else {
        colClass = 'text-amber-600 dark:text-amber-400 font-semibold';
      }
    } else if (line.includes('━━ Pure NE') || line.includes('━━ Mixed NE')) {
      colClass = `${neLineClass} font-semibold`;
    } else if (line.includes('━━')) {
      // "━━ Settled … NOT an equilibrium" is neither marker; keep the accent.
      colClass = 'text-accent-600 dark:text-accent-400 font-semibold';
    } else if (line.startsWith('Start (')) {
      // The starting-point sphere's grey, so the first line matches its marker.
      colClass = 'text-sim-start dark:text-sim-start font-semibold';
    } else if (line.includes('(A)')) {
      colClass = 'text-player-a-600 dark:text-player-a-400 font-semibold';
    } else if (line.includes('(B)')) {
      colClass = 'text-player-b-600 dark:text-player-b-400 font-semibold';
    }
    return (
      <p key={idx} className={colClass}>
        {line}
      </p>
    );
  });

  const simulationLogPanel = (
    <div
      className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 rounded-2xl flex flex-col gap-3 text-slate-700 dark:text-slate-200 shadow-sm"
      style={useFlexLog ? { height: inlineLogHeight! } : undefined}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold flex items-center gap-1.5">
          <Terminal className="w-4 h-4 text-emerald-500 dark:text-emerald-400" />
          Simulation Log
        </span>
        <button
          ref={expandLogButtonRef}
          type="button"
          onClick={() => setLogExpanded(true)}
          title="Expand log"
          aria-label="Expand simulation log"
          className="shrink-0 p-1.5 -m-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-200 dark:focus:ring-emerald-900"
        >
          <Maximize2 className="w-3.5 h-3.5" />
        </button>
      </div>
      <div
        ref={mountInlineLogRegion}
        tabIndex={0}
        role="region"
        aria-label="Simulation log"
        onScroll={handleLogScroll('inline')}
        className={`w-full overflow-y-auto bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-slate-800 rounded-xl p-4 font-mono text-xs text-slate-600 dark:text-slate-300 space-y-1 block leading-relaxed select-text focus:outline-none focus:ring-2 focus:ring-emerald-200 dark:focus:ring-emerald-900 ${useFlexLog ? 'flex-1 min-h-0' : (simState.converged ? 'h-44' : 'h-80')}`}
      >
        {logLines}
      </div>
    </div>
  );

  // ── Expanded log overlay ───────────────────────────────────────────────────
  // Fills most of the viewport over a blurred backdrop. The backdrop closes on
  // click; the dialog stops propagation so selecting log text does not dismiss
  // it — the whole point of expanding is to read and copy from it.
  // round15 (BLUE-MODAL-15): converted to <ModalSurface> — Escape (and its
  // stopPropagation against Walkthrough.tsx), the Tab trap and the registry
  // are now shared, not a hand-rolled copy (RED-APP-4/RED-APP-6/002/
  // RED-APP-7/003). Open-time focus on the LOG REGION (not the Collapse
  // button ModalSurface would default to) is the explicit effect above,
  // keyed on `logExpanded` — a `<div>`'s `autoFocus` prop is inert (React
  // only special-cases button/input/select/textarea, and a JS-inserted node
  // gets no native autofocus either), so it cannot win that race the way
  // Feedback's own `autoFocus` textarea does.
  const expandedLogOverlay = logExpanded && (
    <ModalSurface
      id="expand-log"
      open={true}
      onClose={() => setLogExpanded(false)}
      ariaLabel="Simulation log"
      // CodeRabbit CLI: `mountLogRegion`'s own `el.focus()` on the log region
      // (tabIndex={0}, a REAL control per REAL_CONTROL_SELECTOR) fires a real
      // `focusin` during the SAME commit that mounts it — before
      // useModalTabTrap's effect ever reads `lastInteractedControl` — so it
      // overwrites the correctly-recorded "Expand log" button (captured on
      // its own pointerdown moments earlier) with the log region itself,
      // which the trap's own container already contains. `opener` then
      // resolves to null and focus fell back to `[data-focus-home]` instead
      // of the button that actually opened this dialog. There is only ever
      // one opener for this dialog, so a fixed fallback is exact, not a
      // guess.
      fallbackSelector='[aria-label="Expand simulation log"]'
      overlayClassName="fixed inset-0 z-[65] flex items-center justify-center p-4 sm:p-8 bg-slate-900/60 backdrop-blur-md select-none"
      panelClassName="w-full max-w-5xl h-[90vh] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col gap-3 p-5"
    >
        <div className="flex flex-wrap items-center justify-between gap-y-1 gap-2">
          <span className="text-xs uppercase tracking-wider text-slate-500 dark:text-slate-400 font-semibold flex items-center gap-1.5">
            <Terminal className="w-4 h-4 text-emerald-500 dark:text-emerald-400" />
            Simulation Log
            <span className="normal-case tracking-normal text-muted dark:text-muted-dark font-normal">
              — {logEntries.length} {logEntries.length === 1 ? 'line' : 'lines'}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setLogExpanded(false)}
            title="Collapse log (Esc)"
            aria-label="Collapse simulation log"
            className="shrink-0 p-1.5 -m-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-200 dark:focus:ring-emerald-900"
          >
            <Minimize2 className="w-4 h-4" />
          </button>
        </div>
        <div
          ref={mountLogRegion}
          tabIndex={0}
          role="region"
          aria-label="Simulation log"
          onScroll={handleLogScroll('expanded')}
          className="flex-1 min-h-0 w-full overflow-y-auto bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-slate-800 rounded-xl p-5 font-mono text-xs sm:text-sm text-slate-600 dark:text-slate-300 space-y-1 block leading-relaxed select-text focus:outline-none focus:ring-2 focus:ring-emerald-200 dark:focus:ring-emerald-900"
        >
          {logLines}
        </div>
    </ModalSurface>
  );

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col antialiased">
      {/* Visually hidden — see `liveStatus`'s own comment above for why this
          announces run PHASE transitions only, never every log line. */}
      <div aria-live="polite" role="status" className="sr-only">{liveStatus}</div>
      {/* ── Heading Banner ──
          RED-APP-9/004: `sticky top-0` is exactly what Chromium's print
          pagination bakes in as an opaque floating box wherever the page-
          break algorithm lands it, rather than printing the header once in
          flow at the top of page 1. `data-print="static"` is the print
          stylesheet's hook (src/index.css) to reset this ONE element back
          to `position: static` for print only — the on-screen sticky
          behavior is untouched. */}
      <header
        data-print="static"
        // RED-APP-12/003: at 320x200 (a 400% zoom) the header is taller than the
        // viewport; sticky, it covered every pixel and no pointer or touch input
        // reached the page at any scroll position. Below 500 px of height it is
        // static, so ordinary scrolling moves it out of the way (the tour
        // already needed the same below 560).
        className={`bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 sticky top-0 z-30 shadow-subtle [@media(max-height:500px)]:!static${tourOpen ? ' [@media(max-height:560px)]:!static' : ''}`}
        style={isElectron ? { WebkitAppRegion: 'drag' } as React.CSSProperties : undefined}
      >
        {/* Vertical space for macOS traffic-light buttons — title sits below them, no horizontal offset needed */}
        {isElectronMac && !isFullscreen && <div className="h-9" />}
        <div className={`w-full flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 ${isElectronMac ? 'px-6 py-2' : 'px-4 py-3 sm:px-6 sm:py-4'}`}
          style={isElectron ? { WebkitAppRegion: 'no-drag' } as React.CSSProperties : undefined}
        >
          <div>
            {/* RED-APP-21/004: flex-wrap lets the title drop under the icon when the
                row is narrower than a word (390px under zoom 2); break-words is the
                last resort for a single word wider than the whole row. */}
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className="p-2 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 rounded-xl cursor-pointer select-none"
                onClick={e => { if (e.detail === 3) setIsAdminOpen(true); }}
                title=""
              >
                <Compass className="w-5.5 h-5.5" />
              </span>
              <h1 data-focus-home tabIndex={-1} className="min-w-0 break-words text-lg md:text-xl font-bold text-slate-900 dark:text-white tracking-tight">
                Nash Equilibrium Simulator
              </h1>
            </div>
            {/* Tagline is hidden on phones — the header would otherwise dominate the viewport */}
            <p className="hidden sm:block text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Best-response dynamics on 3D expected-payoff surfaces — watch the search corridor contract onto the Nash equilibrium.
              {' '}
              <button
                type="button"
                onClick={() => setTourOpen(true)}
                className="tap-24 font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                Take the tour
              </button>
            </p>
          </div>
          {isTouchDevice ? (
            /* ── TOUCH (phones + tablets): single compact row ── */
            <div data-print="hide" className="flex items-center justify-end gap-2 w-full flex-wrap">
              {!isElectron && (
                <button
                  aria-label="Get the desktop app"
                  onClick={() => setIsDownloadModalOpen(true)}
                  className="inline-flex items-center gap-1.5 bg-accent-50 hover:bg-slate-100 text-accent-700 dark:bg-accent-950/45 dark:hover:bg-accent-900/40 dark:text-accent-400 border border-accent-100 dark:border-accent-900 font-bold text-xs p-2 sm:px-3 sm:py-1.5 rounded-xl transition-all shadow-xs cursor-pointer"
                >
                  <Download className="w-4 h-4 sm:w-3.5 sm:h-3.5" /><span className="hidden sm:inline">Get Desktop App</span>
                </button>
              )}
              <button
                aria-label="Toggle dark mode" onClick={() => setDarkMode(!darkMode)}
                className="p-2 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
              >
                {darkMode ? <Sun className="w-4 h-4 text-amber-500" /> : <Moon className="w-4 h-4 text-accent-500" />}
              </button>
              <button
                aria-label="Open workspace menu" onClick={() => setIsMenuOpen(true)}
                className="p-2 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
              >
                <Menu className="w-4 h-4" />
              </button>
              {user ? (
                <div data-focus-fallback="account" className="flex items-center gap-2 bg-slate-50 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 pl-2.5 pr-1 py-1 rounded-xl">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 truncate max-w-[100px]" title={user.email}>@{user.username}</span>
                  <button onClick={handleLogout} className="text-xs font-medium text-slate-400 hover:text-danger-500 hover:bg-danger-50/50 dark:hover:bg-danger-950/50 px-2.5 py-1 rounded-lg transition-colors cursor-pointer">Log out</button>
                </div>
              ) : (
                <button
                  data-focus-fallback="account"
                  onClick={() => openAuthModal('login')}
                  className="inline-flex items-center gap-1.5 bg-accent-600 hover:bg-accent-700 text-white font-semibold text-xs px-3.5 py-1.5 rounded-xl transition-all shadow-xs cursor-pointer"
                >
                  <LogIn className="w-3.5 h-3.5" /> Sign In<span className="hidden sm:inline">&nbsp;/ Sign Up</span>
                </button>
              )}
            </div>
          ) : (
            /* ── NON-TOUCH (desktops/laptops): original flex row ── */
            <div data-print="hide" className="flex items-center flex-wrap gap-2.5">
              {!isElectron && (
                <button
                  onClick={() => setIsDownloadModalOpen(true)}
                  className="inline-flex items-center gap-1.5 bg-accent-50 hover:bg-slate-100 text-accent-700 dark:bg-accent-950/45 dark:hover:bg-accent-900/40 dark:text-accent-400 border border-accent-100 dark:border-accent-900 font-bold text-xs px-3 py-1.5 rounded-xl transition-all shadow-xs cursor-pointer"
                  title="Download macOS Desktop App"
                >
                  <Download className="w-3.5 h-3.5" /><span>Get Desktop App</span>
                </button>
              )}
              <button
                aria-label="Toggle dark mode" onClick={() => setDarkMode(!darkMode)}
                className="p-2 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                title={darkMode ? "Switch to Light Mode" : "Switch to Dark Mode"}
              >
                {darkMode ? <Sun className="w-4 h-4 text-amber-500" /> : <Moon className="w-4 h-4 text-accent-500" />}
              </button>
              <button
                id="menu-toggle-btn"
                aria-label="Open workspace menu" onClick={() => setIsMenuOpen(true)}
                className="p-2 border border-slate-200 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer animate-pulse-once"
                title="Open Workspace Center"
              >
                <Menu className="w-4 h-4" />
              </button>
              {user ? (
                <div data-focus-fallback="account" className="flex items-center gap-2 bg-slate-50 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 pl-2.5 pr-1 py-1 rounded-xl">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 truncate max-w-[120px]" title={user.email}>@{user.username}</span>
                  <button onClick={handleLogout} className="text-xs font-medium text-slate-400 dark:text-slate-400 hover:text-danger-500 hover:bg-danger-50/50 dark:hover:bg-danger-950/50 px-2.5 py-1 rounded-lg transition-colors cursor-pointer">Log out</button>
                </div>
              ) : (
                <button
                  data-focus-fallback="account"
                  onClick={() => openAuthModal('login')}
                  className="inline-flex items-center gap-1.5 bg-accent-600 hover:bg-accent-700 text-white font-semibold text-xs px-3.5 py-1.5 rounded-xl transition-all shadow-xs cursor-pointer"
                >
                  <LogIn className="w-3.5 h-3.5" /> Sign In / Sign Up
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      {/* ── Main Layout Body ── */}
      <main className="flex-1 max-w-[100rem] w-full mx-auto px-4 lg:px-6 py-8 grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* ── Left Sidebar Settings Panel (5 cols) ── */}
        <div className="lg:col-span-5 flex flex-col gap-6">

          {/* Preset Buttons Block */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col gap-4">
            <div className="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-semibold text-xs uppercase tracking-wider border-b border-slate-100 dark:border-slate-800 pb-2">
              <BookOpen className="w-4 h-4 text-rose-500" />
              Standard Scenarios
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {(['search', 'bos', 'pd', 'cnr', 'spy', 'penalty'] as const).map((key) => {
                const isSelected = activePreset === key;
                return (
                  <button
                    key={key}
                    onClick={() => handleLoadPreset(key)}
                    className={`py-2 px-3 text-xs font-semibold rounded-xl border transition-all text-center cursor-pointer ${isSelected
                        ? 'bg-accent-600 text-white border-accent-600 shadow-xs'
                        : 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-white'
                      }`}
                  >
                    {PRESETS[key].name}
                  </button>
                );
              })}
            </div>

            {/* User Custom Saved Games Segment */}
            <div className="flex flex-wrap items-center justify-between gap-y-1 text-slate-800 dark:text-slate-200 font-semibold text-xs uppercase tracking-wider border-b border-slate-100 dark:border-slate-800 pt-1.5 pb-2">
              <div className="flex items-center gap-2">
                <Award className="w-4 h-4 text-accent-500" />
                Custom Game Presets
              </div>
              {/* On the desktop the save control is available signed OUT too: the
                  database is a file in this machine's own user-data directory,
                  so there is no other tenant to separate the games from. A
                  local owner is provisioned server-side on first write, and
                  signing in later adopts whatever was saved.

                  Gated on dbMode === 'local', not on isElectron alone: the
                  desktop can also run in CLOUD mode, against the hosted API
                  and a separate token key, where there is no local owner and
                  an account is genuinely required. Showing the control there
                  would offer a save that cannot work. */}
              {(user || (isElectron && dbMode === 'local')) && (
                <button
                  onClick={() => {
                    setSaveError('');
                    beginSaveDialogSession();
                    // RED-REGEN-13/001 + RED-REGEN-14/001: a draft written for
                    // another board must not be offered for this one, and a
                    // kept draft keeps the option names it was written with.
                    // Both are the reducer's `openForBoard` — see
                    // src/utils/saveFormModel.ts; this click has no rule of
                    // its own (STRUCT-REGEN-19/001).
                    openSaveFormForBoard();
                    setIsSaveModalOpen(true);
                  }}
                  data-focus-fallback="save-preset"
                  className="inline-flex items-center gap-1 text-xs font-bold text-accent-600 dark:text-accent-400 bg-accent-50 dark:bg-accent-950/40 hover:bg-accent-100 dark:hover:bg-accent-900/50 border border-accent-200/50 dark:border-accent-800/60 px-2.5 py-1 rounded-lg transition-all cursor-pointer"
                >
                  <Plus className="w-3 h-3" /> Save Preset
                </button>
              )}
            </div>

            {/* BLUE-LIST-14: one SavedGamesList, shared with the drawer's
                Library tab — see src/components/SavedGamesList.tsx. */}
            <SavedGamesList
              games={formattedSavedGames}
              canOwnGames={canOwnGames}
              deletingGameIds={deletingGameIds}
              activePreset={activePreset}
              onLoad={handleLoadPreset}
              onEdit={openEditGame}
              onDelete={handleDeleteGame}
              onSignIn={() => {
                openAuthModal('login');
              }}
              isDark={darkMode}
              variant="sidebar"
            />

            {/* Selected Preset Narrative Card */}
            {selectedPreset?.desc && (
              selectedCustomGame ? (
                <div data-testid="preset-narrative" className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed break-words bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/50 dark:border-amber-900/45 rounded-xl p-3">
                  <strong>Custom - {selectedCustomGame.name}:</strong>{' '}
                  {/* descriptionColorTerms, not colorTermsFor: this is the
                      user's OWN description, so their highlights apply here —
                      and only here. The AI explanation below deliberately
                      keeps using colorTerms, so a user's choices can never
                      alter how the model's prose is coloured. */}
                  <ColorCoded
                    text={selectedPreset.desc}
                    aTerms={descriptionTerms.a}
                    bTerms={descriptionTerms.b}
                  />
                </div>
              ) : (
                <div
                  data-testid="preset-narrative"
                  className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/50 dark:border-amber-900/45 rounded-xl p-3"
                  dangerouslySetInnerHTML={{ __html: selectedPreset.desc }}
                />
              )
            )}
          </div>

          {/* Payoff Matrix Editor Block */}
          <div className="bg-slate-50 dark:bg-slate-950/40 p-5 rounded-2xl border border-slate-100 dark:border-slate-800 shadow-sm flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-y-1 border-b border-slate-100 dark:border-slate-800 pb-2">
              <div className="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-semibold text-sm">
                <Sliders className="w-4 h-4 text-player-b-500" />
                <span>
                  Payoff Matrix — (
                  <span className="text-player-a-500 font-semibold font-mono">A</span>,{' '}
                  <span className="text-player-b-600 dark:text-player-b-400 font-semibold font-mono">B</span>)
                </span>
              </div>
              <span className="text-xs text-muted dark:text-muted-dark font-mono">Range: [-100, 100]</span>
            </div>
            {payoffInputHint && (
              <div
                data-testid="payoff-input-hint"
                role="status"
                className="text-xs text-amber-700 dark:text-amber-400 -mt-1"
              >
                {payoffInputHint.message}
              </div>
            )}

            {/* Row-label column capped at 72px (was "auto"): mobile CI caught this
                --  an auto-sized column grows to fit whatever text is in it (e.g.
                "Football", "Stay at Home"), stealing width from the payoff-input
                columns on either side. On the iPhone 14 Pro profile (393px viewport,
                the narrowest of the three CI tests) that pushed the number inputs
                to 23-24px wide -- under the WCAG 2.2 AA 24px target floor. Capping
                the label column forces long labels to wrap (break-words is already
                on the label divs below) instead of shrinking the inputs. 72px was
                chosen empirically: re-verified against BOTH the longest label this
                branch introduced ("Stay at Home", Cops & Robbers) and the shortest
                real preset labels, on all three mobile.mjs device profiles.
                The other two tracks were bare `1fr` (== `minmax(auto, 1fr)`),
                so a label with no break opportunity (a 40-char run with no
                spaces — the label field's own maxLength, RED-APP-6/004) could
                not shrink below its unbroken min-content width, forcing the
                whole grid — and the page — 235px past a 320px viewport
                (WCAG 1.4.10). `minmax(0, 1fr)` matches what the per-cell
                payoff-pair grid below already does correctly. */}
            {/* A 2x2 payoff matrix has an irreducible width: four editable
                numbers plus row and column labels. Below ~200px of layout
                viewport (a 390px phone at 200% browser zoom) there is no
                honest side-by-side rendering — squeezing it gave 7.5px-wide
                inputs. WCAG 1.4.10 exempts content that needs a
                two-dimensional layout, so the matrix keeps a usable width and
                scrolls INSIDE this box; the document still does not. */}
            <div
              ref={matrixScroll.ref as React.RefObject<HTMLDivElement>}
              data-matrix-scroll
              tabIndex={matrixScroll.scrollable ? 0 : undefined}
              role={matrixScroll.scrollable ? 'region' : undefined}
              aria-label={matrixScroll.scrollable ? 'Payoff matrix, scrollable' : undefined}
              className="overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-300 dark:focus-visible:ring-accent-700 rounded-xl"
            >
            <div data-tour="matrix" className="@container/matrix grid grid-cols-[minmax(72px,72px)_minmax(72px,1fr)_minmax(72px,1fr)] gap-3 text-center items-center">
              <div className="text-xs font-bold text-muted dark:text-muted-dark pr-2 text-left">Tactics</div>
              <div className="text-xs max-[380px]:text-[10.5px] font-bold text-player-b-600 dark:text-player-b-400 break-words hyphens-auto" title={activeLabels.col1}>B: {activeLabels.col1}</div>
              <div className="text-xs max-[380px]:text-[10.5px] font-bold text-player-b-600 dark:text-player-b-400 break-words hyphens-auto" title={activeLabels.col2}>B: {activeLabels.col2}</div>

              {/* Row 1 inputs */}
              <div className="text-xs max-[380px]:text-[10.5px] font-bold text-player-a-500 text-left pr-2 break-words hyphens-auto" title={activeLabels.row1}>A: {activeLabels.row1}</div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @max-[28rem]/matrix:grid-cols-1 items-center border border-slate-200 dark:border-slate-700 rounded-xl p-1.5 @max-[28rem]/matrix:p-1 bg-white dark:bg-slate-950 focus-within:ring-2 focus-within:ring-accent-100/50 dark:focus-within:ring-slate-800 focus-within:border-slate-300 dark:focus-within:border-slate-700 w-full min-w-0">
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.a11}
                  onChange={(e) => updatePayoffField('a11', e.target.value)}
                  aria-label={`${activeLabels.row1 || 'Row 1'}, ${activeLabels.col1 || 'Col 1'}, Player A payoff`}
                  onFocus={() => handlePayoffFocus('a11')}
                  onBlur={() => handlePayoffBlur('a11')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-a-500 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
                <span className="text-slate-300 dark:text-slate-600 shrink-0 text-center select-none font-medium px-1 @max-[28rem]/matrix:hidden">,</span>
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.b11}
                  onChange={(e) => updatePayoffField('b11', e.target.value)}
                  aria-label={`${activeLabels.row1 || 'Row 1'}, ${activeLabels.col1 || 'Col 1'}, Player B payoff`}
                  onFocus={() => handlePayoffFocus('b11')}
                  onBlur={() => handlePayoffBlur('b11')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-b-600 dark:text-player-b-400 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @max-[28rem]/matrix:grid-cols-1 items-center border border-slate-200 dark:border-slate-700 rounded-xl p-1.5 @max-[28rem]/matrix:p-1 bg-white dark:bg-slate-950 focus-within:ring-2 focus-within:ring-accent-100/50 dark:focus-within:ring-slate-800 focus-within:border-slate-300 dark:focus-within:border-slate-700 w-full min-w-0">
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.a12}
                  onChange={(e) => updatePayoffField('a12', e.target.value)}
                  aria-label={`${activeLabels.row1 || 'Row 1'}, ${activeLabels.col2 || 'Col 2'}, Player A payoff`}
                  onFocus={() => handlePayoffFocus('a12')}
                  onBlur={() => handlePayoffBlur('a12')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-a-500 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
                <span className="text-slate-300 dark:text-slate-600 shrink-0 text-center select-none font-medium px-1 @max-[28rem]/matrix:hidden">,</span>
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.b12}
                  onChange={(e) => updatePayoffField('b12', e.target.value)}
                  aria-label={`${activeLabels.row1 || 'Row 1'}, ${activeLabels.col2 || 'Col 2'}, Player B payoff`}
                  onFocus={() => handlePayoffFocus('b12')}
                  onBlur={() => handlePayoffBlur('b12')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-b-600 dark:text-player-b-400 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
              </div>

              {/* Row 2 inputs */}
              <div className="text-xs max-[380px]:text-[10.5px] font-bold text-player-a-500 text-left pr-2 break-words hyphens-auto" title={activeLabels.row2}>A: {activeLabels.row2}</div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @max-[28rem]/matrix:grid-cols-1 items-center border border-slate-200 dark:border-slate-700 rounded-xl p-1.5 @max-[28rem]/matrix:p-1 bg-white dark:bg-slate-950 focus-within:ring-2 focus-within:ring-accent-100/50 dark:focus-within:ring-slate-800 focus-within:border-slate-300 dark:focus-within:border-slate-700 w-full min-w-0">
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.a21}
                  onChange={(e) => updatePayoffField('a21', e.target.value)}
                  aria-label={`${activeLabels.row2 || 'Row 2'}, ${activeLabels.col1 || 'Col 1'}, Player A payoff`}
                  onFocus={() => handlePayoffFocus('a21')}
                  onBlur={() => handlePayoffBlur('a21')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-a-500 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
                <span className="text-slate-300 dark:text-slate-600 shrink-0 text-center select-none font-medium px-1 @max-[28rem]/matrix:hidden">,</span>
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.b21}
                  onChange={(e) => updatePayoffField('b21', e.target.value)}
                  aria-label={`${activeLabels.row2 || 'Row 2'}, ${activeLabels.col1 || 'Col 1'}, Player B payoff`}
                  onFocus={() => handlePayoffFocus('b21')}
                  onBlur={() => handlePayoffBlur('b21')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-b-600 dark:text-player-b-400 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @max-[28rem]/matrix:grid-cols-1 items-center border border-slate-200 dark:border-slate-700 rounded-xl p-1.5 @max-[28rem]/matrix:p-1 bg-white dark:bg-slate-950 focus-within:ring-2 focus-within:ring-accent-100/50 dark:focus-within:ring-slate-800 focus-within:border-slate-300 dark:focus-within:border-slate-700 w-full min-w-0">
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.a22}
                  onChange={(e) => updatePayoffField('a22', e.target.value)}
                  aria-label={`${activeLabels.row2 || 'Row 2'}, ${activeLabels.col2 || 'Col 2'}, Player A payoff`}
                  onFocus={() => handlePayoffFocus('a22')}
                  onBlur={() => handlePayoffBlur('a22')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-a-500 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
                <span className="text-slate-300 dark:text-slate-600 shrink-0 text-center select-none font-medium px-1 @max-[28rem]/matrix:hidden">,</span>
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9.\-]*"
                  value={rawPayoffs.b22}
                  onChange={(e) => updatePayoffField('b22', e.target.value)}
                  aria-label={`${activeLabels.row2 || 'Row 2'}, ${activeLabels.col2 || 'Col 2'}, Player B payoff`}
                  onFocus={() => handlePayoffFocus('b22')}
                  onBlur={() => handlePayoffBlur('b22')}
                  className="w-full min-w-[7ch] min-h-6 text-center font-mono font-medium text-player-b-600 dark:text-player-b-400 bg-transparent border-none outline-none text-xs sm:text-sm @max-[15.5rem]/matrix:text-[13px]"
                />
              </div>
            </div>
          </div>
          </div>

          {/* Expected math formulations */}
          <div data-tour="ep" className="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col gap-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Expected-Payoff Functions
            </span>
            {/* RED-APP-21/004 family: a KaTeX expression is one nowrap unit. Let the label
                wrap onto its own line, and let the polynomial scroll INSIDE its row (min-w-0 +
                overflow-x-auto) so a long expression at a phone width under zoom never widens
                the document — the WCAG 1.4.10 failure is page-level horizontal scroll. */}
            <div className="flex flex-col gap-2 text-sm">
              <div className="flex flex-wrap items-center gap-2 bg-slate-50 dark:bg-slate-800/50 px-3 py-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
                <MathTex tex="\mathbb{E}[A]" className="text-player-a-600 dark:text-player-a-400" />
                <MathTex tex={`= ${eqAStr}`} className="text-slate-700 dark:text-slate-200" />
              </div>
              <div className="flex flex-wrap items-center gap-2 bg-slate-50 dark:bg-slate-800/50 px-3 py-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
                <MathTex tex="\mathbb{E}[B]" className="text-player-b-600 dark:text-player-b-400" />
                <MathTex tex={`= ${eqBStr}`} className="text-slate-700 dark:text-slate-200" />
              </div>
            </div>
            {/* RED-APP-21/004: two clauses as two inline nodes in a wrapping row, not one
                KaTeX string — .katex is white-space:nowrap, so a single call cannot reflow
                at a phone width under zoom (WCAG 1.4.10). Same shape as the E[A]/E[B] rows. */}
            <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
              <MathTex tex="x = P(\text{A plays Row 1}),\," />
              <MathTex tex="y = P(\text{B plays Col 1})" />
            </span>
          </div>

          {/* Configuration Parameters Panel */}
          <div ref={paramsPanelRef} data-tour="coords" className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col gap-4">
            <div className="text-slate-800 dark:text-slate-200 font-semibold text-sm border-b border-slate-100 dark:border-slate-800 pb-2">
              Simulation Coordinates & Parameters
            </div>

            {/* Starting coordinate fields. OPUS-REVIEW-APP16 N-3: the old
                aria-label="...x0" (ASCII zero) used to WIN over the visible
                "...x₀" (U+2080 subscript) label added by RED-APP-16/003's
                fix — a WCAG 2.5.3 label-in-name mismatch. Removed; the real
                <label> now supplies the accessible name, matching what is
                on screen exactly. */}
            {/* Still exactly two columns — but each may STACK rather than clip.
                The field spends 10px of left padding and 40px on the stepper's
                gutter, so a 5-character value (56px rendered) needs a 106px
                cell; two 74px cells at a 260px layout viewport (390px at 150%
                zoom) showed 2 of its 5 characters. `auto-fit` was the wrong
                primitive here: it invented empty 0px tracks and dropped the
                pair to one column at widths where it had always fitted. This
                keeps the 2-column track list and only collapses when a 7rem
                cell genuinely does not fit — below a 324px viewport, measured
                by interpolating the real cell widths (260px->74, 320px->104,
                390px->139), not guessed from a device size. */}
            <div className="grid grid-cols-2 max-[324px]:grid-cols-1 gap-4">
              <div>
                <label htmlFor={labelFor('coords', 'x0')} className="block text-xs text-player-a-500 font-semibold mb-1">Row Start Point (x₀)</label>
                <div className="relative">
                  <input
                    id={labelFor('coords', 'x0')}
                    type="number"
                    min="0.0"
                    max="1.0"
                    step="0.01"
                    value={x0}
                    onChange={(e) => {
                      setX0(e.target.value);
                      setInitialized(false);
                      const problem = startFieldProblem(e.target.value);
                      setStartInputHint(problem
                        ? { axis: 'x', message: numericFieldHint(problem, START_RANGE) }
                        : (prev) => (prev?.axis === 'x' ? null : prev));
                    }}
                    onBlur={() => commitStartField('x')}
                    className="no-native-spinner w-full font-mono text-sm bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 p-2 pr-8 rounded-xl focus:ring-rose-200 focus:outline-none"
                  />
                  <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex flex-col">
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label="Increase x₀"
                      onClick={() => stepStartPoint('x', 1)}
                      className="tap-24 flex items-center justify-center px-1 py-0.5 rounded-md leading-none text-slate-400 hover:text-player-a-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                    >
                      <ChevronUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label="Decrease x₀"
                      onClick={() => stepStartPoint('x', -1)}
                      className="tap-24 flex items-center justify-center px-1 py-0.5 rounded-md leading-none text-slate-400 hover:text-player-a-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                    >
                      <ChevronDown className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
              <div>
                <label htmlFor={labelFor('coords', 'y0')} className="block text-xs text-player-b-600 dark:text-player-b-400 font-semibold mb-1">Col Start Point (y₀)</label>
                <div className="relative">
                  <input
                    id={labelFor('coords', 'y0')}
                    type="number"
                    min="0.0"
                    max="1.0"
                    step="0.01"
                    value={y0}
                    onChange={(e) => {
                      setY0(e.target.value);
                      setInitialized(false);
                      const problem = startFieldProblem(e.target.value);
                      setStartInputHint(problem
                        ? { axis: 'y', message: numericFieldHint(problem, START_RANGE) }
                        : (prev) => (prev?.axis === 'y' ? null : prev));
                    }}
                    onBlur={() => commitStartField('y')}
                    className="no-native-spinner w-full font-mono text-sm bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 p-2 pr-8 rounded-xl focus:ring-accent-100 focus:outline-none"
                  />
                  <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex flex-col">
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label="Increase y₀"
                      onClick={() => stepStartPoint('y', 1)}
                      className="tap-24 flex items-center justify-center px-1 py-0.5 rounded-md leading-none text-slate-400 hover:text-player-b-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                    >
                      <ChevronUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label="Decrease y₀"
                      onClick={() => stepStartPoint('y', -1)}
                      className="tap-24 flex items-center justify-center px-1 py-0.5 rounded-md leading-none text-slate-400 hover:text-player-b-500 hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                    >
                      <ChevronDown className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
            {startInputHint && (
              <div
                data-testid="start-input-hint"
                role="status"
                className="text-xs text-amber-700 dark:text-amber-400 -mt-2"
              >
                {startInputHint.message}
              </div>
            )}

            {/* Who moves first choice */}
            <div>
              {/* RED-APP-16/003: not a single-control label — heading over a
                  button GROUP, so it is a plain heading (id + aria-labelledby
                  on the group) rather than a `<label>` with no control to
                  associate via htmlFor. */}
              <div id={labelFor('group', 'first-mover')} className="block text-xs text-slate-600 dark:text-slate-300 font-medium mb-1.5">Who moves first?</div>
              <div role="group" aria-labelledby={labelFor('group', 'first-mover')} className="grid grid-cols-2 gap-2">
                {(['A', 'B'] as const).map((player) => {
                  const active = firstMover === player;
                  return (
                    <button
                      key={player}
                      onClick={() => changeFirstMover(player)}
                      className={`py-2 px-3 text-xs font-semibold rounded-xl border transition-all ${active
                          ? player === 'A'
                            ? 'bg-player-a-500 text-white border-player-a-500'
                            : 'bg-player-b-600 text-white border-player-b-600'
                          : 'bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                        }`}
                    >
                      Player {player}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* visual tracking choice */}
            <div>
              {/* RED-APP-16/003: group heading, see "Who moves first?" above. */}
              <div id={labelFor('group', 'tracking')} className="block text-xs text-slate-600 dark:text-slate-300 font-medium mb-1.5">Expected Payoff Surface Tracking</div>
              <div role="group" aria-labelledby={labelFor('group', 'tracking')} className="grid grid-cols-3 gap-1.5">
                {(['A', 'B', 'both'] as const).map((m) => {
                  const active = trackingMode === m;
                  return (
                    <button
                      key={m}
                      onClick={() => setTrackingMode(m)}
                      className={`py-2 px-1 text-xs font-semibold rounded-xl border transition-all text-center ${active
                          ? m === 'A'
                            ? 'bg-player-a-500 text-white border-player-a-500'
                            : m === 'B'
                              ? 'bg-player-b-600 text-white border-player-b-600'
                              : 'bg-ne-mixed-600 text-white border-ne-mixed-600'
                          : 'bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                        }`}
                    >
                      {m === 'both' ? 'Both Plots' : `Player ${m}`}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Convergence method */}
            <div data-tour="method">
              {/* RED-APP-16/003: group heading, see "Who moves first?" above. */}
              <div id={labelFor('group', 'convergence-method')} className="block text-xs text-slate-600 dark:text-slate-300 font-medium mb-1.5">Convergence Method</div>
              <div role="group" aria-labelledby={labelFor('group', 'convergence-method')} className="grid grid-cols-2 gap-2">
                {([
                  { key: 'shrink', label: 'Domain Shrink' },
                  { key: 'regret', label: 'Opponent Regret' },
                ] as const).map(({ key, label }) => {
                  const active = stepMode === key;
                  return (
                    <button
                      key={key}
                      onClick={() => changeStepMode(key)}
                      className={`py-2 px-2 text-xs font-semibold rounded-xl border transition-all text-center ${active
                          ? 'bg-accent-600 text-white border-accent-600 shadow-xs'
                          : 'bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                        }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <span className="text-xs text-muted dark:text-muted-dark mt-1.5 block">
                {stepMode === 'regret'
                  ? "Steps each player's strategy by the opponent's regret, animating the strategy line flattening into the indifference line (mixed-strategy games only)."
                  : 'Contracts the search corridor by a fixed step, bisecting when a coordinate is overshot.'}
              </span>
            </div>

            {/* Step size / regret weight */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-slate-600 dark:text-slate-300 font-medium mb-1">
                <span>{stepMode === 'regret' ? 'Regret Step Weight (λ)' : 'Initial Domain Shrink Step Size'}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={shrinkStepRaw}
                  onFocus={() => { stepFieldSnapshotRef.current = shrinkStep; }}
                  onChange={(e) => {
                    const v = e.target.value;
                    setShrinkStepRaw(v);
                    // RED-APP-21/001: out-of-range is a problem here too — typing
                    // "5" used to set the step to the clamped 0.999 live while the
                    // box read 5, and "0" kept the old step with nothing on screen
                    // saying the field had been ignored.
                    const { problem: stepProblem } = commitStepSizeField(v, shrinkStep);
                    if (stepProblem) {
                      setStepInputHint(numericFieldHint(stepProblem, STEP_SIZE_RANGE));
                      const snap = stepFieldSnapshotRef.current;
                      if (snap !== null && snap !== shrinkStep) setShrinkStep(snap);
                      return;
                    }
                    setStepInputHint(null);
                    setShrinkStep(commitStepSize(v, shrinkStep));
                  }}
                  onBlur={() => {
                    if (numericInputProblem(shrinkStepRaw)) {
                      const snap = stepFieldSnapshotRef.current ?? shrinkStep;
                      setShrinkStep(snap);
                      // not-a-rendering: the step-size FIELD's own text, a setting, not
                      // a probability or a payoff.
                      setShrinkStepRaw(snap.toFixed(3));
                      return; // the hint stays until the next edit
                    }
                    // Unchanged: blur COMMITS the clamped value and rewrites the
                    // box to it, so the two agree and the hint has nothing left
                    // to warn about (RED-APP-21/001).
                    const clamped = commitStepSize(shrinkStepRaw, shrinkStep);
                    setShrinkStep(clamped);
                    // not-a-rendering: the step-size FIELD's own text (setting).
                    setShrinkStepRaw(clamped.toFixed(3));
                    setStepInputHint(null);
                  }}
                  aria-label={stepMode === 'regret' ? 'Regret Step Weight (lambda)' : 'Initial Domain Shrink Step Size'}
                  className="w-20 font-mono font-semibold text-accent-600 dark:text-accent-400 text-right bg-transparent border-b border-accent-300 dark:border-accent-700 focus:outline-none focus:border-accent-500"
                />
              </div>
              {stepInputHint && (
                <div data-testid="step-input-hint" role="status" className="text-xs text-amber-700 dark:text-amber-400 text-right -mt-0.5 mb-1">
                  {stepInputHint}
                </div>
              )}
              <input
                type="range"
                min="0.001"
                max="0.999"
                step="0.001"
                value={shrinkStep}
                /* not-a-rendering: the step-size FIELD's own text (setting). */ onChange={(e) => { const v = commitStepSize(e.target.value, shrinkStep); setShrinkStep(v); setShrinkStepRaw(v.toFixed(3)); setStepInputHint(null); }}
                aria-label={stepMode === 'regret' ? 'Regret Step Weight (lambda) slider' : 'Initial Domain Shrink Step Size slider'}
                className="w-full accent-accent-600 h-1 bg-slate-100 dark:bg-slate-800 rounded-lg appearance-none cursor-pointer"
              />
              <span className="text-xs text-muted dark:text-muted-dark mt-1 block">
                {stepMode === 'regret'
                  ? 'Larger λ glides in faster; keep it modest so the line flattens smoothly without overshooting. As the opponent’s regret → 0, the steps shrink and the line eases into the flat shelf.'
                  : 'Sets how much the search corridor contracts per detected cycle; switches to bisection method when a Player overshoots a mixed equilibrium coordinate.'}
              </span>
            </div>
          </div>
        </div>

        {/* ── Right Panel Simulation Console & Plots (7 cols) ── */}
        <div className="lg:col-span-7 flex flex-col gap-6">

          {/* Plot Legend Info Line */}
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 items-center text-xs text-slate-500 justify-center lg:justify-start">
            <span className="flex items-center gap-1 text-player-a-600 dark:text-player-a-400"><LegendSwatch shape="surface" /> E[A] Surface</span>
            <span className="flex items-center gap-1 text-player-b-600 dark:text-player-b-400"><LegendSwatch shape="surface" /> E[B] Surface</span>
            <span className="flex items-center gap-1 text-player-a-500 dark:text-player-a-400 font-medium"><LegendSwatch shape="line" /> A Moves</span>
            <span className="flex items-center gap-1 text-player-b-600 dark:text-player-b-400 font-medium"><LegendSwatch shape="line" /> B Moves</span>
            <span className="flex items-center gap-1 font-semibold text-ne-pure dark:text-ne-pure"><LegendSwatch shape="diamond" /> Pure NE</span>
            <span className="flex items-center gap-1 text-ne-mixed-600 dark:text-ne-mixed-400 font-bold"><LegendSwatch shape="diamond" /> Mixed NE</span>
            <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400"><LegendSwatch shape="dashed" /> Domain</span>
            <span className="flex items-center gap-1 text-orange-500 dark:text-orange-400"><LegendSwatch shape="dashed" /> Search Corridor</span>
            <span className="flex items-center gap-1 text-orange-500 dark:text-orange-400"><LegendSwatch shape="ring" /> Ghost positions</span>
          </div>

          {/* RED-APP-9/004: printed/PDF output replaces the plot with this
              same legend line (on-screen it stays exactly as it was) plus a
              print-only note — the WebGL canvas below is hidden for print
              ([data-tour="plot"] in src/index.css), since Chromium's print
              path does not reliably rasterize it. `hidden print:block`
              keeps this invisible on screen (Tailwind's built-in print
              variant), so nothing changes for the interactive app. */}
          <p className="hidden print:block text-xs text-slate-500">
            The interactive 3D plot is not shown in print — WebGL canvases do not render in a printed page.
            Open this game in the app to view it.
          </p>

          {/* Plotly 3D visual component */}
          <PlotlyView
            payoffs={payoffs}
            simState={simState}
            trackingMode={trackingMode}
            tourPoints={tourPoints}
            hiddenTraces={tourHiddenTraces}
            // The spin runs whenever the simulation isn't — in the tour it is
            // additionally gated per-step (tourSpinAllowed). Outside the tour
            // nothing is permanent: graph activity halts the spin and it
            // returns by itself after 10s of inactivity. A fresh or newly
            // loaded game spins straight away (spinDelayMs 0 — handleReset
            // bumps the nonce so this restarts on every load); a PAUSED or
            // finished run first waits out the same 10s, since the visitor
            // is likely mid-inspection.
            idleSpin={tourOpen ? tourSpinAllowed && !simState.running : !simState.running}
            spinNonce={tourSpinNonce}
            spinDelayMs={!tourOpen && initialized ? 10000 : 0}
            spinAutoResumeMs={tourOpen ? 0 : 10000}
            // Pressing anywhere on the graph pauses a running simulation —
            // reaching into the picture means the visitor wants to inspect
            // it, not race the markers. No auto-resume (unlike the spin's
            // countdown): Run continues exactly where it stopped. Gated off
            // during the tour, whose scripted playback a stray press would
            // desync.
            onGraphPress={() => {
              if (!tourOpen && simStateRef.current.running) {
                setSimState((prev) => ({ ...prev, running: false }));
              }
            }}
            allNE={allNE}
            isDark={darkMode}
            // Frozen with the rest of the run context: switching method on a
            // finished run redrew a trajectory that never used it — the regret
            // box switches to the per-axis domain the shrink stepper never
            // writes, so the drawn box snapped back to the full unit square.
            stepMode={runCtx?.stepMode ?? stepMode}
          />

          {/* Progress bar + step input + NE jump — always visible once simulation starts */}
          <div className="flex flex-col gap-2 px-3 py-2.5 rounded-xl border bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800">
            {/* Bar row — only shown after first step */}
            {thinHistory.length > 1 && (
              <div className="flex flex-wrap items-center gap-3">{/* RED-APP-21/004: wraps at 390px zoom 2 */}
                <span className="text-xs font-medium shrink-0 text-slate-500 dark:text-slate-400">Progress</span>
                <div className="flex-1 min-w-16 h-2 rounded-full overflow-hidden bg-slate-200 dark:bg-slate-700">
                  <div
                    className="h-full rounded-full bg-accent-500 transition-all duration-150"
                    style={{ width: `${Math.min(100, (simState.stepCount / (thinHistory.length - 1)) * 100)}%` }}
                  />
                </div>
                <span className="text-xs font-mono shrink-0 text-amber-500 font-semibold">
                  {simState.stepCount} / {thinHistory.length - 1}
                </span>
              </div>
            )}
            {/* Step input row + NE button + converged status */}
            <div className="flex items-center gap-2 flex-wrap">
              {thinHistory.length > 1 && (
                <>
                  <label htmlFor={labelFor('sim', 'go-to-step')} className="text-xs font-medium shrink-0 text-slate-500 dark:text-slate-400">Go to step</label>
                  <input
                    id={labelFor('sim', 'go-to-step')}
                    type="number"
                    min={0}
                    max={thinHistory.length - 1}
                    value={jumpInput}
                    onChange={e => setJumpInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleJump(); }}
                    placeholder={`0 – ${thinHistory.length - 1}`}
                    className="no-native-spinner w-28 px-2 py-1 text-xs rounded-lg border font-mono bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 placeholder-slate-400 dark:placeholder-slate-600"
                  />
                  <button
                    onClick={handleJump}
                    className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-accent-600 hover:bg-accent-700 text-white transition-all"
                  >
                    Go
                  </button>
                </>
              )}
              {/* Enabled in BOTH modes: regret used to lock the two coordinates
                  atomically (so this marker coincided with convergence and was
                  hidden there), but it now declares them individually — the
                  first find is a real, distinct moment in either mode. */}
              {mixedNE && (
                <button
                  onClick={handleJumpToNE}
                  disabled={!neSnapshot}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-lg border transition-all ${
                    neSnapshot
                      ? 'border-ne-mixed-300 dark:border-ne-mixed-700 text-ne-mixed-700 dark:text-ne-mixed-400 hover:bg-ne-mixed-50 dark:hover:bg-ne-mixed-900/30 cursor-pointer'
                      : 'border-slate-200 dark:border-slate-700 text-slate-400 dark:text-slate-600 cursor-not-allowed'
                  }`}
                >
                  {neSnapshot ? `1st NE Coord (step ${neSnapshot.stepCount})` : '1st NE Coord'}
                </button>
              )}
              {!simState.converged && runTruncated && thinHistory.length > 1 && (
                <span className="ml-auto inline-flex items-center gap-1.5 text-xs font-medium bg-amber-100/95 dark:bg-amber-950/90 text-amber-800 dark:text-amber-300 py-1 px-2.5 rounded-full border border-amber-200 dark:border-amber-800">
                  <AlertTriangle className="w-3.5 h-3.5" /> Stopped at the {thinHistory.length - 1}-step limit — not an equilibrium
                </span>
              )}
              {simState.converged && (
                <span className="ml-auto inline-flex items-center gap-1.5 text-xs font-medium bg-emerald-100/95 dark:bg-emerald-950/90 text-emerald-800 dark:text-emerald-300 py-1 px-2.5 rounded-full border border-emerald-200 dark:border-emerald-800 animate-fade-in">
                  <CheckCircle2 className="w-3.5 h-3.5" /> {simState.convergedIsNE === false ? 'Settled (not an NE)' : 'Converged'}
                </span>
              )}
            </div>
          </div>

          {/* Simulation Controls Dashboard */}
          <div data-tour="controls" className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col gap-4">

            {/* Play trigger buttons row */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                <button
                  onClick={togglePlay}
                  className={`flex items-center gap-1 mt-0.5 py-2 px-3 sm:px-5 text-xs sm:text-sm font-semibold rounded-xl text-white transition-all shadow-xs ${simState.running
                      ? 'bg-yellow-500 hover:bg-yellow-600'
                      : 'bg-accent-600 hover:bg-accent-700'
                    }`}
                >
                  {simState.running ? (
                    <>
                      <Pause className="w-3.5 h-3.5 fill-white" /> Pause
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5 fill-white" /> Run
                    </>
                  )}
                </button>

                <button
                  onClick={() => handleStep()}
                  disabled={simState.running || (thinHistory.length > 0 && simState.stepCount >= thinHistory.length - 1)}
                  className="flex items-center gap-1 mt-0.5 py-2 px-2.5 sm:px-4 text-xs sm:text-sm font-semibold rounded-xl border border-slate-200 dark:border-slate-700 text-accent-600 dark:text-accent-400 bg-accent-50/50 dark:bg-accent-950/20 hover:bg-accent-50 dark:hover:bg-accent-950/40 transition-all disabled:opacity-50 disabled:bg-slate-50 dark:disabled:bg-slate-800 disabled:text-slate-400 disabled:border-slate-200 dark:disabled:border-slate-700"
                >
                  <SkipForward className="w-3.5 h-3.5" /> Step
                </button>

                <button
                  onClick={handleBackstep}
                  disabled={simState.running || !initStateRef.current || simState.stepCount === 0}
                  className="flex items-center gap-1 mt-0.5 py-2 px-2 sm:px-3 text-xs sm:text-sm font-medium rounded-xl border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all disabled:opacity-40"
                >
                  <ChevronLeft className="w-3.5 h-3.5" /> Back
                </button>

                <button
                  onClick={() => handleReset()}
                  className="flex items-center gap-1 mt-0.5 py-2 px-2 sm:px-3 text-xs sm:text-sm font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> Reset
                </button>
              </div>

              {/* Speed slider — wraps for RED-APP-21/004 (phone width under zoom) */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">Loop Speed</span>
                <input
                  type="range"
                  min="1"
                  max="10"
                  value={speed}
                  onChange={(e) => setSpeed(commitStepIndex(e.target.value) ?? 5)}
                  aria-label="Loop Speed"
                  className="w-20 accent-accent-600 h-1 bg-slate-100 dark:bg-slate-800 rounded-lg appearance-none cursor-pointer"
                />
                <span className="text-xs font-mono text-muted dark:text-muted-dark font-semibold">{speed}x</span>
              </div>
            </div>

            {/* Realtime coordinates outputs */}
            {/* RED-APP-21/004 + self-attack: at 390px × zoom 2 two fixed columns are
                44px wide, so the cards used to widen the DOCUMENT. `break-words` stopped
                that by shredding every label to one character per line, and clamping the
                cards clipped "0.217" to "0". Let the COLUMN COUNT respond instead:
                auto-fit drops to one column when two no longer fit, so nothing overflows,
                nothing is clipped, and labels still wrap at word boundaries. */}
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(7rem,100%),1fr))] md:grid-cols-4">
              <div className="bg-slate-50 dark:bg-slate-950/40 p-3 rounded-xl border border-slate-100 dark:border-slate-800">
                <span className="text-xs text-player-a-500 font-bold uppercase block tracking-wider">
                  x: P(A playing Row 1)
                </span>
                <span className="text-sm font-bold text-slate-800 dark:text-slate-200 font-mono">
                  {/* STRUCT-MATH-19/001: the shared probability formatter, the same
                      contract the E[A]/E[B] boxes beside this one already use. A bare
                      `.toFixed(3)` printed "0.000" for a start point of 0.0004. S10: `shown`, not the
                      r3-collapsed cx/cy, which still printed it after the first step and 0.219 beside x*=0.22. */}
                  {fmtProbFixed(shown.x)}
                </span>
              </div>
              <div className="bg-slate-50 dark:bg-slate-950/40 p-3 rounded-xl border border-slate-100 dark:border-slate-800">
                <span className="text-xs text-player-b-600 dark:text-player-b-400 font-semibold uppercase block tracking-wider">
                  y: P(B playing Col 1)
                </span>
                <span className="text-sm font-bold text-slate-800 dark:text-slate-200 font-mono">
                  {fmtProbFixed(shown.y)}
                </span>
              </div>
              <div className="bg-slate-50 dark:bg-slate-950/40 p-3 rounded-xl border border-slate-100 dark:border-slate-800">
                <span className="text-xs text-slate-500 dark:text-slate-400 block tracking-wider">
                  Expected Payoff E[A]
                </span>
                <span className="text-sm font-bold text-player-a-500 font-mono">
                  {fmtPayoff(EA(shown.x, shown.y, payoffs))}
                </span>
              </div>
              <div className="bg-slate-50 dark:bg-slate-950/40 p-3 rounded-xl border border-slate-100 dark:border-slate-800">
                <span className="text-xs text-slate-500 dark:text-slate-400 block tracking-wider">
                  Expected Payoff E[B]
                </span>
                <span className="text-sm font-bold text-player-b-600 dark:text-player-b-400 font-mono">
                  {fmtPayoff(EB(shown.x, shown.y, payoffs))}
                </span>
              </div>
            </div>
          </div>
          {/* `converged` means STATIONARY, not "is an equilibrium". A
              best-response path can settle where a player still gains by
              switching, and this box then announced a Nash equilibrium at a
              point with regret 18. Gate on the regret-oracle result. */}
          {simState.converged && simState.convergedIsNE !== false && !runStale && nearestNE && (() => {
            // RED-MATH-9/001/CodeRabbit: the visible banner is the OTHER
            // dynamic narration channel a sighted user reads the instant a
            // run converges — same class as the sim log/aria-live wording
            // above. `realisedConcept` alone can say 'pure' at a settled
            // point that is STILL on a continuum (both coordinates land
            // exactly on a corner that a continuum also covers), so this
            // gates on the SAME `continuumDescAtSettled` the aria-live
            // announcement uses, never a second, independent check.
            const onContinuumBanner = !!continuumDescAtSettled;
            const bannerIsMixedStyle = onContinuumBanner || realisedConcept === 'mixed';
            return (
            <div className={`p-5 rounded-2xl border flex flex-col gap-3 shadow-xs animate-fade-in ${bannerIsMixedStyle
                ? 'bg-ne-mixed-50 dark:bg-ne-mixed-950/20 border-ne-mixed-200 dark:border-ne-mixed-800/60'
                : 'bg-emerald-50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800/60'
              }`}>
              <div className="flex flex-wrap items-center gap-2">{/* RED-APP-21/004: wraps at 390px zoom 2 */}
                <span className={`p-1.5 rounded-lg ${bannerIsMixedStyle ? 'bg-ne-mixed-100 dark:bg-ne-mixed-900/60 text-ne-mixed-700 dark:text-ne-mixed-300' : 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                  }`}>
                  <Award className="w-5 h-5" />
                </span>
                <span className={`text-sm font-bold uppercase tracking-wider ${bannerIsMixedStyle ? 'text-ne-mixed-900 dark:text-ne-mixed-200' : 'text-emerald-900 dark:text-emerald-200'
                  }`}>
                  {onContinuumBanner
                    ? 'Settled on the Equilibrium Continuum'
                    : `${realisedConcept === 'mixed' ? 'Mixed' : 'Pure'} Strategy Nash Equilibrium Reached`}
                </span>
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 py-3 bg-white/75 dark:bg-slate-900/65 px-4 rounded-xl border border-slate-100 dark:border-slate-800 text-xs shadow-3xs">
                <span className="text-player-a-600 dark:text-player-a-400">
                  <MathTex tex={`x^* = ${texProb(resolved.x)}`} />
                </span>
                <span className="text-player-b-600 dark:text-player-b-400">
                  <MathTex tex={`y^* = ${texProb(resolved.y)}`} />
                </span>
                <span className="text-slate-700 dark:text-slate-200">
                  <MathTex tex={`\\mathbb{E}[A] ${payoffTexRhs(EA(resolved.x, resolved.y, payoffs))}`} />
                </span>
                <span className="text-slate-700 dark:text-slate-200">
                  <MathTex tex={`\\mathbb{E}[B] ${payoffTexRhs(EB(resolved.x, resolved.y, payoffs))}`} />
                </span>
              </div>

              {/* THE CONVENTION, stated rather than left to be discovered.
                  Nothing above is false — every number is the correct value of
                  the quantity it names, computed at the exact equilibrium and
                  rounded once, at display time. What is NOT true is that the
                  four PRINTED numbers form a self-consistent tuple: substitute
                  the printed x* and y* into E[A] and you land somewhere else,
                  for 50.5% of mixed equilibria on integer payoffs in [-9,9]
                  (worst 0.008) and 90.0% at the +/-100 clamp (worst 0.093).
                  Those two figures count E[A] ALONE; counting a mixed NE as
                  affected when EITHER payoff moves gives 77.5% and 99.0%, which
                  is the same phenomenon on a wider population, not a different
                  measurement.
                  A reader who checks the arithmetic by hand — which is exactly
                  what this app invites, and what a referee will do — concludes
                  the app is wrong.

                  Printing more coordinate digits was the alternative and it
                  does NOT close the gap: making the substitution reproduce BOTH
                  printed payoffs needs 5 dp for 99.7% of mixed NEs at int[-9,9]
                  and 6 dp for 98.7% at int[-100,100], and never reaches 100%.
                  That buys "x* = 0.333333" on the Search Game preset in
                  exchange for a guarantee it cannot deliver.

                  And recomputing the payoffs AT the rounded profile is ruled
                  out: it was the old convention, and it made the solver label
                  and the templated prose print 2.315 and 2.316 for the same
                  quantity. Today both say 2.316.

                  Mixed only. At a pure equilibrium the coordinates are exactly
                  0 or 1, the substitution reproduces the payoff exactly, and
                  the caveat would be noise. Wording kept in step with the
                  convention comment in gameEngine.ts. */}
              {realisedConcept === 'mixed' && (
                <p className="text-[11px] leading-snug text-muted dark:text-muted-dark -mt-1 px-1">
                  Computed at the exact equilibrium, then rounded to 3 dp for display — recomputing E[A] from the rounded x* and y* can differ in the last digits.
                </p>
              )}

              <div className="bg-white/50 dark:bg-slate-900/30 p-3.5 rounded-xl border border-slate-100 dark:border-slate-800 text-xs font-mono text-slate-600 dark:text-slate-300 space-y-1">
                {realisedConcept === 'mixed' ? (
                  <>
                    {/* RED-APP-21/004: a KaTeX line is one nowrap unit — same
                        min-w-0/overflow-x-auto treatment as the E[A]/E[B] rows. */}
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-sans font-semibold text-player-a-600 dark:text-player-a-400">
                        {lines.a.indifferent ? 'A indifferent:' : 'A strictly prefers:'}
                      </span>
                      <MathTex tex={lines.a.tex} />
                    </div>
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-sans font-semibold text-player-b-600 dark:text-player-b-400">
                        {lines.b.indifferent ? 'B indifferent:' : 'B strictly prefers:'}
                      </span>
                      <MathTex tex={lines.b.tex} />
                    </div>
                    <div className="text-xs text-muted dark:text-muted-dark mt-2 font-sans font-medium">
                      {/* The COUNT is real (the regret branch increments
                          cycleCount too), but "search corridors" is the shrink
                          method's furniture — the regret log has no corridor
                          lines at all. Name what the run actually did. */}
                      Resolved via {simState.cycleCount} {(runCtx?.stepMode ?? stepMode) === 'regret'
                        ? 'regret contraction cycles' : 'contraction cycles of search corridors'}.
                    </div>
                  </>
                ) : (
                  <div className="font-sans text-xs">
                    {/* This printed nearestNE.eA — the payoff of the NEAREST
                        equilibrium — not what the run actually realised. On the
                        red-team fixture it claimed a committed payoff of 9.000
                        two lines below a box showing E[A] = -9.000. */}
                    {/* The NUMBER was corrected to the realised payoff, but the
                        NOUN still claimed "optimal pure NE payoff" on runs that
                        settled at a profile that is not a pure NE at all. Say
                        what actually happened. */}
                    {/* `toFixed(3)` here could print "-0.000" — a negative zero
                        that both claims the payoff is nothing and reads as a
                        typo. This is prose, not TeX, so it takes `fmtPayoff`
                        (which says "less than 0.001" in words) rather than
                        `payoffTexRhs`. */}
                    Mover priority settled. Player {(runCtx?.firstMover ?? firstMover) === 'A' ? 'A' : 'B'} moved first and realised {fmtPayoff((runCtx?.firstMover ?? firstMover) === 'A' ? EA(resolved.x, resolved.y, payoffs) : EB(resolved.x, resolved.y, payoffs))}.
                  </div>
                )}
              </div>
            </div>
            );
          })()}

          {/* Game situation description box */}
          <div ref={reportPanelRef} className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col gap-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300 h-fit">
            <div className="text-slate-800 dark:text-slate-100 font-semibold text-sm border-b border-rose-100/50 dark:border-slate-800 pb-2 flex items-center gap-1.5">
              <Compass className="w-4 h-4 text-emerald-500" />
              Game-Theoretic Report
            </div>

            <div className="space-y-3">
              <div data-tour="ne">
                <strong className="text-slate-700 dark:text-slate-200">Calculated Nash Equilibria:</strong>
                <ul className="list-disc pl-5 mt-1 text-slate-600 dark:text-slate-300 space-y-1">
                  {/* strayNE, not allNE (RED-MATH-9/002): a point already
                      covered by a continuum bullet below gets no separate
                      "Pure/Mixed NE" bullet of its own — it is no more
                      special than any other point on that same component. */}
                  {strayNE.map((ne, idx) => (
                    <li key={idx}>
                      {/* ColorCoded inside: nested spans recolor the Row/Col
                          and coordinate pieces while the outer class keeps
                          the label's own weight and base hue. */}
                      <span className={`font-semibold ${ne.type === 'mixed' ? 'text-ne-mixed-600 dark:text-ne-mixed-400' : 'text-slate-800 dark:text-slate-100'}`}>
                        <ColorCoded text={ne.label} />
                      </span>{' '}
                      {/* Recomputed via `neValues`, not read from ne.eA/eB: those are
                          stored pre-rounded, and -0 === 0 in JavaScript, so a bare
                          fmtPayoff swap would keep printing a false zero. */}
                      with values <ColorCoded text={`E[A]=${neValues(ne, payoffs).a}, E[B]=${neValues(ne, payoffs).b}`} />
                    </li>
                  ))}
                  {continua.map((line, idx) => (
                    <li key={`cont-${idx}`} className="text-ne-mixed-600 dark:text-ne-mixed-400">
                      <ColorCoded text={line} />
                    </li>
                  ))}
                  {strayNE.length === 0 && continua.length === 0 && (
                    <li className="text-rose-500 font-medium">No standard NE found in real dimensions.</li>
                  )}
                </ul>
              </div>

              {indifferenceStatus.any && (
                <div className="bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200/50 dark:border-amber-900/30 rounded-xl p-3.5 text-xs text-amber-800 dark:text-amber-300 space-y-1.5 shadow-sm leading-relaxed">
                  <div className="font-semibold flex items-center gap-1.5 text-amber-900 dark:text-amber-100">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                    Flat Payoffs & Indifference Notice
                  </div>
                  {indifferenceStatus.both ? (
                    <p>
                      Because all choices yield identical payoffs, <strong>every single point</strong> in the continuous [0, 1] × [0, 1] strategy space is a Nash Equilibrium! Neither player has any incentive to deviate. Any active path movement is simply an artifact of default tie-breaking direction or step sizes.
                    </p>
                  ) : indifferenceStatus.aIndifferent ? (
                    <p>
                      <strong>Player A's options yield flat payoffs.</strong> Since Player A's strategy does not affect their payoff, they have no relative incentive to shift rows. This produces entire lines/ranges of equilibria and causes neutral best-response drift.
                    </p>
                  ) : (
                    <p>
                      <strong>Player B's options yield flat payoffs.</strong> Since Player B's strategy does not affect their payoff, they have no relative incentive to shift columns. This produces entire lines/ranges of equilibria and causes neutral best-response drift.
                    </p>
                  )}
                </div>
              )}

              {/* Category narrative. Suppressed on degenerate (flat-payoff)
                  games: the amber notice above is the accurate story there,
                  and these branches would assert structure (first-mover
                  advantage, unique attractors) that a continuum of equilibria
                  contradicts on the same screen. */}
              {!indifferenceStatus.any && !hasEquilibriumContinuum && (
              <div className="text-slate-500 dark:text-slate-400">
                {pureNEs.length === 0 && mixedNE ? (
                  <p>
                    No pure strategy NE coordinates exist. The best-response trajectory forms stable cyclic loops, letting our domain-shrinking algorithm narrow down the search corridor boundaries until they safely contract and lock directly onto the <strong className="text-ne-mixed-600 dark:text-ne-mixed-400 font-bold">Mixed NE</strong>.
                  </p>
                ) : pureNEs.length === 1 && !mixedNE ? (
                  <p>
                    Exactly one pure NE exists. Best response trajectories will always converge towards the unique pure attracter point.
                  </p>
                ) : pureNEs.length >= 1 && mixedNE ? (
                  <div>
                    <p className="mb-2">
                      Multiple pure equilibria exist as well as a mixed NE which is unstable under best-response dynamics.
                    </p>
                    {committedNE && (
                      <p className="font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50/50 dark:bg-emerald-950/20 rounded-xl p-2.5 border border-emerald-100 dark:border-emerald-800">
                        <ColorCoded
                          text={`Player ${firstMover} initiates and commits to: ${committedNE.label} (payoff A = ${neValues(committedNE, payoffs).a}, B = ${neValues(committedNE, payoffs).b}).`}
                          aTerms={colorTerms.a}
                          bTerms={colorTerms.b}
                        />
                      </p>
                    )}
                  </div>
                ) : pureNEs.length > 1 ? (
                  // This branch is only reachable with NO interior mixed NE
                  // (the >=1 && mixedNE arm above catches the rest), so the
                  // copy must not mention one — the old text referenced "the
                  // mixed NE" and named pureNEs[0] as the destination, which
                  // is corner-enumeration order, not where dynamics actually
                  // land. The committed-NE line states the real tie-break.
                  <div>
                    <p className="mb-2">
                      Multiple pure equilibria coexist with no interior mixed NE. Which corner the
                      trajectories settle on depends on the starting point and on who moves first.
                    </p>
                    {committedNE && (
                      <p className="font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50/50 dark:bg-emerald-950/20 rounded-xl p-2.5 border border-emerald-100 dark:border-emerald-800">
                        <ColorCoded
                          text={`Player ${firstMover} initiates and commits to: ${committedNE.label} (payoff A = ${neValues(committedNE, payoffs).a}, B = ${neValues(committedNE, payoffs).b}).`}
                          aTerms={colorTerms.a}
                          bTerms={colorTerms.b}
                        />
                      </p>
                    )}
                  </div>
                ) : null}
              </div>
              )}

              {/* Plain-English explanation. The solver computes; the model only
                  narrates, and its claims are checked against the solver before
                  a single word of it is shown. */}
              <div className="border-t border-slate-100 dark:border-slate-800 pt-3 space-y-2">
                {/* RED-APP-21/004: the heading row and the button row inside it both wrap, so at a
                    phone width under zoom the buttons drop below the heading instead of pushing the
                    document wider (WCAG 1.4.10). */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400 shrink-0" />
                    Plain-English Explanation
                  </strong>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {/*
                      Opt-in path to a NEW invented story for a game that already
                      has one: the request omits the scenario, so the model
                      invents and the suggestion card below offers it — nothing
                      is replaced unless the user saves it.
                    */}
                    {scenarioForReport && (
                      <button
                        onClick={() => void fetchFreshScenario()}
                        disabled={llmLoading || scenarioLoading}
                        title="Invent a brand-new scenario for these payoffs — you choose whether to keep it."
                        className="text-[11px] font-medium px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 bg-slate-50/60 dark:bg-slate-900/40 hover:bg-slate-100 dark:hover:bg-slate-800/60 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      >
                        {scenarioLoading ? 'Inventing…' : 'New AI scenario'}
                      </button>
                    )}
                    <button
                      onClick={() => fetchLlmExplanation()}
                      // RED-APP-7/002 belt-and-braces: also disabled while a
                      // scenario invention is in flight, mirroring "New AI
                      // scenario"'s own `llmLoading || scenarioLoading`. The
                      // separate generation counters above already stop the
                      // race from leaving anything stuck; this additionally
                      // closes the REACHABILITY precondition so a real click
                      // can never fire the two request kinds concurrently.
                      disabled={llmLoading || scenarioLoading}
                      className="text-[11px] font-medium px-2.5 py-1 rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {llmLoading ? 'Analyzing…' : llmEnvelope ? 'Regenerate' : 'Explain this game'}
                    </button>
                  </div>
                </div>

                {llmLoading && (
                  <p className="italic text-prose-muted dark:text-prose-muted-dark">
                    Writing an explanation and checking it against the solver…
                  </p>
                )}

                {!llmLoading && llmVerified && llmEnvelope?.report && (
                  <div className="space-y-2">
                    {llmEnvelope.source === 'template' && (
                      // Say plainly who wrote what: on a tie game the sentences
                      // are generated from the solver, and only the scenario
                      // came from the model.
                      <p className="text-[11px] uppercase tracking-wide text-prose-muted dark:text-prose-muted-dark">
                        {/* This said "this game has a payoff tie" unconditionally.
                            True while only the tie path produced `template`, but
                            NASH_PAYOFF_TEMPLATE=1 routes EVERY game here, so a
                            textbook Prisoner's Dilemma was told it has a tie.
                            Found by an adversarial red team; the 300-game campaign
                            missed it because it verified the API response, not the
                            rendered UI. */}
                        {hasPayoffTie
                          ? 'Generated from the solver — this game has a payoff tie'
                          : 'Generated from the solver — the mathematics is derived, not written by the model'}
                      </p>
                    )}
                    <p className="text-slate-600 dark:text-slate-300">
                      {/* A fresh invention's prose uses the suggestion's own
                          option names, so those join the highlight terms.
                          Reads `proseScenario` (a SNAPSHOT taken when this
                          exact prose was written), never the envelope's own
                          live suggested-scenario field directly —
                          RED-PUBLIC C: "New AI scenario" replaces that live
                          field with a brand-new draw while intentionally
                          leaving this prose untouched, so reading it live
                          would name a story this text never mentions while
                          the nouns actually IN it go uncoloured. See the
                          proseScenario declaration. */}
                      <ColorCoded
                        text={llmEnvelope.report.prose}
                        aTerms={[
                          ...colorTerms.a,
                          ...(proseScenario
                            ? [proseScenario.row1, proseScenario.row2].filter(Boolean)
                            : []),
                        ]}
                        bTerms={[
                          ...colorTerms.b,
                          ...(proseScenario
                            ? [proseScenario.col1, proseScenario.col2].filter(Boolean)
                            : []),
                        ]}
                      />
                    </p>
                    <div className="flex items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                      <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        Every equilibrium named above was verified against the solver
                        {llmEnvelope.validation ? ` (${llmEnvelope.validation.checks.length} checks passed)` : ''}.
                      </span>
                    </div>

                    {/*
                      Appears when the explanation above was written against an
                      INVENTED story: either the game had no scenario of its own,
                      or the user pressed "New AI scenario" to ask for one. Saving
                      is always the user's choice — for a saved game it replaces
                      the description in place, for a preset it saves a custom
                      copy; declining leaves everything untouched.
                    */}
                    {llmEnvelope.report.suggestedScenario && (
                      <div className="mt-3 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 dark:border-indigo-900/60 dark:bg-indigo-950/30">
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                          Scenario written for this game
                        </p>
                        <p className="mt-1 font-semibold text-slate-700 dark:text-slate-200 break-words">
                          {llmEnvelope.report.suggestedScenario.name}
                        </p>
                        <p className="mt-0.5 text-[12px] text-slate-600 dark:text-slate-300 break-words">
                          {/* Same terms this description will get once it is
                              saved as the game's own — see `suggestionCardTerms`
                              for why that is one builder and not a list rebuilt
                              here. Passing only the four option names here made
                              the card color LESS than the identical text did a
                              click later, which read as the save having changed
                              the writing; dropping the actor nouns on the way
                              out of /api/report was the same defect one layer
                              down (STRUCT-CLOUD-19/001). */}
                          <ColorCoded
                            text={llmEnvelope.report.suggestedScenario.description ?? ''}
                            aTerms={suggestionCardTerms.a}
                            bTerms={suggestionCardTerms.b}
                          />
                        </p>
                        <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="text-player-a-ink dark:text-player-a-ink-dark font-semibold">
                            A: {llmEnvelope.report.suggestedScenario.row1} / {llmEnvelope.report.suggestedScenario.row2}
                          </span>
                          {'  ·  '}
                          <span className="text-player-b-ink dark:text-player-b-ink-dark font-semibold">
                            B: {llmEnvelope.report.suggestedScenario.col1} / {llmEnvelope.report.suggestedScenario.col2}
                          </span>
                        </p>
                        <button
                          type="button"
                          onClick={() => useSuggestedScenario(llmEnvelope.report!.suggestedScenario!)}
                          className="mt-2.5 rounded-md bg-indigo-600 px-2.5 py-1.5 text-[12px] font-semibold text-white transition hover:bg-indigo-700"
                        >
                          Save this scenario with the game
                        </button>
                        <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                          Keeps these names for future explanations instead of inventing new ones.
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {!llmLoading && llmEnvelope && !llmVerified && (
                  <p className="text-prose-muted dark:text-prose-muted-dark italic">
                    No verified explanation available
                    {llmEnvelope.fallbackReason ? ` (${llmEnvelope.fallbackReason})` : ''} — the computed
                    report above is authoritative.
                  </p>
                )}

                {!llmLoading && !llmEnvelope && llmError && (
                  <p className="text-amber-700 dark:text-amber-400">
                    {/* RED-APP-6/003: distinct, honest wording for a client-side
                        timeout (a stalled connection, aborted after
                        REPORT_FETCH_TIMEOUT_MS) vs. an ordinary fast failure —
                        both re-enable the button either way, via llmLoading. */}
                    {llmTimedOut
                      ? "This is taking longer than expected. The computed report above is unaffected — try again?"
                      : "Couldn't reach the explanation service. The computed report above is unaffected — try again in a moment."}
                  </p>
                )}

                {!llmLoading && !llmEnvelope && !llmError && (
                  <p className="text-prose-muted dark:text-prose-muted-dark">
                    Get a written walkthrough of what each player is trading off. The equilibria are
                    always computed exactly; the explanation is checked against them before it appears.
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Log sits in the right column, sized to align with the params panel */}
          {!logBelow && simulationLogPanel}
        </div>

        {/* When the converged report leaves no room, the log spans full width */}
        {logBelow && (
          <div className="lg:col-span-12">
            {simulationLogPanel}
          </div>
        )}
      </main>

      <footer className="border-t border-slate-200 dark:border-slate-800 py-4 px-6 text-center">
        <p className="text-xs text-muted dark:text-muted-dark">© 2026 Daniel Luan</p>
      </footer>

      {expandedLogOverlay}

      <Walkthrough steps={tourSteps} open={tourOpen} onClose={closeTour} />

      {/* RED-APP-5/003: dialogs render above the guided tour (z-[65] vs its
          z-[60]) — ModalSurface's own OVERLAY_CLASS, unchanged here. */}
      <ModalSurface
        id="account"
        open={isAuthModalOpen}
        onClose={dismissAuthModal}
        ariaLabel="Account"
        fallbackSelector='[data-focus-fallback="account"] button, [data-focus-fallback="account"]'
      >
            <div className="flex flex-wrap items-center justify-between gap-y-1 border-b border-slate-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <span className="p-1.5 bg-accent-50 dark:bg-accent-950/40 text-accent-600 rounded-lg">
                  <User className="w-4 h-4" />
                </span>
                <span className="font-bold text-slate-800 dark:text-slate-100 text-sm md:text-base">
                  {authMode === 'login' ? 'Sign In' : authMode === 'register' ? 'Create Account' : authMode === 'verify' ? 'Verify Email' : authMode === 'forgot' ? 'Forgot Password' : 'Reset Password'}
                </span>
              </div>
              <button
                onClick={dismissAuthModal}
                aria-label="Close dialog" className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {authError && (
              <FeedbackBox tone="error" testId="auth-error">{authError}</FeedbackBox>
            )}

            {authSuccess && (
              <FeedbackBox tone="success" testId="auth-success">{authSuccess}</FeedbackBox>
            )}

            <form onSubmit={handleAuthSubmit} className="flex flex-col gap-3.5">
              {authMode === 'register' && (
                <div>
                  <label htmlFor={labelFor('auth', 'username')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Username</label>
                  <div className="relative">
                    <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      id={labelFor('auth', 'username')}
                      type="text"
                      className="w-full pl-9 pr-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100/50 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                      placeholder="game_theorist"
                      value={authUsername}
                      onChange={(e) => setAuthUsername(e.target.value)}
                      required
                    />
                  </div>
                </div>
              )}

              {(authMode === 'login' || authMode === 'register') && (
                <>
                  <div>
                    <label htmlFor={labelFor('auth', 'email')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">
                      {authMode === 'login' ? 'Email or Username' : 'Email Address'}
                    </label>
                    <div className="relative">
                      <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        id={labelFor('auth', 'email')}
                        type={authMode === 'login' ? 'text' : 'email'}
                        className="w-full pl-9 pr-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100/50 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                        placeholder={authMode === 'login' ? 'john@example.com or username' : 'john@example.com'}
                        value={authEmail}
                        onChange={(e) => setAuthEmail(e.target.value)}
                        required
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor={labelFor('auth', 'password')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Password</label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        id={labelFor('auth', 'password')}
                        type="password"
                        className="w-full pl-9 pr-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100/50 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                        placeholder="••••••••"
                        value={authPassword}
                        onChange={(e) => setAuthPassword(e.target.value)}
                        required
                      />
                    </div>
                    {authMode === 'register' && (
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-normal">
                        Password requirement: <strong className="text-accent-600 dark:text-accent-400 font-semibold">Min 8 characters</strong> with at least <strong className="text-accent-600 dark:text-accent-400 font-semibold">one uppercase</strong> and <strong className="text-accent-600 dark:text-accent-400 font-semibold">one lowercase</strong> letter.
                      </p>
                    )}
                  </div>

                  {authMode === 'register' && (
                    <div>
                      <label htmlFor={labelFor('auth', 'confirm-password')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Retype Password</label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                        <input
                          id={labelFor('auth', 'confirm-password')}
                          type="password"
                          className="w-full pl-9 pr-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-slate-300 dark:focus:ring-slate-700 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                          placeholder="••••••••"
                          value={authConfirmPassword}
                          onChange={(e) => setAuthConfirmPassword(e.target.value)}
                          required
                        />
                      </div>
                      {authPassword && authConfirmPassword && (
                        <div className="text-xs mt-1 font-semibold">
                          {authPassword === authConfirmPassword ? (
                            <span className="text-emerald-600 flex items-center gap-1">✓ Passwords match</span>
                          ) : (
                            <span className="text-rose-500 flex items-center gap-1">✗ Passwords do not match</span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {authMode === 'verify' && (
                <div className="space-y-3">
                  <div>
                    <label htmlFor={labelFor('auth', 'verify-code')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">6-Digit Confirmation Code</label>
                    <div className="relative">
                      <Key className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        id={labelFor('auth', 'verify-code')}
                        type="text"
                        maxLength={6}
                        className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm tracking-widest font-mono font-bold bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 text-center text-slate-800 dark:text-slate-200"
                        placeholder="123456"
                        value={authCode}
                        onChange={(e) => setAuthCode(e.target.value.replace(/\D/g, ''))}
                        required
                      />
                    </div>
                  </div>
                </div>
              )}

              {authMode === 'forgot' && (
                <div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mb-3 leading-relaxed">
                    Enter the email address associated with your account and we'll send you a 6-digit recovery code.
                  </p>
                  <label htmlFor={labelFor('auth', 'forgot-email')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Email Address</label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                    <input
                      id={labelFor('auth', 'forgot-email')}
                      type="email"
                      className="w-full pl-9 pr-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-orange-100/50 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                      placeholder="john@example.com"
                      value={authEmail}
                      onChange={(e) => setAuthEmail(e.target.value)}
                      required
                    />
                  </div>
                </div>
              )}

              {authMode === 'reset-password' && (
                <div className="space-y-3.5">
                  <div>
                    <label htmlFor={labelFor('auth', 'recovery-code')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">6-Digit Recovery Code</label>
                    <div className="relative">
                      <Key className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        id={labelFor('auth', 'recovery-code')}
                        type="text"
                        maxLength={6}
                        className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm tracking-widest font-mono font-bold bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-orange-100 focus:border-slate-300 text-center text-slate-800 dark:text-slate-200"
                        placeholder="123456"
                        value={authCode}
                        onChange={(e) => setAuthCode(e.target.value.replace(/\D/g, ''))}
                        required
                      />
                    </div>
                  </div>
                  <div>
                    <label htmlFor={labelFor('auth', 'reset-new-password')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">New Password</label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        id={labelFor('auth', 'reset-new-password')}
                        type="password"
                        className="w-full pl-9 pr-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-orange-100/50 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                        placeholder="••••••••"
                        value={authPassword}
                        onChange={(e) => setAuthPassword(e.target.value)}
                        required
                      />
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-normal">
                      Min 8 characters with at least one <strong className="text-orange-600 dark:text-orange-400">uppercase</strong> and one <strong className="text-orange-600 dark:text-orange-400">lowercase</strong> letter.
                    </p>
                  </div>
                  <div>
                    <label htmlFor={labelFor('auth', 'reset-confirm-password')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Confirm New Password</label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                      <input
                        id={labelFor('auth', 'reset-confirm-password')}
                        type="password"
                        className="w-full pl-9 pr-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-orange-100/50 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                        placeholder="••••••••"
                        value={authConfirmPassword}
                        onChange={(e) => setAuthConfirmPassword(e.target.value)}
                        required
                      />
                    </div>
                    {authPassword && authConfirmPassword && (
                      <div className="text-xs mt-1 font-semibold">
                        {authPassword === authConfirmPassword ? (
                          <span className="text-emerald-600 flex items-center gap-1">✓ Passwords match</span>
                        ) : (
                          <span className="text-rose-500 flex items-center gap-1">✗ Passwords do not match</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={authLoading}
                className={`w-full text-white font-bold text-xs sm:text-sm py-2.5 rounded-xl transition-all cursor-pointer shadow-xs disabled:opacity-50 inline-flex items-center justify-center gap-1.5 ${authMode === 'forgot' || authMode === 'reset-password' ? 'bg-orange-500 hover:bg-orange-600' : 'bg-accent-600 hover:bg-accent-700'}`}
              >
                {authLoading ? 'Please wait...' : authMode === 'login' ? 'Login' : authMode === 'register' ? 'Register Account' : authMode === 'verify' ? 'Verify & Setup Account' : authMode === 'forgot' ? 'Send Recovery Code' : 'Reset Password'}
              </button>
            </form>

            <div className="border-t border-slate-100 dark:border-slate-800 pt-3.5 text-center text-xs text-slate-500 dark:text-slate-400 font-medium flex flex-col gap-1.5">
              {authMode === 'login' ? (
                <>
                  <span>
                    Don't have an account?{' '}
                    <button
                      onClick={() => changeAuthMode('register')}
                      className="font-bold text-accent-600 hover:underline cursor-pointer"
                    >
                      Sign Up
                    </button>
                  </span>
                  <span>
                    <button
                      onClick={() => changeAuthMode('forgot', { clearCode: true })}
                      className="font-bold text-orange-500 hover:underline cursor-pointer"
                    >
                      Forgot your password?
                    </button>
                  </span>
                </>
              ) : authMode === 'register' ? (
                <span>
                  Already have an account?{' '}
                  <button
                    onClick={() => changeAuthMode('login')}
                    className="font-bold text-accent-600 hover:underline cursor-pointer"
                  >
                    Log In
                  </button>
                </span>
              ) : authMode === 'forgot' || authMode === 'reset-password' ? (
                <span>
                  Remember your password?{' '}
                  <button
                    onClick={() => changeAuthMode('login', { clearCode: true, clearPasswords: true })}
                    className="font-bold text-accent-600 hover:underline cursor-pointer"
                  >
                    Back to Login
                  </button>
                </span>
              ) : (
                <span>
                  Back to{' '}
                  <button
                    onClick={() => changeAuthMode('register')}
                    className="font-bold text-accent-600 hover:underline cursor-pointer"
                  >
                    Registration
                  </button>
                </span>
              )}
            </div>
      </ModalSurface>

      {/* ── Save Custom Game Modal ── */}
      {/* Edit an already-saved game: name, description, option names.
          Payoffs are deliberately absent — the server refuses to update them
          here, because changing the numbers silently invalidates the story
          written about them, which is the exact mismatch the scenario feature
          exists to prevent. Editing a matrix stays a save-as-new operation. */}
      {localGamesOffer && (
        // round15 (RED-APP-14/002+004): was a hand-rolled overlay outside
        // ModalRegistry — the trap gave up when both buttons were disabled
        // mid-request, and a resumed Save/Edit dialog could register and
        // stack on top of this one instead of waiting its turn. Converting
        // to <ModalSurface> gives it the shared trap (never gives up) and
        // the registry's queueing (a surface refused while this is open
        // opens itself the instant this one closes — see ModalSurface.tsx).
        <ModalSurface
          id="local-games-offer"
          open={true}
          onClose={() => { if (!localGamesBusy) setLocalGamesOffer(null); }}
          ariaLabel="Games saved on this device"
          fallbackSelector='[data-focus-fallback="account"] button, [data-focus-fallback="account"]'
          panelClassName="bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 p-6 flex flex-col gap-4 shadow-xl animate-modal-in max-h-[calc(100dvh-2rem)] overflow-y-auto"
        >
            <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
              <span className="p-1.5 bg-accent-50 dark:bg-accent-950/40 text-accent-600 rounded-lg">
                <User className="w-4 h-4" />
              </span>
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Games saved on this device</h3>
            </div>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {localGamesOffer.count === 1
                ? 'One game was saved on this device without an account.'
                : `${localGamesOffer.count} games were saved on this device without an account.`}
              {' '}Move {localGamesOffer.count === 1 ? 'it' : 'them'} into your account, or leave {localGamesOffer.count === 1 ? 'it' : 'them'} here for
              whoever uses this device without signing in.
            </p>
            {localGamesError && (
              <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{localGamesError}</p>
            )}
            <div className="flex flex-col sm:flex-row gap-2 sm:justify-end">
              <button
                type="button"
                onClick={() => setLocalGamesOffer(null)}
                disabled={localGamesBusy}
                className="px-4 py-2 text-sm font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                Leave {localGamesOffer.count === 1 ? 'it' : 'them'} on this device
              </button>
              <button
                type="button"
                onClick={adoptLocalGames}
                disabled={localGamesBusy}
                className="px-4 py-2 text-sm font-semibold rounded-lg bg-accent-600 hover:bg-accent-700 text-white cursor-pointer disabled:opacity-50"
              >
                {localGamesBusy ? 'Moving…' : `Move ${localGamesOffer.count === 1 ? 'it' : 'them'} into my account`}
              </button>
            </div>
        </ModalSurface>
      )}
      <ModalSurface
        id="edit-saved-game"
        open={isEditModalOpen}
        onClose={cancelEditDialog}
        ariaLabel="Edit saved game"
        fallbackSelector='[data-focus-fallback="saved-games"]'
      >
            <div className="flex flex-wrap items-center justify-between gap-y-1 border-b border-slate-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Pencil className="w-4 h-4 text-accent-500" />
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Edit Game</h3>
              </div>
              <button
                type="button"
                onClick={cancelEditDialog}
                disabled={editLoading}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 text-xs cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleEditGameSubmit} className="flex flex-col gap-4">
              <div>
                <label htmlFor={labelFor('edit-game', 'name')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Game Name</label>
                <input
                  id={labelFor('edit-game', 'name')}
                  type="text"
                  className="w-full px-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                  value={editName}
                  onBeforeInput={clampLabelBeforeInput}
                  onChange={(e) => setEditName((e.nativeEvent as InputEvent).isComposing ? e.target.value : clampLabelInput(e.target.value))}
                  onCompositionEnd={(e) => {
                    const v = e.currentTarget.value;
                    const clamped = clampLabelInput(v);
                    if (clamped !== v) setEditName(clamped);
                  }}
                  required
                />
              </div>

              <div>
                <label htmlFor={labelFor('edit-game', 'description')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Game Description</label>
                {/* Same 800 as the save modal and the server clamp — an
                    AI-kept description can legitimately be this long, and a
                    lower cap here would lock editing of exactly those games. */}
                <DescriptionEditor
                  id={labelFor('edit-game', 'description')}
                  value={editDesc}
                  onChange={setEditDesc}
                  termsA={editTerms.a}
                  termsB={editTerms.b}
                  onTermsChange={(a, b) => setEditTerms({ a, b })}
                  baseA={editBaseTerms.a}
                  baseB={editBaseTerms.b}
                  labelA={editLabelTerms.a}
                  labelB={editLabelTerms.b}
                  maxLength={800}
                />
              </div>

              <div>
                {/* RED-APP-16/003: group heading over 4 separate inputs, see
                    "Who moves first?" above — each input below gets its OWN
                    real <label> (was a bare <span>, named only by
                    placeholder) instead. */}
                <div id={labelFor('edit-labels', 'group')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">
                  Option Names <span className="font-normal text-muted dark:text-muted-dark">(optional)</span>
                </div>
                <div role="group" aria-labelledby={labelFor('edit-labels', 'group')} className="grid grid-cols-2 gap-2">
                  {([
                    ['row1', "A's Row 1", 'e.g. Undercut'],
                    ['row2', "A's Row 2", 'e.g. Hold price'],
                    ['col1', "B's Col 1", 'e.g. Match'],
                    ['col2', "B's Col 2", 'e.g. Ignore'],
                  ] as const).map(([key, label, placeholder]) => (
                    <div key={key}>
                      <label htmlFor={labelFor('edit-labels', key)} className={`block text-[10px] font-semibold mb-0.5 ${key.startsWith('row') ? 'text-player-a-500' : 'text-player-b-600 dark:text-player-b-400'}`}>
                        {label}
                      </label>
                      <input
                        id={labelFor('edit-labels', key)}
                        type="text"
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                        placeholder={placeholder}
                        value={editLabels[key]}
                        onBeforeInput={clampLabelBeforeInput}
                        onChange={(e) => setEditLabel(
                          key,
                          // RED-APP-8/002: never clamp WHILE an IME composition is
                          // open (the DOM value is correct as-is; onBeforeInput
                          // cannot block insertCompositionText).
                          (e.nativeEvent as InputEvent).isComposing ? e.target.value : clampLabelInput(e.target.value),
                        )}
                        onCompositionEnd={(e) => {
                          // The commit's own trailing `input` event often carries
                          // the SAME string the last mid-composition `input` event
                          // already wrote to the DOM — React's value tracker sees
                          // no change from what it last recorded and suppresses
                          // onChange entirely for that event, so relying on
                          // onChange alone left an over-budget composed string
                          // unclamped forever. onCompositionEnd fires unconditionally
                          // (it does not go through the value-tracker dedup), so it
                          // is the one place guaranteed to see the committed value.
                          const v = e.currentTarget.value;
                          const clamped = clampLabelInput(v);
                          if (clamped !== v) setEditLabel(key, clamped);
                        }}
                      />
                    </div>
                  ))}
                </div>
                <p className="mt-1 text-[10px] text-muted dark:text-muted-dark">
                  Naming all four lets the AI explainer reuse this scenario instead of inventing a new one.
                  Clear a box to remove that name.
                </p>
              </div>

              <p className="text-[10px] text-muted dark:text-muted-dark -mt-1">
                To change the payoff numbers, edit them on the board and save as a new game — the
                description here would no longer match.
              </p>

              {/* "Regenerate scenario" (FEATURE-REGEN, flag NASH_SCENARIO_REGEN,
                  default OFF — hidden until the server capability probe says
                  it's on). Its own indigo block, separate from any other AI
                  affordance, right under the immutability note above: this
                  rewrites the STORY only, the numbers on the board never move. */}
              {capabilities.scenarioRegen && (
                <div className="bg-indigo-50/40 dark:bg-indigo-950/20 border border-indigo-200 dark:border-indigo-900/50 rounded-xl p-3 flex flex-col gap-2" aria-busy={regenView.status === 'loading'}>
                  <span className="text-xs font-bold text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    Rewrite the story for these payoffs
                  </span>
                  <div>
                    <button
                      ref={regenButtonRef}
                      type="button"
                      aria-label="Regenerate scenario"
                      aria-disabled={regenView.status === 'loading'}
                      title="Have the AI write a new description and option names for these exact payoffs. You preview it first; nothing changes until you Keep it."
                      onClick={() => { if (regenView.status !== 'loading' && editGameId) void handleRegenerateScenario({ kind: 'edit', gameId: editGameId }); }}
                      className="px-3.5 py-1.5 text-xs font-semibold rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      {regenView.status === 'loading' ? 'Regenerating…' : regenView.status === 'ready' ? 'Regenerate again' : 'Regenerate scenario'}
                    </button>
                  </div>
                  {regenView.note && (
                    <p role="status" aria-live="polite" className="text-[10px] leading-relaxed font-semibold text-indigo-700 dark:text-indigo-300">
                      {regenView.note}
                    </p>
                  )}
                  {regenView.status === 'ready' && regenView.preview && (
                    <div className="mt-1 rounded-lg border border-indigo-200 bg-white/70 dark:border-indigo-900/60 dark:bg-slate-950/30 p-2.5">
                      <p className="text-[10px] font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                        New scenario (preview)
                      </p>
                      <p className="mt-1 font-semibold text-slate-700 dark:text-slate-200 break-words text-xs">
                        {regenView.preview.name}
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300 break-words">
                        <ColorCoded text={regenView.preview.description ?? ''} aTerms={regenPreviewTerms.a} bTerms={regenPreviewTerms.b} />
                      </p>
                      <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                        <span className="text-player-a-ink dark:text-player-a-ink-dark font-semibold">
                          A: {regenView.preview.row1} / {regenView.preview.row2}
                        </span>
                        {'  ·  '}
                        <span className="text-player-b-ink dark:text-player-b-ink-dark font-semibold">
                          B: {regenView.preview.col1} / {regenView.preview.col2}
                        </span>
                      </p>
                      <div className="mt-2 flex gap-2">
                        <button
                          type="button"
                          onClick={() => editGameId && keepRegen({ kind: 'edit', gameId: editGameId })}
                          className="rounded-md bg-indigo-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-indigo-700"
                        >
                          Keep
                        </button>
                        <button
                          type="button"
                          onClick={discardRegen}
                          className="rounded-md border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          Discard
                        </button>
                      </div>
                      <p className="mt-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                        Keep replaces the description and option names below with this text — your highlights are kept. Payoffs are never changed.
                      </p>
                    </div>
                  )}
                </div>
              )}

              {(editError || deadSession === 'edit') && (
                // RED-DESKTOP-15/001: gated on `editErrorNeedsAuth`/`deadSession`
                // (set only where the failure is actually auth-shaped — a real
                // 401), never on `!authToken`. A local owner's token is always
                // falsy, so that predicate showed this invitation for every
                // failure reason, not just an expired/missing session.
                // OPUS-REVIEW-DESKTOP17 N1: `deadSession === 'edit'` keeps
                // this branch (and the persistent relabel below) showing
                // across a close+reopen, even before `editError` is set
                // again by a fresh attempt in the new session.
                (deadSession === 'edit' || editErrorNeedsAuth) ? (
                  <div role="alert" className="bg-indigo-50 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 text-indigo-800 dark:text-indigo-200 text-xs rounded-xl p-3 flex gap-2 font-medium">
                    <LogIn className="w-4 h-4 shrink-0 text-indigo-500 dark:text-indigo-400 mt-0.5" />
                    <div className="flex flex-col items-start gap-2">
                      <span>{editError || 'Invalid or expired session.'} Your changes will stay right here.</span>
                      <button
                        type="button"
                        onClick={() => beginNeedsAuthSignIn('edit')}
                        className="rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-indigo-700"
                      >
                        Sign In / Sign Up
                      </button>
                    </div>
                  </div>
                ) : (
                  <p role="alert" className="text-xs text-danger-500 font-semibold">{editError}</p>
                )
              )}

              <div className="flex gap-2 justify-end border-t border-slate-100 dark:border-slate-800 pt-3.5">
                <button
                  type="button"
                  onClick={cancelEditDialog}
                  disabled={editLoading}
                  className="px-4 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-semibold cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={editLoading}
                  className="bg-accent-600 hover:bg-accent-700 text-white font-semibold text-xs py-2 px-4 rounded-xl transition-all shadow-xs cursor-pointer disabled:opacity-50"
                >
                  {/* RED-DESKTOP-17/002: relabelled while deadSession==='edit'
                      (persists across a reopen, unlike editErrorNeedsAuth) so
                      the still-enabled button never reads as "just try
                      again" — clicking it is gated to Sign In (above). */}
                  {editLoading ? 'Saving...' : deadSession === 'edit' ? 'Sign In to Save' : 'Save Changes'}
                </button>
              </div>
            </form>
      </ModalSurface>

      <ModalSurface
        id="save-preset"
        open={isSaveModalOpen}
        onClose={cancelSaveDialog}
        ariaLabel="Save custom game"
        fallbackSelector='[data-focus-fallback="save-preset"]'
      >
            <div className="flex flex-wrap items-center justify-between gap-y-1 border-b border-slate-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <span className="p-1.5 bg-accent-50 dark:bg-accent-950/40 text-accent-600 rounded-lg">
                  <Award className="w-4 h-4" />
                </span>
                <span className="font-bold text-slate-800 dark:text-slate-100 text-sm md:text-base">
                  Save Custom Game
                </span>
              </div>
              <button
                onClick={cancelSaveDialog}
                disabled={saveLoading}
                aria-label="Close dialog" className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>

            {(saveError || deadSession === 'save') && (
              // RED-DESKTOP-15/001: gated on `saveErrorNeedsAuth`/`deadSession`
              // (set only where the failure is actually auth-shaped — no
              // account at all, or a real 401), never on `!authToken`. A
              // local owner's token is always falsy, so that predicate
              // showed this invitation for every failure reason, not just
              // this one. OPUS-REVIEW-DESKTOP17 N1: `deadSession === 'save'`
              // keeps this branch (and the persistent choice below) showing
              // across a close+reopen, even before `saveError` is set again
              // by a fresh attempt in the new session.
              (deadSession === 'save' || saveErrorNeedsAuth) ? (
                <div role="alert" className="bg-indigo-50 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 text-indigo-800 dark:text-indigo-200 text-xs rounded-xl p-3 flex gap-2 font-medium">
                  <LogIn className="w-4 h-4 shrink-0 text-indigo-500 dark:text-indigo-400 mt-0.5" />
                  <div className="flex flex-col items-start gap-2">
                    <span>{saveError || 'Invalid or expired session.'} Your matrix, name and description will stay right here.</span>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => beginNeedsAuthSignIn('save')}
                        className="rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-indigo-700"
                      >
                        Sign In / Sign Up
                      </button>
                      {/* RED-DESKTOP-17/002: desktop only, and only a REAL
                          local owner (isElectron && dbMode==='local') — the
                          only shape where a save with no Authorization
                          header actually lands somewhere real. Explicit
                          choice, never the default: wording names the
                          device library so it can't be mistaken for the
                          account save the button next to it offers. Gated
                          on `deadSession === 'save'` (OPUS F1), not
                          `saveErrorNeedsAuth` — so a later validation error
                          in the SAME dead session (e.g. an emptied name)
                          cannot make this button vanish. */}
                      {deadSession === 'save' && isElectron && dbMode === 'local' && (
                        <button
                          type="button"
                          disabled={saveLoading || generateLoading}
                          onClick={() => void handleSaveGameSubmit(null, { localConfirmed: true })}
                          className="rounded-lg border border-indigo-300 dark:border-indigo-700 bg-white/70 dark:bg-slate-900/40 px-2.5 py-1.5 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-100 dark:hover:bg-indigo-900/40 disabled:opacity-50 cursor-pointer"
                        >
                          {saveLoading ? 'Saving...' : 'Save on this device instead'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <FeedbackBox tone="error" testId="save-error">{saveError}</FeedbackBox>
              )
            )}

            <div className="bg-slate-50 dark:bg-slate-950/40 border border-slate-200/80 dark:border-slate-800 rounded-xl p-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              <span className="font-semibold text-slate-700 dark:text-slate-200">Payload to be saved:</span>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-xs text-slate-500 dark:text-slate-400 mt-1.5">
                <div>(Row 1, Col 1) = ({payoffs.a11}, {payoffs.b11})</div>
                <div>(Row 1, Col 2) = ({payoffs.a12}, {payoffs.b12})</div>
                <div>(Row 2, Col 1) = ({payoffs.a21}, {payoffs.b21})</div>
                <div>(Row 2, Col 2) = ({payoffs.a22}, {payoffs.b22})</div>
              </div>
            </div>

            {/* "Regenerate scenario" (FEATURE-REGEN, flag NASH_SCENARIO_REGEN,
                default OFF). A SEPARATE block from the generate-a-new-game
                affordance below — that one rolls a brand-new MATRIX; this one
                rewrites only the story for the payoffs shown above, which
                never move. Hidden while a Generate call is changing that
                matrix out from under it (handleGenerateGame already clears
                any preview the instant it starts). NOTE: never quote that
                other block's exact heading text verbatim in this comment —
                generatefill.test.ts locates it with a plain indexOf, and an
                earlier verbatim match up here breaks the locator. */}
            {capabilities.scenarioRegen && !generateLoading && (
              <div className="bg-indigo-50/40 dark:bg-indigo-950/20 border border-indigo-200 dark:border-indigo-900/50 rounded-xl p-3 flex flex-col gap-2" aria-busy={regenView.status === 'loading'}>
                <span className="text-xs font-bold text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  Rewrite the story for these payoffs
                </span>
                <div>
                  <button
                    ref={regenButtonRef}
                    type="button"
                    aria-label="Regenerate scenario"
                    aria-disabled={regenView.status === 'loading'}
                    title="Have the AI write a new description and option names for these exact payoffs. You preview it first; nothing changes until you Keep it."
                    onClick={() => { if (regenView.status !== 'loading') void handleRegenerateScenario({ kind: 'save', payoffs }); }}
                    className="px-3.5 py-1.5 text-xs font-semibold rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed transition-colors cursor-pointer"
                  >
                    {regenView.status === 'loading' ? 'Regenerating…' : regenView.status === 'ready' ? 'Regenerate again' : 'Regenerate scenario'}
                  </button>
                </div>
                {regenView.note && (
                  <p role="status" aria-live="polite" className="text-[10px] leading-relaxed font-semibold text-indigo-700 dark:text-indigo-300">
                    {regenView.note}
                  </p>
                )}
                {regenView.status === 'ready' && regenView.preview && (
                  <div className="mt-1 rounded-lg border border-indigo-200 bg-white/70 dark:border-indigo-900/60 dark:bg-slate-950/30 p-2.5">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                      New scenario (preview)
                    </p>
                    <p className="mt-1 font-semibold text-slate-700 dark:text-slate-200 break-words text-xs">
                      {regenView.preview.name}
                    </p>
                    <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300 break-words">
                      <ColorCoded text={regenView.preview.description ?? ''} aTerms={regenPreviewTerms.a} bTerms={regenPreviewTerms.b} />
                    </p>
                    <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                      <span className="text-player-a-ink dark:text-player-a-ink-dark font-semibold">
                        A: {regenView.preview.row1} / {regenView.preview.row2}
                      </span>
                      {'  ·  '}
                      <span className="text-player-b-ink dark:text-player-b-ink-dark font-semibold">
                        B: {regenView.preview.col1} / {regenView.preview.col2}
                      </span>
                    </p>
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() => keepRegen({ kind: 'save', payoffs })}
                        className="rounded-md bg-indigo-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-indigo-700"
                      >
                        Keep
                      </button>
                      <button
                        type="button"
                        onClick={discardRegen}
                        className="rounded-md border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        Discard
                      </button>
                    </div>
                    <p className="mt-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                      Keep replaces the description, option names and highlights below with this text. Payoffs are never changed.
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* Generate-a-game-for-me. Rolls a solver-verified random matrix
                with the chosen equilibrium structure onto the board (replacing
                the payload above), then prefills the form from an AI-invented
                scenario. Styled indigo like the app's other AI affordances. */}
            <div className="bg-indigo-50/40 dark:bg-indigo-950/20 border border-indigo-200 dark:border-indigo-900/50 rounded-xl p-3 flex flex-col gap-2">
              <span className="text-xs font-bold text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                …or generate a new game
              </span>
              <p className="text-[10px] leading-relaxed text-slate-500 dark:text-slate-400">
                Rolls a fresh random matrix with the equilibrium type you pick and has the AI write
                a scenario for it. Replaces the matrix shown above, and fills in the name,
                description and option names below — but only while you haven't typed your own;
                your own text is never overwritten.
              </p>
              <div className="flex gap-2">
                <select
                  value={generateKind}
                  onChange={(e) => setGenerateKind(e.target.value as 'pure' | 'mixed')}
                  disabled={generateLoading || saveLoading}
                  aria-label="Equilibrium type to generate"
                  className="flex-1 px-2.5 py-1.5 text-xs bg-white dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
                >
                  <option value="pure">Pure-strategy equilibrium</option>
                  <option value="mixed">Mixed-strategy equilibrium</option>
                </select>
                <button
                  type="button"
                  onClick={handleGenerateGame}
                  disabled={generateLoading || saveLoading}
                  className="px-3.5 py-1.5 text-xs font-semibold rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
                >
                  {generateLoading ? 'Generating…' : 'Generate'}
                </button>
              </div>
              {generateNote && (
                <p className="text-[10px] leading-relaxed font-semibold text-indigo-700 dark:text-indigo-300">
                  {generateNote}
                </p>
              )}
            </div>

            <form onSubmit={handleSaveGameSubmit} className="flex flex-col gap-3.5">
              <div>
                <label htmlFor={labelFor('save-game', 'name')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Game Name</label>
                <input
                  id={labelFor('save-game', 'name')}
                  type="text"
                  className="w-full px-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                  placeholder="e.g. Battle of the Sexes 2.0"
                  value={saveName}
                  onBeforeInput={clampLabelBeforeInput}
                  onChange={(e) => setSaveName((e.nativeEvent as InputEvent).isComposing ? e.target.value : clampLabelInput(e.target.value))}
                  onCompositionEnd={(e) => {
                    const v = e.currentTarget.value;
                    const clamped = clampLabelInput(v);
                    if (clamped !== v) setSaveName(clamped);
                  }}
                  required
                />
              </div>

              <div>
                <label htmlFor={labelFor('save-game', 'description')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Game Description</label>
                {/* Matches the server's clamp (cleanText(description, 800)).
                    A cap BELOW what prefill can supply locks the field: a
                    controlled textarea already over maxLength rejects every
                    keystroke, which read as "can't edit the description"
                    when an AI-invented scenario prefilled ~300+ chars. */}
                <DescriptionEditor
                  id={labelFor('save-game', 'description')}
                  value={saveDesc}
                  onChange={setSaveDesc}
                  termsA={saveTerms.a}
                  termsB={saveTerms.b}
                  onTermsChange={(a, b) => setSaveTerms({ a, b })}
                  baseA={saveBaseTerms.a}
                  baseB={saveBaseTerms.b}
                  labelA={saveLabelTerms.a}
                  labelB={saveLabelTerms.b}
                  placeholder="Explain the background storyline or payoff choices of this strategic profile."
                  maxLength={800}
                />
              </div>

              {/* Option names. Optional, but the most valuable thing a user can
                  fill in: four labels are enough on their own for the explainer
                  to reuse this game's story instead of inventing a new one, and
                  they replace "Row 1"/"Col 2" in the matrix headers. */}
              <div>
                {/* RED-APP-16/003: group heading, see the Edit dialog's
                    identical "Option Names" block above. */}
                <div id={labelFor('save-labels', 'group')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">
                  Option Names <span className="font-normal text-muted dark:text-muted-dark">(optional)</span>
                </div>
                <div role="group" aria-labelledby={labelFor('save-labels', 'group')} className="grid grid-cols-2 gap-2">
                  {([
                    ['row1', "A's Row 1", 'e.g. Undercut'],
                    ['row2', "A's Row 2", 'e.g. Hold price'],
                    ['col1', "B's Col 1", 'e.g. Match'],
                    ['col2', "B's Col 2", 'e.g. Ignore'],
                  ] as const).map(([key, label, placeholder]) => (
                    <div key={key}>
                      <label htmlFor={labelFor('save-labels', key)} className={`block text-[10px] font-semibold mb-0.5 ${key.startsWith('row') ? 'text-player-a-500' : 'text-player-b-600 dark:text-player-b-400'}`}>
                        {label}
                      </label>
                      <input
                        id={labelFor('save-labels', key)}
                        type="text"
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                        placeholder={placeholder}
                        value={saveLabels[key]}
                        onBeforeInput={clampLabelBeforeInput}
                        onChange={(e) => setSaveLabel(
                          key,
                          // RED-APP-8/002: see the identical comment on the Edit
                          // dialog's label inputs above.
                          (e.nativeEvent as InputEvent).isComposing ? e.target.value : clampLabelInput(e.target.value),
                        )}
                        onCompositionEnd={(e) => {
                          // See the identical comment on the Edit dialog's label
                          // inputs above — React's value tracker can suppress
                          // onChange for the composition-commit event.
                          const v = e.currentTarget.value;
                          const clamped = clampLabelInput(v);
                          if (clamped !== v) setSaveLabel(key, clamped);
                        }}
                      />
                    </div>
                  ))}
                </div>
                <p className="mt-1 text-[10px] text-muted dark:text-muted-dark">
                  Naming all four lets the AI explainer reuse this scenario instead of inventing a new one.
                </p>
              </div>

              <div className="flex gap-2 justify-end border-t border-slate-100 dark:border-slate-800 pt-3.5">
                <button
                  type="button"
                  onClick={cancelSaveDialog}
                  disabled={saveLoading}
                  className="px-4 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-semibold cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saveLoading || generateLoading}
                  className="bg-accent-600 hover:bg-accent-700 text-white font-semibold text-xs py-2 px-4 rounded-xl transition-all shadow-xs cursor-pointer disabled:opacity-50"
                >
                  {/* RED-DESKTOP-17/002: relabelled while deadSession==='save'
                      (persists across a reopen, unlike saveErrorNeedsAuth) so
                      the still-enabled button never reads as "just try
                      again" — clicking it is gated to Sign In (above). */}
                  {saveLoading ? 'Saving...' : deadSession === 'save' ? 'Sign In to Save' : 'Save Game Profile'}
                </button>
              </div>
            </form>
      </ModalSurface>

      {/* Slideout workspace center menu drawer */}
      <MenuDrawer
        isOpen={isMenuOpen}
        onClose={() => setIsMenuOpen(false)}
        user={user}
        authToken={authToken}
        api={api}
        canOwnGames={canOwnGames}
        userCustomGames={userCustomGames}
        deletingGameIds={deletingGameIds}
        onDeleteCustomGame={handleDeleteGame}
        onEditCustomGame={openEditGame}
        onLoadPreset={handleLoadPreset}
        activePreset={activePreset}
        isDark={darkMode}
        onLogout={handleLogout}
        onOpenAuth={() => {
          openAuthModal('login');
        }}
        getApiUrl={getApiUrl}
        dbMode={dbMode}
        apiBaseUrl={apiBaseUrl}
        onSwitchDbMode={handleSwitchDbMode}
        onUpdateApiBaseUrl={(url) => {
          setApiBaseUrl(url);
          safeSetItem('nash_sim_api_base', url);
        }}
      />

      <DownloadModal
        isOpen={isDownloadModalOpen}
        onClose={() => setIsDownloadModalOpen(false)}
      />

      <OtherAccountsNotice dbMode={dbMode} signedIn={!!authToken} />

      <AdminDashboard
        open={isAdminOpen}
        onClose={() => setIsAdminOpen(false)}
        isDark={darkMode}
        isElectron={isElectron}
        apiBaseUrl={apiBaseUrl}
      />

      {/* Bottom-left feedback launcher. Hidden during the tour: it floats over
          the corner of the plot the spotlight keeps landing on, and a stray
          call-to-action inside a guided walkthrough reads as part of the tour. */}
      {!tourOpen && (
      <button
        data-print="hide"
        onClick={openFeedback}
        title="Send feedback"
        data-focus-fallback="feedback"
        className="fixed bottom-4 left-4 z-40 flex items-center gap-2 px-3.5 py-2.5 rounded-full bg-accent-600 hover:bg-accent-700 text-white text-xs font-semibold shadow-lg shadow-accent-600/20 transition-all cursor-pointer select-none"
      >
        <MessageSquare className="w-4 h-4" />
        <span className="hidden sm:inline">Feedback</span>
      </button>
      )}

      <ModalSurface
        id="feedback"
        open={isFeedbackOpen}
        onClose={closeFeedback}
        ariaLabel="Send feedback"
        fallbackSelector='[data-focus-fallback="feedback"]'
      >
            <div className="flex flex-wrap items-center justify-between gap-y-1 border-b border-slate-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <span className="p-1.5 bg-accent-50 dark:bg-accent-950/40 text-accent-600 rounded-lg">
                  <MessageSquare className="w-4 h-4" />
                </span>
                <span className="font-bold text-slate-800 dark:text-slate-100 text-sm md:text-base">
                  Send Feedback
                </span>
              </div>
              <button
                onClick={closeFeedback}
                aria-label="Close dialog" className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>

            {feedbackSuccess ? (
              <div role="status" className="flex flex-col items-center gap-3 py-6 text-center">
                <span className="p-2.5 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 rounded-full">
                  <CheckCircle2 className="w-7 h-7" />
                </span>
                <p className="text-sm text-slate-700 dark:text-slate-200 font-medium px-2">{feedbackSuccess}</p>
                <button
                  onClick={closeFeedback}
                  className="mt-1 bg-accent-600 hover:bg-accent-700 text-white font-semibold text-xs py-2 px-5 rounded-xl transition-all cursor-pointer"
                >
                  Done
                </button>
              </div>
            ) : (
              <>
                {feedbackError && (
                  <FeedbackBox tone="error" testId="feedback-error">{feedbackError}</FeedbackBox>
                )}

                <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  Share any questions, concerns, or ideas. Your email is optional — leave it blank to send anonymously.
                </p>

                <form onSubmit={handleFeedbackSubmit} className="flex flex-col gap-3.5">
                  <div>
                    {/* RED-APP-16/003: group heading over the 5 star
                        buttons (each already has its own aria-label), see
                        "Who moves first?" above. */}
                    <div id={labelFor('feedback', 'rating')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1.5">Rating <span className="font-normal text-slate-400">(optional)</span></div>
                    <div role="group" aria-labelledby={labelFor('feedback', 'rating')} className="flex items-center gap-1">
                      {[1, 2, 3, 4, 5].map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setFeedbackRating(n === feedbackRating ? 0 : n)}
                          onMouseEnter={() => setFeedbackHoverRating(n)}
                          onMouseLeave={() => setFeedbackHoverRating(0)}
                          className="p-0.5 cursor-pointer"
                          aria-label={`${n} star${n > 1 ? 's' : ''}`}
                        >
                          <Star
                            className={`w-6 h-6 transition-colors ${
                              n <= (feedbackHoverRating || feedbackRating)
                                ? 'text-amber-400 fill-amber-400'
                                : 'text-slate-300 dark:text-slate-600'
                            }`}
                          />
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label htmlFor={labelFor('feedback', 'text')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Your feedback</label>
                    <textarea
                      id={labelFor('feedback', 'text')}
                      className="w-full px-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 h-28 resize-none text-slate-800 dark:text-slate-200"
                      placeholder="Questions, concerns, or feedback…"
                      value={feedbackText}
                      onChange={(e) => setFeedbackText(e.target.value)}
                      maxLength={5000}
                      autoFocus
                      required
                    />
                  </div>

                  <div>
                    <label htmlFor={labelFor('feedback', 'email')} className="block text-xs text-slate-500 dark:text-slate-400 font-bold mb-1">Email <span className="font-normal text-slate-400">(optional — for a reply)</span></label>
                    <input
                      id={labelFor('feedback', 'email')}
                      type="email"
                      className="w-full px-3 py-2 text-xs md:text-sm bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-accent-100 focus:border-slate-300 text-slate-800 dark:text-slate-200"
                      placeholder="you@example.com (leave blank to stay anonymous)"
                      value={feedbackEmail}
                      onChange={(e) => setFeedbackEmail(e.target.value)}
                    />
                  </div>

                  <div className="flex gap-2 justify-end border-t border-slate-100 dark:border-slate-800 pt-3.5">
                    <button
                      type="button"
                      onClick={closeFeedback}
                      className="px-4 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-semibold cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={feedbackLoading}
                      className="flex items-center gap-1.5 bg-accent-600 hover:bg-accent-700 text-white font-semibold text-xs py-2 px-4 rounded-xl transition-all shadow-xs cursor-pointer disabled:opacity-50"
                    >
                      <Send className="w-3.5 h-3.5" />
                      {feedbackLoading ? 'Sending…' : 'Send Feedback'}
                    </button>
                  </div>
                </form>
              </>
            )}
      </ModalSurface>
    </div>
  );
}
