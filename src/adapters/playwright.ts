// WP-D1 — Playwright adapter.
//
// Attaches over CDP with `{ noDefaults: true }` (RO-5: without it Playwright
// enables focus emulation and every attached page reports `visible`), works
// through one CDP session per page, evaluates in the `wingman` isolated world,
// and never opens pages, closes contexts or closes targets.

import { chromium as defaultChromium, type Browser, type BrowserContext, type CDPSession, type Dialog, type Page } from 'playwright-core';
import { ACT_TIMEOUT_MS, EVAL_TIMEOUT_MS, MAX_ENUMERATED, PAGE_TEXT_MAX, NAV_TIMEOUT_MS, PRE_CLICK_SETTLE_MS, SCROLL_GROWTH_WAIT_MS, WAIT_GROWTH_MS, WAIT_OP_MS } from '../contract/constants.js';
import {
  ActFailedError,
  AttachError,
  CoveredTargetError,
  DialogOpenError,
  NoHistoryError,
  StaleElementError,
  WingmanError,
} from '../contract/errors.js';
import type {
  AttachTarget,
  DialogEvent,
  Driver,
  ElementRecord,
  Observation,
  PageInfo,
  Op,
  PressKey,
} from '../contract/types.js';
import { OPTIONAL_TARGET_OPS, PRESS_KEYS, TARGETLESS_OPS } from '../contract/types.js';
import {
  buildControlStateExpression,
  buildEnumerateExpression,
  buildFillKindExpression,
  buildFillReadbackExpression,
  buildHitTestExpression,
  buildSettleProbeExpression,
  buildVerifyExpression,
  buildVisibilityExpression,
} from '../core/page-scripts.js';
import { settleByProbe, buildScrollGrowthProbeExpression, waitForScrollGrowth, type ScrollGrowthSnapshot } from '../core/settle.js';
import { ADAPTER_OPS } from './capabilities.js';
import { ensureChrome } from '../browser/chrome.js';
import { killTree } from '../browser/process-list.js';
import { wingmanHome } from '../contract/home.js';

interface PageRecord {
  page: Page;
  pageId: string;
  session: CDPSession;
  dialogOpen: boolean;
  dialogWaiters: Array<() => void>;
  // r17: the currently open Dialog object, stashed by the context 'dialog'
  // handler and cleared on Page.javascriptDialogClosed — answerDialog calls
  // accept()/dismiss() on it.
  dialog?: Dialog;
}

function cap(text: string, max: number): string {
  return text.slice(0, max);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// PRESS_KEYS → Playwright key names (spec § 6 WP-A A3): everything maps to
// itself except Shift+Tab and select-all, which need modifiers.
const PW_KEYS: Record<PressKey, string> = {
  Enter: 'Enter',
  Tab: 'Tab',
  ShiftTab: 'Shift+Tab',
  Escape: 'Escape',
  Space: 'Space',
  Backspace: 'Backspace',
  SelectAll: 'ControlOrMeta+A',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
};

// Cold start: `connectOverCDP` measured 6–19 s against a Chrome that is still
// coming up (WP-D1, 2026-09-19) — far over the 5 s per-attempt pin, so a plain
// single attempt fails every cold attach. The pin stays per attempt; the driver
// retries within this budget so a slow start fails late, never early.
const CONNECT_RETRY_BUDGET_MS = 20_000;

/** KB proof switch (r17 WP-B mutant): composed into the null-element guard so
 * a flipped build rejects targetless press. Never flip in shipped code. */
const KB_PW_PRESS_NONE = false;
/** KB proof switch (r17 WP-B mutant): composed into answerDialog so a flipped
 * build never answers. Never flip in shipped code. */
const KB_PW_DIALOG = false;
/** KB proof switch (r17b F3/E19 mutant): composed into the check/uncheck act
 * so a flipped build skips the direct control toggle when the label click did
 * not flip. Never flip in shipped code. */
const KB_PW_CHECK_TOGGLE = false;
/** KB proof switch (r17c D-B mutant): composed into the scroll growth wait so
 * a flipped build skips the post-wheel wait and the act returns before an
 * async append lands. Never flip in shipped code. */
const KB_PW_GROWTH_WAIT = false;
/** r21 (P-1a, D1) KB proof switch: composes `noWaitAfter: true` into the three
 * element-targeted Playwright click call sites (click, the check/uncheck label
 * click, dblclick). Playwright's post-click "wait for scheduled navigations"
 * wait is redundant with the loop's own driver.settle and is the r20
 * scheduled-nav act_error (it times out after the pointer already dispatched);
 * flipping restores the wait. Never flip in shipped code. */
const KB_PW_NOWAIT = false;
/** r21 (P-1b, D2) KB proof switch: gates the pre-click readiness guard off so
 * a flipped build clicks without probing readyState (the mid-navigation race —
 * the document swapping between the verify eval and Playwright's locator —
 * returns). Never flip in shipped code. */
const KB_PW_PRECLICK = false;
/** r21 (P-2, D4) KB proof switch: composes the wait act's growth poll off so a
 * flipped build sleeps the blind WAIT_OP_MS again (a still-loading page stays
 * invisible to the wait act and the caller burns another round to see it).
 * Never flip in shipped code. */
const KB_PW_WAIT_GROWTH = false;
/** r28 KB proof switch: composes the fill kind probe off so a flipped build
 * fills a rich (contenteditable) target with locator.fill's whole-string
 * insertion (the pre-fix path that doubles text in Draft-like editors).
 * Never flip in shipped code. */
const KB_PW_RICH_TYPE = false;
/** r28 KB proof switch: composes the post-fill read-back + retry off so a
 * flipped build never verifies the landed text (pre-fix behaviour).
 * Never flip in shipped code. */
const KB_PW_FILL_READBACK = false;

async function connectBounded(
  chromium: typeof import('playwright-core').chromium,
  endpoint: string,
): Promise<Browser> {
  const deadline = Date.now() + CONNECT_RETRY_BUDGET_MS;
  for (;;) {
    try {
      return await chromium.connectOverCDP(endpoint, { timeout: 5_000, noDefaults: true });
    } catch (e) {
      if (Date.now() >= deadline) {
        throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export function createPlaywrightDriver(opts?: { chromium?: typeof import('playwright-core').chromium }): Driver {
  const chromium = opts?.chromium ?? defaultChromium;

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let launchedPid: number | null = null;
  const records = new Map<Page, PageRecord>();
  const recordsById = new Map<string, PageRecord>();
  const elementsByPage = new Map<string, ElementRecord[]>();
  let dialogHandler: ((e: DialogEvent) => void) | null = null;

  function report(e: DialogEvent): void {
    if (dialogHandler) dialogHandler(e);
  }

  function recordOfPageId(pageId: string): PageRecord {
    const rec = recordsById.get(pageId);
    if (!rec) throw new ActFailedError(`no attached page with id ${pageId}`);
    return rec;
  }

  async function ensurePageRecord(page: Page): Promise<PageRecord> {
    const existing = records.get(page);
    if (existing) return existing;
    if (!context) throw new AttachError('not attached');
    // Bounded: a stalled renderer or wedged connection must fail the call,
    // never hang the driver (measured 2026-09-19 on this machine's Chrome).
    const setup = (async () => {
      const session = await context.newCDPSession(page);
      await session.send('Page.enable');
      const info = await session.send('Target.getTargetInfo');
      return { session, pageId: info.targetInfo.targetId };
    })();
    let session: CDPSession;
    let pageId: string;
    try {
      const done = await Promise.race([
        setup,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new AttachError('page session setup timed out')), 10_000),
        ),
      ]);
      session = done.session;
      pageId = done.pageId;
    } catch (e) {
      void setup.catch(() => {});
      throw e;
    }
    const rec: PageRecord = { page, pageId, session, dialogOpen: false, dialogWaiters: [] };
    session.on('Page.javascriptDialogOpening', () => {
      rec.dialogOpen = true;
      for (const wake of rec.dialogWaiters.splice(0)) wake();
    });
    session.on('Page.javascriptDialogClosed', () => {
      rec.dialogOpen = false;
      // r17: mirror of dialogOpen — a closed dialog is no longer answerable.
      rec.dialog = undefined;
    });
    records.set(page, rec);
    recordsById.set(pageId, rec);
    return rec;
  }

  // One isolated world per evaluation in the `wingman` world (§ 3.5). The
  // WHOLE chain — getFrameTree, createIsolatedWorld, Runtime.evaluate — is
  // raced against EVAL_TIMEOUT_MS: a renderer blocked by a modal dialog never
  // answers the world-creation commands either, and only `dialogOpen` (tracked
  // from Page.javascriptDialogOpening/Closed) distinguishes that timeout as a
  // DialogOpenError; any other timeout is ActFailedError('evaluation timed
  // out').
  async function evaluateOnPage(rec: PageRecord, expression: string): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const work = (async () => {
      const tree = await rec.session.send('Page.getFrameTree');
      return rec.session.send('Page.createIsolatedWorld', {
        frameId: tree.frameTree.frame.id,
        worldName: 'wingman',
      });
    })()
      .then((world) =>
        rec.session.send('Runtime.evaluate', {
          expression,
          contextId: world.executionContextId,
          returnByValue: true,
          awaitPromise: true,
        }),
      );
    const raced = await Promise.race([
      work.then(
        (r) => ({ kind: 'result' as const, r }),
        (e) => ({ kind: 'error' as const, e }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), EVAL_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (raced.kind === 'timeout') {
      if (rec.dialogOpen) {
        throw new DialogOpenError(`evaluation blocked by an open dialog on page ${rec.pageId}`);
      }
      throw new ActFailedError('evaluation timed out');
    }
    if (raced.kind === 'error') throw raced.e;
    if (raced.r.exceptionDetails) {
      const detail = raced.r.exceptionDetails;
      const text = detail.exception?.description ?? detail.text ?? 'evaluation failed';
      throw new ActFailedError(cap(text, 200));
    }
    return raced.r.result.value;
  }

  // r17c (D-B): one scroll-growth probe over the page's isolated world. A
  // failed evaluation answers null — a probe failure must never block an act,
  // and a null baseline skips the post-wheel wait entirely.
  async function probeScrollGrowth(rec: PageRecord): Promise<ScrollGrowthSnapshot | null> {
    try {
      return (await evaluateOnPage(rec, buildScrollGrowthProbeExpression())) as ScrollGrowthSnapshot;
    } catch {
      return null;
    }
  }

  function normalizeDialogType(t: string): DialogEvent['type'] {
    return t === 'confirm' || t === 'prompt' || t === 'beforeunload' ? t : 'alert';
  }

  function dialogTypeOfPlaywright(d: Dialog): DialogEvent['type'] {
    return normalizeDialogType(d.type());
  }

  // Races one act operation against the page's next dialog event AND against
  // its own time budget: Playwright's internal action timeout never fires
  // while its per-page bootstrap evaluate is wedged on a stalled renderer
  // (measured 2026-09-19), so the driver enforces the bound itself. When the
  // dialog wins, act resolves normally and the abandoned operation's later
  // rejection is caught and discarded, never surfaced or left unhandled.
  // Navigation ops pass a larger bound (their own NAV_TIMEOUT_MS plus slack);
  // when the dialog wins, the returned value is undefined — a `back` that
  // raced a dialog therefore never reads as `no previous page`.
  async function raceAgainstDialog<T>(
    rec: PageRecord,
    op: () => Promise<T>,
    boundMs: number = ACT_TIMEOUT_MS + 2_000,
  ): Promise<T | undefined> {
    const dialogWon = new Promise<'dialog'>((resolve) => {
      rec.dialogWaiters.push(() => resolve('dialog'));
    });
    const pending = op();
    const opRaced = Promise.race([
      pending.then(
        (v) => ({ kind: 'op' as const, v }),
        (e) => {
          throw e;
        },
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new ActFailedError('operation timed out')), boundMs);
      }),
    ]);
    const winner = await Promise.race([opRaced, dialogWon]);
    if (winner === 'dialog') {
      opRaced.catch(() => {});
      pending.catch(() => {});
      return undefined;
    }
    return winner.v;
  }

  return {
    name: 'playwright',

    ops: ADAPTER_OPS.playwright,

    async attach(target: AttachTarget): Promise<void> {
      let endpoint: string;
      if ('cdpEndpoint' in target) {
        endpoint = target.cdpEndpoint;
        launchedPid = null;
      } else {
        const result = await ensureChrome({
          port: target.launch.port,
          profileDir: target.launch.profileDir,
          chromePath: target.launch.chromePath,
          home: wingmanHome(),
          window: target.launch.headed ? 'offscreen' : 'headless',
        });
        if (!result.ok) throw new AttachError(result.message);
        endpoint = result.endpoint;
        launchedPid = result.startedByUs && result.pid !== null ? result.pid : null;
      }
      browser = await connectBounded(chromium, endpoint);
      const ctx = browser.contexts()[0];
      if (!ctx) {
        // Leave no connection behind when attach fails (a CDP-attached browser
        // only disconnects on close, C12).
        await browser.close().catch(() => {});
        browser = null;
        throw new AttachError('no default browser context on the CDP endpoint');
      }
      context = ctx;
      // Registered before anything else. The listener only reports; it never
      // calls accept or dismiss, so Playwright never auto-dismisses either.
      context.on('dialog', (dialog) => {
        void (async () => {
          let pageId = '';
          const dialogPage = dialog.page();
          const rec = dialogPage ? records.get(dialogPage) : undefined;
          if (rec) {
            pageId = rec.pageId;
          } else if (dialogPage) {
            try {
              pageId = (await ensurePageRecord(dialogPage)).pageId;
            } catch {
              pageId = '';
            }
          }
          // r17: stash the Dialog BEFORE report(...) so answerDialog can reach
          // it even when the caller's handler runs first.
          if (rec) {
            rec.dialog = dialog;
          } else if (dialogPage) {
            const ensured = records.get(dialogPage);
            if (ensured) ensured.dialog = dialog;
          }
          report({ pageId, type: dialogTypeOfPlaywright(dialog), message: cap(dialog.message(), 80) });
        })();
      });
    },

    async pages(): Promise<PageInfo[]> {
      if (!context) throw new AttachError('not attached');
      const out: PageInfo[] = [];
      for (const page of context.pages()) {
        const rec = await ensurePageRecord(page);
        let visible = false;
        let title = '';
        try {
          visible = (await evaluateOnPage(rec, buildVisibilityExpression())) === 'visible';
        } catch {
          visible = false;
        }
        try {
          title = String((await evaluateOnPage(rec, 'document.title')) ?? '');
        } catch {
          title = '';
        }
        out.push({ id: rec.pageId, url: page.url(), title, visible });
      }
      return out;
    },

    async observe(pageId: string): Promise<Observation> {
      const rec = recordOfPageId(pageId);
      const obs = (await evaluateOnPage(
        rec,
        buildEnumerateExpression({ maxElements: MAX_ENUMERATED, maxTextChars: PAGE_TEXT_MAX }),
      )) as Observation;
      elementsByPage.set(pageId, obs.elements);
      return obs;
    },

    /** The accessibility tree as text (frames included), without the element refs only a raw Playwright tool could use. */
    async snapshot(pageId: string): Promise<string> {
      const rec = recordOfPageId(pageId);
      // Typed passwords stay out: the tree prints a text field's value.
      const secrets = (await evaluateOnPage(
        rec,
        "Array.from(document.querySelectorAll('input[type=password]')).map(function(i){return i.value}).filter(Boolean)",
      )) as string[];
      let tree = await rec.page.ariaSnapshot({ mode: 'ai', timeout: EVAL_TIMEOUT_MS });
      for (const s of secrets) tree = tree.split(s).join('[password]');
      return tree.replace(/ \[(?:ref=[^\]]*|cursor=pointer|active)\]/g, '');
    },

    async act(pageId: string, elementId: string | null, op: Op, value?: string): Promise<void | string> {
      if (!(ADAPTER_OPS.playwright as readonly Op[]).includes(op)) {
        throw new ActFailedError(`unsupported op ${op}`);
      }
      const rec = recordOfPageId(pageId);

      // Targetless ops (spec § 6 WP-A A3): no lookup, no verify, no hit test.
      // `scroll` with an element id keeps the legacy verified-element path
      // below unchanged.
      if (elementId === null) {
        if (
          !(TARGETLESS_OPS as readonly Op[]).includes(op) &&
          !(!KB_PW_PRESS_NONE && (OPTIONAL_TARGET_OPS as readonly Op[]).includes(op))
        ) {
          throw new ActFailedError(`op ${op} needs an element`);
        }
        try {
          switch (op) {
            case 'scroll':
            case 'scroll_up': {
              // r17c (D-B): baseline before the wheel, growth wait after — the
              // wait is in-round wall time only (absorbed into act_ms), never
              // an extra round or ask. A null baseline (probe failed) skips it.
              const baseline = KB_PW_GROWTH_WAIT ? null : await probeScrollGrowth(rec);
              const innerHeight = Number(
                (await evaluateOnPage(rec, 'window.innerHeight')) ?? 0,
              );
              const delta = Math.round(innerHeight * 0.8) * (op === 'scroll_up' ? -1 : 1);
              await raceAgainstDialog(rec, () => rec.page.mouse.wheel(0, delta));
              if (baseline !== null) {
                await waitForScrollGrowth(() => probeScrollGrowth(rec), baseline, SCROLL_GROWTH_WAIT_MS);
              }
              break;
            }
            case 'wait': {
              // r21 (P-2, D4): the wait act polls for page growth (exact r17c
              // machinery) instead of one blind sleep — content arriving over
              // XHR during the wait changes the growth signature and ends the
              // act early, in-round wall time only (absorbed into act_ms),
              // never an extra round or ask. A null baseline (probe failed) or
              // a never-changing page falls back to the blind sleep; the poll
              // is bounded by WAIT_GROWTH_MS, never a hang.
              const baseline = KB_PW_WAIT_GROWTH ? null : await probeScrollGrowth(rec);
              if (baseline === null) {
                await sleep(WAIT_OP_MS);
              } else {
                await waitForScrollGrowth(() => probeScrollGrowth(rec), baseline, WAIT_GROWTH_MS);
              }
              break;
            }
            case 'navigate': {
              if (value === undefined || !/^https?:\/\//i.test(value)) {
                throw new ActFailedError('navigate requires an http(s) URL');
              }
              await raceAgainstDialog(
                rec,
                () => rec.page.goto(value, { waitUntil: 'commit', timeout: NAV_TIMEOUT_MS }),
                NAV_TIMEOUT_MS + 2_000,
              );
              break;
            }
            case 'back': {
              // Playwright's goBack() resolves null both when there truly is
              // no previous history entry AND when the browser restores the
              // previous document from the back/forward cache (a bfcache
              // restore fires no Network.responseReceived for the main
              // frame, so Playwright's response-tracking has nothing to
              // return even though the navigation genuinely happened) OR on
              // any other same-document navigation (e.g. a history entry
              // reached via history.pushState with no new network request).
              // So null is never a reliable "no previous page" signal, and
              // neither is comparing the URL before/after: a same-document
              // entry can share the exact URL of the entry before it. Read
              // the real navigation stack instead, over this page's own CDP
              // session (already used for Page.getFrameTree elsewhere in
              // this file) — the same check the CDP adapter makes via
              // Page.getNavigationHistory before it ever navigates. This is a
              // browser-process query (navigation history lives on Chromium's
              // NavigationController, not the renderer), so it should not
              // wedge behind a page dialog the way Runtime.evaluate can — but
              // bound it anyway, matching the CDP adapter's own call (which
              // passes NAV_TIMEOUT_MS) and every other CDP round-trip in this
              // file, rather than leaving one command with no timeout at all.
              const hist = await Promise.race([
                rec.session.send('Page.getNavigationHistory'),
                new Promise<never>((_, reject) => {
                  setTimeout(() => reject(new ActFailedError('operation timed out')), NAV_TIMEOUT_MS).unref();
                }),
              ]);
              if (!hist || typeof hist.currentIndex !== 'number' || hist.currentIndex <= 0 || !hist.entries?.length) {
                throw new NoHistoryError('no previous page');
              }
              await raceAgainstDialog(
                rec,
                () => rec.page.goBack({ waitUntil: 'commit', timeout: NAV_TIMEOUT_MS }),
                NAV_TIMEOUT_MS + 2_000,
              );
              break;
            }
            case 'reload':
              await raceAgainstDialog(
                rec,
                () => rec.page.reload({ waitUntil: 'commit', timeout: NAV_TIMEOUT_MS }),
                NAV_TIMEOUT_MS + 2_000,
              );
              break;
            case 'press': {
              // r17: a targetless press goes to the focused element.
              const key = value ?? 'Enter';
              if (!(PRESS_KEYS as readonly string[]).includes(key)) {
                throw new ActFailedError(`unsupported press key ${key}`);
              }
              await raceAgainstDialog(rec, () => rec.page.keyboard.press(PW_KEYS[key as PressKey]));
              break;
            }
            default:
              throw new ActFailedError(`op ${op} needs an element`);
          }
        } catch (e) {
          if (e instanceof WingmanError) throw e;
          throw new ActFailedError(e instanceof Error ? e.message : String(e));
        }
        return;
      }

      const elements = elementsByPage.get(pageId);
      const el = elements?.find((e) => e.id === elementId);
      if (!el) throw new StaleElementError(`element ${elementId} is not in the cached observation of page ${pageId}`);

      try {
        // r21 (P-1b, D2): pre-click readiness guard — click-family ops must not
        // click into a document that is still loading (the mid-navigation race:
        // the document swaps between this verify eval and Playwright's locator).
        // One eval (~10 ms) on a loaded page; when the probe reads not-ready,
        // settle within PRE_CLICK_SETTLE_MS and proceed regardless when the
        // budget expires — a stuck page then fails exactly as before.
        if (
          !KB_PW_PRECLICK &&
          (op === 'click' || op === 'dblclick' || op === 'check' || op === 'uncheck')
        ) {
          const probe = (await evaluateOnPage(rec, buildSettleProbeExpression())) as {
            readyState?: string;
          } | null;
          if (!probe || (probe.readyState !== 'interactive' && probe.readyState !== 'complete')) {
            await settleByProbe(async () => {
              try {
                return (await evaluateOnPage(rec, buildSettleProbeExpression())) as {
                  readyState: string;
                  sig: string;
                };
              } catch {
                return null;
              }
            }, PRE_CLICK_SETTLE_MS);
          }
        }
        const verify = (await evaluateOnPage(rec, buildVerifyExpression(el.path, el.fingerprint))) as {
          ok: boolean;
          reason?: string;
        };
        if (!verify.ok) {
          throw new StaleElementError(`element ${elementId} is stale (${verify.reason ?? 'unknown'})`);
        }
        const hit = (await evaluateOnPage(rec, buildHitTestExpression(el.path))) as {
          ok: boolean;
          covered?: boolean;
          x?: number;
          y?: number;
        };
        if (!hit.ok) {
          throw new CoveredTargetError(`element ${elementId} is covered by another element`);
        }

        const timeout = { timeout: ACT_TIMEOUT_MS };
        // r21 (P-1a, D1): the click family drops Playwright's redundant
        // post-click navigation wait (`noWaitAfter: true`) — the r20
        // "scheduled navigations" act_error is THAT wait timing out after the
        // pointer already dispatched; the loop's own driver.settle owns
        // post-click settling. fill/select/press/hover/upload/scroll_to are
        // untouched.
        const clickTimeout = { ...timeout, ...(KB_PW_NOWAIT ? {} : { noWaitAfter: true }) };
        switch (op) {
          case 'click':
            await raceAgainstDialog(rec, () => rec.page.locator(el.path).click(clickTimeout));
            break;
          case 'fill': {
            const text = value ?? '';
            const kind = !KB_PW_RICH_TYPE
              ? ((await evaluateOnPage(rec, buildFillKindExpression(el.path))) as string | null)
              : 'field';
            if (kind === null) {
              throw new StaleElementError(`element ${elementId} is gone before fill`);
            }
            const typeByKeys = async (): Promise<void> => {
              await raceAgainstDialog(rec, async () => {
                await rec.page.locator(el.path).focus();
                await rec.page.keyboard.press(PW_KEYS.SelectAll);
                await rec.page.keyboard.press(PW_KEYS.Backspace);
                const segments = text.split('\n');
                for (let i = 0; i < segments.length; i++) {
                  if (segments[i].length > 0) await rec.page.keyboard.type(segments[i]);
                  if (i < segments.length - 1) await rec.page.keyboard.press('Enter');
                }
              });
            };
            if (kind === 'rich') {
              await typeByKeys();
            } else {
              await raceAgainstDialog(rec, () => rec.page.locator(el.path).fill(text, timeout));
            }
            if (!KB_PW_FILL_READBACK && !rec.dialogOpen) {
              let rb = (await evaluateOnPage(rec, buildFillReadbackExpression(el.path, text))) as {
                ok: boolean;
              };
              if (!rb.ok) {
                await typeByKeys();
                rb = (await evaluateOnPage(rec, buildFillReadbackExpression(el.path, text))) as {
                  ok: boolean;
                };
                if (!rb.ok) {
                  throw new ActFailedError('fill read-back mismatch after key-event retry');
                }
              }
            }
            break;
          }
          case 'select':
            await raceAgainstDialog(rec, () => rec.page.locator(el.path).selectOption({ value: value ?? '' }, timeout));
            break;
          case 'check':
          case 'uncheck': {
            const wanted = op === 'check';
            const controlPath = el.controlPath ?? el.path;
            const state = (await evaluateOnPage(rec, buildControlStateExpression(controlPath))) as {
              checked: boolean;
            };
            if (state.checked !== wanted) {
              // Click `path`, not `controlPath`: for a proxied control the
              // real input can be visually hidden, and `path` is the visible
              // label that toggles it — when it is associated (wrap or for).
              await raceAgainstDialog(rec, () => rec.page.locator(el.path).click(clickTimeout));
              // r17b (F3): report the act's own state change — the loop
              // stores a flip as evidence the way it stores a landed fill's
              // 'filled'.
              let after = (await evaluateOnPage(rec, buildControlStateExpression(controlPath))) as {
                checked: boolean;
              } | null;
              if (after && after.checked === wanted) {
                return wanted ? 'checked' : 'unchecked';
              }
              // r17b (E19 mechanism): a bare sibling label has no association
              // with the control, so the label click toggled nothing.
              // Activate the control itself, then re-read.
              if (!KB_PW_CHECK_TOGGLE) {
                await evaluateOnPage(
                  rec,
                  `(() => { const el = document.querySelector(${JSON.stringify(controlPath)}); if (!el) return false; el.click(); return true; })()`,
                );
                after = (await evaluateOnPage(rec, buildControlStateExpression(controlPath))) as {
                  checked: boolean;
                } | null;
                if (after && after.checked === wanted) {
                  return wanted ? 'checked' : 'unchecked';
                }
              }
            }
            break;
          }
          case 'press': {
            const key = value ?? 'Enter';
            if (!(PRESS_KEYS as readonly string[]).includes(key)) {
              throw new ActFailedError(`unsupported press key ${key}`);
            }
            await raceAgainstDialog(rec, () => rec.page.locator(el.path).press(PW_KEYS[key as PressKey], timeout));
            break;
          }
          case 'scroll': {
            // r17c (D-B): same baseline/wait shape as the targetless wheel —
            // the legacy element-targeted scroll waits for growth too.
            const baseline = KB_PW_GROWTH_WAIT ? null : await probeScrollGrowth(rec);
            const innerHeight = Number(
              (await evaluateOnPage(rec, 'window.innerHeight')) ?? 0,
            );
            await raceAgainstDialog(rec, () => rec.page.mouse.wheel(0, Math.round(innerHeight * 0.8)));
            if (baseline !== null) {
              await waitForScrollGrowth(() => probeScrollGrowth(rec), baseline, SCROLL_GROWTH_WAIT_MS);
            }
            break;
          }
          case 'dblclick':
            await raceAgainstDialog(rec, () => rec.page.locator(el.path).dblclick(clickTimeout));
            break;
          case 'hover':
            await raceAgainstDialog(rec, () => rec.page.locator(el.path).hover(timeout));
            break;
          case 'upload': {
            if (value === undefined) {
              throw new ActFailedError('upload requires a value');
            }
            await raceAgainstDialog(rec, () => rec.page.locator(el.path).setInputFiles(value, timeout));
            // r19 (D3): a successful set reports its own completion — the
            // input's value is unreadable post-set, so success is the only
            // path that reaches this return (failures throw ActFailedError).
            return 'uploaded';
          }
          case 'scroll_to':
            await raceAgainstDialog(rec, () => rec.page.locator(el.path).scrollIntoViewIfNeeded(timeout));
            break;
          default:
            throw new ActFailedError(`unsupported op ${op}`);
        }
      } catch (e) {
        if (e instanceof StaleElementError || e instanceof CoveredTargetError || e instanceof DialogOpenError) {
          throw e;
        }
        throw new ActFailedError(e instanceof Error ? e.message : String(e));
      }
    },

    async pointer(pageId: string, from: { x: number; y: number }, to: { x: number; y: number } | null): Promise<void> {
      const rec = recordOfPageId(pageId);
      await raceAgainstDialog(rec, async () => {
        const mouse = rec.page.mouse;
        await mouse.move(from.x, from.y);
        await mouse.down();
        // Small steps: drag libraries ignore a jump, and HTML drag and drop
        // starts only after the first few pixels.
        if (to) {
          await mouse.move(to.x, to.y, { steps: 12 });
          await mouse.move(to.x, to.y);
        }
        await mouse.up();
      }, 15_000);
    },

    async settle(pageId: string, budgetMs: number): Promise<{ settled: boolean; ms: number }> {
      const rec = recordOfPageId(pageId);
      return settleByProbe(async () => {
        try {
          return (await evaluateOnPage(rec, buildSettleProbeExpression())) as {
            readyState: string;
            sig: string;
          };
        } catch {
          return null;
        }
      }, budgetMs);
    },

    onDialog(handler: (e: DialogEvent) => void): void {
      dialogHandler = handler;
    },

    // r17 (C5): answer the page's open dialog via the stashed Dialog object.
    async answerDialog(pageId: string, accept: boolean): Promise<void> {
      const rec = recordOfPageId(pageId);
      const d = rec.dialog;
      if (!d) throw new ActFailedError('no open dialog');
      try {
        if (!KB_PW_DIALOG) {
          if (accept) await d.accept();
          else await d.dismiss();
        }
        rec.dialog = undefined;
      } catch (e) {
        throw new ActFailedError(e instanceof Error ? e.message : String(e));
      }
    },

    async detach(): Promise<void> {
      // Every step bounded: detach must never hang the tool call even when a
      // renderer or the connection is wedged.
      for (const rec of records.values()) {
        try {
          await Promise.race([
            rec.session.detach(),
            new Promise((resolve) => setTimeout(resolve, 5_000)),
          ]);
        } catch {
          // already detached
        }
      }
      records.clear();
      recordsById.clear();
      elementsByPage.clear();
      if (browser) {
        // A CDP-attached browser only disconnects on close (C12); the pages
        // and contexts stay alive.
        try {
          await Promise.race([
            browser.close(),
            new Promise((resolve) => setTimeout(resolve, 10_000)),
          ]);
        } catch {
          // already gone
        }
      }
      browser = null;
      context = null;
      if (launchedPid !== null) {
        const pid = launchedPid;
        launchedPid = null;
        try {
          await killTree(pid);
        } catch {
          // already gone
        }
      }
    },
  };
}
