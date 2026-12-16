// Chain-mode loop tests (spec 2026-09-26-wingman-forced-handoff § 6 WP-B2;
// § 5.5 loop semantics, § 5.5.1 validators, § 5.5.3 new verbs, § 5.5.5 notes,
// § 5.5.6 negotiation, § 5.6 pick, Q4/Q5). FakeDriver plus a scripted ask that
// also answers step_done, ready, right_page, recover, key, url and file.
//
// Goal texts are unique per test: the chain memory (§ 5.5.2) and the bounce
// counter are module-level and live per process. The E1–E8 browser halves of
// T2/T9/T19/T24/T25/T27 live in tests/chain-e2e.test.ts (Chrome file, gated
// separately).

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { runDo, runStep, runCheck, expandClauses, parseRepeatCount, splitCompoundClause, describeActError, redactionBackstopHits, type LoopDeps } from '../src/core/loop.js';
import { ActFailedError, NoHistoryError } from '../src/contract/errors.js';
import { FakeDriver, type FakeDriverEvent } from './helpers/fake-driver.js';
import { ConfirmTokenStore } from '../src/core/tokens.js';
import { createMutex } from '../src/core/mutex.js';
import { assertNoValues, compileRedaction, ValueMemory } from '../src/core/withhold.js';
import { DEFAULT_BUDGETS, POLICY_SELF_TEST_HOST, WAIT_MAX_PER_CALL } from '../src/contract/constants.js';
import type { GateMode, PolicyMode, TakeoverMode } from '../src/contract/constants.js';
import type {
  ElementRecord,
  JevAnswer,
  JevAsk,
  JevRequest,
  LockCheckResult,
  Mode,
  Observation,
  Op,
  PageInfo,
  WingmanConfig,
  WingmanLogRecord,
  WingmanResult,
} from '../src/contract/types.js';
import { LEGACY_OPS, OPS } from '../src/contract/types.js';

const OPS_WITHOUT_SCROLL_TO: readonly Op[] = (OPS as readonly Op[]).filter((o) => o !== 'scroll_to');

// ---- fixtures ----

function el(overrides: Partial<ElementRecord> = {}): ElementRecord {
  return {
    id: 'e1',
    path: '#e1',
    tag: 'button',
    role: 'button',
    name: 'Details',
    type: 'button',
    attrName: '',
    ariaLabel: '',
    autocomplete: '',
    state: { disabled: false },
    editable: false,
    inViewport: true,
    rect: { x: 0, y: 0, w: 10, h: 10 },
    form: -1,
    fingerprint: { tag: 'button', role: 'button', name: 'Details', x: 0, y: 0 },
    ...overrides,
  };
}

const fileInput = (): ElementRecord =>
  el({
    tag: 'input',
    role: 'button',
    name: 'Document',
    type: 'file',
    path: '#doc',
    editable: false,
    fingerprint: { tag: 'input', role: 'button', name: 'Document', x: 0, y: 0 },
  });

const cleanSignals = {
  password: false,
  currentPassword: false,
  newPassword: false,
  otpAutocomplete: false,
  ccAutocomplete: false,
  otpText: false,
  captcha: false,
};

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    url: 'https://example.com/list',
    title: 'List',
    elements: [el()],
    forms: [],
    signals: { ...cleanSignals },
    text: 'plain page text',
    truncated: false,
    ...overrides,
  };
}

function page(overrides: Partial<PageInfo> = {}): PageInfo {
  return { id: 'p1', url: 'https://example.com/list', title: 'List', visible: true, ...overrides };
}

type ConfigOver = Partial<WingmanConfig> & {
  gate?: { mode: GateMode };
  policy?: { mode: PolicyMode };
  takeover?: { threshold?: number; mode?: TakeoverMode; retry?: boolean };
  handoff?: { mode: 'forced' | 'optional'; tools?: 'browse-only' | 'all'; retain?: string[] };
};

function makeConfig(overrides: ConfigOver = {}): WingmanConfig {
  const { gate, policy, takeover, handoff, ...rest } = overrides;
  return {
    mode: 'on',
    adapter: 'playwright',
    window: 'offscreen',
    profile_dir: path.join(os.tmpdir(), 'jevw-chain-profile'),
    port: 9222,
    chrome_path: null,
    secrets_file: null,
    plugin: null,
    sensitive_hosts: {},
    budgets: { ...DEFAULT_BUDGETS },
    ...rest,
    ...(gate ? { gate } : {}),
    ...(policy ? { policy } : {}),
    ...(takeover
      ? {
          takeover: {
            ...(takeover.threshold !== undefined ? { threshold: takeover.threshold } : {}),
            ...(takeover.mode !== undefined ? { mode: takeover.mode } : {}),
            ...(takeover.retry !== undefined ? { retry: takeover.retry } : {}),
          },
        }
      : {}),
    ...(handoff ? { handoff } : {}),
  } as WingmanConfig;
}

type NoulAnswers = {
  done?: number;
  blocked?: number;
  login?: number;
  error?: number;
  irreversible?: number;
  step_done?: number;
  right_page?: number;
  ready?: number;
  count_met?: number;
};
type ChoiceAnswers = {
  action?: [string, Record<string, number>];
  target?: [string, Record<string, number>];
  value?: [string, Record<string, number>];
  group?: [string, Record<string, number>];
  option?: [string, Record<string, number>];
  key?: [string, Record<string, number>];
  url?: [string, Record<string, number>];
  file?: [string, Record<string, number>];
  recover?: [string, Record<string, number>];
};
type SeqEntry = NoulAnswers & ChoiceAnswers;

function choice(c: string, probabilities: Record<string, number>): JevAnswer {
  return { type: 'choice', choice: c, probabilities, confidence: 0.9 };
}

const NOUL_KEYS = ['done', 'blocked', 'login', 'error', 'irreversible', 'step_done', 'right_page', 'ready', 'count_met'] as const;
const CHOICE_KEYS = ['action', 'target', 'value', 'group', 'option', 'key', 'url', 'file', 'recover'] as const;

/** A standard committing chain round: click e1 0.9, page ready and right. */
function CS(over: SeqEntry = {}): SeqEntry {
  return {
    done: 0.05,
    blocked: 0.05,
    login: 0.05,
    error: 0.05,
    irreversible: 0.05,
    step_done: 0.05,
    ready: 0.95,
    right_page: 0.95,
    action: ['click', { click: 0.9, none: 0.05 }],
    target: ['e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 }],
    ...over,
  };
}

/** A standard advance round: the clause is done. */
function ADV(over: SeqEntry = {}): SeqEntry {
  return {
    done: 0.05,
    blocked: 0.05,
    login: 0.05,
    error: 0.05,
    irreversible: 0.05,
    step_done: 0.95,
    ready: 0.95,
    right_page: 0.95,
    ...over,
  };
}

interface Harness {
  driver: FakeDriver;
  records: WingmanLogRecord[];
  requests: JevRequest[];
  askActs: number[];
  tokens: ConfirmTokenStore;
  deps: LoopDeps;
  call: (input: unknown) => Promise<WingmanResult>;
  callDo: (input: unknown) => Promise<WingmanResult>;
  callCheck: (input: unknown) => Promise<WingmanResult>;
}

function harness(opts: {
  pages?: PageInfo[];
  observations: Record<string, Observation[]>;
  script: SeqEntry[];
  config?: ConfigOver;
  ask?: JevAsk | null;
  now?: () => number;
  forceMode?: Mode;
  lockCheck?: () => Promise<LockCheckResult>;
  valueMemory?: ValueMemory;
  logLabels?: boolean;
}): Harness {
  const driver = new FakeDriver({ pages: opts.pages ?? [page()], observations: opts.observations });
  const requests: JevRequest[] = [];
  const askActs: number[] = [];
  let call = 0;
  const script = opts.script;
  const scripted: JevAsk = async (request) => {
    requests.push(request);
    askActs.push(driver.actCalls().length);
    const step = script[Math.min(call, script.length - 1)];
    call += 1;
    const answers: Record<string, JevAnswer> = {};
    for (const key of NOUL_KEYS) {
      if (step[key] !== undefined) answers[key] = { type: 'noul', noul: step[key] as number };
    }
    for (const key of CHOICE_KEYS) {
      const spec = step[key];
      if (spec) answers[key] = choice(spec[0], spec[1]);
    }
    return {
      ok: true,
      answers,
      usage: { inputTokens: 10, outputTokens: 5 },
      latencyMs: 1,
      status: 200,
      retries: 0,
    };
  };
  // ask: undefined → the script; ask: null → genuinely no key.
  const ask: JevAsk | null = opts.ask === undefined ? scripted : opts.ask;
  const records: WingmanLogRecord[] = [];
  const tokens = new ConfirmTokenStore();
  const deps: LoopDeps = {
    config: makeConfig(opts.config),
    driverFactory: () => driver,
    resolveEndpoint: async () => 'http://127.0.0.1:9222',
    ask,
    ...(opts.lockCheck ? { lockCheck: opts.lockCheck } : {}),
    mutex: createMutex(),
    tokens,
    writeLog: async (r) => {
      records.push(r);
    },
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.forceMode ? { forceMode: opts.forceMode } : {}),
    ...(opts.valueMemory ? { valueMemory: opts.valueMemory } : {}),
    ...(opts.logLabels ? { logLabels: opts.logLabels } : {}),
  };
  return {
    driver,
    records,
    requests,
    askActs,
    tokens,
    deps,
    call: (input: unknown) => runStep(input, deps),
    callDo: (input: unknown) => runDo(input, deps),
    callCheck: (input: unknown) => runCheck(input, deps),
  };
}

// ---- § 5.5.5 forced-table lines, inlined (drift on either side fails) ----

const FORCED_BOUNCE_LINE =
  'Step returned to you. Call browse_step again with the same goal, steps and values plus pick: { role, name, action } naming the element to use (from step_review.candidates, or from wingman_read), or with a more specific step.';
const FORCED_ALREADY_DONE_LINE =
  'wingman judged this step already done and acted on nothing. Check the page with wingman_read: if the step is not done, call browse_step again with pick naming the element; otherwise continue with the remaining steps.';
const FORCED_RESUME_LINE =
  'Not finished. Call browse_step again with the same goal, steps and values to resume from progress.';
const FORCED_OFFER_LINE =
  'Takeover available. Call browse_step again with the same arguments and takeover: true to accept.';
const FORCED_LOGIN_LINE =
  'The page asks for sign-in. Ask the user to sign in (including any two-factor step), then call browse_step again with the same arguments.';
const FORCED_DIALOG_LINE =
  'A dialog is open. Answer it with wingman_page (action dialog, accept true or false), then call browse_step again with the same arguments.';
const FORCED_UNAVAILABLE_LINE =
  'The wingman cannot act in this setup right now. Tell the user and ask them to run jev-browser-wingman doctor, which names the fix.';
const FORCED_TAB_LINE =
  'Several tabs could be the page. Call browse_step again with the same arguments plus url_match naming the page, or choose the tab with wingman_page (action tabs, then select).';
const FORCED_VALUE_LINE =
  'A value was missing or unclear. Call browse_step again with the needed value in values and named in the step, or with pick naming the element and the value.';
const FORCED_BLOCKED_LINE =
  "The page is blocked by a captcha, an access notice or a covering overlay. Clear it with the user, or pick the overlay's dismiss control, then call browse_step again with the same arguments.";
const FORCED_SENSITIVE_LINE =
  'This page is sensitive under the active policy, so wingman sends nothing from it for a decision. Drive it with browse_step and pick naming each element (a pick makes no decision-service call), or ask the user to do this step.';
const FORCED_WRONG_PAGE_LINE =
  'This page does not fit the current step. Check where you are with wingman_read, then call browse_step again with pick on the link that leads there, or with the page address in values and a step that opens it.';
const FORCED_NOT_READY_LINE =
  'The page did not finish loading what the step needs. Check it with wingman_read; call browse_step again with the same arguments once it is ready, or with pick naming the element.';
const FORCED_PAGE_ERROR_LINE =
  'The page shows an error wingman could not recover from. Look at it with wingman_read, then call browse_step again with pick or a changed step, or ask the user.';
const PICK_UNMATCHED_LINE =
  'The pick matched no single element. Call again with pick using a role and name from candidates, and add nth when several elements share them.';
const UNSUPPORTED_OP_LINE =
  'The active wingman adapter cannot perform this action. Do it with wingman_page (drag or click_at) if that fits, or ask the user, then call browse_step again with the remaining steps.';
const STATE_TOO_LARGE_LINE =
  'The page is too large for one decision. Call wingman_read with find, then call browse_step again with pick naming the element to use.';
const CALLER_LINE =
  'Step returned to you — do this step with your browser tools, then call browse_step again with the same goal and your next proposed step.';
const TIER1 =
  'Retry with a more specific description of the target, or perform this step yourself with your raw browser tools.';
const TIER2 =
  'wingman has now declined 2 steps of this goal. Complete the remaining steps with your own browser tools and stop calling wingman for this goal.';
const RESUME_LINE =
  'Takeover paused — call browse_step again with the same goal (and the same values) to continue from here.';
const SENSITIVE_LINE =
  'This page is sensitive under the active policy. Do this step with your own browser tools, then call again once you reach a non-sensitive page.';

const FORCED: ConfigOver = { handoff: { mode: 'forced' } };

// ---- T1: three clauses, one act each ----

test('T1: three clauses act once each and end done with progress {3,3,3}', async () => {
  const three = [
    el(),
    el({ id: 'e2', path: '#e2', name: 'Second' }),
    el({ id: 'e3', path: '#e3', name: 'Third' }),
  ];
  const h = harness({
    observations: { p1: [observation({ elements: three })] },
    script: [
      CS({ target: ['e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 }] }),
      ADV(),
      CS({ target: ['e2', { e2: 0.9, none: 0.05, ambiguous: 0.05 }] }),
      ADV(),
      CS({ target: ['e3', { e3: 0.9, none: 0.05, ambiguous: 0.05 }] }),
      ADV(),
    ],
  });
  const r = await h.call({
    goal: 'chain-t1 unique goal',
    steps: ['clause one', 'clause two', 'clause three'],
  });
  assert.equal(r.status, 'done');
  assert.equal(r.reason, 'goal-met');
  assert.equal(r.steps, 3);
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 3);
  assert.deepEqual(acts.map((a) => a.elementId), ['e1', 'e2', 'e3']);
  assert.deepEqual(r.progress, { step_index: 3, steps_done: 3, steps_total: 3 });
});

// ---- T2: budget-steps mid-chain, then resume from memory ----

const T2_GOAL = 'chain-t2 unique resume goal';
const T2_STEPS = ['clause one target', 'clause two target', 'clause three target'];

/** A clause-aware ask: clause 1 acts on e1, clauses 2 and 3 on e2; each
 * clause's second round advances. With the memory cursor the re-call starts
 * on clause 3, so its first act lands on e2, not e1. */
function t2Ask(): JevAsk {
  let lastStep = '';
  let seen = 0;
  return async (request) => {
    const step = (request.state as { step?: string }).step ?? '';
    if (step !== lastStep) {
      lastStep = step;
      seen = 0;
    }
    seen += 1;
    const targetId = /one/.test(step) ? 'e1' : 'e2';
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 },
      blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.05 },
      error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 },
      right_page: { type: 'noul', noul: 0.95 },
      ready: { type: 'noul', noul: 0.95 },
    };
    if (seen === 1) {
      answers.step_done = { type: 'noul', noul: 0.05 };
      answers.action = choice('click', { click: 0.9, none: 0.05 });
      answers.target = choice(targetId, { [targetId]: 0.9, none: 0.05, ambiguous: 0.05 });
    } else {
      answers.step_done = { type: 'noul', noul: 0.95 };
    }
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
}

test('T2: max_steps stops mid-chain with steps_done 2; the re-call resumes on clause 3', async () => {
  const els2 = [el(), el({ id: 'e2', path: '#e2', name: 'Second' })];
  const h1 = harness({ observations: { p1: [observation({ elements: els2 })] }, script: [], ask: t2Ask() });
  const r1 = await h1.call({ goal: T2_GOAL, steps: T2_STEPS, max_steps: 2 });
  assert.equal(r1.status, 'fallback');
  assert.equal(r1.reason, 'budget-steps');
  assert.deepEqual(r1.progress, { step_index: 3, steps_done: 2, steps_total: 3 });

  const h2 = harness({ observations: { p1: [observation({ elements: els2 })] }, script: [], ask: t2Ask() });
  const r2 = await h2.call({ goal: T2_GOAL, steps: T2_STEPS });
  assert.equal(r2.status, 'done');
  const acts = h2.driver.actCalls();
  assert.ok(acts.length >= 1);
  assert.equal(acts[0].elementId, 'e2', 'call 2 resumes on clause 3, whose element is e2 (clause 1 acts on e1)');
});

// ---- T3: changed steps start at 0 ----

test('T3: the same goal with changed steps starts at clause 1', async () => {
  const h1 = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  await h1.call({ goal: 'chain-t3 shared goal', steps: ['alpha clause', 'beta clause'] });

  const h2 = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  const r2 = await h2.call({ goal: 'chain-t3 shared goal', steps: ['gamma clause'] });
  assert.equal(r2.status, 'done');
  const state0 = h2.requests[0].state as { step?: string };
  assert.equal(state0.step, 'gamma clause', 'the changed key restarts at the new clause 1');
});

// ---- T4: every clause already done, zero acts ----

test('T4: a fresh chain where every clause is already done ends already-done with zero acts', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [ADV()] });
  const r = await h.call({ goal: 'chain-t4 fresh zero-act goal', steps: ['done one', 'done two', 'done three'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'already-done');
  assert.equal(r.step_review?.step, 'done three');
  assert.deepEqual(r.step_review?.candidates, []);
  assert.deepEqual(r.progress, { step_index: 3, steps_done: 3, steps_total: 3 });
  assert.equal(r.steps, 0);
  assert.equal(h.driver.actCalls().length, 0);
});

// ---- T5: legacy step, round-1 done twice → the zero-step guard ----

test('T5: a legacy entry whose round-1 done fires twice with zero acts bounces already-done', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [{ done: 0.9 }] });
  const r = await h.call({ goal: 'chain-t5 zero-step legacy goal', step: 's' });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'already-done');
  assert.equal(r.steps, 0);
  assert.equal(h.driver.actCalls().length, 0);
  // Optional mode: an already-done bounce escalates like any bounce; first
  // bounce on this goal is the caller line plus tier 1.
  assert.equal(r.note, `${CALLER_LINE} ${TIER1}`);
});

// ---- T6: a chain continuation non-commit retries, then bounces with evidence ----

test('T6: a chain non-commit retries once, then bounces with the redacted clause and progress', async () => {
  const values = { secret: 'SUPERSECRETVALUE' };
  const h = harness({
    observations: {
      p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', name: 'Other' })] })],
    },
    script: [CS({ target: ['e1', { e1: 0.6, e2: 0.55, none: 0.05, ambiguous: 0.05 }] })],
  });
  const r = await h.call({
    goal: 'chain-t6 unique non-commit goal',
    steps: ['split the SUPERSECRETVALUE target'],
    values,
  });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'low-confidence');
  assert.equal(r.step_review?.step, 'split the <value:secret> target');
  assert.deepEqual(r.progress, { step_index: 1, steps_done: 0, steps_total: 1 });
  assert.equal(h.driver.actCalls().length, 0);
  assert.ok(h.requests.length >= 2, 'the non-commit retried once before the bounce');
  assertNoValues(JSON.stringify(r), values);
  for (const q of h.requests) assertNoValues(JSON.stringify(q), values);
});

// ---- T6b: an ordinarily-committed (non-pick) obscured target bounces
// target-covered with evidence, never acts (§ 5.5.2 step 8 bullet 4;
// verifier fix — this path previously fell through to decideTarget/act
// unchecked, relying only on the adapter's live act-time check) ----

test('T6b: a non-pick chain commit onto an obscured element bounces target-covered with evidence', async () => {
  const h = harness({
    observations: { p1: [observation({ elements: [el({ obscured: true, coveredBy: 'div#veil' })] })] },
    script: [CS()],
  });
  const r = await h.call({ goal: 'chain-t6b obscured non-pick goal', steps: ['click Details'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'target-covered');
  assert.equal(r.step_review?.why, 'target-covered');
  assert.equal(r.step_review?.candidates?.[0]?.label, 'button "Details"');
  assert.equal(r.step_review?.candidates?.[1]?.label, 'div#veil');
  assert.equal(h.driver.actCalls().length, 0);
});

// ---- T7: forced vs optional notes (all thirteen forced rows) ----

test('T7: every § 5.5.5 forced-table row is exact under forced; optional keeps today’s strings; forced bounces never escalate', async () => {
    const cases: Array<{ name: string; run: () => Promise<WingmanResult>; forced: string; optional?: string }> = [];

    cases.push({
      name: 'already-done',
      run: async () => {
        const h = harness({ observations: { p1: [observation()] }, script: [ADV()], config: FORCED });
        return h.call({ goal: 'chain-t7 done goal', steps: ['d1', 'd2'] });
      },
      forced: FORCED_ALREADY_DONE_LINE,
    });
    cases.push({
      name: 'wrong-page',
      run: async () => {
        const h = harness({
          observations: { p1: [observation()] },
          script: [CS({ right_page: 0.2 }), CS({ right_page: 0.2 })],
          config: FORCED,
        });
        return h.call({ goal: 'chain-t7 wrong page goal', steps: ['w1'] });
      },
      forced: FORCED_WRONG_PAGE_LINE,
    });
    cases.push({
      name: 'not-ready',
      run: async () => {
        const h = harness({
          observations: { p1: [observation()] },
          script: [CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] })],
          config: FORCED,
        });
        return h.call({ goal: 'chain-t7 not ready goal', steps: ['n1'] });
      },
      forced: FORCED_NOT_READY_LINE,
    });
    cases.push({
      name: 'page-error',
      run: async () => {
        const h = harness({
          observations: { p1: [observation()] },
          script: [CS(), CS({ error: 0.9, recover: ['give-up', { 'give-up': 0.8, back: 0.05 }] })],
          config: FORCED,
        });
        return h.call({ goal: 'chain-t7 page error goal', steps: ['e1'] });
      },
      forced: FORCED_PAGE_ERROR_LINE,
    });
    cases.push({
      name: 'step-uncertain (low-confidence)',
      run: async () => {
        const h = harness({
          observations: { p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', name: 'Other' })] })] },
          script: [CS({ target: ['e1', { e1: 0.6, e2: 0.55, none: 0.05, ambiguous: 0.05 }] })],
          config: { ...FORCED, takeover: { retry: false } },
        });
        return h.call({ goal: 'chain-t7 bounce goal', steps: ['b1'] });
      },
      forced: FORCED_BOUNCE_LINE,
    });
    cases.push({
      name: 'target-covered',
      run: async () => {
        const h = harness({
          observations: { p1: [observation({ elements: [el({ obscured: true, coveredBy: 'div#veil' })] })] },
          script: [CS()],
          config: FORCED,
        });
        return h.call({
          goal: 'chain-t7 covered goal',
          steps: ['c1'],
          pick: { role: 'button', name: 'Details', action: 'click' },
        });
      },
      forced: FORCED_BOUNCE_LINE,
    });
    cases.push({
      name: 'takeover-offered',
      run: async () => {
        const h = harness({ observations: { p1: [observation()] }, script: [CS()], config: FORCED });
        return h.call({ goal: 'chain-t7 offer goal', steps: ['o1'], takeover: false });
      },
      forced: FORCED_OFFER_LINE,
    });
    cases.push({
      name: 'login',
      run: async () => {
        const h = harness({ observations: { p1: [observation()] }, script: [CS({ login: 0.9 })], config: { ...FORCED, policy: { mode: 'enforce' } } });
        return h.call({ goal: 'chain-t7 login goal', steps: ['l1'] });
      },
      forced: FORCED_LOGIN_LINE,
    });
    cases.push({
      name: 'dialog-open',
      run: async () => {
        const h = harness({ observations: { p1: [observation()] }, script: [CS()], config: FORCED });
        // r17: an alert at round top is answered unconditionally (D5), so the
        // dialog-open row pins the unanswerable kind (prompt) instead.
        h.driver.dialogOnNextObserve = { pageId: 'p1', type: 'prompt', message: 'Hello' };
        return h.call({ goal: 'chain-t7 dialog goal', steps: ['dg1'] });
      },
      forced: FORCED_DIALOG_LINE,
    });
    cases.push({
      name: 'no-key',
      run: async () => {
        const h = harness({ observations: { p1: [observation()] }, script: [CS()], ask: null, config: FORCED });
        return h.call({ goal: 'chain-t7 nokey goal', steps: ['nk1'] });
      },
      forced: FORCED_UNAVAILABLE_LINE,
    });
    cases.push({
      name: 'tab-ambiguous',
      run: async () => {
        const h = harness({
          pages: [page(), page({ id: 'p2', url: 'https://example.com/b', title: 'Beta' })],
          observations: { p1: [observation()], p2: [observation({ url: 'https://example.com/b' })] },
          script: [CS()],
          config: FORCED,
        });
        return h.call({ goal: 'chain-t7 tabs goal', steps: ['t1'] });
      },
      forced: FORCED_TAB_LINE,
    });
    cases.push({
      name: 'no-value (ambiguous, legacy continuation)',
      run: async () => {
        const h = harness({
          observations: {
            p1: [
              observation(),
              observation({
                elements: [
                  el({
                    tag: 'input',
                    role: 'textbox',
                    name: 'Email',
                    type: 'email',
                    editable: true,
                    path: '#email',
                    fingerprint: { tag: 'input', role: 'textbox', name: 'Email', x: 0, y: 0 },
                  }),
                ],
              }),
            ],
          },
          script: [CS(), CS({ action: ['fill', { fill: 0.9, click: 0.05 }], target: ['e1', { e1: 0.9 }] })],
          config: FORCED,
        });
        return h.call({ goal: 'chain-t7 value goal', step: 'fill the email field' });
      },
      forced: FORCED_VALUE_LINE,
    });
    cases.push({
      name: 'blocked (captcha)',
      run: async () => {
        const h = harness({
          observations: { p1: [observation({ signals: { ...cleanSignals, captcha: true } })] },
          script: [CS()],
          config: FORCED,
        });
        return h.call({ goal: 'chain-t7 captcha goal', steps: ['cap1'] });
      },
      forced: FORCED_BLOCKED_LINE,
    });
    cases.push({
      name: 'resume (budget-steps)',
      run: async () => {
        const h = harness({ observations: { p1: [observation()] }, script: [CS()], config: FORCED });
        return h.call({ goal: 'chain-t7 resume goal', steps: ['r1'], max_steps: 1 });
      },
      forced: FORCED_RESUME_LINE,
    });

    for (const c of cases) {
      const r = await c.run();
      assert.equal(r.note, c.forced, `forced row ${c.name}: note drift`);
    }

    // Optional keeps today's strings.
    const optBounce = harness({
      observations: { p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', name: 'Other' })] })] },
      script: [CS({ target: ['e1', { e1: 0.6, e2: 0.55, none: 0.05, ambiguous: 0.05 }] })],
      config: { takeover: { retry: false } },
    });
    const ob = await optBounce.call({ goal: 'chain-t7 optional bounce goal', steps: ['ob1'] });
    assert.equal(ob.note, `${CALLER_LINE} ${TIER1}`);

    const optWrongPage = harness({
      observations: { p1: [observation()] },
      script: [CS({ right_page: 0.2 }), CS({ right_page: 0.2 })],
    });
    const ow = await optWrongPage.call({ goal: 'chain-t7 optional wrong page goal', steps: ['ow1'] });
    assert.equal(ow.step_review?.why, 'wrong-page');
    assert.ok(ow.note?.startsWith(CALLER_LINE), 'optional wrong-page bounce keeps the caller line');

    const optPageError = harness({
      observations: { p1: [observation()] },
      script: [CS(), CS({ error: 0.9, recover: ['give-up', { 'give-up': 0.8, back: 0.05 }] })],
    });
    const oe = await optPageError.call({ goal: 'chain-t7 optional page error goal', steps: ['oe1'] });
    assert.equal(oe.reason, 'page-error');
    assert.equal(oe.note, RESUME_LINE, 'page-error keeps the resume line, as today');

    // Forced bounces never move the escalation counter: two forced bounces on
    // one goal both carry the flat forced line.
    const f1 = harness({
      observations: { p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', name: 'Other' })] })] },
      script: [CS({ target: ['e1', { e1: 0.6, e2: 0.55, none: 0.05, ambiguous: 0.05 }] })],
      config: { ...FORCED, takeover: { retry: false } },
    });
    const r1 = await f1.call({ goal: 'chain-t7 escalate goal', steps: ['f1'] });
    const f2 = harness({
      observations: { p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', name: 'Other' })] })] },
      script: [CS({ target: ['e1', { e1: 0.6, e2: 0.55, none: 0.05, ambiguous: 0.05 }] })],
      config: { ...FORCED, takeover: { retry: false } },
    });
    const r2 = await f2.call({ goal: 'chain-t7 escalate goal', steps: ['f1'] });
    assert.equal(r1.note, FORCED_BOUNCE_LINE);
    assert.equal(r2.note, FORCED_BOUNCE_LINE, 'the second forced bounce did not escalate');
});

// ---- T8: pick integration ----

test('T8: a pick acts with zero asks, and the chain continues after it', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [ADV()] });
  const r = await h.call({
    goal: 'chain-t8 pick continue goal',
    steps: ['click the Details button'],
    pick: { role: 'button', name: 'Details', action: 'click' },
  });
  assert.equal(r.status, 'done');
  assert.equal(r.steps, 1);
  assert.equal(h.driver.actCalls().length, 1);
  // Zero asks before the act: when the first ask fired, the pick act had run.
  assert.equal(h.askActs.length, 1);
  assert.equal(h.askActs[0], 1, 'the pick act preceded every ask');
});

test('T8: a multi-match pick returns the unmatched line with both candidates and zero acts', async () => {
  const h = harness({
    observations: {
      p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', name: 'Details' })] })],
    },
    script: [CS()],
  });
  const r = await h.call({
    goal: 'chain-t8 multi goal',
    steps: ['c1'],
    pick: { role: 'button', name: 'Details', action: 'click' },
  });
  assert.equal(r.status, 'ambiguous');
  assert.equal(r.reason, 'target-uncertain');
  assert.equal(r.note, PICK_UNMATCHED_LINE);
  assert.ok((r.candidates ?? []).length === 2, 'both matches carried as candidates');
  for (const c of r.candidates ?? []) {
    assert.equal(c.role, 'button');
    assert.equal(c.name, 'Details');
  }
  assert.equal(h.driver.actCalls().length, 0);
});

test('T8: a pick onto an obscured element returns target-covered', async () => {
  const h = harness({
    observations: { p1: [observation({ elements: [el({ obscured: true, coveredBy: 'div#veil' })] })] },
    script: [CS()],
  });
  const r = await h.call({
    goal: 'chain-t8 obscured goal',
    steps: ['c1'],
    pick: { role: 'button', name: 'Details', action: 'click' },
  });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'target-covered');
  assert.equal(r.step_review?.why, 'target-covered');
  const labels = (r.step_review?.candidates ?? []).map((c) => c.label);
  assert.ok(labels.length >= 1);
  assert.ok(labels.some((l) => l.includes('div#veil')), 'the cover named in evidence');
  assert.equal(h.driver.actCalls().length, 0);
});

test('T8: a pick onto a submit button under gate confirm returns needs_confirmation', async () => {
  const h = harness({
    observations: { p1: [observation({ elements: [el({ type: 'submit', name: 'Place order' })] })] },
    script: [ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  const r = await h.call({
    goal: 'chain-t8 gate goal',
    steps: ['place the order'],
    pick: { role: 'button', name: 'Place order', action: 'click' },
  });
  assert.equal(r.status, 'needs_confirmation');
  assert.equal(r.reason, 'irreversible-heuristic');
  assert.match(r.confirm_token ?? '', /^wct_/);
  assert.equal(h.driver.actCalls().length, 0);
});

// ---- T9: navigate ----

test('T9: navigate acts only from a url-typed binding; other answers bounce no-value with zero navigate acts', async () => {
  const good = harness({
    observations: { p1: [observation()] },
    script: [
      CS({
        action: ['navigate', { navigate: 0.9, click: 0.05 }],
        url: ['dest', { dest: 0.9, none: 0.05 }],
      }),
      ADV(),
    ],
  });
  const rg = await good.call({
    goal: 'chain-t9 good nav goal',
    steps: ['open the page'],
    values: { dest: 'https://example.com/next' },
  });
  assert.equal(rg.status, 'done');
  const navActs = good.driver.actCalls().filter((a) => a.op === 'navigate');
  assert.equal(navActs.length, 1);
  assert.equal(navActs[0].elementId, null);
  assert.equal(navActs[0].value, 'https://example.com/next');

  // Three distinct failure modes, each actually answered (not merely absent):
  // 'none' (Jev names no binding), 'note' (a real binding that is not
  // url-typed), and a raw string that names no binding at all.
  for (const urlAnswer of ['none', 'note', 'https://evil.example/']) {
    const h = harness({
      observations: { p1: [observation()] },
      script: [
        CS({
          action: ['navigate', { navigate: 0.9, click: 0.05 }],
          url: [urlAnswer, { [urlAnswer]: 0.9, dest: 0.05 }],
        }),
      ],
    });
    const r = await h.call({
      goal: `chain-t9 nav bad ${urlAnswer} goal`,
      steps: ['open the page'],
      values: { dest: 'https://example.com/next', note: 'plain text' },
    });
    assert.equal(r.status, 'fallback', `url answer ${urlAnswer}`);
    assert.equal(r.reason, 'step-uncertain', `url answer ${urlAnswer}`);
    assert.equal(r.step_review?.why, 'no-value', `url answer ${urlAnswer}`);
    assert.equal(
      h.driver.actCalls().filter((a) => a.op === 'navigate').length,
      0,
      `url answer ${urlAnswer}`,
    );
  }
});

test('T9: wingman_do action criteria never contain navigate or back', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), { done: 0.9 }],
    config: { handoff: { mode: 'optional', tools: 'all' } },
  });
  const r = await h.callDo({ goal: 'chain-t9 do criteria goal', values: { dest: 'https://example.com/x' } });
  assert.equal(r.status, 'done');
  const criteria = h.requests[0].questions.action.criteria as Record<string, unknown>;
  assert.ok(!('navigate' in criteria));
  assert.ok(!('back' in criteria));
});

// ---- T10: upload ----

test('T10: a click on a file input with a path binding converts to upload and acts with the path', async () => {
  const h = harness({
    observations: { p1: [observation({ elements: [fileInput()] })] },
    script: [CS({ file: ['doc', { doc: 0.9, none: 0.05 }] }), ADV()],
  });
  const r = await h.call({
    goal: 'chain-t10 upload good goal',
    steps: ['attach the document'],
    values: { doc: 'C:/tmp/report.pdf' },
  });
  assert.equal(r.status, 'done');
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].op, 'upload');
  assert.equal(acts[0].value, 'C:/tmp/report.pdf');
  assert.equal(acts[0].elementId, 'e1');
});

test('T10: a click on a file input with no path binding is no-value with zero acts', async () => {
  const h = harness({
    observations: { p1: [observation({ elements: [fileInput()] })] },
    script: [CS()],
  });
  const r = await h.call({ goal: 'chain-t10 upload bad goal', steps: ['attach the document'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'no-value');
  assert.equal(h.driver.actCalls().length, 0);
});

// ---- T11: press keys ----

test('T11: chain press acts with the key answer; none or low key bounces low-confidence', async () => {
  for (const key of ['ShiftTab', 'SelectAll']) {
    const h = harness({
      observations: { p1: [observation()] },
      script: [CS({ action: ['press', { press: 0.9, click: 0.05 }], key: [key, { [key]: 0.9, none: 0.05 }] }), ADV()],
    });
    const r = await h.call({ goal: `chain-t11 press ${key} goal`, steps: ['press the key'] });
    assert.equal(r.status, 'done', `key ${key}`);
    const acts = h.driver.actCalls();
    assert.equal(acts.length, 1, `key ${key}`);
    assert.equal(acts[0].op, 'press', `key ${key}`);
    assert.equal(acts[0].value, key, `key ${key}`);
  }

  for (const keySpec of [['none', { none: 0.9 }], ['Tab', { Tab: 0.3, none: 0.05 }]] as const) {
    const h = harness({
      observations: { p1: [observation()] },
      script: [CS({ action: ['press', { press: 0.9, click: 0.05 }], key: [...keySpec] as [string, Record<string, number>] })],
    });
    const r = await h.call({ goal: `chain-t11 press bad ${keySpec[0]} goal`, steps: ['press the key'] });
    assert.equal(r.status, 'fallback', `key ${keySpec[0]}`);
    assert.equal(r.step_review?.why, 'low-confidence', `key ${keySpec[0]}`);
    assert.equal(h.driver.actCalls().length, 0, `key ${keySpec[0]}`);
  }
});

test('T11: wingman_do press falls back to Enter on a low key answer', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ action: ['press', { press: 0.9, click: 0.05 }], key: ['Tab', { Tab: 0.3, none: 0.05 }] }), { done: 0.9 }],
    config: { handoff: { mode: 'optional', tools: 'all' } },
  });
  const r = await h.callDo({ goal: 'chain-t11 do press goal' });
  assert.equal(r.status, 'done');
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].op, 'press');
  assert.equal(acts[0].value, 'Enter');
});

// ---- T12: scroll with target none ----

test('T12: a chain scroll round with target none acts (null, scroll)', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ action: ['scroll', { scroll: 0.9, click: 0.05 }], target: ['none', { none: 0.9, e1: 0.05 }] }), ADV()],
  });
  const r = await h.call({ goal: 'chain-t12 scroll goal', steps: ['scroll down'] });
  assert.equal(r.status, 'done');
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].elementId, null);
  assert.equal(acts[0].op, 'scroll');
});

// ---- T13: wait ----

test('T13: wait acts leave steps unchanged; the wait after the cap bounces no-match', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ action: ['wait', { wait: 0.9, click: 0.05 }], target: ['none', { none: 0.9, e1: 0.05 }] })],
  });
  const r = await h.call({ goal: 'chain-t13 wait goal', steps: ['wait for it'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(r.steps, 0, 'wait acts never count as steps');
  assert.equal(h.driver.actCalls().length, WAIT_MAX_PER_CALL, 'exactly the capped number of waits ran');
  for (const a of h.driver.actCalls()) {
    assert.equal(a.op, 'wait');
    assert.equal(a.elementId, null);
  }
});

// ---- T14: budget-time mid-chain ----

test('T14: a mid-chain time budget ends budget-time with the correct progress', async () => {
  let t = 0;
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV()],
    now: () => t,
  });
  h.driver.onObserve = () => {
    t += 2000;
  };
  const r = await h.call({ goal: 'chain-t14 budget goal', steps: ['b1', 'b2', 'b3'], max_ms: 6000 });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'budget-time');
  assert.deepEqual(r.progress, { step_index: 2, steps_done: 1, steps_total: 3 });
  assert.equal(h.driver.actCalls().length, 1, 'one act landed before the budget end');
});

// ---- T15: dense page + targetless action → request 1 only ----

test('T15: a two-stage round with a targetless action choice skips request 2', async () => {
  const many = Array.from({ length: 6 }, (_, i) => el({ id: `e${i + 1}`, name: `Row ${i + 1}`, path: `#r${i + 1}` }));
  const h = harness({
    observations: { p1: [observation({ elements: many })] },
    script: [
      CS({
        action: ['scroll', { scroll: 0.9, click: 0.05 }],
        target: ['none', { none: 0.9 }],
        group: ['g1', { g1: 0.9, g2: 0.05 }],
      }),
      ADV({ group: ['g1', { g1: 0.9, g2: 0.05 }] }),
    ],
    config: { budgets: { ...DEFAULT_BUDGETS, max_elements: 4 } },
  });
  const r = await h.call({ goal: 'chain-t15 dense goal', steps: ['scroll the page'] });
  assert.equal(r.status, 'done');
  assert.equal(h.driver.actCalls().length, 1);
  for (const q of h.requests) {
    assert.ok('group' in q.questions, 'two-stage requests are group requests');
    assert.ok(!('target' in q.questions), 'request 2 was never needed: no target question anywhere');
  }
});

// ---- T16: assertNoValues over T1/T6/T9-shaped traffic ----

test('T16: no binding value appears in the requests or results of chain traffic', async () => {
  const values = { secret: 'SUPERSECRETVALUE', dest: 'https://example.com/token?SECRETVALUE' };
  const h = harness({
    observations: {
      p1: [observation({ elements: [el({ name: 'SUPERSECRETVALUE field' })] })],
    },
    script: [
      CS({ target: ['e1', { e1: 0.6, e2: 0.05, none: 0.3, ambiguous: 0.05 }] }),
      CS(),
      ADV(),
    ],
  });
  const r = await h.call({
    goal: 'chain-t16 leak goal about SUPERSECRETVALUE',
    steps: ['type the value named secret into the field', 'open dest'],
    values,
  });
  assertNoValues(JSON.stringify(r), values);
  for (const q of h.requests) assertNoValues(JSON.stringify(q), values);
  const rec = JSON.stringify(h.records[0] ?? {});
  assertNoValues(rec, values);
});

// ---- T17: log record key set ----

test('T17: the chain log record carries only § 5.1 fields plus progress and acts_by_op', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  const r = await h.call({ goal: 'chain-t17 log goal', steps: ['l1'] });
  assert.equal(r.status, 'done');
  assert.equal(h.records.length, 1);
  const allowed = new Set([
    'ts', 'tool', 'mode', 'adapter', 'status', 'reason', 'steps', 'host', 'gate_hits',
    'jev_calls', 'input_tokens', 'output_tokens', 'ms', 'would', 'phases',
    'progress', 'pick', 'acts_by_op', 'step_texts_start', 'stance', 'step_texts', 'step_parents',
  ]);
  for (const key of Object.keys(h.records[0])) {
    assert.ok(allowed.has(key), `unexpected log key ${key}`);
  }
  assert.deepEqual(h.records[0].progress, { step_index: 1, steps_done: 1, steps_total: 1 });
  assert.deepEqual(h.records[0].acts_by_op, { click: 1 });
});

// ---- T18: capability negotiation ----

test('T18: a legacy driver never sees a new verb offered; a pick hover is unsupported-op', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  h.driver.ops = LEGACY_OPS;
  const r = await h.call({ goal: 'chain-t18 legacy ops goal', steps: ['l1'] });
  assert.equal(r.status, 'done');
  const criteria = h.requests[0].questions.action.criteria as Record<string, unknown>;
  for (const key of Object.keys(criteria)) {
    if (key === 'none') continue;
    assert.ok(
      (LEGACY_OPS as readonly string[]).includes(key),
      `op ${key} offered to a LEGACY_OPS driver`,
    );
  }

  const h2 = harness({ observations: { p1: [observation()] }, script: [CS()] });
  h2.driver.ops = LEGACY_OPS;
  const r2 = await h2.call({
    goal: 'chain-t18 pick hover goal',
    steps: ['h1'],
    pick: { role: 'button', name: 'Details', action: 'hover' },
  });
  assert.equal(r2.status, 'fallback');
  assert.equal(r2.reason, 'unsupported-op');
  assert.equal(r2.note, UNSUPPORTED_OP_LINE);
  assert.equal(r2.steps, 0);
  assert.equal(h2.driver.actCalls().length, 0);
  assert.equal(h2.requests.length, 0, 'the unsupported pick never asked');
});

// ---- T19: the verbatim t9 first call passes validation (C1) ----

test('T19: the verbatim 549-char t9 goal with seven steps and numeric values validates', async () => {
  const t9Goal =
    'Multi-page chain, in order: open Checkboxes and tick the first checkbox; open Dropdown and choose Option 1; open Add/Remove Elements and click the Add Element button twice; open Inputs and type the value named amount into the unlabeled number input, the only input field on the page; open Forgot Password, enter the value named email into the E-mail field and click the Retrieve password button; open Dynamic Loading, open the link named Example 2: Element rendered after the fact and click the Start button; open Status Codes and open the 404 link.';
  assert.equal(t9Goal.length, 549);
  const h = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  const r = await h.call({
    goal: t9Goal,
    steps: [
      'open Checkboxes and tick the first checkbox',
      'open Dropdown and choose Option 1',
      'open Add/Remove Elements and click the Add Element button twice',
      'open Inputs and type the value named amount into the unlabeled number input, the only input field on the page',
      'open Forgot Password, enter the value named email into the E-mail field and click the Retrieve password button',
      'open Dynamic Loading, open the link named Example 2: Element rendered after the fact and click the Start button',
      'open Status Codes and open the 404 link.',
    ],
    values: { amount: 77, email: 'wingman@example.com' },
    max_steps: 1,
  });
  assert.notEqual(r.reason, 'invalid-input');
  assert.notEqual(r.status, 'error');
});

// ---- T20: validation messages, exact ----

const INVALID = 'Invalid input: ';

test('T20: every § 5.5.1 validation row reports its exact message', async () => {
  const cases: Array<{ input: unknown; message: string }> = [
    { input: 'nope', message: 'arguments must be an object with at least a goal.' },
    { input: { goal: 'g', bogus: 1 }, message: 'unknown argument bogus; allowed: goal, steps, step, values, pick, url_match, confirm_token, takeover, read, max_steps, max_ms.' },
    { input: { goal: '' }, message: 'goal must be a non-empty string of at most 2000 characters; move detail into steps.' },
    { input: { goal: 'x'.repeat(2001) }, message: 'goal must be a non-empty string of at most 2000 characters; move detail into steps.' },
    { input: { goal: 'g', steps: [] }, message: 'steps must be an array of 1 to 12 non-empty strings of at most 300 characters; merge or shorten steps, or send the rest on the next call.' },
    { input: { goal: 'g', steps: 'nope' }, message: 'steps must be an array of 1 to 12 non-empty strings of at most 300 characters; merge or shorten steps, or send the rest on the next call.' },
    { input: { goal: 'g', steps: Array.from({ length: 13 }, (_, i) => `s${i}`) }, message: 'steps must be an array of 1 to 12 non-empty strings of at most 300 characters; merge or shorten steps, or send the rest on the next call.' },
    { input: { goal: 'g', step: '' }, message: 'step must be a non-empty string of at most 300 characters.' },
    { input: { goal: 'g', step: 'x'.repeat(301) }, message: 'step must be a non-empty string of at most 300 characters.' },
    { input: { goal: 'g', values: { 'Bad Name': 'x' } }, message: 'value name Bad Name is invalid; use lowercase letters, digits and underscores, starting with a letter.' },
    { input: { goal: 'g', values: { ok: null } }, message: 'value ok must be text of at most 2000 characters.' },
    { input: { goal: 'g', values: { ok: 'x'.repeat(2001) } }, message: 'value ok must be text of at most 2000 characters.' },
    { input: { goal: 'g', steps: ['type the value named zip into ZIP'] }, message: 'the steps name the value zip, which is missing from values; add values.zip.' },
    { input: { goal: 'g', steps: ['s1'], pick: {} }, message: 'pick needs action, plus role and name for element actions, and value (the name of a binding in values) for fill, select, navigate and upload.' },
    { input: { goal: 'g', steps: ['s1'], pick: { action: 'click' }, confirm_token: 'wct_x' }, message: 'pick and confirm_token cannot be combined; send confirm_token alone to confirm, or pick alone.' },
    { input: { goal: 'g', steps: ['s1'], takeover: 'yes' }, message: 'takeover must be true or false.' },
    { input: { goal: 'g', steps: ['s1'], max_steps: 25 }, message: 'max_steps must be an integer from 1 to 24.' },
    { input: { goal: 'g', steps: ['s1'], max_ms: 121 }, message: 'max_ms must be an integer from 1000 to 120000.' },
    { input: { goal: 'g', steps: ['s1'], max_ms: 999 }, message: 'max_ms must be an integer from 1000 to 120000.' },
    { input: { goal: 'g', steps: ['s1'], url_match: 'x'.repeat(201) }, message: 'url_match must be a string of at most 200 characters.' },
    { input: { goal: 'g', steps: ['s1'], confirm_token: 42 }, message: 'confirm_token must be the string returned by needs_confirmation.' },
  ];
  for (const c of cases) {
    const h = harness({ observations: { p1: [observation()] }, script: [] });
    const r = await h.call(c.input);
    assert.equal(r.status, 'error', JSON.stringify(c.input));
    assert.equal(r.reason, 'invalid-input', JSON.stringify(c.input));
    assert.equal(r.note, INVALID + c.message, JSON.stringify(c.input));
  }

  // The 21-entry values case needs a real object; built here for clarity.
  const many: Record<string, string> = {};
  for (let i = 0; i < 21; i++) many[`v${i}`] = 'x';
  const h = harness({ observations: { p1: [observation()] }, script: [] });
  const r = await h.call({ goal: 'g', values: many });
  assert.equal(r.reason, 'invalid-input');
  assert.equal(r.note, INVALID + 'values must be an object of at most 20 entries.');
});

// ---- T21: done-before-error (C2) ----

test('T21: a reached target page ends done, not page-error (legacy and chain)', async () => {
  const legacy = harness({
    observations: { p1: [observation()] },
    script: [CS(), { done: 0.9, error: 0.9 }],
  });
  const rl = await legacy.call({ goal: 'chain-t21 legacy 404 goal', step: 'open the page' });
  assert.equal(rl.status, 'done');
  assert.equal(rl.reason, 'goal-met');

  const chain = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV({ error: 0.9 })],
  });
  const rc = await chain.call({ goal: 'chain-t21 chain 404 goal', steps: ['open the page'] });
  assert.equal(rc.status, 'done');
  assert.notEqual(rc.reason, 'page-error');
});

// ---- T22: state size (C10) ----

test('T22: oversized text is cut; a payload that cannot fit ends state-too-large', async () => {
  // The § 5.5.7 sizing measured here is JSON.stringify(state).length PLUS the
  // serialized length of the single longest question (orchestrator decision,
  // 2026-09-27 — not the whole request, whose ~4900 chars of fixed per-round
  // question overhead would make the spec's 2000 floor dead for chain mode).
  // At the spec's 2000 floor: with text '' the non-text baseline here is
  // stateLen(162) + the longest question ('action', 1107) = 1269. With text
  // 'x'.repeat(5000) the metric is 1269 + 5000 = 6269, excess over 2000 is
  // 4269, so the cut leaves text.length = 5000 - 4269 = 731 and the metric
  // lands exactly at 1269 + 731 = 2000 (<= 2000, fits).
  const cut = harness({
    observations: { p1: [observation({ text: 'x'.repeat(5000) })] },
    script: [CS(), ADV()],
    config: { budgets: { ...DEFAULT_BUDGETS, max_state_chars: 2000 } },
  });
  const rc = await cut.call({ goal: 'chain-t22 cut goal', steps: ['c1'] });
  assert.equal(rc.status, 'done');
  const req0 = cut.requests[0];
  const state0 = req0.state as { text: string };
  assert.ok(state0.text.length < 5000, 'text was cut to fit');
  const stateLen = JSON.stringify(req0.state).length;
  const maxQuestionLen = Math.max(...Object.values(req0.questions).map((q) => JSON.stringify(q).length));
  assert.ok(stateLen + maxQuestionLen <= 2000, 'state + longest question fits after the cut');

  const many = Array.from({ length: 60 }, (_, i) =>
    el({ id: `e${i + 1}`, path: `#e${i + 1}`, name: `Element number ${i + 1} with a long descriptive name` }),
  );
  const over = harness({
    observations: { p1: [observation({ elements: many, text: 'y'.repeat(3000) })] },
    script: [CS()],
    config: { budgets: { ...DEFAULT_BUDGETS, max_state_chars: 2000 } },
  });
  const ro = await over.call({ goal: 'chain-t22 over goal', steps: ['c1'] });
  assert.equal(ro.status, 'fallback');
  assert.equal(ro.reason, 'state-too-large');
  assert.equal(ro.note, STATE_TOO_LARGE_LINE);
  assert.equal(ro.steps, 0);
  assert.equal(over.driver.actCalls().length, 0);
});

test('T22b: the fixed per-round question overhead alone never triggers state-too-large; state + longest question over the limit still does', async () => {
  // Regression pin for the § 5.5.7 measure (2026-09-27): a round's full
  // question set (done/blocked/login/irreversible/action/target/step_done/
  // right_page/ready, ~3900+ chars serialized together, per the T22 comment
  // above) is already bigger than max_state_chars: 2000 on its own. Sizing
  // against the whole request would flag every chain round as
  // state-too-large regardless of how small the page actually is. Sizing
  // against state + the single longest question must NOT flag this: the
  // default fixture's state and elements are tiny, so state + longest
  // question stays well under 2000.
  const small = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV()],
    config: { budgets: { ...DEFAULT_BUDGETS, max_state_chars: 2000 } },
  });
  const rs = await small.call({ goal: 'chain-t22b small goal', steps: ['b1'] });
  assert.equal(rs.status, 'done');
  assert.notEqual(rs.reason, 'state-too-large');

  // The other side of the same rule: when state + the longest question DOES
  // exceed the limit (a big element list swells the target criteria, per the
  // T22 over-leg above), it must still end state-too-large.
  const many = Array.from({ length: 60 }, (_, i) =>
    el({ id: `e${i + 1}`, path: `#e${i + 1}`, name: `Element number ${i + 1} with a long descriptive name` }),
  );
  const large = harness({
    observations: { p1: [observation({ elements: many, text: 'y'.repeat(3000) })] },
    script: [CS()],
    config: { budgets: { ...DEFAULT_BUDGETS, max_state_chars: 2000 } },
  });
  const rl = await large.call({ goal: 'chain-t22b large goal', steps: ['b1'] });
  assert.equal(rl.status, 'fallback');
  assert.equal(rl.reason, 'state-too-large');
});

// ---- T23: right_page (Q5) ----

test('T23: two consecutive low right_page rounds on one clause bounce wrong-page', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ right_page: 0.2 }), CS({ right_page: 0.2 })],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-t23 wrong page goal', steps: ['w1'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'wrong-page');
  assert.deepEqual(r.step_review?.candidates, []);
  assert.equal(r.note, FORCED_WRONG_PAGE_LINE);
  assert.equal(h.driver.actCalls().length, 1, 'the first low round still acted');
});

test('T23: right_page low then high does not bounce, and an advance resets the counter', async () => {
  // Round 2's obs carries different text (as if the page finished settling
  // after round 1's click) so the repeated click on e1 is not a literal
  // zero-change repeat — this is a right_page-counter test, not a no-progress
  // one (§ outcome evidence WP-B); a truly static fixture would make round
  // 2's identical click a correct no-progress match instead of exercising
  // the counter.
  // Round 2 clicks a DIFFERENT element (e2): a same-target re-click after a
  // page-changing click on a count-less step is a WP-click repeat handback,
  // which is not what this test exercises.
  const two = [el(), el({ id: 'e2', path: '#e2', name: 'Other', fingerprint: { tag: 'button', role: 'button', name: 'Other', x: 0, y: 0 } })];
  const h = harness({
    observations: { p1: [observation({ elements: two }), observation({ elements: two, text: 'plain page text, now settled' })] },
    script: [
      CS({ right_page: 0.2 }),
      CS({ right_page: 0.9, target: ['e2', { e2: 0.9, e1: 0.05, none: 0.02, ambiguous: 0.02 }] }),
      ADV(),
    ],
  });
  const r = await h.call({ goal: 'chain-t23 recover goal', steps: ['r1', 'r2'] });
  assert.equal(r.status, 'done');

  const h2 = harness({
    observations: { p1: [observation()] },
    script: [CS({ right_page: 0.2 }), ADV(), CS({ right_page: 0.2 }), ADV()],
  });
  const r2 = await h2.call({ goal: 'chain-t23 reset goal', steps: ['p1', 'p2'] });
  assert.equal(r2.status, 'done', 'the advance reset the wrong-page counter');
});

// ---- T24: ready (Q5) ----

test('T24: a not-ready round waits without counting a step; three low rounds bounce not-ready', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] })],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-t24 not ready goal', steps: ['n1'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'not-ready');
  assert.deepEqual(r.step_review?.candidates, []);
  assert.equal(r.note, FORCED_NOT_READY_LINE);
  const waits = h.driver.actCalls();
  assert.equal(waits.length, 2, 'two mechanical waits, then the bounce');
  for (const w of waits) {
    assert.equal(w.op, 'wait');
    assert.equal(w.elementId, null);
  }
  assert.equal(r.steps, 0, 'wait acts never count as steps');
});

test('T24: ready low then high decides normally', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), CS(), ADV()],
  });
  const r = await h.call({ goal: 'chain-t24 ready later goal', steps: ['r1', 'r2'] });
  assert.equal(r.status, 'done');
  assert.equal(h.driver.actCalls()[0].op, 'wait');
  assert.equal(h.driver.actCalls()[1].op, 'click');
});

test('T24: a driver without wait settles instead of acting on a not-ready round', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] })],
  });
  h.driver.ops = LEGACY_OPS;
  const r = await h.call({ goal: 'chain-t24 no wait op goal', steps: ['n1'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'not-ready');
  assert.equal(h.driver.actCalls().length, 0, 'no wait act without the op');
  assert.ok(h.driver.events.some((e) => e.kind === 'settle'), 'settle ran instead');
});

// § outcome evidence fix (diagnosis 2026-09-28, r6 Part 3): "ready" asks
// whether the CURRENT page is ready for the step, but a navigate step is by
// definition the one that leaves the current page — gating it on the
// current page's readiness bounced not-ready on effectively every
// fresh-install first-navigate step (r6 telemetry: every not-ready round's
// decided action was navigate, actionP 0.94-0.98). A navigate/back/reload
// decision now skips the ready/right_page gate outright and commits on the
// SAME round instead of burning a wait first.
test('T24: navigate is exempt from the ready gate — a low-ready round still commits the navigate, not a wait', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [
      CS({
        ready: 0.2,
        right_page: 0.2,
        action: ['navigate', { navigate: 0.9, click: 0.05 }],
        url: ['dest', { dest: 0.9, none: 0.05 }],
      }),
      ADV(),
    ],
    config: FORCED,
  });
  const r = await h.call({
    goal: 'chain-t24 navigate not-ready goal',
    steps: ['open the destination page'],
    values: { dest: 'https://example.com/next' },
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1, 'no mechanical wait — the navigate commits on the first round despite low ready');
  assert.equal(acts[0].op, 'navigate');
  assert.equal(acts[0].value, 'https://example.com/next');
});

// ---- T25: recover (Q5) ----

type ActEvent = ReturnType<FakeDriver['actCalls']>[number];

async function recoverCase(
  recoverAnswer: [string, Record<string, number>],
  goal: string,
): Promise<{ r: WingmanResult; acts: ActEvent[] }> {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), CS({ error: 0.9, recover: recoverAnswer })],
  });
  const r = await h.call({ goal, steps: ['c1'] });
  return { r, acts: h.driver.actCalls() };
}

test('T25: recover back, reload, wait and continue act; give-up and a low answer end page-error', async () => {
  const back = await recoverCase(['back', { back: 0.8, reload: 0.05 }], 'chain-t25 back goal');
  const backAct = back.acts.find((a) => a.op === 'back');
  assert.ok(backAct, 'the recover back act ran');
  assert.equal(backAct.elementId, null);

  const reload = await recoverCase(['reload', { reload: 0.8, back: 0.05 }], 'chain-t25 reload goal');
  const reloadAct = reload.acts.find((a) => a.op === 'reload');
  assert.ok(reloadAct);
  assert.equal(reloadAct.elementId, null);

  const wait = await recoverCase(['wait', { wait: 0.8, back: 0.05 }], 'chain-t25 wait goal');
  const waitAct = wait.acts.find((a) => a.op === 'wait');
  assert.ok(waitAct);
  assert.equal(waitAct.elementId, null);

  const giveUp = await recoverCase(['give-up', { 'give-up': 0.8, back: 0.05 }], 'chain-t25 give-up goal');
  assert.equal(giveUp.r.status, 'error');
  assert.equal(giveUp.r.reason, 'page-error');
  assert.equal(giveUp.r.note, RESUME_LINE, 'optional page-error keeps the resume line');
  assert.equal(giveUp.acts.length, 1, 'no recover act fired on give-up');

  const low = await recoverCase(['back', { back: 0.5, reload: 0.05 }], 'chain-t25 low recover goal');
  assert.equal(low.r.status, 'error');
  assert.equal(low.r.reason, 'page-error');
});

test('T25: continue falls through to the normal decision; the cap ends page-error', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), CS({ error: 0.9, recover: ['continue', { continue: 0.8, back: 0.05 }] }), ADV()],
  });
  const r = await h.call({ goal: 'chain-t25 continue goal', steps: ['c1'] });
  assert.equal(r.status, 'done');
  const clickAct = h.driver.actCalls().find((a) => a.op === 'click');
  assert.ok(clickAct, 'the normal decision acted after continue');

  // Two recover acts on one clause, then a third error → page-error.
  const h2 = harness({
    observations: { p1: [observation()] },
    script: [
      CS(),
      CS({ error: 0.9, recover: ['wait', { wait: 0.9, back: 0.05 }] }),
      CS({ error: 0.9, recover: ['wait', { wait: 0.9, back: 0.05 }] }),
      CS({ error: 0.9, recover: ['wait', { wait: 0.9, back: 0.05 }] }),
    ],
    config: FORCED,
  });
  const r2 = await h2.call({ goal: 'chain-t25 cap goal', steps: ['c1'] });
  assert.equal(r2.status, 'error');
  assert.equal(r2.reason, 'page-error');
  assert.equal(r2.note, FORCED_PAGE_ERROR_LINE);
});

test('T25: legacy browse_step recovers the same way; wingman_do never asks recover', async () => {
  const legacy = harness({
    observations: { p1: [observation()] },
    script: [CS(), CS({ error: 0.9, recover: ['back', { back: 0.8 }] }), ADV()],
  });
  const rl = await legacy.call({ goal: 'chain-t25 legacy recover goal', step: 's' });
  assert.notEqual(rl.reason, 'page-error');
  assert.ok(legacy.driver.actCalls().some((a) => a.op === 'back'));

  const doHarness = harness({
    observations: { p1: [observation()] },
    script: [CS(), { error: 0.9 }, { done: 0.9 }],
    config: { handoff: { mode: 'optional', tools: 'all' } },
  });
  const rd = await doHarness.callDo({ goal: 'chain-t25 do error goal' });
  assert.equal(rd.status, 'error');
  assert.equal(rd.reason, 'page-error');
  for (const q of doHarness.requests) {
    assert.ok(!('recover' in q.questions), 'wingman_do is never asked recover');
  }
});

// ---- T26: scroll_to (Q5) ----

test('T26: scroll_to acts on its committed target; a non-committing target scrolls down instead', async () => {
  const five = [
    el(),
    el({ id: 'e2', path: '#e2', name: 'Second' }),
    el({ id: 'e3', path: '#e3', name: 'Third' }),
    el({ id: 'e4', path: '#e4', name: 'Fourth' }),
    el({ id: 'e5', path: '#e5', name: 'Fifth' }),
  ];
  const h = harness({
    observations: { p1: [observation({ elements: five })] },
    script: [CS({ action: ['scroll_to', { scroll_to: 0.9, click: 0.05 }], target: ['e5', { e5: 0.9, e1: 0.05 }] }), ADV()],
  });
  const r = await h.call({ goal: 'chain-t26 scroll to goal', steps: ['scroll to Fifth'] });
  assert.equal(r.status, 'done');
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].op, 'scroll_to');
  assert.equal(acts[0].elementId, 'e5');

  const h2 = harness({
    observations: { p1: [observation({ elements: five })] },
    script: [CS({ action: ['scroll_to', { scroll_to: 0.9, click: 0.05 }], target: ['e5', { e5: 0.3, e1: 0.3, none: 0.3 }] }), ADV()],
  });
  const r2 = await h2.call({ goal: 'chain-t26 scroll fallback goal', steps: ['scroll to Fifth'] });
  assert.equal(r2.status, 'done', 'the fallback scroll is not a non-commit');
  const acts2 = h2.driver.actCalls();
  assert.equal(acts2.length, 1);
  assert.equal(acts2[0].op, 'scroll');
  assert.equal(acts2[0].elementId, null);
});

// ---- T27: offered set (Q5) ----

test('T27: a chain request offers scroll_to, never reload; the offered set intersects driver ops', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  const r = await h.call({ goal: 'chain-t27 offered goal', steps: ['o1'] });
  assert.equal(r.status, 'done');
  const criteria = h.requests[0].questions.action.criteria as Record<string, unknown>;
  assert.ok('scroll_to' in criteria);
  assert.ok(!('reload' in criteria));

  const h2 = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  h2.driver.ops = OPS_WITHOUT_SCROLL_TO as never;
  const r2 = await h2.call({ goal: 'chain-t27 no scroll to goal', steps: ['o1'] });
  assert.equal(r2.status, 'done');
  const criteria2 = h2.requests[0].questions.action.criteria as Record<string, unknown>;
  assert.ok(!('scroll_to' in criteria2), 'scroll_to not offered without the driver op');
});

// ---- T28: forced + enforce (Q4) ----

const SENSITIVE_URL = `https://${POLICY_SELF_TEST_HOST}/o/oauth2/auth`;

test('T28: a browse_step ask on a sensitive page under forced+enforce returns the forced sensitive line with zero asks', async () => {
  const h = harness({
    pages: [page({ url: SENSITIVE_URL })],
    observations: { p1: [observation({ url: SENSITIVE_URL })] },
    script: [CS()],
    config: { ...FORCED, policy: { mode: 'enforce' } },
  });
  const r = await h.call({ goal: 'chain-t28 sensitive goal', steps: ['s1'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'sensitive-identity');
  assert.equal(r.note, FORCED_SENSITIVE_LINE);
  assert.equal(h.requests.length, 0);
});

test('T28: a pick acts on the sensitive page with zero asks; the next ask round is sensitive again', async () => {
  const h = harness({
    pages: [page({ url: SENSITIVE_URL })],
    observations: { p1: [observation({ url: SENSITIVE_URL })] },
    script: [CS()],
    config: { ...FORCED, policy: { mode: 'enforce' } },
  });
  const r = await h.call({
    goal: 'chain-t28 pick sensitive goal',
    steps: ['s1'],
    pick: { role: 'button', name: 'Details', action: 'click' },
  });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'sensitive-identity');
  assert.equal(r.note, FORCED_SENSITIVE_LINE);
  assert.equal(h.driver.actCalls().length, 1, 'the pick acted');
  assert.equal(h.requests.length, 0, 'the pick round and the following policy hit never asked');
});

test('T28: optional mode keeps SENSITIVE_LINE; forced wingman_do gets the forced line, optional the old one', async () => {
  const optStep = harness({
    pages: [page({ url: SENSITIVE_URL })],
    observations: { p1: [observation({ url: SENSITIVE_URL })] },
    script: [CS()],
    config: { handoff: { mode: 'optional' }, policy: { mode: 'enforce' } },
  });
  const r1 = await optStep.call({ goal: 'chain-t28 optional step goal', steps: ['s1'] });
  assert.equal(r1.note, SENSITIVE_LINE);

  const forcedDo = harness({
    pages: [page({ url: SENSITIVE_URL })],
    observations: { p1: [observation({ url: SENSITIVE_URL })] },
    script: [CS()],
    config: { handoff: { mode: 'forced', tools: 'all' }, policy: { mode: 'enforce' } },
  });
  const r2 = await forcedDo.callDo({ goal: 'chain-t28 forced do goal' });
  assert.equal(r2.note, FORCED_SENSITIVE_LINE);

  const optDo = harness({
    pages: [page({ url: SENSITIVE_URL })],
    observations: { p1: [observation({ url: SENSITIVE_URL })] },
    script: [CS()],
    config: { handoff: { mode: 'optional', tools: 'all' }, policy: { mode: 'enforce' } },
  });
  const r3 = await optDo.callDo({ goal: 'chain-t28 optional do goal' });
  assert.equal(r3.note, SENSITIVE_LINE);
});

// ---- r11 WP-B: compound-clause decomposition (§ r11 Q1) ----

/** The text between two returned sub-clauses of the same original clause may
 * only ever be boundary separators: whitespace/commas/semicolons plus up to
 * two boundary words (`and`/`then` — "A and then B" drops two). Asserts
 * checklist item 8 — the split never invents, reorders, or drops
 * non-separator text. */
function assertVerbatimSplit(original: string, subs: string[]): void {
  let pos = 0;
  for (const sub of subs) {
    const at = original.indexOf(sub, pos);
    assert.ok(at >= pos, `sub-clause ${JSON.stringify(sub)} does not appear verbatim and in order in ${JSON.stringify(original)}`);
    const gap = original.slice(pos, at);
    assert.match(
      gap,
      /^[\s,;]*(?:\b(?:and|then)\b[\s,;]*){0,2}$/i,
      `gap ${JSON.stringify(gap)} between sub-clauses of ${JSON.stringify(original)} is more than a separator`,
    );
    pos = at + sub.length;
  }
  const tail = original.slice(pos);
  assert.match(tail, /^[\s,;.!?]*$/, `tail ${JSON.stringify(tail)} after the last sub-clause is more than punctuation`);
}

test('splitCompoundClause: the r11 boundary table, verbatim', () => {
  const cases: Array<{ clause: string; subs: string[] }> = [
    { clause: 'open Checkboxes and tick the first checkbox', subs: ['open Checkboxes', 'tick the first checkbox'] },
    {
      clause: 'navigate back to the site home page and open Dropdown, then choose Option 1 in the dropdown',
      subs: ['navigate back to the site home page', 'open Dropdown', 'choose Option 1 in the dropdown'],
    },
    {
      clause: 'Return to the home page, open Add/Remove Elements, and click the Add Element button twice',
      subs: ['Return to the home page', 'open Add/Remove Elements', 'click the Add Element button twice'],
    },
    { clause: 'fill name and email', subs: ['fill name and email'] }, // 'email' is not a verb word
    { clause: 'click the box and then it', subs: ['click the box and then it'] }, // no verb in the tail — never a boundary
    // 'check' IS a verb: only the anaphora gate keeps this whole (kills M5).
    { clause: 'click the box and check it again', subs: ['click the box and check it again'] },
    // 'And'/'AND' are conditional too (the separator match is case-insensitive):
    // followed by a non-verb they are never a boundary even when a verb shows
    // up later in the same tail — a case-sensitive conditional check would
    // treat this 'And' as unconditional and split here.
    { clause: 'open A And B click twice', subs: ['open A And B click twice'] },
    { clause: 'click the Add Element button twice', subs: ['click the Add Element button twice'] }, // no boundary inside a count phrase
    { clause: 'open Checkboxes; tick the first checkbox', subs: ['open Checkboxes', 'tick the first checkbox'] }, // ';' unconditional
    { clause: 'go to the next page', subs: ['go to the next page'] }, // 'then' inside 'next' never matches: word-bounded
    // ---- r11b F1/F2/F3 rows ----
    // F1 name-tail guard: a conditional separator followed by a lone verb
    // word closes a compound name, it does not open a sub-goal.
    { clause: 'click Save and Close', subs: ['click Save and Close'] },
    { clause: 'click Add and Remove', subs: ['click Add and Remove'] },
    { clause: 'fill email and submit', subs: ['fill email and submit'] },
    // F1 quote guard: a boundary inside single quotes is part of the name.
    { clause: "click the 'Add and Close' button", subs: ["click the 'Add and Close' button"] },
    // No `and`/`then`/`;`/`,` at all — baseline unchanged.
    { clause: 'click the Save & Exit button', subs: ['click the Save & Exit button'] },
    // F1 positive: `then` still splits after a name-tail-rejected `and`.
    {
      clause: 'click Accept and Close then fill email',
      subs: ['click Accept and Close', 'fill email'],
    },
    // F1 positive: the bench Pattern-A shape still splits into 3.
    {
      clause: 'navigate back and open Dropdown, then choose Option 1',
      subs: ['navigate back', 'open Dropdown', 'choose Option 1'],
    },
    // F2: a skipped `and`/`;` before an accepted `then` leaves no dangling
    // separator word in the previous fragment.
    { clause: 'click A and then click B', subs: ['click A', 'click B'] },
    { clause: 'click Save; then click OK', subs: ['click Save', 'click OK'] },
    // F3: `check`/`verify` + that/if/whether is an assertion tail, not an
    // action — the conditional boundary is rejected.
    {
      clause: 'go to settings and check that the toggle is enabled',
      subs: ['go to settings and check that the toggle is enabled'],
    },
    {
      clause: 'open settings and check whether the toggle saved',
      subs: ['open settings and check whether the toggle saved'],
    },
    // F3 contrast: `check <control>` without that/if/whether stays a verb.
    { clause: 'open A and check the box', subs: ['open A', 'check the box'] },
  ];
  for (const c of cases) {
    const subs = splitCompoundClause(c.clause);
    assert.deepEqual(subs, c.subs, c.clause);
    assertVerbatimSplit(c.clause, subs);
  }

  // The count word stays with its verb inside the split fragment (r10).
  const addRow = splitCompoundClause('open Add/Remove Elements and click the Add Element button twice');
  assert.deepEqual(addRow, ['open Add/Remove Elements', 'click the Add Element button twice']);
  assertVerbatimSplit('open Add/Remove Elements and click the Add Element button twice', addRow);
  assert.equal(parseRepeatCount(addRow[1]), 2);

  // A formerly-ambiguous clause resolves both counts once split.
  const twiceRow = splitCompoundClause('click it twice, then submit 2 times');
  assert.deepEqual(twiceRow, ['click it twice', 'submit 2 times']);
  assertVerbatimSplit('click it twice, then submit 2 times', twiceRow);
  assert.equal(parseRepeatCount(twiceRow[0]), 2);
  assert.equal(parseRepeatCount(twiceRow[1]), 2);
});

test('expandClauses: parents map back to the caller clause; over the cap returns null', () => {
  const exp = expandClauses(['open A and click B', 'fill C']);
  assert.deepEqual(exp, { clauses: ['open A', 'click B', 'fill C'], parents: [0, 0, 1] });

  // r12: the cap is EXPANDED_CHAIN_MAX (36), not the caller-list 12: 7 clauses
  // that each expand to 2 (14) now expand fully.
  const ok = expandClauses(Array.from({ length: 7 }, (_, i) => `open x${i} and click y${i}`));
  assert.ok(ok !== null, '14 sub-clauses are within the expansion cap');
  assert.equal(ok!.clauses.length, 14);
  assert.deepEqual(ok!.parents, [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
  assert.equal(ok!.clauses[0], 'open x0');

  // All-or-nothing beyond 36: 19 clauses x 2 = 38 return null.
  const over = expandClauses(Array.from({ length: 19 }, (_, i) => `open x${i} and click y${i}`));
  assert.equal(over, null);

  // Exact boundary (verifier, r12): 36 sub-clauses expand, 37 return null —
  // pins the cap value itself, not just "somewhere between 14 and 38".
  const pairs = (n: number) => Array.from({ length: n }, (_, i) => `open x${i} and click y${i}`);
  const at36 = expandClauses([...pairs(17), 'fill a', 'fill b']);
  assert.ok(at36 !== null, '36 sub-clauses are within the cap');
  assert.equal(at36!.clauses.length, 36);
  assert.equal(expandClauses([...pairs(18), 'fill a']), null, '37 sub-clauses exceed the cap');
});

test('T-decompose-cap: 7 compound caller clauses (14 sub-clauses) decompose instead of running unsplit', async () => {
  const steps = Array.from({ length: 7 }, (_, i) => `open X${i + 1} and click Y${i + 1}`);
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV()],
  });
  const r = await h.call({ goal: 'chain-decompose cap goal', steps, max_steps: 1 });
  assert.equal(h.requests.length >= 1, true);
  const st = h.requests[0].state as { step?: string; steps_total?: number };
  assert.equal(st.step, 'open X1', 'request 0 carries the first SUB-clause, proving the 14-way expansion ran');
  assert.equal(st.steps_total, 7);
  assert.equal(r.progress?.steps_total, 7);
});

test('T-decompose-order: a compound clause executes sub-goals in order with parent-mapped progress', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV(), CS(), ADV()],
  });
  const r = await h.call({
    goal: 'chain-decompose order goal',
    steps: ['open the Dropdown link and choose Option 1 in the dropdown'],
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(r.reason, 'goal-met');
  // Exact-string assertions: round 1's step is byte-identical to the first
  // sub-clause, and the second sub-clause's text appears only after it
  // advanced. Read from state.step on the recorded requests.
  const stepOf = (i: number) => (h.requests[i].state as { step?: string }).step;
  assert.equal(stepOf(0), 'open the Dropdown link');
  assert.equal(stepOf(1), 'open the Dropdown link');
  assert.equal(stepOf(2), 'choose Option 1 in the dropdown');
  assert.equal(stepOf(3), 'choose Option 1 in the dropdown');
  assert.equal(h.requests.length, 4);
  // Parent-mapped: one caller clause, so Jev-visible and result progress stay
  // in the caller's numbering throughout.
  assert.deepEqual(r.progress, { step_index: 1, steps_done: 1, steps_total: 1 });
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 2);
  assert.equal(acts[0].elementId, 'e1');
  assert.equal(acts[1].elementId, 'e1');
});

test('T-decompose-progress: a mid-call result inside caller clause 2 carries parent-mapped progress', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    // Five rounds: alpha open (ask+advance), beta click (ask+advance), then an
    // ask on the SECOND sub-clause 'scroll gamma' — the budget-steps result
    // must then carry progress from expanded cursor 2, where the parent-mapped
    // formula (steps_done = parents[2] = 1) DIVERGES from the expanded-index
    // one (cursor = 2). A probe on 'beta click' alone cannot see the M4
    // mutant: parents[1] === 1 === cursor there.
    script: [CS(), ADV(), CS(), ADV(), CS()],
  });
  const r = await h.call({
    goal: 'chain-decompose progress goal',
    // Caller clause 2 must actually SPLIT ('and scroll' is a verb boundary)
    // or the expanded-vs-parent mapping can never differ here and the M4
    // mutant would be invisible to this test.
    steps: ['alpha open', 'beta click and scroll gamma'],
    max_steps: 2,
  });
  assert.equal(r.status, 'fallback', `expected fallback, got ${r.status}/${r.reason}`);
  assert.equal(r.reason, 'budget-steps');
  // The call ended on the act-check while the cursor sat on caller clause 2's
  // SECOND sub-clause (expanded cursor 2 of 3): parent-mapped step_index 2 /
  // steps_done 1 / steps_total 2, per the finish() formulas — NOT the
  // expanded-index 3 / 2.
  assert.deepEqual(r.progress, { step_index: 2, steps_done: 1, steps_total: 2 });
  const stepOf = (i: number) => (h.requests[i].state as { step?: string }).step;
  assert.equal(stepOf(0), 'alpha open');
  assert.equal(stepOf(2), 'beta click');
  assert.equal(stepOf(4), 'scroll gamma');
  // Jev-visible numbering is the caller's own (OPEN-1): clause 2 of 2 on both
  // sub-clauses of caller clause 2.
  assert.equal((h.requests[2].state as { step_number?: number }).step_number, 2);
  assert.equal((h.requests[2].state as { steps_total?: number }).steps_total, 2);
  assert.equal((h.requests[4].state as { step_number?: number }).step_number, 2);
  assert.equal((h.requests[4].state as { steps_total?: number }).steps_total, 2);
});

test('T-decompose-resume: chain memory resumes mid-clause on the exact sub-clause', async () => {
  const steps = ['open Checkboxes and tick the first checkbox', 'click e1'];
  const goal = 'chain-decompose resume goal';
  const h1 = harness({ observations: { p1: [observation()] }, script: [CS(), ADV(), CS()] });
  const r1 = await h1.call({ goal, steps, max_steps: 1 });
  assert.equal(r1.status, 'fallback', `expected fallback, got ${r1.status}/${r1.reason}`);
  assert.equal(r1.reason, 'budget-steps');
  assert.equal(r1.progress?.steps_done, 0, 'still inside caller clause 1: zero caller clauses fully done');
  assert.equal(r1.progress?.steps_total, 2);

  const h2 = harness({ observations: { p1: [observation()] }, script: [CS(), ADV(), CS(), ADV()] });
  const r2 = await h2.call({ goal, steps });
  assert.equal(r2.status, 'done', `expected done, got ${r2.status}/${r2.reason}`);
  const stepOf = (i: number) => (h2.requests[i].state as { step?: string }).step;
  assert.equal(stepOf(0), 'tick the first checkbox', 'the re-call resumes on the SECOND sub-clause, not the parent clause start');
  assert.equal(stepOf(1), 'tick the first checkbox');
  assert.equal(stepOf(2), 'click e1');
  assert.deepEqual(r2.progress, { step_index: 2, steps_done: 2, steps_total: 2 });
});

// Add/Remove-style fixtures for T-decompose-twice (mirrors
// outcome-evidence.test.ts's addElementsObs): an Add button plus N Delete
// buttons; text varies so every click observes a page change.
function addButton(): ElementRecord {
  return el({
    id: 'e1',
    path: '#add',
    tag: 'button',
    role: 'button',
    name: 'Add Element',
    type: 'button',
    editable: false,
    state: { disabled: false },
    fingerprint: { tag: 'button', role: 'button', name: 'Add Element', x: 0, y: 0 },
  });
}

function deleteButton(n: number): ElementRecord {
  return el({
    id: `d${n}`,
    path: `#del${n}`,
    tag: 'button',
    role: 'button',
    name: 'Delete',
    type: 'button',
    editable: false,
    state: { disabled: false },
    fingerprint: { tag: 'button', role: 'button', name: 'Delete', x: 0, y: 0 },
  });
}

function addElementsObs(n: number): Observation {
  const elements = [addButton()];
  for (let i = 0; i < n; i++) elements.push(deleteButton(i));
  return observation({ elements, text: `${n} delete button(s) present` });
}

test('T-decompose-twice: a "...twice" tail inside a compound clause lands exactly 2 clicks on its own sub-clause', async () => {
  const h = harness({
    observations: {
      p1: [addElementsObs(0), addElementsObs(0), addElementsObs(1), addElementsObs(2), addElementsObs(3)],
    },
    script: [CS(), ADV(), CS(), CS(), CS()],
  });
  const r = await h.call({
    goal: 'chain-decompose twice goal',
    steps: ['open Add/Remove Elements and click the Add Element button twice'],
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const acts = h.driver.actCalls();
  const clickActs = acts.filter((a) => a.op === 'click');
  assert.equal(clickActs.length, 3, '1 click on sub-clause 1 (open) + exactly 2 on sub-clause 2 (the count), never a third');
  assert.deepEqual(clickActs.map((a) => a.elementId), ['e1', 'e1', 'e1']);
  // The two count-clause clicks happened on the second sub-clause: the
  // requests between the first advance and the count advance all carried
  // 'click the Add Element button twice' as state.step.
  const stepOf = (i: number) => (h.requests[i].state as { step?: string }).step;
  assert.equal(stepOf(2), 'click the Add Element button twice');
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.ok(
    rounds.some((rd) => rd.countEvidence === 2),
    'countEvidence telemetry fired on the sub-clause advance',
  );
});

test('T-decompose-premature: a none answer on the operative sub-clause consumes the retry, then bounces no-match', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [
      CS(),
      ADV(),
      CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.9, e1: 0.05 }] }),
      CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.9, e1: 0.05 }] }),
    ],
  });
  const r = await h.call({
    goal: 'chain-decompose premature goal',
    steps: ['open Checkboxes and tick the first checkbox'],
  });
  assert.equal(r.status, 'fallback', `expected fallback, got ${r.status}/${r.reason}`);
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(r.step_review?.step, 'tick the first checkbox', 'the bounce reviews the operative SUB-clause, not the caller text');
  // The first none round consumed the one clause retry (§ 5.5.2 rule 9):
  // requests 3 and 4 are the two identical non-committing rounds on
  // 'tick the first checkbox', and the call only bounces after the second.
  assert.equal(h.requests.length, 4);
  const stepOf = (i: number) => (h.requests[i].state as { step?: string }).step;
  assert.equal(stepOf(2), 'tick the first checkbox');
  assert.equal(stepOf(3), 'tick the first checkbox');
  assert.equal(h.driver.actCalls().length, 1, 'only the sub-clause-1 click landed; the check never acted');
});

test('T-decompose-genuine-nomatch: a genuine none on an atomic clause still bounces step-uncertain/no-match', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [
      CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.9, e1: 0.05 }] }),
      CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.9, e1: 0.05 }] }),
    ],
  });
  const r = await h.call({
    goal: 'chain-decompose genuine nomatch goal',
    steps: ['tick the first checkbox'],
  });
  assert.equal(r.status, 'fallback', `expected fallback, got ${r.status}/${r.reason}`);
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(r.step_review?.step, 'tick the first checkbox');
  assert.equal(h.driver.actCalls().length, 0);
  assert.equal(h.requests.length, 2, 'retry consumed, then bounce — unchanged pre-r11 semantics for atomic clauses');
});

// ---- r13 (spec .build-r13-spec.md D1-D9): stuck-clause recovery + act-error logging ----

const NONE = (over: SeqEntry = {}): SeqEntry =>
  CS({
    action: ['click', { click: 0.9, none: 0.05 }],
    target: ['none', { none: 0.95, ambiguous: 0.03 }],
    ...over,
  });
const STUCK = (id: string, p = 0.9): SeqEntry => ({ recover: [id, { [id]: p }] });
const NAVLOW = (): SeqEntry =>
  CS({
    action: ['navigate', { navigate: 0.4, click: 0.3, none: 0.1 }],
    target: ['none', { none: 0.95 }],
  });

const spoke = observation({ url: 'https://example.com/check', title: 'Check' });
const hubEl = el({
  id: 'e1',
  path: '#form',
  tag: 'a',
  role: 'link',
  name: 'Form',
  fingerprint: { tag: 'a', role: 'link', name: 'Form', x: 0, y: 0 },
});
const hub = observation({ url: 'https://example.com/', title: 'Home', elements: [hubEl] });
const formPage = observation({ url: 'https://example.com/form', title: 'Form', text: 'form page' });
const HOME = { home: 'https://example.com/' };

const actsOf = (h: Harness): Array<[Op, string | null, string | undefined]> =>
  h.driver.actCalls().map((a) => [a.op as Op, a.elementId as string | null, a.value as string | undefined]);
const qKeys = (r: JevRequest): string[] => Object.keys(r.questions);
const stuckReqs = (h: Harness): JevRequest[] =>
  h.requests.filter((r) => {
    const k = qKeys(r);
    return k.length === 1 && k[0] === 'recover';
  });
const recoverCriteria = (r: JevRequest): Record<string, string> =>
  (r.questions.recover as unknown as { criteria: Record<string, string> }).criteria;

test('T-stuck-url: a confident none on a hub-miss clause asks the stuck recover and navigates to the url binding, then the clause lands', async () => {
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub, formPage] },
    script: [NONE(), NONE(), STUCK('open_home'), CS(), ADV()],
  });
  const r = await h.call({ goal: 'chain-stuck-url goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h), [['navigate', null, 'https://example.com/'], ['click', 'e1', undefined]]);
  assert.equal(h.requests.length, 5);
  assert.deepEqual(qKeys(h.requests[2]), ['recover']);
  assert.deepEqual(Object.keys(recoverCriteria(h.requests[2])), ['back', 'open_home', 'give-up']);
  assert.equal(
    recoverCriteria(h.requests[2]).open_home,
    'Open the supplied web address home, because the step can be done there or from a page it links to',
  );
  assertNoValues(JSON.stringify(h.requests[2]), HOME);
  assert.equal(h.records[0].phases?.rounds[2].stuck, 'open_home');
  assert.equal(r.steps, 2);
});

test('T-stuck-back: with no url binding the stuck recover goes back, then the clause lands', async () => {
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub, formPage] },
    script: [NONE(), NONE(), STUCK('back'), CS(), ADV()],
  });
  const r = await h.call({ goal: 'chain-stuck-back goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.deepEqual(Object.keys(recoverCriteria(h.requests[2])), ['back', 'give-up']);
  assert.deepEqual(actsOf(h), [['back', null, undefined], ['click', 'e1', undefined]]);
});

test('T-stuck-giveup: give-up and a sub-threshold answer both end in the deferred no-match bounce with zero acts', async () => {
  const h = harness({
    observations: { p1: [spoke] },
    script: [NONE(), NONE(), STUCK('give-up')],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-stuck-giveup goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.driver.actCalls().length, 0);
  assert.equal(h.requests.length, 3);
  assert.equal(r.note, FORCED_BOUNCE_LINE);

  const h2 = harness({
    observations: { p1: [spoke] },
    script: [NONE(), NONE(), STUCK('open_home', 0.5)],
    config: FORCED,
  });
  const r2 = await h2.call({ goal: 'chain-stuck-giveup low goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r2.status, 'fallback');
  assert.equal(r2.step_review?.why, 'no-match');
  assert.equal(h2.driver.actCalls().length, 0, 'a 0.5 answer is below THRESHOLDS.recover (0.6): no navigate');
  assert.equal(r2.note, FORCED_BOUNCE_LINE);
});

test('T-stuck-d7: only caller url bindings are offered; an unoffered id never acts', async () => {
  const values = { ...HOME, email: 'person@example.org' };
  const h = harness({
    observations: { p1: [spoke] },
    script: [NONE(), NONE(), STUCK('open_email', 0.95)],
  });
  const r = await h.call({ goal: 'chain-stuck-d7 email goal', steps: ['open the Form page'], values });
  assert.deepEqual(Object.keys(recoverCriteria(h.requests[2])), ['back', 'open_home', 'give-up']);
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.driver.actCalls().length, 0);

  const h2 = harness({
    observations: { p1: [spoke] },
    script: [NONE(), NONE(), STUCK('open_nowhere', 0.95)],
  });
  const r2 = await h2.call({ goal: 'chain-stuck-d7 nowhere goal', steps: ['open the Form page'], values });
  assert.equal(r2.status, 'fallback');
  assert.equal(r2.step_review?.why, 'no-match');
  assert.equal(h2.driver.actCalls().length, 0);
});

test('T-stuck-once: a second would-be bounce on the same clause bounces without another stuck ask', async () => {
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub] },
    script: [NONE(), NONE(), STUCK('open_home'), NONE()],
  });
  const r = await h.call({ goal: 'chain-stuck-once goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(actsOf(h).filter((a) => a[0] === 'navigate').length, 1);
  assert.equal(h.requests.length, 4);
  assert.equal(stuckReqs(h).length, 1);
});

test('T-stuck-verb: a none under a non-navigation verb (check) never triggers the stuck recover', async () => {
  const h = harness({
    observations: { p1: [spoke] },
    script: [
      CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.95 }] }),
      CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.95 }] }),
      STUCK('back'),
    ],
  });
  const r = await h.call({ goal: 'chain-stuck-verb goal', steps: ['tick the first checkbox'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.requests.length, 2);
  assert.equal(h.driver.actCalls().length, 0);
});

test('T-stuck-none-bar: none at 0.8 triggers the stuck ask, 0.79 does not', async () => {
  const at = (p: number): SeqEntry => NONE({ target: ['none', { none: p }] });
  const h = harness({
    observations: { p1: [spoke] },
    script: [at(0.8), at(0.8), STUCK('give-up')],
  });
  await h.call({ goal: 'chain-stuck-bar 080 goal', steps: ['open the Form page'] });
  assert.equal(h.requests.length, 3);
  assert.deepEqual(qKeys(h.requests[2]), ['recover']);

  const h2 = harness({
    observations: { p1: [spoke] },
    script: [at(0.79), at(0.79), STUCK('back')],
  });
  const r2 = await h2.call({ goal: 'chain-stuck-bar 079 goal', steps: ['open the Form page'] });
  assert.equal(r2.status, 'fallback');
  assert.equal(h2.requests.length, 2);
  assert.equal(h2.driver.actCalls().length, 0);
});

test('T-stuck-not-fresh: a clause that already acted never takes the stuck recover', async () => {
  const h = harness({
    observations: { p1: [spoke] },
    script: [CS(), NONE(), NONE(), STUCK('back')],
  });
  const r = await h.call({ goal: 'chain-stuck-notfresh goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.requests.length, 3);
  assert.equal(stuckReqs(h).length, 0);
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
});

test('T-stuck-not-fresh-resume: a resumed clause that already acted stays ineligible (cursorActed rides chain memory)', async () => {
  const goal = 'chain-stuck-resume goal';
  const steps = ['open the Form page'];
  const h1 = harness({ observations: { p1: [spoke] }, script: [CS(), CS()] });
  const r1 = await h1.call({ goal, steps, max_steps: 1 });
  assert.equal(r1.status, 'fallback');
  assert.equal(r1.reason, 'budget-steps');

  const h2 = harness({
    observations: { p1: [spoke] },
    script: [NONE(), NONE(), STUCK('back')],
  });
  const r2 = await h2.call({ goal, steps });
  assert.equal(r2.status, 'fallback');
  assert.equal(r2.step_review?.why, 'no-match');
  assert.equal(h2.requests.length, 2);
  assert.equal(h2.driver.actCalls().length, 0);
});

test('T-stuck-wrong-page: a wrong-page would-be bounce takes the stuck recover and the clause lands after it', async () => {
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub, formPage] },
    script: [
      NONE({ right_page: 0.2 }),
      NONE({ right_page: 0.2 }),
      STUCK('open_home'),
      CS({ right_page: 0.2 }),
      ADV(),
    ],
  });
  const r = await h.call({ goal: 'chain-stuck-wrongpage goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.equal(h.records[0].phases?.rounds[2].stuck, 'open_home');
});

test('T-stuck-wrong-page-giveup: give-up on a wrong-page trigger returns the wrong-page bounce with its own note', async () => {
  const h = harness({
    observations: { p1: [spoke] },
    script: [NONE({ right_page: 0.2 }), NONE({ right_page: 0.2 }), STUCK('give-up')],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-stuck-wrongpage giveup goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'fallback');
  assert.deepEqual(r.step_review, { step: 'open the Form page', why: 'wrong-page', candidates: [] });
  assert.equal(r.note, FORCED_WRONG_PAGE_LINE);
});

test('T-stuck-evidence: a stuck navigate that the clause did not name is not step evidence', async () => {
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub, formPage] },
    script: [NONE(), NONE(), STUCK('open_home'), CS({ step_done: 0.6 }), ADV()],
  });
  const r = await h.call({ goal: 'chain-stuck-evidence goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().length, 2, 'navigate then click: the stuck navigate did not advance the clause');
});

test('T-stuck-named-evidence: a stuck navigate to the binding the clause names IS its own act and counts as evidence', async () => {
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub] },
    script: [NAVLOW(), NAVLOW(), STUCK('open_home'), NONE({ step_done: 0.6 })],
  });
  const r = await h.call({
    goal: 'chain-stuck-named goal',
    // Extra words on purpose: a bare "open the web address named home" runs without an ask.
    steps: ['open the start page at the web address named home'],
    values: HOME,
  });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h), [['navigate', null, 'https://example.com/']]);
  assert.equal(h.requests.length, 4);
});

test('T-stuck-same-url: the page we are already on is never offered as a destination', async () => {
  const onHome = observation({ url: 'https://example.com/', title: 'Home' });
  const h = harness({
    observations: { p1: [onHome] },
    script: [NONE(), NONE(), STUCK('give-up')],
  });
  await h.call({ goal: 'chain-stuck-sameurl goal', steps: ['open the Form page'], values: HOME });
  assert.deepEqual(Object.keys(recoverCriteria(h.requests[2])), ['back', 'give-up']);
});

test('T-stuck-budget: the recover budget shared with error recovery is spent first, so no stuck ask follows', async () => {
  const ERR = (): SeqEntry => CS({ error: 0.9, recover: ['wait', { wait: 0.9 }] });
  const h = harness({
    observations: { p1: [spoke] },
    script: [NONE(), ERR(), ERR(), NONE(), STUCK('back')],
  });
  const r = await h.call({ goal: 'chain-stuck-budget goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'no-match');
  assert.deepEqual(actsOf(h), [['wait', null, undefined], ['wait', null, undefined]]);
  assert.equal(h.requests.length, 4);
  assert.equal(stuckReqs(h).length, 0);
});

test('T-stuck-offer: an offer-mode call (takeover:false) never takes the stuck recover', async () => {
  const h = harness({
    observations: { p1: [spoke] },
    script: [NONE(), NONE(), STUCK('back')],
  });
  const r = await h.call({ goal: 'chain-stuck-offer goal', steps: ['open the Form page'], takeover: false });
  assert.equal(r.status, 'fallback');
  assert.equal(h.requests.length, 2);
  assert.equal(h.driver.actCalls().length, 0);
});

test('T-stuck-no-history: a stuck back with no history is the deferred no-match bounce, not error/act-failed', async () => {
  const h = harness({
    observations: { p1: [spoke] },
    script: [NONE(), NONE(), STUCK('back')],
  });
  h.driver.failNextAct = new NoHistoryError('no previous page');
  const r = await h.call({ goal: 'chain-stuck-nohistory goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.deepEqual(actsOf(h), [['back', null, undefined]]);
  assert.equal(h.records[0].act_error, undefined);
});

test('T-stuck-steps-budget: a stuck recovery needs a step left; at max_steps the clause bounces no-match, not budget-steps', async () => {
  const h = harness({
    observations: { p1: [spoke] },
    script: [CS(), ADV(), NONE(), NONE(), STUCK('back')],
  });
  const r = await h.call({
    goal: 'chain-stuck-stepsbudget goal',
    steps: ['tick the box', 'open the Form page'],
    max_steps: 1,
  });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.requests.length, 4);
});

test('T-stuck-two-stage: eligibility reads the merged two-stage answer map (action from request 1, none target from request 2)', async () => {
  const two = observation({
    url: 'https://example.com/check',
    title: 'Check',
    elements: [el(), el({ id: 'e2', path: '#e2', name: 'Other' })],
  });
  const ASK1 = (): SeqEntry => CS({ group: ['g1', { g1: 0.9 }], target: undefined });
  const ASK2: SeqEntry = { target: ['none', { none: 0.95, ambiguous: 0.03 }] };
  const h = harness({
    observations: { p1: [two, two, two, hub, formPage] },
    script: [ASK1(), ASK2, ASK1(), ASK2, STUCK('open_home'), CS(), ADV()],
    config: { budgets: { ...DEFAULT_BUDGETS, max_elements: 1 } },
  });
  const r = await h.call({ goal: 'chain-stuck-twostage goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.equal(stuckReqs(h).length, 1);
});

test('T-stuck-lowconf-bounce: a declined stuck recovery after a low-confidence trigger bounces low-confidence WITH the trigger-time candidates', async () => {
  const LOWC = (): SeqEntry =>
    CS({
      action: ['navigate', { navigate: 0.4, click: 0.3, none: 0.1 }],
      target: ['none', { none: 0.95, e1: 0.03 }],
    });
  const h = harness({
    observations: { p1: [spoke] },
    script: [LOWC(), LOWC(), STUCK('give-up')],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-stuck-lowconf goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'low-confidence', 'the deferred bounce keeps the trigger why, never a hardcoded no-match');
  assert.equal(r.step_review?.candidates.length, 1, 'the trigger-time candidates ride the deferred bounce');
  assert.equal(r.step_review?.candidates[0].name, 'Details');
  assert.equal(r.note, FORCED_BOUNCE_LINE);
  assert.equal(h.driver.actCalls().length, 0);
  assert.equal(stuckReqs(h).length, 1);
});

test('T-stuck-two-nones: a multi-match first look followed by a none is NOT two consecutive none looks, so it bounces without the stuck ask', async () => {
  const AMBIG = (): SeqEntry => CS({ target: ['ambiguous', { ambiguous: 0.9, e1: 0.05, none: 0.05 }] });
  const h = harness({
    observations: { p1: [spoke] },
    script: [AMBIG(), NONE(), STUCK('back')],
  });
  const r = await h.call({ goal: 'chain-stuck-twonones goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.requests.length, 2);
  assert.equal(stuckReqs(h).length, 0);
  assert.equal(h.driver.actCalls().length, 0);
});

test('T-stuck-two-bindings: with two url bindings the navigate goes to the one Jev chose, not the first offered', async () => {
  const values = { home: 'https://example.com/', docs: 'https://docs.example.com/start' };
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub, formPage] },
    script: [NONE(), NONE(), STUCK('open_docs'), CS(), ADV()],
  });
  const r = await h.call({ goal: 'chain-stuck-twobind goal', steps: ['open the Form page'], values });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.deepEqual(Object.keys(recoverCriteria(h.requests[2])), ['back', 'open_home', 'open_docs', 'give-up']);
  assert.deepEqual(actsOf(h)[0], ['navigate', null, 'https://docs.example.com/start']);
  assert.equal(h.records[0].phases?.rounds[2].stuck, 'open_docs');
});

test('T-stuck-token-act: a confirmed token act is an element act on the clause, so the clause is no longer fresh', async () => {
  const placePage = observation({ elements: [el({ type: 'submit', name: 'Place order' })] });
  const h = harness({
    observations: { p1: [placePage] },
    script: [NONE(), NONE(), STUCK('back')],
    config: { policy: { mode: 'enforce' } },
  });
  const goal = 'chain-stuck-token goal';
  const steps = ['place the order'];
  const r1 = await h.call({ goal, steps, pick: { role: 'button', name: 'Place order', action: 'click' } });
  assert.equal(r1.status, 'needs_confirmation');
  const r2 = await h.call({ goal, steps, confirm_token: r1.confirm_token });
  assert.equal(r2.status, 'fallback');
  assert.equal(r2.step_review?.why, 'no-match');
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]], 'the token click only: no stuck back');
  assert.equal(stuckReqs(h).length, 0);
  assert.equal(h.requests.length, 2);
});

test('T-stuck-noprogress-exempt: a stuck back right after an error-recover back that changed nothing is exempt from the no-progress guard', async () => {
  const ERRB = (): SeqEntry => CS({ error: 0.9, recover: ['back', { back: 0.9 }] });
  const h = harness({
    observations: { p1: [spoke] },
    script: [NONE(), ERRB(), NONE(), STUCK('back'), ADV()],
  });
  const r = await h.call({ goal: 'chain-stuck-noprogress goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h).map((a) => a[0]), ['back', 'back'], 'error back, then the stuck back (not a no-progress bounce)');
  assert.equal(stuckReqs(h).length, 1);
});

test('T-stuck-no-back-op: a driver without back still offers the url binding, and with neither there is no stuck ask', async () => {
  const NO_BACK = (OPS as readonly Op[]).filter((o) => o !== 'back');
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub, formPage] },
    script: [NONE(), NONE(), STUCK('open_home'), CS(), ADV()],
  });
  h.driver.ops = NO_BACK;
  const r = await h.call({ goal: 'chain-stuck-noback goal', steps: ['open the Form page'], values: HOME });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.deepEqual(Object.keys(recoverCriteria(h.requests[2])), ['open_home', 'give-up']);

  const h2 = harness({ observations: { p1: [spoke] }, script: [NONE(), NONE(), STUCK('back')] });
  h2.driver.ops = NO_BACK;
  const r2 = await h2.call({ goal: 'chain-stuck-noback none goal', steps: ['open the Form page'] });
  assert.equal(r2.status, 'fallback');
  assert.equal(stuckReqs(h2).length, 0);
  assert.equal(h2.driver.actCalls().length, 0);
});

test('T-stuck-telemetry-giveup: a declined stuck round records stuck give-up, an unanswered one records nothing', async () => {
  const h = harness({ observations: { p1: [spoke] }, script: [NONE(), NONE(), STUCK('give-up')] });
  await h.call({ goal: 'chain-stuck-telgiveup goal', steps: ['open the Form page'] });
  assert.deepEqual(
    h.records[0].phases?.rounds.map((r) => r.stuck),
    [undefined, undefined, 'give-up'],
  );
});

test('T-stuck-memory-used: an identical re-call after a declined stuck recovery does not recover again (stuckTried rides chain memory)', async () => {
  const goal = 'chain-stuck-memused goal';
  const steps = ['open the Form page'];
  const h1 = harness({ observations: { p1: [spoke] }, script: [NONE(), NONE(), STUCK('give-up')] });
  const r1 = await h1.call({ goal, steps });
  assert.equal(r1.status, 'fallback');
  assert.equal(stuckReqs(h1).length, 1);

  const h2 = harness({ observations: { p1: [spoke] }, script: [NONE(), NONE(), STUCK('back')] });
  const r2 = await h2.call({ goal, steps });
  assert.equal(r2.status, 'fallback');
  assert.equal(r2.step_review?.why, 'no-match');
  assert.equal(h2.requests.length, 2, 'retry then bounce: no second stuck ask for the same stored clause');
  assert.equal(stuckReqs(h2).length, 0);
  assert.equal(h2.driver.actCalls().length, 0);
});

test('T-stuck-reset-on-advance: the once-per-clause budget resets when the clause advances, so the next hub-miss clause recovers too', async () => {
  const docsPage = observation({ url: 'https://example.com/docs', title: 'Docs', text: 'docs page' });
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub, formPage, formPage, formPage, formPage, hub, docsPage] },
    script: [NONE(), NONE(), STUCK('back'), CS(), ADV(), NONE(), NONE(), STUCK('back'), CS(), ADV()],
  });
  const r = await h.call({ goal: 'chain-stuck-reset goal', steps: ['open the Form page', 'open the Docs page'] });
  assert.equal(r.status, 'done', `${r.status}/${r.reason}`);
  assert.equal(stuckReqs(h).length, 2, 'one stuck ask per clause');
  assert.deepEqual(actsOf(h).map((a) => a[0]), ['back', 'click', 'back', 'click']);
});

test('T-stuck-shares-recover-budget: a stuck act spends one of the clause recover acts, so error recovery gets only the other', async () => {
  const ERR = (): SeqEntry => CS({ error: 0.9, recover: ['wait', { wait: 0.9 }] });
  const h = harness({
    observations: { p1: [spoke, spoke, spoke, hub] },
    script: [NONE(), NONE(), STUCK('back'), ERR(), ERR(), ERR()],
  });
  const r = await h.call({ goal: 'chain-stuck-sharedbudget goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'error');
  assert.equal(r.reason, 'page-error');
  assert.deepEqual(actsOf(h).map((a) => a[0]), ['back', 'wait'], 'stuck back + one error wait = RECOVER_MAX_PER_CLAUSE');
});

test('T-stuck-query-hub: a url binding differing from the page by query is offered; a hash-only difference (href="#") is still the same page', async () => {
  const cases: Array<[string, string[]]> = [
    ['https://example.com/?view=item', ['back', 'open_home', 'give-up']],
    ['https://example.com/#', ['back', 'give-up']],
  ];
  for (const [i, [pageUrl, keys]] of cases.entries()) {
    const onSpoke = observation({ url: pageUrl, title: 'Item' });
    const h = harness({
      observations: { p1: [onSpoke] },
      script: [NONE(), NONE(), STUCK('give-up')],
    });
    await h.call({ goal: `chain-stuck-queryhub goal ${i}`, steps: ['open the Form page'], values: HOME });
    assert.deepEqual(Object.keys(recoverCriteria(h.requests[2])), keys, pageUrl);
  }
});

// ---- r13 D8: act-error logging ----

const V1_MESSAGE =
  "locator.click: Timeout 3000ms exceeded.\nCall log:\n  - waiting for locator('html > body > ul > li:nth-of-type(2) > a')\n    - locator resolved to <a href=\"chain-form.html\">Form</a>\n  - attempting click action\n    - waiting for element to be visible, enabled and stable";
const V2_MESSAGE =
  'locator.click: Timeout 3000ms exceeded.\nCall log:\n  - locator resolved to <a href="chain-form.html">Form</a>';

test('T-act-error-sanitize: describeActError cuts HTML, redacts values, and never leaks a non-Wingman message', () => {
  assert.deepEqual(describeActError(new ActFailedError(V1_MESSAGE), 'click', compileRedaction({})), {
    op: 'click',
    head: 'locator.click: Timeout 3000ms exceeded.',
    tail: 'waiting for element to be visible, enabled and stable',
  });
  const v2 = describeActError(new ActFailedError(V2_MESSAGE), 'click', compileRedaction({}));
  assert.equal(v2.tail, 'locator resolved to …');
  const j2 = JSON.stringify(v2);
  for (const bad of ['href', 'chain-form', 'Form<']) assert.ok(!j2.includes(bad), `leaked ${bad}`);
  assert.deepEqual(
    describeActError(
      new ActFailedError('net::ERR_NAME_NOT_RESOLVED at https://secret.example.org/path'),
      null,
      compileRedaction({ target: 'https://secret.example.org/path' }),
    ),
    { head: 'net::ERR_NAME_NOT_RESOLVED at <value:target>' },
  );
  assert.deepEqual(describeActError(new TypeError('boom secret'), null, compileRedaction({})), { head: 'fault: TypeError' });
  assert.deepEqual(describeActError(new NoHistoryError('no previous page'), 'back', compileRedaction({})), {
    op: 'back',
    head: 'no previous page',
  });
});

test('T-act-error-log: a thrown act error lands sanitized in the log record as act_error', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [CS()] });
  // r23: V2_MESSAGE is the LOCATOR-WAIT nav-shaped family, so the F-1 retry
  // covers it — the failure must be PERSISTENT (both sends) for the call to
  // still end error/act-failed and reach the log-record assertion.
  let failsLeft = 2;
  const realAct = h.driver.act.bind(h.driver);
  h.driver.act = async (pageId, elementId, op, value) => {
    if (failsLeft > 0) {
      failsLeft -= 1;
      throw new ActFailedError(V2_MESSAGE);
    }
    return realAct(pageId, elementId, op, value);
  };
  const r = await h.call({ goal: 'chain-acterror-log goal', steps: ['click Details'] });
  assert.equal(r.status, 'error');
  assert.equal(r.reason, 'act-failed');
  assert.equal(failsLeft, 0, 'both sends failed: the nav-shaped retry ran once');
  assert.deepEqual(h.records[0].act_error, {
    op: 'click',
    head: 'locator.click: Timeout 3000ms exceeded.',
    tail: 'locator resolved to …',
  });
  const j = JSON.stringify(h.records[0]);
  assert.ok(!j.includes('href'));
  assert.ok(!j.includes('chain-form'));
});

// ---- r14 (spec .build-r14-spec.md WP-B): landed-navigation evidence ----

const navValues = { email: 'person@example.org' };
const emailEl = el({
  id: 'e2',
  path: '#email',
  tag: 'input',
  role: 'textbox',
  name: 'Email',
  type: 'email',
  editable: true,
  state: { disabled: false, filled: false },
  fingerprint: { tag: 'input', role: 'textbox', name: 'Email', x: 0, y: 0 },
});
const emailFilledEl = el({
  id: 'e2',
  path: '#email',
  tag: 'input',
  role: 'textbox',
  name: 'Email',
  type: 'email',
  editable: true,
  state: { disabled: false, filled: true },
  fingerprint: { tag: 'input', role: 'textbox', name: 'Email', x: 0, y: 0 },
});
const formEmpty = observation({ url: 'https://example.com/form', title: 'Form', elements: [emailEl], text: 'form page' });
const formFilled = observation({ url: 'https://example.com/form', title: 'Form', elements: [emailFilledEl], text: 'form page' });
/** Jev acting ahead on the landed page: fill the next sub-goal's field. */
const AHEAD = (sd: number, over: SeqEntry = {}): SeqEntry =>
  CS({
    step_done: sd,
    action: ['fill', { fill: 0.9, none: 0.05 }],
    target: ['e2', { e2: 0.9, none: 0.05, ambiguous: 0.05 }],
    value: ['email', { email: 0.9, none: 0.05 }],
    ...over,
  });
const NAV_STEPS = ['open the Form link', 'type the value named email into Email'];
const navRounds = (h: Harness) => h.records[h.records.length - 1].phases!.rounds;
const navEvidenceRounds = (h: Harness) => navRounds(h).filter((r) => r.navEvidence !== undefined);
const FILL_AFTER_CLICK: Array<[Op, string | null, string | undefined]> = [
  ['click', 'e1', undefined],
  ['fill', 'e2', 'person@example.org'],
];

test('T-nav-advance: an open clause whose own click landed on another document advances at stepDone 0.35, so the next sub-goal is not acted under it', async () => {
  const h = harness({
    observations: { p1: [hub, formEmpty, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.35), AHEAD(0.05), ADV()],
  });
  const r = await h.call({ goal: 'chain-nav-advance goal', steps: NAV_STEPS, values: navValues });
  assert.equal(r.status, 'done');
  assert.deepEqual(actsOf(h), FILL_AFTER_CLICK);
  assert.equal(h.askActs[2], 1, 'the advance round acted on nothing');
  assert.equal(h.requests.length, 4);
  assert.equal((h.requests[2].state as { step?: string }).step, 'type the value named email into Email');
  const rs = navRounds(h);
  assert.equal(rs[1].navEvidence, true);
  assert.equal(rs[1].clickEvidence, true);
  assert.equal(rs[1].leftPage, true);
  assert.equal(navEvidenceRounds(h).length, 1);

  // Leg B: the link persists on the landed page (result 'page changed', not
  // 'element gone') — a landed click with a left document still advances.
  const landed = observation({ url: 'https://example.com/form', title: 'Form', elements: [hubEl, emailEl], text: 'form page' });
  const landedFilled = observation({ url: 'https://example.com/form', title: 'Form', elements: [hubEl, emailFilledEl], text: 'form page' });
  const h2 = harness({
    observations: { p1: [hub, landed, landed, landedFilled] },
    script: [CS(), AHEAD(0.35), AHEAD(0.05), ADV()],
  });
  const r2 = await h2.call({ goal: 'chain-nav-advance goal persistent link', steps: NAV_STEPS, values: navValues });
  assert.equal(r2.status, 'done');
  assert.deepEqual(actsOf(h2), FILL_AFTER_CLICK);
  assert.equal(h2.askActs[2], 1);
  assert.equal(navRounds(h2)[1].navEvidence, true);
  assert.equal(navRounds(h2)[1].leftPage, true);
});

test('T-nav-floor: the 0.25 floor is inclusive, below it the clause acts ahead as before, and at 0.6 the old evidence bar owns the advance', async () => {
  // Leg A: 0.24 is below the floor.
  const a = harness({
    observations: { p1: [hub, formEmpty, formFilled, formFilled] },
    script: [CS(), AHEAD(0.24), ADV(), ADV()],
  });
  const ra = await a.call({ goal: 'chain-nav-floor goal A', steps: NAV_STEPS, values: navValues });
  assert.equal(ra.status, 'done');
  assert.equal(a.askActs[2], 2, 'acted ahead under the open clause');
  assert.equal(navEvidenceRounds(a).length, 0);
  // Leg B: 0.25 advances on navigation evidence.
  const b = harness({
    observations: { p1: [hub, formEmpty, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.25), AHEAD(0.05), ADV()],
  });
  const rb = await b.call({ goal: 'chain-nav-floor goal B', steps: NAV_STEPS, values: navValues });
  assert.equal(rb.status, 'done');
  assert.equal(b.askActs[2], 1);
  assert.equal(navRounds(b)[1].navEvidence, true);
  // Leg C: 0.6 is the existing click-evidence bar, not navigation evidence.
  const c = harness({
    observations: { p1: [hub, formEmpty, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.6), AHEAD(0.05), ADV()],
  });
  const rc = await c.call({ goal: 'chain-nav-floor goal C', steps: NAV_STEPS, values: navValues });
  assert.equal(rc.status, 'done');
  assert.equal(navRounds(c)[1].clickEvidence, true);
  assert.equal(navRounds(c)[1].navEvidence, undefined);
  assert.equal(c.askActs[2], 1);
});

test('T-nav-same-url: a click that stays on the same document (or only changes the hash) never takes the navigation bar and acts ahead below the 0.3 same-document bar', async () => {
  for (const [i, url] of ['https://example.com/', 'https://example.com/#panel'].entries()) {
    const panel = observation({ url, title: 'Home', elements: [hubEl, emailEl], text: 'panel open' });
    const panelFilled = observation({ url, title: 'Home', elements: [hubEl, emailFilledEl], text: 'panel open' });
    const h = harness({
      observations: { p1: [hub, panel, panelFilled, panelFilled] },
      script: [CS(), AHEAD(0.2), ADV(), ADV()],
    });
    const r = await h.call({ goal: `chain-nav-sameurl goal ${i}`, steps: NAV_STEPS, values: navValues });
    assert.equal(r.status, 'done', url);
    assert.equal(h.askActs[2], 2, `${url}: acted ahead`);
    assert.equal(navEvidenceRounds(h).length, 0, url);
    assert.equal(navRounds(h)[1].leftPage, false, url);
  }
});

test('T-nav-error: a landed click whose page reads as an error never advances on navigation evidence', async () => {
  const h = harness({
    observations: { p1: [hub, formEmpty] },
    script: [CS(), AHEAD(0.35, { error: 0.6, recover: ['give-up', { 'give-up': 0.9 }] })],
  });
  const r = await h.call({ goal: 'chain-nav-error goal', steps: NAV_STEPS, values: navValues });
  assert.equal(r.status, 'error');
  assert.equal(r.reason, 'page-error');
  assert.equal(h.requests.length, 2);
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
  assert.equal(navEvidenceRounds(h).length, 0);
});

test("T-nav-not-own: another clause's landed click is not evidence for the current clause", async () => {
  const clicked = observation({ url: 'https://example.com/form', title: 'Form', text: 'form page clicked' });
  const h = harness({
    observations: { p1: [hub, formPage, formPage, clicked] },
    script: [CS(), ADV(), CS({ step_done: 0.35 }), ADV()],
  });
  const r = await h.call({
    goal: 'chain-nav-notown goal',
    steps: ['open the Form link', 'press the Details button', 'press the Details button again'],
  });
  assert.equal(r.status, 'done');
  assert.equal(actsOf(h).length, 2);
  assert.equal(h.askActs[3], 2, 'clause 2 acted on its own first round');
  assert.equal(navEvidenceRounds(h).length, 0);
});

test('T-nav-count: a clause with a count word advances only on its count, never on navigation evidence', async () => {
  const next = (n: number) =>
    observation({
      url: `https://example.com/p${n}`,
      title: `P${n}`,
      elements: [
        el({ id: 'e1', path: '#next', tag: 'a', role: 'link', name: 'Next', fingerprint: { tag: 'a', role: 'link', name: 'Next', x: 0, y: 0 } }),
      ],
      text: `page ${n}`,
    });
  const h = harness({
    observations: { p1: [next(0), next(1), next(2)] },
    script: [CS(), CS({ step_done: 0.35 }), CS({ step_done: 0.35 }), ADV()],
  });
  const r = await h.call({ goal: 'chain-nav-count goal', steps: ['click the Next link twice', 'press the Next link'] });
  assert.equal(r.status, 'done');
  assert.equal(actsOf(h).filter((a) => a[0] === 'click').length, 2);
  assert.equal(navEvidenceRounds(h).length, 0);
});

test('T-nav-two-bindings: a clause with two value bindings never advances on navigation evidence', async () => {
  const login = observation({ url: 'https://example.com/login', title: 'Login', elements: [el({ path: '#signin', name: 'Sign in' })] });
  const home = observation({ url: 'https://example.com/home', title: 'Home', text: 'welcome' });
  const h = harness({
    observations: { p1: [login, home] },
    script: [CS(), CS({ step_done: 0.35, target: ['none', { none: 0.95, ambiguous: 0.03 }] })],
  });
  const r = await h.call({
    goal: 'chain-nav-twobind goal',
    steps: ['sign in with the value named user and the value named pass', 'press the Details button'],
    values: { user: 'person-user', pass: 'secret-pass-1' },
  });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(navEvidenceRounds(h).length, 0);
});

test('T-nav-token: a confirmed token click records beforeUrl, so the next round advances on navigation evidence', async () => {
  const placePage = observation({
    url: 'https://example.com/cart',
    title: 'Cart',
    elements: [el({ type: 'submit', name: 'Place order' })],
  });
  const h = harness({
    observations: { p1: [placePage, placePage, formEmpty, formEmpty, formFilled] },
    script: [AHEAD(0.35), AHEAD(0.05), ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  const goal = 'chain-nav-token goal';
  const steps = ['place the order', 'type the value named email into Email'];
  const r1 = await h.call({ goal, steps, values: navValues, pick: { role: 'button', name: 'Place order', action: 'click' } });
  assert.equal(r1.status, 'needs_confirmation');
  const r2 = await h.call({ goal, steps, values: navValues, confirm_token: r1.confirm_token });
  assert.equal(r2.status, 'done');
  assert.deepEqual(actsOf(h), FILL_AFTER_CLICK);
  assert.equal(h.records[1].phases!.rounds[1].navEvidence, true);
});

test('T-nav-final-clause: the r14 navigation evidence never advances the FINAL clause; r24 ends it done only through finalNavEvidence (>= 0.25, one click), below 0.25 it acts ahead', async () => {
  // Leg A (r24 WP1 R2): the landing at 0.35 ends the final clause done after
  // ONE click, tagged finalNavEvidence, never navEvidence (gate 6 of navAdvance holds).
  const h = harness({
    observations: { p1: [hub, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.35), ADV()],
  });
  const r = await h.call({ goal: 'chain-nav-final goal', steps: ['open the Form link'], values: navValues });
  assert.equal(r.status, 'done');
  assert.equal(navEvidenceRounds(h).length, 0, 'navAdvance still never fires on the final clause');
  assert.equal(navRounds(h)[1].finalNavEvidence, true);
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
  // Leg B: below the 0.25 floor the old bars apply: acted ahead under the final clause.
  const h2 = harness({
    observations: { p1: [hub, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.2), ADV()],
  });
  const r2 = await h2.call({ goal: 'chain-nav-final goal below floor', steps: ['open the Form link'], values: navValues });
  assert.equal(r2.status, 'done');
  assert.equal(navEvidenceRounds(h2).length, 0);
  assert.equal(h2.askActs[2], 2, 'acted ahead under the final clause: the old bars apply');
  assert.deepEqual(actsOf(h2), FILL_AFTER_CLICK);
});

test('T-nav-expanded: the final-clause bar counts EXPANDED sub-clauses, so the open sub-clause of one caller clause still advances on its landing', async () => {
  // ONE caller clause that expands into two sub-clauses (callerN 1, N 2): a
  // mutant bounding by the caller count would treat sub-clause 0 as final.
  const h = harness({
    observations: { p1: [hub, formEmpty, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.35), AHEAD(0.05), ADV()],
  });
  const r = await h.call({
    goal: 'chain-nav-expanded goal',
    steps: ['open the Form link, then type the value named email into Email'],
    values: navValues,
  });
  assert.equal(r.status, 'done');
  assert.deepEqual(actsOf(h), FILL_AFTER_CLICK);
  assert.equal(h.askActs[2], 1, 'the advance round acted on nothing');
  assert.equal((h.requests[2].state as { step?: string }).step, 'type the value named email into Email');
  assert.equal(navRounds(h)[1].navEvidence, true);
  assert.equal(navEvidenceRounds(h).length, 1);
});

test('T-nav-query: a landing that differs from the click page only by its query string is a left document', async () => {
  const landing = (filled: boolean) =>
    observation({ url: 'https://example.com/?view=form', title: 'Form', elements: [filled ? emailFilledEl : emailEl], text: 'form page' });
  const h = harness({
    observations: { p1: [hub, landing(false), landing(false), landing(true)] },
    script: [CS(), AHEAD(0.35), AHEAD(0.05), ADV()],
  });
  const r = await h.call({ goal: 'chain-nav-query goal', steps: NAV_STEPS, values: navValues });
  assert.equal(r.status, 'done');
  assert.deepEqual(actsOf(h), FILL_AFTER_CLICK);
  assert.equal(h.askActs[2], 1, 'the advance round acted on nothing');
  assert.equal(navRounds(h)[1].navEvidence, true);
  assert.equal(navRounds(h)[1].leftPage, true);
});

test('T-nav-leftpage-chain-only: legacy browse_step and wingman_do rounds never carry leftPage or navEvidence', async () => {
  const mk = () =>
    harness({ observations: { p1: [hub, formEmpty, formEmpty] }, script: [CS(), { done: 0.9 }] });
  const legacy = mk();
  const rl = await legacy.call({ goal: 'chain-nav-leftpage legacy goal', step: 'open the Form link' });
  assert.equal(rl.status, 'done');
  assert.equal(navRounds(legacy).length, 2);
  for (const r of navRounds(legacy)) {
    assert.equal(r.leftPage, undefined);
    assert.equal(r.navEvidence, undefined);
  }
  const doH = mk();
  const rd = await doH.callDo({ goal: 'chain-nav-leftpage do goal' });
  assert.equal(rd.status, 'done');
  assert.equal(navRounds(doH).length, 2);
  for (const r of navRounds(doH)) {
    assert.equal(r.leftPage, undefined);
    assert.equal(r.navEvidence, undefined);
  }
});

// ---- r15 (spec .build-r15-spec.md WP-B): post-action ends, the error gate on weak advances, no repeated submit ----

// Owned by .build-r15-spec.md D1; inlined so drift on either side fails.
const FORCED_POST_ACTION_LINE =
  "This step's action already ran, then the page did not become usable for the step and may show an error. Look at it with wingman_read and do not repeat that action or reload the page. To go on, call browse_step again with only the steps after this one; if the page shows a failure the user needs to know about, tell the user.";
const retrieveEl = el({
  id: 'e1',
  path: '#retrieve',
  name: 'Retrieve',
  fingerprint: { tag: 'button', role: 'button', name: 'Retrieve', x: 0, y: 0 },
});
const resetForm = observation({ url: 'https://example.com/reset', title: 'Reset', elements: [retrieveEl], text: 'reset form' });
/** The same address after the submit, the button gone: a server error page (t9 forgot-password, r14). */
const resetError = observation({ url: 'https://example.com/reset', title: 'Error', elements: [], text: 'Internal Server Error' });
/** The same address after the submit, the form re-rendered under the error: the button is still there. */
const resetErrorForm = observation({
  url: 'https://example.com/reset',
  title: 'Error',
  elements: [retrieveEl],
  text: 'Internal Server Error',
});
/** A form page whose text differs per round, so each click reads 'page changed'. */
const resetFormN = (n: number) =>
  observation({ url: 'https://example.com/reset', title: 'Reset', elements: [retrieveEl], text: `reset form ${n}` });
/** The r14 post-submit round (M1.1 r34): step_done 0.38, error 0.49, ready 0.18, target none 0.98. */
const POST = (over: SeqEntry = {}): SeqEntry =>
  CS({
    step_done: 0.4,
    error: 0.45,
    ready: 0.2,
    right_page: 0.5,
    action: ['wait', { wait: 0.5, click: 0.3, none: 0.1 }],
    target: ['none', { none: 0.97, ambiguous: 0.02 }],
    ...over,
  });
const GIVE_UP: SeqEntry = { recover: ['give-up', { 'give-up': 0.9 }] };
const SUBMIT_STEPS = ['click the Retrieve button', 'open the Next page'];
const POST_REVIEW = { step: 'click the Retrieve button', why: 'post-action', candidates: [] };
const CLICK_WAIT_WAIT: Array<[Op, string | null, string | undefined]> = [
  ['click', 'e1', undefined],
  ['wait', null, undefined],
  ['wait', null, undefined],
];

test("T-post-notready: not ready after the clause's own effective click ends post-action; a no-change click or a fill keeps not-ready", async () => {
  const h = harness({
    observations: { p1: [resetForm, resetError, resetError, resetError] },
    script: [CS(), POST(), POST(), POST()],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-post-notready goal', steps: SUBMIT_STEPS });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.deepEqual(r.step_review, POST_REVIEW);
  assert.equal(r.note, FORCED_POST_ACTION_LINE);
  assert.deepEqual(actsOf(h), CLICK_WAIT_WAIT);
  assert.equal(h.requests.length, 4);
  assert.deepEqual(h.records[0].step_review, { why: 'post-action', candidates: 0 });

  // Leg B: a click seen to change nothing is not an effective click.
  const hb = harness({ observations: { p1: [resetForm] }, script: [CS(), POST(), POST(), POST()], config: FORCED });
  const rb = await hb.call({ goal: 'chain-post-notready nochange goal', steps: SUBMIT_STEPS });
  assert.equal(rb.step_review?.why, 'not-ready');
  assert.equal(rb.note, FORCED_NOT_READY_LINE);

  // Leg C: a clause that only filled keeps the not-ready bounce.
  const hc = harness({
    observations: { p1: [formEmpty, formFilled, formFilled, formFilled] },
    script: [AHEAD(0.05), POST(), POST(), POST()],
    config: FORCED,
  });
  const rc = await hc.call({
    goal: 'chain-post-notready fill goal',
    steps: ['type the value named email into Email', 'open the Next page'],
    values: navValues,
  });
  assert.equal(rc.step_review?.why, 'not-ready');
});

// ---- r20 WP-1 (spec .build-r20-spec.md D1-D3, S-1a): optional-mode post-action ends carry the non-repeat note ----

test('T-opt-post-note: an optional-mode post-action step-uncertain end carries the non-repeat note, not the caller line', async () => {
  // The T-post-notready shape under optional config: effective click, then
  // not-ready after the waits -> fallback/step-uncertain, why post-action.
  // Pre-fix this note is CALLER_LINE + ' ' + TIER1, which invites the caller
  // to redo the action that already ran (the documented r15 residual).
  const h = harness({
    observations: { p1: [resetForm, resetError, resetError, resetError] },
    script: [CS(), POST(), POST(), POST()],
    config: { handoff: { mode: 'optional' } },
  });
  const r = await h.call({ goal: 'chain-opt-post-note goal', steps: SUBMIT_STEPS });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.deepEqual(r.step_review, POST_REVIEW);
  assert.equal(r.note, FORCED_POST_ACTION_LINE);
  assert.deepEqual(actsOf(h), CLICK_WAIT_WAIT);
});

test('T-opt-post-note-no-escalate: an optional post-action end does not count toward the bounce escalation', async () => {
  // First call: the post-action end itself. Pre-fix it reads CALLER_LINE +
  // TIER1 and increments the per-goal bounce counter.
  const h1 = harness({
    observations: { p1: [resetForm, resetError, resetError, resetError] },
    script: [CS(), POST(), POST(), POST()],
    config: { handoff: { mode: 'optional' } },
  });
  const r1 = await h1.call({ goal: 'chain-opt-post-escalate goal', steps: SUBMIT_STEPS });
  assert.equal(r1.step_review?.why, 'post-action');
  assert.equal(r1.note, FORCED_POST_ACTION_LINE);

  // Second call with the SAME goal text, an ordinary ambiguous-target bounce:
  // tier 1 (appended to the caller line), not tier 2 (replaced) — the
  // post-action end must not have incremented the counter.
  const h2 = harness({
    observations: { p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', name: 'Other' })] })] },
    script: [CS({ target: ['e1', { e1: 0.6, e2: 0.55, none: 0.05, ambiguous: 0.05 }] })],
    config: { handoff: { mode: 'optional' }, takeover: { retry: false } },
  });
  const r2 = await h2.call({ goal: 'chain-opt-post-escalate goal', steps: ['x1'] });
  assert.equal(r2.note, `${CALLER_LINE} ${TIER1}`);
});

test("T-post-error: a page-error end after the clause's own effective click carries why post-action, its note and the recover telemetry", async () => {
  const h = harness({
    observations: { p1: [resetForm, resetError] },
    script: [CS(), POST({ error: 0.9, ...GIVE_UP })],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-post-error goal', steps: SUBMIT_STEPS });
  assert.equal(r.status, 'error');
  assert.equal(r.reason, 'page-error');
  assert.deepEqual(r.step_review, POST_REVIEW);
  assert.equal(r.note, FORCED_POST_ACTION_LINE);
  assert.equal(navRounds(h)[1].recover, 'give-up');
  assert.equal(navRounds(h)[0].recover, undefined);
});

// ---- r22 F-2: resume-cheap — a re-sent whole chain skips a post-action cursor ----

const F2_STEPS = ['click the Start button', 'open the Next page'];
const F2_NEXT_EL = el({ id: 'e2', path: '#next', name: 'Next' });

/** Clause-aware resume ask: whichever clause is active commits a click on e2
 * (the Next link) on its first round and advances on its second. */
function f2ResumeAsk(): JevAsk {
  let lastStep = '';
  let seen = 0;
  return async (request) => {
    const step = (request.state as { step?: string }).step ?? '';
    if (step !== lastStep) {
      lastStep = step;
      seen = 0;
    }
    seen += 1;
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 },
      blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.05 },
      error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 },
      right_page: { type: 'noul', noul: 0.95 },
      ready: { type: 'noul', noul: 0.95 },
    };
    if (seen === 1) {
      answers.step_done = { type: 'noul', noul: 0.05 };
      answers.action = choice('click', { click: 0.9, none: 0.05 });
      answers.target = choice('e2', { e2: 0.9, none: 0.05, ambiguous: 0.05 });
    } else {
      answers.step_done = { type: 'noul', noul: 0.95 };
    }
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
}

test('r22 F-2: a re-sent whole chain skips a post-action cursor clause and acts on the NEXT clause (round-0 marker)', async () => {
  // Call 1: the T-post-notready shape — clause 1 clicks with effect, then the
  // not-ready bounce ends post-action. Memory stores cursor 0 with postAction.
  const h1 = harness({
    observations: { p1: [resetForm, resetError, resetError, resetError] },
    script: [CS(), POST(), POST()],
    config: FORCED,
  });
  const r1 = await h1.call({ goal: 'chain-f2 skip goal', steps: F2_STEPS });
  assert.equal(r1.step_review?.why, 'post-action', 'call 1 must end post-action for the scenario to hold');
  assert.deepEqual(r1.progress, { step_index: 1, steps_done: 0, steps_total: 2 });

  // Call 2: the caller re-sent the WHOLE chain (same goal and steps). The
  // cursor clause ended post-action, so the resume skips it before the first
  // ask and acts on clause 2's target instead of bouncing on the completed
  // clause (pre-fix: the resume starts on clause 1 and burns calls on it).
  const resumeRequests: JevRequest[] = [];
  const baseResumeAsk = f2ResumeAsk();
  const resumeAsk: JevAsk = async (request, opts) => {
    resumeRequests.push(request);
    return baseResumeAsk(request, opts);
  };
  const h2 = harness({
    observations: { p1: [observation({ elements: [retrieveEl, F2_NEXT_EL] })] },
    script: [],
    ask: resumeAsk,
  });
  const r2 = await h2.call({ goal: 'chain-f2 skip goal', steps: F2_STEPS });
  assert.equal(r2.status, 'done', `expected the resumed chain to complete, got ${r2.status}/${r2.reason}`);
  assert.equal(
    (resumeRequests[0].state as { step?: string }).step,
    'open the Next page',
    'the first ask is already clause 2 - the post-action cursor was skipped',
  );
  assert.equal(h2.driver.actCalls()[0].elementId, 'e2', 'round 0 acts on the NEXT clause target');
  const round0 = h2.records[0].phases!.rounds[0];
  assert.equal(round0.resumeSkippedPostAction, true, 'the round-0 telemetry marker is set');
});

test('r22 F-2: a cursor clause that ended for a NON-post-action reason is not skipped', async () => {
  // Call 1: a fill on clause 1 stopped by max_steps - budget-steps, no
  // effective click, so the memory carries no postAction.
  const h3 = harness({
    observations: { p1: [formEmpty, formFilled, formFilled] },
    script: [AHEAD(0.05)],
    config: FORCED,
  });
  const r3 = await h3.call({ goal: 'chain-f2 fill goal', steps: ['type the value named email into Email', 'open the Next page'], values: navValues, max_steps: 1 });
  assert.equal(r3.reason, 'budget-steps');
  assert.deepEqual(r3.progress, { step_index: 1, steps_done: 0, steps_total: 2 });

  // Call 2: the same chain re-sent whole resumes on clause 1 itself - no
  // skip, no marker, byte-for-byte today's resume behavior.
  const h4 = harness({
    observations: { p1: [observation({ elements: [emailEl, F2_NEXT_EL] })] },
    script: [AHEAD(0.05), ADV(), CS({ target: ['e2', { e2: 0.9, none: 0.05, ambiguous: 0.05 }] }), ADV()],
    config: FORCED,
  });
  const r4 = await h4.call({ goal: 'chain-f2 fill goal', steps: ['type the value named email into Email', 'open the Next page'], values: navValues });
  assert.equal(r4.status, 'done', `expected the resumed chain to complete, got ${r4.status}/${r4.reason}`);
  assert.equal(
    (h4.requests[0].state as { step?: string }).step,
    'type the value named email into Email',
    'no skip: the first ask is still clause 1',
  );
  assert.equal('resumeSkippedPostAction' in h4.records[0].phases!.rounds[0], false, 'no marker without a post-action cursor');
});

test('r22 F-2: a fresh chain (no memory) is unchanged and carries no marker', async () => {
  const h5 = harness({
    observations: { p1: [observation({ elements: [retrieveEl, F2_NEXT_EL] })] },
    script: [CS(), ADV(), CS({ target: ['e2', { e2: 0.9, none: 0.05, ambiguous: 0.05 }] }), ADV()],
    config: FORCED,
  });
  const r5 = await h5.call({ goal: 'chain-f2 fresh goal', steps: F2_STEPS });
  assert.equal(r5.status, 'done');
  assert.equal(h5.driver.actCalls()[0].elementId, 'e1', 'a fresh chain acts on clause 1');
  assert.equal('resumeSkippedPostAction' in h5.records[0].phases!.rounds[0], false, 'no marker on a fresh chain');
});

// ---- r22 F-2b: the resume skip carries the response-page reload hazard ----
// KB-flag note: no dedicated flag — the refusal composes into the existing
// KB_RESUME_SKIP_POSTACTION skip path (the hazard exists only when the skip
// fired). Flipping that flag to pre-fix removes the skip AND the hazard
// together, which is the correct D-11 semantics.

test('r22 F-2b: a reload on the FIRST post-skip clause is refused like a clicked clause (zero re-submit)', async () => {
  // Call 1: the T-post-notready shape — clause 1 clicks with effect, then the
  // not-ready bounce ends post-action. Memory stores cursor 0 with postAction
  // and the click.
  const h1 = harness({
    observations: { p1: [resetForm, resetError, resetError, resetError] },
    script: [CS(), POST(), POST()],
    config: FORCED,
  });
  const r1 = await h1.call({ goal: 'chain-f2b refuse goal', steps: F2_STEPS });
  assert.equal(r1.step_review?.why, 'post-action', 'call 1 must end post-action for the scenario to hold');

  // Call 2: the caller re-sent the whole chain; the skip fires and clause 2
  // runs on the SKIPPED clause's form-500 response page. Jev hits a page
  // error and answers reload. Pre-fix the clause has no clicks of its own
  // (the skip reset priorClicks), so the reload EXECUTES and re-submits the
  // form; the fix refuses it exactly like r15 refuses a reload after the
  // clause's own effective click (same end, review flavor and note).
  const h2 = harness({
    observations: { p1: [resetError] },
    script: [
      CS({ action: ['wait', { wait: 0.9, click: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] }),
      CS({ error: 0.9, recover: ['reload', { reload: 0.9 }] }),
      // Post-fix this entry is never consumed: the refusal ends the call on
      // round 2. Pre-fix it only terminates the call after the (wrongly
      // executed) reload, so the discriminating assert below fails first.
      CS({ error: 0.9, recover: ['give-up', { 'give-up': 0.9 }] }),
    ],
    config: FORCED,
  });
  const r2 = await h2.call({ goal: 'chain-f2b refuse goal', steps: F2_STEPS });
  assert.equal(
    (h2.requests[0].state as { step?: string }).step,
    'open the Next page',
    'the skip fired - the error page is the first post-skip clause',
  );
  assert.equal(
    h2.driver.actCalls().some((a) => a.op === 'reload'),
    false,
    'no reload act on the skipped clause response page (pre-fix the reload executes)',
  );
  assert.equal(r2.status, 'error', `expected the refused reload to end error, got ${r2.status}/${r2.reason}`);
  assert.equal(r2.reason, 'page-error');
  assert.equal(r2.step_review?.why, 'post-action', 'the refusal carries the post-action review like a clicked clause');
  assert.equal(r2.note, FORCED_POST_ACTION_LINE, 'the refusal note is the post-action line');
  assert.equal(navRounds(h2)[1].recover, 'reload', 'the refused recover answer is still recorded');
});

test('r22 F-2b: after the first post-skip clause advances, reload behaves as before (the hazard is gone)', async () => {
  const STEPS3 = ['click the Start button', 'open the Next page', 'click the Submit button'];
  // Call 1: clause 1 clicks with effect and ends post-action (cursor 0).
  const h1 = harness({
    observations: { p1: [resetForm, resetError, resetError, resetError] },
    script: [CS(), POST(), POST()],
    config: FORCED,
  });
  const r1 = await h1.call({ goal: 'chain-f2b later goal', steps: STEPS3 });
  assert.equal(r1.step_review?.why, 'post-action', 'call 1 must end post-action for the scenario to hold');

  // Call 2: the skip fires onto clause 2, which advances on step_done alone;
  // the advance clears the hazard, so clause 3's recover reload EXECUTES as
  // it always did (unchanged behavior — guards an over-broad refusal).
  const h2 = harness({
    observations: { p1: [resetError] },
    script: [
      ADV(),
      CS({ action: ['wait', { wait: 0.9, click: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] }),
      CS({ error: 0.9, recover: ['reload', { reload: 0.9 }] }),
      ADV(),
    ],
    config: FORCED,
  });
  const r2 = await h2.call({ goal: 'chain-f2b later goal', steps: STEPS3 });
  assert.equal(
    h2.driver.actCalls().some((a) => a.op === 'reload'),
    true,
    'after an advance past the first post-skip clause the reload executes',
  );
  assert.equal(r2.status, 'done', `expected the chain to complete, got ${r2.status}/${r2.reason}`);
});

test('r22 F-2b: a non-post-action cursor is not skipped and its reload is not refused (existing behavior)', async () => {
  // Call 1: a fill on clause 1 stopped by budget-steps — the memory carries
  // neither postAction nor clicks.
  const h1 = harness({
    observations: { p1: [formEmpty, formFilled, formFilled] },
    script: [AHEAD(0.05)],
    config: FORCED,
  });
  const r1 = await h1.call({
    goal: 'chain-f2b noskip goal',
    steps: ['type the value named email into Email', 'open the Next page'],
    values: navValues,
    max_steps: 1,
  });
  assert.equal(r1.reason, 'budget-steps', 'call 1 must end budget-steps for the scenario to hold');

  // Call 2: no skip (the cursor ended for a non-post-action reason), no
  // response-page hazard — the clause's recover reload executes as before.
  const h2 = harness({
    observations: { p1: [formFilled] },
    script: [
      CS({ action: ['wait', { wait: 0.9, click: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] }),
      CS({ error: 0.9, recover: ['reload', { reload: 0.9 }] }),
      // The reload of round 2 executes; these advance both clauses and end
      // the call done, so no later round repeats the reload into the
      // no-progress guard.
      ADV(),
      ADV(),
    ],
    config: FORCED,
  });
  const r2 = await h2.call({
    goal: 'chain-f2b noskip goal',
    steps: ['type the value named email into Email', 'open the Next page'],
    values: navValues,
  });
  assert.equal(
    (h2.requests[0].state as { step?: string }).step,
    'type the value named email into Email',
    'no skip: the first ask is still clause 1',
  );
  assert.equal(
    h2.driver.actCalls().some((a) => a.op === 'reload'),
    true,
    'reload allowed without the response-page hazard',
  );
  assert.equal(r2.status, 'done', `expected the chain to complete, got ${r2.status}/${r2.reason}`);
  assert.equal(r2.step_review?.why, undefined, 'no post-action flavor without the hazard');
});

test("T-post-reload: the recover path never reloads after the step's own effective click (chain and legacy browse_step)", async () => {
  const RELOAD: SeqEntry = { error: 0.9, recover: ['reload', { reload: 0.9 }] };
  const h = harness({
    observations: { p1: [resetForm, resetError, resetError] },
    script: [CS(), POST(RELOAD), ADV()],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-post-reload goal', steps: SUBMIT_STEPS });
  assert.equal(r.status, 'error');
  assert.equal(r.reason, 'page-error');
  assert.deepEqual(r.step_review, POST_REVIEW);
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
  assert.equal(h.requests.length, 2);
  assert.equal(navRounds(h)[1].recover, 'reload');

  // Leg B: legacy browse_step refuses the reload the same way (plain page-error).
  const hl = harness({
    observations: { p1: [resetForm, resetError, resetError] },
    script: [CS(), POST(RELOAD), { done: 0.9 }],
  });
  const rl = await hl.call({ goal: 'chain-post-reload legacy goal', step: 'click the Retrieve button' });
  assert.equal(rl.status, 'error');
  assert.equal(rl.reason, 'page-error');
  assert.deepEqual(actsOf(hl), [['click', 'e1', undefined]]);
  assert.equal(navRounds(hl)[1].recover, 'reload');

  // Leg C (r10 L199/L200 shape): memory carries the click across an error end,
  // so a resumed call's recover reload is refused as well.
  // r22 F-2: the refusal lane is pinned on a FINAL-clause cursor — a
  // non-final post-action cursor is now skipped at resume (resume-cheap), so
  // a 2-clause chain would skip clause 1 here instead of refusing the reload.
  const hc = harness({
    observations: { p1: [resetForm, resetError] },
    script: [CS(), POST({ error: 0.9, ...GIVE_UP }), POST(), POST(RELOAD), ADV()],
    config: FORCED,
  });
  const argsC = { goal: 'chain-post-reload resume goal', steps: ['click the Retrieve button'] };
  const rc1 = await hc.call(argsC);
  assert.equal(rc1.status, 'error');
  assert.equal(rc1.step_review?.why, 'post-action');
  const rc2 = await hc.call(argsC);
  assert.equal(rc2.status, 'error');
  assert.equal(rc2.reason, 'page-error');
  assert.deepEqual(rc2.step_review, POST_REVIEW);
  assert.deepEqual(actsOf(hc), [
    ['click', 'e1', undefined],
    ['wait', null, undefined],
  ]);
  assert.equal(navRounds(hc)[1].recover, 'reload');
});

test('T-error-gate: below the 0.85 bar no advance passes an error the page shows; at 0.85 the clause still advances (done before error)', async () => {
  // Leg A (r11b L4/L10): click evidence at stepDone 0.55 with error 0.68.
  const ha = harness({
    observations: { p1: [resetForm, resetError, resetError] },
    script: [CS(), POST({ step_done: 0.55, error: 0.68, ...GIVE_UP }), ADV()],
    config: FORCED,
  });
  const ra = await ha.call({ goal: 'chain-error-gate click goal', steps: SUBMIT_STEPS });
  assert.equal(ra.status, 'error');
  assert.deepEqual(ra.step_review, POST_REVIEW);
  assert.equal(ha.requests.length, 2);

  // Leg B: fill evidence at 0.6 with error 0.7 (no click: a plain page-error).
  const hb = harness({
    observations: { p1: [formEmpty, formFilled, formFilled] },
    script: [AHEAD(0.05), CS({ step_done: 0.6, error: 0.7, ...GIVE_UP }), ADV()],
    config: FORCED,
  });
  const rb = await hb.call({
    goal: 'chain-error-gate fill goal',
    steps: ['type the value named email into Email', 'open the Next page'],
    values: navValues,
  });
  assert.equal(rb.status, 'error');
  assert.equal(rb.step_review, undefined);
  assert.equal(hb.requests.length, 2);

  // Leg C: action none at 0.6 with error 0.7, no act on the clause.
  const hc = harness({
    observations: { p1: [resetForm, resetForm, resetForm] },
    script: [CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.3, ambiguous: 0.1 }] }), POST({ step_done: 0.6, error: 0.7, ready: 0.95, action: ['none', { none: 0.9 }], ...GIVE_UP }), ADV()],
    config: FORCED,
  });
  const rc = await hc.call({ goal: 'chain-error-gate none goal', steps: SUBMIT_STEPS });
  assert.equal(rc.status, 'error');
  assert.equal(hc.requests.length, 2);

  // Leg D: a met click count with error 0.7.
  const hd = harness({
    observations: { p1: [resetFormN(0), resetFormN(1), resetFormN(2), resetFormN(2)] },
    script: [CS(), CS(), CS({ step_done: 0.3, error: 0.7, ...GIVE_UP })],
    config: FORCED,
  });
  const rd = await hd.call({ goal: 'chain-error-gate count goal', steps: ['click the Retrieve button twice', 'open the Next page'] });
  assert.equal(rd.status, 'error');
  assert.equal(rd.step_review?.step, 'click the Retrieve button twice');
  assert.equal(hd.requests.length, 3);

  // Leg E: stepDone 0.9 with error 0.68 still advances (C2: done before error).
  const he = harness({
    observations: { p1: [resetForm, resetError, resetError] },
    script: [CS(), POST({ step_done: 0.9, error: 0.68, ...GIVE_UP }), ADV()],
    config: FORCED,
  });
  const re = await he.call({ goal: 'chain-error-gate confident goal', steps: SUBMIT_STEPS });
  assert.equal(re.status, 'done');
  assert.equal(he.requests.length, 3);

  // Leg F: legacy browse_step click evidence (done 0.6) with error 0.7 never ends done/goal-met.
  const hf = harness({
    observations: { p1: [resetForm, resetError, resetError] },
    script: [CS(), { done: 0.6, error: 0.7, ...GIVE_UP }],
  });
  const rf = await hf.call({ goal: 'chain-error-gate legacy click goal', step: 'click the Retrieve button' });
  assert.equal(rf.status, 'error');
  assert.equal(rf.reason, 'page-error');

  // Leg G: legacy browse_step met count with error 0.7 never ends done/goal-met.
  const hg = harness({
    observations: { p1: [resetFormN(0), resetFormN(1), resetFormN(2), resetFormN(2)] },
    script: [CS(), CS(), { done: 0.1, error: 0.7, ...GIVE_UP }],
  });
  const rg = await hg.call({ goal: 'chain-error-gate legacy count goal', step: 'click the Retrieve button twice' });
  assert.equal(rg.status, 'error');
  assert.equal(rg.reason, 'page-error');
});

test('T-repeat-resume: a resumed clause never re-clicks a target it already clicked with effect (chain memory carries the click)', async () => {
  // r22 F-2: the carried-click lane is pinned on a FINAL-clause cursor — a
  // non-final post-action cursor is now skipped at resume (resume-cheap), so
  // a 2-clause chain would skip clause 1 here instead of bouncing repeat.
  const h = harness({
    observations: { p1: [resetForm, resetErrorForm] },
    script: [CS(), POST(), POST(), POST(), CS({ step_done: 0.1 })],
    config: FORCED,
  });
  const args = { goal: 'chain-repeat-resume goal', steps: ['click the Retrieve button'] };
  const r1 = await h.call(args);
  assert.equal(r1.step_review?.why, 'post-action');
  const r2 = await h.call(args);
  assert.equal(r2.status, 'fallback');
  assert.equal(r2.reason, 'step-uncertain');
  assert.equal(r2.step_review?.why, 'repeat');
  assert.deepEqual(actsOf(h), CLICK_WAIT_WAIT);
  assert.equal(h.requests.length, 5);

  // Leg B: r22 F-2 — the re-sent chain's post-action cursor is skipped, and
  // the NEXT clause may click the same element (the carried clicks belong to
  // the skipped clause only).
  const STEPS2 = ['click the Retrieve button', 'press Retrieve to resend'];
  const hb = harness({
    observations: { p1: [resetForm, resetErrorForm] },
    // r22 F-2: rb skips the post-action cursor, so its first round is already
    // clause 2's commit (no leading advance entry).
    script: [CS(), POST(), POST(), POST(), CS(), ADV()],
    config: FORCED,
  });
  const argsB = { goal: 'chain-repeat-resume scope goal', steps: STEPS2 };
  assert.equal((await hb.call(argsB)).step_review?.why, 'post-action');
  const rb = await hb.call(argsB);
  assert.equal(rb.status, 'done');
  assert.equal(actsOf(hb).filter((a) => a[0] === 'click').length, 2);

  // Leg C: in one call, an earlier clause's click on the same element does
  // not block the next clause's click.
  const hc = harness({
    observations: { p1: [resetFormN(0), resetFormN(1), resetFormN(2), resetFormN(3)] },
    script: [CS(), ADV(), CS(), ADV()],
    config: FORCED,
  });
  const rc = await hc.call({ goal: 'chain-repeat-resume clause goal', steps: STEPS2 });
  assert.equal(rc.status, 'done');
  assert.equal(actsOf(hc).filter((a) => a[0] === 'click').length, 2);
});

test('T-repeat-after-wait: in one call a wait between two clicks on the same target no longer hides the first click', async () => {
  const h = harness({
    observations: { p1: [resetForm, resetErrorForm] },
    script: [CS(), POST(), CS({ step_done: 0.1 })],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-repeat-wait goal', steps: SUBMIT_STEPS });
  assert.equal(r.step_review?.why, 'repeat');
  assert.deepEqual(actsOf(h), [
    ['click', 'e1', undefined],
    ['wait', null, undefined],
  ]);

  // Leg B: a different control at the same path (another accessible name) is
  // not the clicked target, so it acts.
  const retryEl = el({
    id: 'e1',
    path: '#retrieve',
    name: 'Try again',
    fingerprint: { tag: 'button', role: 'button', name: 'Try again', x: 0, y: 0 },
  });
  const retryPage = observation({ url: 'https://example.com/reset', title: 'Error', elements: [retryEl], text: 'Internal Server Error' });
  const hb = harness({
    observations: { p1: [resetForm, retryPage, retryPage, retryPage] },
    script: [CS(), POST(), CS({ step_done: 0.1 }), ADV(), ADV()],
    config: FORCED,
  });
  const rb = await hb.call({ goal: 'chain-repeat-wait other name goal', steps: SUBMIT_STEPS });
  assert.equal(rb.status, 'done');
  assert.equal(actsOf(hb).filter((a) => a[0] === 'click').length, 2);
});

test("T-repeat-pick: an explicit pick of the clicked target is the caller's instruction and acts", async () => {
  const h = harness({
    observations: { p1: [resetForm, resetErrorForm] },
    script: [CS(), POST(), POST(), POST(), ADV(), ADV()],
    config: FORCED,
  });
  const args = { goal: 'chain-repeat-pick goal', steps: SUBMIT_STEPS };
  const r1 = await h.call(args);
  assert.equal(r1.step_review?.why, 'post-action');
  const r2 = await h.call({ ...args, pick: { role: 'button', name: 'Retrieve', action: 'click' } });
  assert.equal(r2.status, 'done');
  assert.equal(actsOf(h).filter((a) => a[0] === 'click').length, 2);
});

test('T-repeat-dialog: a click that opened a dialog still reaches chain memory, so the resume never re-clicks it (shared act site and token act)', async () => {
  const h = harness({
    observations: { p1: [resetForm, resetErrorForm] },
    script: [CS(), CS({ step_done: 0.1 })],
    config: FORCED,
  });
  const args = { goal: 'chain-repeat-dialog goal', steps: SUBMIT_STEPS };
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Send it?' };
  const r1 = await h.call(args);
  assert.equal(r1.status, 'blocked');
  assert.equal(r1.reason, 'dialog-open');
  const r2 = await h.call(args);
  assert.equal(r2.step_review?.why, 'repeat');
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);

  // Leg B: the confirmed token click opens the dialog.
  const placePage = observation({
    url: 'https://example.com/cart',
    title: 'Cart',
    elements: [el({ type: 'submit', name: 'Place order' })],
  });
  const ht = harness({
    observations: { p1: [placePage] },
    script: [CS({ step_done: 0.1 })],
    config: { ...FORCED, policy: { mode: 'enforce' } },
  });
  const tArgs = { goal: 'chain-repeat-dialog token goal', steps: ['place the order', 'open the Next page'] };
  const t1 = await ht.call({ ...tArgs, pick: { role: 'button', name: 'Place order', action: 'click' } });
  assert.equal(t1.status, 'needs_confirmation');
  ht.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Place it?' };
  const t2 = await ht.call({ ...tArgs, confirm_token: t1.confirm_token });
  assert.equal(t2.status, 'blocked');
  assert.equal(t2.reason, 'dialog-open');
  // The gate would ask again before the repeat guard; turn it off so the guard decides.
  ht.deps.config = makeConfig(FORCED);
  const t3 = await ht.call(tArgs);
  assert.equal(t3.step_review?.why, 'repeat');
  assert.deepEqual(actsOf(ht), [['click', 'e1', undefined]]);
});

// ---- r15 verifier pass 1: a late-landing submit, recover continue, legacy recover telemetry ----

test('T-late-landing-notready: a click read as no visible change whose page changes a round later still counts as having landed (slow submit response)', async () => {
  // The click's first observation is unchanged (the response had not arrived),
  // the error page lands during the waits. The not-ready end names the action,
  // and the resume never clicks again.
  // r22 F-2: the carried-click lane is pinned on a FINAL-clause cursor — a
  // non-final post-action cursor is now skipped at resume (resume-cheap).
  const h = harness({
    observations: { p1: [resetForm, resetForm, resetErrorForm] },
    script: [CS(), POST(), POST(), POST(), CS({ step_done: 0.1 })],
    config: FORCED,
  });
  const argsA = { goal: 'chain-late-landing notready goal', steps: ['click the Retrieve button'] };
  const rA = await h.call(argsA);
  assert.equal(rA.status, 'fallback');
  assert.deepEqual(rA.step_review, POST_REVIEW);
  assert.equal(rA.note, FORCED_POST_ACTION_LINE);
  const rA2 = await h.call(argsA);
  assert.equal(rA2.step_review?.why, 'repeat');
  assert.equal(actsOf(h).filter((a) => a[0] === 'click').length, 1, 'one submit across both calls');
});

test('T-late-landing-reload: the same late landing, then a recover reload is refused', async () => {
  const RELOAD: SeqEntry = { error: 0.9, recover: ['reload', { reload: 0.9 }] };
  const hb = harness({
    observations: { p1: [resetForm, resetForm, resetError] },
    script: [CS(), POST({ error: 0.2 }), POST(RELOAD), ADV()],
    config: FORCED,
  });
  const rB = await hb.call({ goal: 'chain-late-landing reload goal', steps: SUBMIT_STEPS });
  assert.equal(rB.status, 'error');
  assert.equal(rB.reason, 'page-error');
  assert.deepEqual(rB.step_review, POST_REVIEW);
  assert.deepEqual(actsOf(hb), [
    ['click', 'e1', undefined],
    ['wait', null, undefined],
  ]);
  assert.equal(navRounds(hb)[2].recover, 'reload');
});

test('T-repeat-recovered: an error answered continue never lets the clause click its clicked target again', async () => {
  const CONT: SeqEntry = {
    error: 0.9,
    ready: 0.95,
    recover: ['continue', { continue: 0.9 }],
    action: ['click', { click: 0.9, none: 0.05 }],
    target: ['e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 }],
  };
  const h = harness({
    observations: { p1: [resetForm, resetErrorForm] },
    script: [CS(), POST(CONT)],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-repeat-recovered goal', steps: SUBMIT_STEPS });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'repeat');
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
  assert.equal(navRounds(h)[1].recover, 'continue');
});

test('T-post-back-wait: after the clause\'s own effective click the recover answers back and wait still act, and a re-click after the back bounces repeat', async () => {
  // Leg A: back goes to the form; the guard then blocks the re-click.
  const BACK: SeqEntry = { error: 0.9, recover: ['back', { back: 0.9 }] };
  const h = harness({
    observations: { p1: [resetForm, resetError, resetForm] },
    script: [CS(), POST(BACK), CS({ step_done: 0.1 })],
    config: FORCED,
  });
  const r = await h.call({ goal: 'chain-post-back goal', steps: SUBMIT_STEPS });
  assert.equal(r.status, 'fallback');
  assert.equal(r.step_review?.why, 'repeat');
  assert.deepEqual(actsOf(h), [
    ['click', 'e1', undefined],
    ['back', null, undefined],
  ]);
  assert.equal(navRounds(h)[1].recover, 'back');

  // Leg B: wait acts and the clause then advances.
  const WAIT: SeqEntry = { error: 0.9, recover: ['wait', { wait: 0.9 }] };
  const hb = harness({
    observations: { p1: [resetForm, resetError, resetError] },
    script: [CS(), POST(WAIT), ADV()],
    config: FORCED,
  });
  const rb = await hb.call({ goal: 'chain-post-wait goal', steps: SUBMIT_STEPS });
  assert.equal(rb.status, 'done');
  assert.deepEqual(actsOf(hb), [
    ['click', 'e1', undefined],
    ['wait', null, undefined],
  ]);
});

test('T-post-error-branches: every rule-4 page-error end after an effective click carries post-action (recover cap, unrecognized answer, undeclared op)', async () => {
  // Leg A: the recover cap (two waits, then the third error answer).
  const WAIT: SeqEntry = { error: 0.9, recover: ['wait', { wait: 0.9 }] };
  const ha = harness({
    observations: { p1: [resetForm, resetError] },
    script: [CS(), POST(WAIT), POST(WAIT), POST(WAIT)],
    config: FORCED,
  });
  const ra = await ha.call({ goal: 'chain-post-branches cap goal', steps: SUBMIT_STEPS });
  assert.equal(ra.status, 'error');
  assert.deepEqual(ra.step_review, POST_REVIEW);
  assert.deepEqual(actsOf(ha), [
    ['click', 'e1', undefined],
    ['wait', null, undefined],
    ['wait', null, undefined],
  ]);

  // Leg B: an answer outside back/reload/wait/continue/give-up.
  const hb = harness({
    observations: { p1: [resetForm, resetError] },
    script: [CS(), POST({ error: 0.9, recover: ['foo', { foo: 0.9 }] })],
    config: FORCED,
  });
  const rb = await hb.call({ goal: 'chain-post-branches unknown goal', steps: SUBMIT_STEPS });
  assert.equal(rb.status, 'error');
  assert.deepEqual(rb.step_review, POST_REVIEW);
  assert.deepEqual(actsOf(hb), [['click', 'e1', undefined]]);

  // Leg C: the recover op is not declared by the driver.
  const hc = harness({
    observations: { p1: [resetForm, resetError] },
    script: [CS(), POST({ error: 0.9, recover: ['back', { back: 0.9 }] })],
    config: FORCED,
  });
  hc.driver.ops = LEGACY_OPS;
  const rc = await hc.call({ goal: 'chain-post-branches undeclared goal', steps: SUBMIT_STEPS });
  assert.equal(rc.status, 'error');
  assert.deepEqual(rc.step_review, POST_REVIEW);
  assert.deepEqual(actsOf(hc), [['click', 'e1', undefined]]);
});

// ===================================================================
// r17 (spec .build-r17-spec.md, WP-B): optional-target press, focus
// evidence, count_met, dialog answering, login suppression, ready-gate
// split. FakeDriver only; every goal text unique (module-level memory).
// ===================================================================

/** A press-none CS round: Jev commits a targetless `press` on `none >= the
 * takeover threshold (0.7 default)`. `key` names the asked key. */
function PRESS(noneP: number, key: string, over: SeqEntry = {}): SeqEntry {
  return CS({
    action: ['press', { press: 0.9, none: 0.05 }],
    target: ['none', { none: noneP, ambiguous: 0.05 }],
    key: [key, { [key]: 0.9, none: 0.05 }],
    ...over,
  });
}

const answerDialogEvents = (h: Harness): Array<FakeDriverEvent> =>
  h.driver.events.filter((e) => e.kind === 'answerDialog');

test('T-press-none commits a targetless press', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [PRESS(0.9, 'Enter'), ADV()],
  });
  const r = await h.call({ goal: 'r17-press-none-commit goal', steps: ['press Enter to submit'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(r.steps, 1);
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].elementId, null, 'a committed press-none acts targetless');
  assert.equal(acts[0].op, 'press');
  assert.equal(acts[0].value, 'Enter');
});

test('T-press-none carries the asked key', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [PRESS(0.9, 'Escape'), ADV()],
  });
  const r = await h.call({ goal: 'r17-press-none-key goal', steps: ['press Escape to close the panel'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].elementId, null);
  assert.equal(acts[0].value, 'Escape');
});

test('T-press-none under the threshold does not commit', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [PRESS(0.3, 'Enter')],
  });
  const r = await h.call({ goal: 'r17-press-none-low goal', steps: ['press Enter to submit'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.driver.actCalls().length, 0);
});

test('T-press-none is never margin-stolen', async () => {
  // threshold 0.3 so the committed press-none (none 0.4) and a
  // margin-dominating element (e1 0.9: none*2 = 0.8 <= 0.9) coexist —
  // the commit must win BEFORE the margin rule can pick e1.
  const h = harness({
    observations: { p1: [observation()] },
    script: [PRESS(0.4, 'Enter'), ADV()],
    config: { takeover: { threshold: 0.3 } },
  });
  const r = await h.call({ goal: 'r17-press-none-margin goal', steps: ['press Enter to submit'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].elementId, null, 'a margin-dominating element must not steal a committed key press');
  assert.equal(acts[0].op, 'press');
});

test('T-press-none refuses on irreversible', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [PRESS(0.9, 'Enter', { irreversible: 0.9 })],
    config: { policy: { mode: 'enforce' } },
  });
  const r = await h.call({ goal: 'r17-press-none-irrev goal', steps: ['press Enter to submit the payment'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  assert.equal(h.driver.actCalls().length, 0, 'an element-free irreversible press never acts');
  assert.equal(r.confirm_token, undefined, 'no element identity, no confirm token');
});

test('T-press-none is a browse_step pick', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [ADV()],
  });
  const r = await h.call({
    goal: 'r17-press-none-pick goal',
    steps: ['submit the focused field'],
    pick: { action: 'press', key: 'Tab' },
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 1);
  assert.equal(acts[0].elementId, null);
  assert.equal(acts[0].op, 'press');
  assert.equal(acts[0].value, 'Tab');
});

/** Two same-signal observations whose only difference is which element holds
 * focus — the focus-promotion fixture. `movedToEditable` decides whether the
 * focused-to element is an enumerated editable field or a plain button. */
function focusPair(movedToEditable: boolean): Observation[] {
  const first = el({
    id: 'e1', path: '#first', tag: 'input', role: 'textbox', name: 'First', type: 'text',
    editable: true, state: { disabled: false, filled: false },
    fingerprint: { tag: 'input', role: 'textbox', name: 'First', x: 0, y: 0 },
  });
  const second = movedToEditable
    ? el({
        id: 'e2', path: '#second', tag: 'input', role: 'textbox', name: 'Second', type: 'text',
        editable: true, state: { disabled: false, filled: false },
        fingerprint: { tag: 'input', role: 'textbox', name: 'Second', x: 0, y: 0 },
      })
    : el({ id: 'e2', path: '#second', name: 'Second button' });
  const base = { elements: [first, second] };
  return [
    observation({ ...base, focus: { path: '#first', role: 'textbox', name: 'First' } }),
    observation({ ...base, focus: { path: '#second', role: movedToEditable ? 'textbox' : 'button', name: 'Second' } }),
  ];
}

test('T-key-advance on focus moved', async () => {
  const h = harness({
    observations: { p1: focusPair(true) },
    script: [PRESS(0.9, 'Tab'), { done: 0.05, blocked: 0.05, login: 0.05, error: 0.05, irreversible: 0.05, step_done: 0.05, ready: 0.95, right_page: 0.95 }, CS(), ADV()],
  });
  const r = await h.call({
    goal: 'r17-key-focus goal',
    steps: ['press Tab to move to the next field', 'click the button'],
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[1].historyResult, 'focus changed', 'focus moved onto an enumerated editable promotes the result');
  assert.equal(rounds[1].keyEvidence, true, 'the key advance fired on the focus-changed evidence');
  const acts = h.driver.actCalls();
  assert.equal(acts[0].elementId, null);
  assert.equal(acts[0].value, 'Tab');
});

test('T-key-advance on page changed', async () => {
  const changed = observation({ text: 'the submit landed' });
  const h = harness({
    observations: { p1: [observation(), changed] },
    script: [PRESS(0.9, 'Enter'), { done: 0.05, blocked: 0.05, login: 0.05, error: 0.05, irreversible: 0.05, step_done: 0.05, ready: 0.95, right_page: 0.95 }, CS(), ADV()],
  });
  const r = await h.call({
    goal: 'r17-key-page goal',
    steps: ['press Enter', 'click the button'],
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[1].historyResult, 'page changed');
  assert.equal(rounds[1].keyEvidence, true);
});

test('T-press Tab onto a non-editable element is not evidence', async () => {
  const h = harness({
    observations: { p1: focusPair(false) },
    script: [PRESS(0.9, 'Tab'), { done: 0.05, blocked: 0.05, login: 0.05, error: 0.05, irreversible: 0.05, step_done: 0.05, ready: 0.95, right_page: 0.95 }],
  });
  const r = await h.call({ goal: 'r17-key-noneditable goal', steps: ['press Tab to move to the next field'] });
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[1].historyResult, 'no visible change', 'focus onto a non-editable stays quiet');
  assert.equal('keyEvidence' in rounds[1], false);
  assert.notEqual(r.status, 'done');
});

test('T-repeat press same key bounces no-progress', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [PRESS(0.9, 'ArrowRight')],
  });
  const r = await h.call({ goal: 'r17-repeat-key goal', steps: ['press the arrow right key'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'no-progress', `got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().length, 1, 'the second identical press never acts');
});

// ---- r17b (F3): a check that flips state is progress ----

const checkEl = (checked: boolean): ElementRecord =>
  el({
    tag: 'input',
    role: 'checkbox',
    name: 'Notify me',
    type: 'checkbox',
    path: '#notify',
    state: { disabled: false, checked },
    fingerprint: { tag: 'input', role: 'checkbox', name: 'Notify me', x: 0, y: 0 },
  });

/** A committing check decision on the checkbox fixture. */
const CHECK = (over: SeqEntry = {}): SeqEntry =>
  CS({
    action: ['check', { check: 0.9, none: 0.05 }],
    target: ['e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 }],
    ...over,
  });

test('T-check-flip advances on the act-returned flip', async () => {
  // r17b (F3): the driver's check act reports its own state change; the loop
  // stores it as the history entry's result and the clause advances on it
  // exactly like a landed fill. Round 2's step_done 0.6 sits below the
  // ungated 0.85 branch, so ONLY the check evidence can advance the clause.
  const h = harness({
    observations: { p1: [observation({ elements: [checkEl(false)] })] },
    script: [CHECK(), CHECK({ step_done: 0.6 })],
  });
  h.driver.nextActResult = 'checked';
  const r = await h.call({ goal: 'r17b-check-flip goal', steps: ['check the notify box'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().length, 1, 'the flip advanced the clause without a second act');
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[1].historyResult, 'checked', 'the act-returned flip is the entry result');
});

test('T-check without a flip result is still a no-progress bounce', async () => {
  // The no-flip fallback: with no act-returned result the fresh observation
  // still reads unchecked, the repeat check is a zero-change repeat and the
  // guard bounces — a check that flips nothing is not progress.
  const h = harness({
    observations: { p1: [observation({ elements: [checkEl(false)] })] },
    script: [CHECK(), CHECK()],
  });
  const r = await h.call({ goal: 'r17b-check-noflip goal', steps: ['check the notify box'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'no-progress', `got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().length, 1, 'the second identical check never acts');
});

// ---- r19 (D3): a landed upload is evidence, exactly like the r17b flip ----

const resumeInput = (): ElementRecord =>
  el({
    tag: 'input',
    role: 'button',
    name: 'Resume upload',
    type: 'file',
    path: '#resume-upload',
    editable: false,
    fingerprint: { tag: 'input', role: 'button', name: 'Resume upload', x: 0, y: 0 },
  });

const UPLOAD = (over: SeqEntry = {}): SeqEntry =>
  CS({
    action: ['upload', { upload: 0.9, none: 0.05 }],
    file: ['sample', { sample: 0.9, none: 0.05 }],
    ...over,
  });

test('T-upload evidence advances on the act-returned uploaded', async () => {
  // r19 (D3): the driver's upload act reports its own completion; the loop
  // stores it as the history entry's result and the clause advances on it
  // exactly like a landed fill or a flipped check. Round 2's step_done 0.6
  // sits below the ungated 0.85 branch, so ONLY the upload evidence can
  // advance the clause.
  const h = harness({
    observations: { p1: [observation({ url: 'https://example.com/upload.html', elements: [resumeInput()] })] },
    script: [UPLOAD(), UPLOAD({ step_done: 0.6 })],
  });
  h.driver.nextActResult = 'uploaded';
  const r = await h.call({
    goal: 'r19-upload-evidence goal',
    steps: ['attach the file named sample to the Resume upload file input'],
    values: { sample: 'C:/tmp/resume.pdf' },
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().length, 1, 'the evidence advanced the clause without a second act');
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[1].historyResult, 'uploaded', 'the act-returned upload result is the entry result');
});

test('T-press different keys is not a repeat', async () => {
  // Legacy browse_step: both rounds ride stepKey 'single', so the key — not
  // a clause boundary — is the only identity a targetless press pair has.
  const press = (key: string): SeqEntry => ({
    done: 0.05,
    blocked: 0.05,
    login: 0.05,
    error: 0.05,
    irreversible: 0.05,
    action: ['press', { press: 0.9, none: 0.05 }],
    target: ['none', { none: 0.9, ambiguous: 0.05 }],
    key: [key, { [key]: 0.9, none: 0.05 }],
  });
  const h = harness({
    observations: { p1: [observation()] },
    script: [press('ArrowRight'), press('ArrowLeft'), { done: 0.9 }],
  });
  const r = await h.call({ goal: 'r17-different-keys goal', step: 'press the arrow right key' });
  assert.equal(r.status, 'done', `a different key is a different act, never a repeat: got ${r.status}/${r.reason}`);
  const acts = h.driver.actCalls();
  assert.equal(acts.length, 2, 'the second press with a different key executes');
  assert.equal(acts[1].value, 'ArrowLeft');
});

test('T-scroll carries a signal and repeat scroll bounces', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] })],
  });
  const r = await h.call({ goal: 'r17-scroll-signal goal', steps: ['scroll the list'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'no-progress', `got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().length, 1, 'the second no-effect scroll never acts');
});

test('T-scroll shadow: click twice, scroll, click', async () => {
  // "click the button 3 times": three page-changing clicks with a scroll
  // between click2 and click3. The count evidence must anchor on the click
  // run ACROSS the scroll (r17 D2 skip) — step_done stays at 0.3 throughout,
  // so the count is the only advance path, and the run only reaches 3 AFTER
  // the scroll (r4's walk crosses it: click3 is not yet acted).
  const obsAt = (n: string): Observation => observation({ text: `${n} state` });
  const click = CS({ target: ['e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 }] });
  const scroll = CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] });
  const low = { done: 0.05, blocked: 0.05, login: 0.05, error: 0.05, irreversible: 0.05, step_done: 0.3, ready: 0.95, right_page: 0.95 };
  const h = harness({
    observations: { p1: [obsAt('a'), obsAt('b'), obsAt('c'), obsAt('d'), obsAt('e')] },
    script: [click, click, scroll, click, low],
  });
  const r = await h.call({ goal: 'r17-scroll-shadow goal', steps: ['click the button 3 times'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[4].countEvidence, 3, 'the click run anchors across the scroll');
  assert.equal(h.driver.actCalls().length, 4, 'click, click, scroll, click — no further acts');
});

test('T-count-met advances on scroll evidence', async () => {
  const withGroups = (n: number, text: string): Observation =>
    observation({ text, repeatedGroups: [{ signature: 'div.item', count: n }] });
  const r1 = CS({
    action: ['scroll', { scroll: 0.9, none: 0.05 }],
    target: ['none', { none: 0.9, ambiguous: 0.05 }],
    count_met: 0.3,
  });
  const r2 = {
    done: 0.05, blocked: 0.05, login: 0.05, error: 0.05, irreversible: 0.05,
    step_done: 0.05, ready: 0.95, right_page: 0.95, count_met: 0.9,
    action: ['scroll', { scroll: 0.9, none: 0.05 }] as [string, Record<string, number>],
    target: ['none', { none: 0.9, ambiguous: 0.05 }] as [string, Record<string, number>],
  };
  const h = harness({
    observations: { p1: [withGroups(1, 'one item'), withGroups(2, 'two items')] },
    script: [r1, r2, CS(), ADV()],
  });
  const result = await h.call({
    goal: 'r17-count-scroll goal',
    steps: ['scroll until the page shows at least 3 item cards', 'click the button'],
  });
  assert.equal(result.status, 'done', `expected done, got ${result.status}/${result.reason}`);
  assert.equal('count_met' in (h.requests[0].questions as Record<string, unknown>), true, 'the count question rides the clause request');
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[1].countMetP, 0.9);
  assert.equal(rounds[1].countEvidence, 3, 'the clause advanced on count evidence, not stepDone drift');
  const ops = h.driver.actCalls().map((a) => a.op);
  assert.deepEqual(ops, ['scroll', 'click']);
});

test('T-count-met advances with zero scrolls when the page already has them', async () => {
  const loaded = observation({ text: 'all items', repeatedGroups: [{ signature: 'div.item', count: 3 }] });
  const h = harness({
    observations: { p1: [loaded] },
    script: [
      CS({
        action: ['scroll', { scroll: 0.9, none: 0.05 }],
        target: ['none', { none: 0.9, ambiguous: 0.05 }],
        count_met: 0.9,
      }),
      CS(),
      ADV(),
    ],
  });
  const r = await h.call({
    goal: 'r17-count-zero goal',
    steps: ['scroll until at least 3 items show', 'click the button'],
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal('count_met' in (h.requests[0].questions as Record<string, unknown>), true);
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[0].countEvidence, 3, 'advanced on round 1 with the groups already meeting N');
  assert.equal(rounds[0].countMetP, 0.9);
  const ops = h.driver.actCalls().map((a) => a.op);
  assert.deepEqual(ops, ['click'], 'zero scroll acts — the page already showed the count');
});

test('T-count-met alone without scroll or groups does not advance', async () => {
  const h = harness({
    observations: { p1: [observation({ repeatedGroups: [{ signature: 'div.item', count: 1 }] })] },
    script: [
      CS({
        action: ['scroll', { scroll: 0.9, none: 0.05 }],
        target: ['none', { none: 0.9, ambiguous: 0.05 }],
        count_met: 0.9,
      }),
    ],
  });
  const r = await h.call({ goal: 'r17-count-alone goal', steps: ['scroll until at least 3 items show'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'no-progress', `got ${r.status}/${r.reason}`);
  const rounds = h.records[0].phases?.rounds ?? [];
  for (const round of rounds) assert.equal('countEvidence' in round, false, 'a high count_met alone never advances');
});

test('T-count question is never asked without a parsed count', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] })],
  });
  await h.call({ goal: 'r17-count-absent goal', steps: ['scroll down'] });
  assert.ok(h.requests.length >= 1);
  for (const req of h.requests) {
    assert.equal('count_met' in (req.questions as Record<string, unknown>), false, 'no count word, no count_met question');
  }
});

// r17c (D-A): a wheel that moves the viewport but appends nothing yet must
// read 'page changed' — the scrollY suffix in the targetless signal — so the
// no-progress guard stops killing the second scroll round of every call.
test('T-scroll-y: a moved viewport is scroll evidence', async () => {
  const h = harness({
    observations: { p1: [observation({ scrollY: 0 }), observation({ scrollY: 600 })] },
    script: [
      CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] }),
      CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] }),
      ADV(),
    ],
  });
  const r = await h.call({ goal: 'r17c-scroll-y goal', steps: ['scroll down'] });
  const ops = h.driver.actCalls().map((a) => a.op);
  assert.deepEqual(ops, ['scroll', 'scroll'], `a moved viewport lets the second scroll act: got ${JSON.stringify(ops)}`);
  assert.notEqual(`${r.status}/${r.reason}`, 'fallback/no-progress', `a moved viewport must not bounce no-progress: got ${r.status}/${r.reason}`);
});

// r17c (D-A): the moved-viewport evidence feeds hasScrollEvidence, so the
// count_met advance fires even when repeatedGroups are still below N (only
// the scroll-evidence arm can advance here).
test('T-scroll-y feeds count evidence on a moved viewport', async () => {
  const withGroups = (n: number, scrollY: number): Observation =>
    observation({ text: 'one item', scrollY, repeatedGroups: [{ signature: 'div.item', count: n }] });
  const r1 = CS({
    action: ['scroll', { scroll: 0.9, none: 0.05 }],
    target: ['none', { none: 0.9, ambiguous: 0.05 }],
    count_met: 0.3,
  });
  const r2 = {
    done: 0.05, blocked: 0.05, login: 0.05, error: 0.05, irreversible: 0.05,
    step_done: 0.05, ready: 0.95, right_page: 0.95, count_met: 0.9,
    action: ['scroll', { scroll: 0.9, none: 0.05 }] as [string, Record<string, number>],
    target: ['none', { none: 0.9, ambiguous: 0.05 }] as [string, Record<string, number>],
  };
  const h = harness({
    observations: { p1: [withGroups(1, 0), withGroups(2, 600)] },
    script: [r1, r2, CS(), ADV()],
  });
  const result = await h.call({
    goal: 'r17c-scroll-y-count goal',
    steps: ['scroll until at least 3 items show', 'click the button'],
  });
  assert.equal(result.status, 'done', `expected done, got ${result.status}/${result.reason}`);
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[1].countEvidence, 3, 'the clause advanced on the moved-viewport scroll evidence');
  const ops = h.driver.actCalls().map((a) => a.op);
  assert.deepEqual(ops, ['scroll', 'click']);
});

// r17c (D-A): guard semantics otherwise unchanged — an unchanged viewport
// with no growth still reads 'no visible change' and still bounces. This pin
// is NOT a KB leg: flipping KB_SCROLL_SIGNAL_Y changes nothing here.
test('T-scroll-y unchanged viewport still bounces', async () => {
  const h = harness({
    observations: { p1: [observation({ scrollY: 0 }), observation({ scrollY: 0 })] },
    script: [CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] })],
  });
  const r = await h.call({ goal: 'r17c-scroll-y-stuck goal', steps: ['scroll the list'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'no-progress', `got ${r.status}/${r.reason}`);
  assert.deepEqual(h.driver.actCalls().map((a) => a.op), ['scroll'], 'the second no-effect scroll never acts');
});

test('T-count question is never asked on wingman_do', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] })],
  });
  await h.callDo({ goal: 'r17-count-wingman goal: scroll until at least 3 items show' });
  assert.ok(h.requests.length >= 1);
  for (const req of h.requests) {
    assert.equal('count_met' in (req.questions as Record<string, unknown>), false, 'C9: wingman_do never carries count_met');
  }
});

// ---- dialogs answered per the step (r17 D5) ----

test('T-dialog answered accept per the step', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV()],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Really remove?' };
  const r = await h.call({ goal: 'r17-dialog-accept goal', steps: ['click Remove and accept the dialog'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const answers = answerDialogEvents(h);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].pageId, 'p1');
  assert.equal(answers[0].accept, true);
  assert.equal(h.records[0].phases?.rounds[0].dialog, 'accept');
  assert.equal(h.driver.actCalls().length, 1);
});

test('T-dialog answered dismiss', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV()],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Really remove?' };
  const r = await h.call({ goal: 'r17-dialog-dismiss goal', steps: ['click Remove and cancel the dialog'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const answers = answerDialogEvents(h);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].accept, false);
});

test('T-alert is always accepted', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV()],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'alert', message: 'Boom' };
  const r = await h.call({ goal: 'r17-dialog-alert goal', steps: ['click Show alert'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const answers = answerDialogEvents(h);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].accept, true);
});

test('T-confirm without a dialog word stays blocked', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS()],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Really remove?' };
  const r = await h.call({ goal: 'r17-dialog-plain goal', steps: ['click the Remove item button'] });
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'dialog-open');
  assert.equal(answerDialogEvents(h).length, 0, 'the loop never guesses a dialog outcome');
  assert.equal(r.steps, 1, 'the executed act still enters history (r15 D4)');
});

test('T-prompt is never answered', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS()],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'prompt', message: 'Name?' };
  const r = await h.call({ goal: 'r17-dialog-prompt goal', steps: ['click Ask name and accept the dialog'] });
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'dialog-open');
  assert.equal(answerDialogEvents(h).length, 0, 'the loop has no text to give a prompt');
});

test('T-both words in the step stay blocked', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS()],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Really?' };
  const r = await h.call({ goal: 'r17-dialog-both goal', steps: ['click Remove and accept or cancel the dialog'] });
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'dialog-open');
  assert.equal(answerDialogEvents(h).length, 0);
});

test('T-second dialog in one act ends blocked', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS()],
  });
  h.driver.dialogOnNextAct = [
    { pageId: 'p1', type: 'confirm', message: 'First' },
    { pageId: 'p1', type: 'confirm', message: 'Second' },
  ];
  const r = await h.call({ goal: 'r17-dialog-cascade goal', steps: ['click Remove and accept the dialog'] });
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'dialog-open');
  const answers = answerDialogEvents(h);
  assert.equal(answers.length, 1, 'at most one dialog is answered per act (C4)');
  assert.equal(answers[0].accept, true);
});

test('T-round-top dialog answered then round continues', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS(), ADV()],
  });
  h.driver.dialogOnNextObserve = { pageId: 'p1', type: 'confirm', message: 'Really?' };
  const r = await h.call({ goal: 'r17-dialog-roundtop goal', steps: ['accept the dialog'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const answers = answerDialogEvents(h);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].accept, true);
  assert.equal(h.records[0].phases?.rounds[0].dialog, 'accept');
  assert.equal(h.driver.actCalls().length, 1, 'the round after the answer acts normally');
});

test('T-answerDialog failure ends blocked', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS()],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Really remove?' };
  h.driver.failNextAnswer = new Error('nope');
  const r = await h.call({ goal: 'r17-dialog-fail goal', steps: ['click Remove and accept the dialog'] });
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'dialog-open');
  assert.equal(answerDialogEvents(h).length, 1, 'the answer was attempted');
});

// ---- login suppression (r17 D6) ----

test('T-login suppressed by named bindings', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ login: 0.9 }), ADV(), CS(), ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  const r = await h.call({
    goal: 'r17-login-bindings goal',
    steps: ['sign in with the values named user and pass', 'click the button'],
    values: { user: 'secret-user', pass: 'secret-pass' },
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(h.records[0].phases?.rounds[0].loginSuppressed, true, 'the bindings arm suppressed the login read');
  assert.equal(h.driver.actCalls().length, 2, 'the round proceeded to act under suppression');
});

test('T-login suppressed on progress', async () => {
  const progressed = observation({ text: 'credentials accepted state' });
  const h = harness({
    observations: { p1: [observation(), progressed] },
    script: [
      CS(),
      CS({ login: 0.9, action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }] }),
      ADV(),
      ADV(),
    ],
    config: { policy: { mode: 'enforce' } },
  });
  const r = await h.call({
    goal: 'r17-login-progress goal',
    steps: ['enter the credentials', 'click the button'],
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(h.records[0].phases?.rounds[1].loginSuppressed, true, 'the progress arm suppressed the login read');
});

test('T-login suppressed on resume', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [{ login: 0.9 }, CS({ login: 0.9 }), ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  const r1 = await h.call({ goal: 'r17-login-resume goal', steps: ['enter the credentials'] });
  assert.equal(r1.status, 'login', `got ${r1.status}/${r1.reason}`);
  const r2 = await h.call({ goal: 'r17-login-resume goal', steps: ['enter the credentials'] });
  assert.equal(r2.status, 'done', `the resumed cursor suppresses the login page once: got ${r2.status}/${r2.reason}`);
  assert.equal(h.records[1].phases?.rounds[0].loginSuppressed, true, 'the resume arm (chain memory loginSeen) suppressed it');
});

test('T-login unsuppressed without bindings or progress', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [{ login: 0.9 }],
    config: { policy: { mode: 'enforce' } },
  });
  const r = await h.call({ goal: 'r17-login-plain goal', steps: ['click the button'] });
  assert.equal(r.status, 'login');
  assert.equal(r.reason, 'login-page');
  assert.equal('loginSuppressed' in (h.records[0].phases?.rounds[0] ?? {}), false);
});

test('T-login suppressed on wingman_do via the goal', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [CS({ login: 0.9 }), { done: 0.9 }],
    config: { policy: { mode: 'enforce' } },
  });
  const r = await h.callDo({
    goal: 'r17-login-wingman goal: sign in with the values named user and pass',
    values: { user: 'secret-user', pass: 'secret-pass' },
  });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(h.records[0].phases?.rounds[0].loginSuppressed, true, 'C2: the goal text feeds the bindings arm for wingman_do');
});

test('T-advance resets loginSeen', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    // call 1 ends login on clause 1 (memory stores loginSeen);
    // call 2: suppressed round 1, acts, advances (reset), then clause 2
    // reads login fresh and ends login — the flag is per-clause.
    script: [{ login: 0.9 }, CS({ login: 0.9 }), ADV(), { login: 0.9 }],
    config: { policy: { mode: 'enforce' } },
  });
  await h.call({ goal: 'r17-login-reset goal', steps: ['enter the credentials', 'click the button'] });
  const r2 = await h.call({ goal: 'r17-login-reset goal', steps: ['enter the credentials', 'click the button'] });
  assert.equal(r2.status, 'login', `clause 2 must read login fresh after the advance: got ${r2.status}/${r2.reason}`);
  const rounds = h.records[1].phases?.rounds ?? [];
  assert.equal(rounds[0].loginSuppressed, true, 'round 1 suppressed via the resume arm');
  assert.equal('loginSuppressed' in (rounds[2] ?? {}), false, 'clause 2 was not suppressed');
});

// ---- ready-gate split (r17 C11) ----

test('T-ready gate skipped for scroll', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [
      CS({ action: ['scroll', { scroll: 0.9, none: 0.05 }], target: ['none', { none: 0.9, ambiguous: 0.05 }], ready: 0.1 }),
      ADV(),
    ],
  });
  const r = await h.call({ goal: 'r17-ready-scroll goal', steps: ['scroll until at least 3 items show'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls()[0].op, 'scroll', 'a not-ready page never bounces a scroll-until clause');
  assert.equal(h.driver.actCalls().some((a) => a.op === 'wait'), false);
});

test('T-ready gate still applies to press', async () => {
  const h = harness({
    observations: { p1: [observation()] },
    script: [PRESS(0.9, 'Enter', { ready: 0.1 })],
  });
  await h.call({ goal: 'r17-ready-press goal', steps: ['press Enter to submit'] });
  assert.equal(h.driver.actCalls()[0].op, 'wait', 'press keeps the ready gate (R8) — it acts on the current page');
});

// ---- r24 (.build-r24-spec.md) ----

const r24Rounds = (h: Harness) => h.records[h.records.length - 1].phases!.rounds;
const R24_NONE_ROUND = (sd: number): SeqEntry =>
  CS({ step_done: sd, target: ['none', { none: 0.45, e1: 0.3, ambiguous: 0.2 }] });
const cart0 = observation({
  url: 'https://example.com/inventory',
  title: 'Inventory',
  elements: [el({ id: 'e1', path: '#add', name: 'Add to cart', fingerprint: { tag: 'button', role: 'button', name: 'Add to cart', x: 0, y: 0 } })],
  text: 'cart 0',
});
const cart1 = observation({
  url: 'https://example.com/inventory',
  title: 'Inventory',
  elements: [el({ id: 'e1', path: '#remove', name: 'Remove', fingerprint: { tag: 'button', role: 'button', name: 'Remove', x: 0, y: 0 } })],
  text: 'cart 1',
});

test('T-r24-samedoc: a same-document landed own click advances at step_done 0.3 with no page error', async () => {
  const h = harness({
    observations: { p1: [cart0, cart1, cart1] },
    script: [CS(), R24_NONE_ROUND(0.3), R24_NONE_ROUND(0.3)],
  });
  const r = await h.call({ goal: 'r24-samedoc goal', steps: ['add the first listed product to the cart'], values: { first: 'Wing' } });
  assert.equal(r.status, 'done');
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
  assert.equal(r24Rounds(h)[1].sameDocEvidence, true);
  assert.equal(r24Rounds(h)[1].kind, 'advance');
});

test('T-r24-samedoc-guards: errorP 0.25, a second clause click, a named binding or step_done 0.29 keep the same-document bar shut', async () => {
  const noEvidence = (h: Harness) => assert.equal(r24Rounds(h).filter((x) => x.sameDocEvidence !== undefined).length, 0);
  const steps = ['add the first listed product to the cart'];
  // (a) errorP 0.25 is not under the strict error gate.
  const a = harness({
    observations: { p1: [cart0, cart1, cart1] },
    script: [CS(), CS({ error: 0.25, step_done: 0.4, target: ['none', { none: 0.45, e1: 0.3, ambiguous: 0.2 }] }), CS({ error: 0.25, step_done: 0.4, target: ['none', { none: 0.45, e1: 0.3, ambiguous: 0.2 }] })],
  });
  const ra = await a.call({ goal: 'r24-samedoc-guards goal a', steps, values: { first: 'Wing' } });
  assert.equal(ra.status, 'fallback');
  noEvidence(a);
  // (b) two different effective clicks on the clause.
  const cart1b = observation({
    url: 'https://example.com/inventory',
    title: 'Inventory',
    elements: [el({ id: 'e2', path: '#checkout', name: 'Checkout', fingerprint: { tag: 'button', role: 'button', name: 'Checkout', x: 0, y: 0 } })],
    text: 'cart 1',
  });
  const cart2 = observation({ url: 'https://example.com/inventory', title: 'Inventory', elements: [cart1b.elements[0]], text: 'cart 2' });
  const b = harness({
    observations: { p1: [cart0, cart1b, cart2, cart2] },
    script: [
      CS(),
      CS({ step_done: 0.1, target: ['e2', { e2: 0.9, none: 0.05, ambiguous: 0.05 }] }),
      CS({ step_done: 0.4, target: ['none', { none: 0.45, e1: 0.3, ambiguous: 0.2 }] }),
      CS({ step_done: 0.4, target: ['none', { none: 0.45, e1: 0.3, ambiguous: 0.2 }] }),
    ],
  });
  const rb = await b.call({ goal: 'r24-samedoc-guards goal b', steps, values: { first: 'Wing' } });
  assert.equal(rb.status, 'fallback');
  assert.equal(b.driver.actCalls().filter((x) => x.op === 'click').length, 2);
  noEvidence(b);
  // (c) a clause that names a value.
  const c = harness({
    observations: { p1: [cart0, cart1, cart1] },
    script: [CS(), R24_NONE_ROUND(0.4), R24_NONE_ROUND(0.4)],
  });
  const rc = await c.call({ goal: 'r24-samedoc-guards goal c', steps: ['add the value named item to the cart'], values: { item: 'blue shirt' } });
  assert.equal(rc.status, 'fallback');
  noEvidence(c);
  // (d) step_done under the bar.
  const d = harness({
    observations: { p1: [cart0, cart1, cart1] },
    script: [CS(), R24_NONE_ROUND(0.29), R24_NONE_ROUND(0.29)],
  });
  const rd = await d.call({ goal: 'r24-samedoc-guards goal d', steps, values: { first: 'Wing' } });
  assert.equal(rd.status, 'fallback');
  noEvidence(d);
  // (e) the click LEFT the document (two bindings by substring, so only R1's
  // !leftDocument keeps it shut: navAdvance needs stepBindingCount <= 1).
  const X = R24_NONE_ROUND(0.35);
  const e = harness({
    observations: { p1: [hub, formPage, formPage, formPage] },
    script: [CS(), X, X, X],
  });
  const re = await e.call({ goal: 'r24-samedoc-guards goal e', steps: ['open the user and pass page'], values: { user: 'u1', pass: 'p1' } });
  assert.equal(re.status, 'fallback');
  noEvidence(e);
});

test('T-r24-finalnav: a final clause whose one landed own click left the document ends done at step_done 0.25', async () => {
  const X = CS({ step_done: 0.25, target: ['none', { none: 0.5, ambiguous: 0.3 }] });
  const h = harness({
    observations: { p1: [hub, formPage, formPage] },
    script: [CS(), X, X],
  });
  const r = await h.call({ goal: 'r24-finalnav goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'done');
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
  assert.equal(r24Rounds(h)[1].finalNavEvidence, true);
});

test('T-r24-finalnav-second-click: a final-clause landing after a second click on the clause does not end done', async () => {
  const landing = observation({
    url: 'https://example.com/form/404',
    title: '404',
    elements: [el({ id: 'e1', path: '#here', tag: 'a', role: 'link', name: 'here', fingerprint: { tag: 'a', role: 'link', name: 'here', x: 0, y: 0 } })],
    text: '404 page',
  });
  const back2 = observation({ url: 'https://example.com/codes', title: 'Codes', text: 'codes again' });
  const h = harness({
    observations: { p1: [hub, landing, back2, back2] },
    script: [
      CS(),
      CS({ step_done: 0.1 }),
      CS({ step_done: 0.45, target: ['none', { none: 0.9 }] }),
      CS({ step_done: 0.45, target: ['none', { none: 0.9 }] }),
    ],
  });
  const r = await h.call({ goal: 'r24-finalnav-second goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'fallback');
  assert.equal(h.driver.actCalls().filter((x) => x.op === 'click').length, 2);
  assert.equal(r24Rounds(h).filter((x) => x.finalNavEvidence !== undefined).length, 0);
});

const menuEl = el({ id: 'e1', path: '#menu', name: 'Menu', fingerprint: { tag: 'button', role: 'button', name: 'Menu', x: 0, y: 0 } });
const openEl = el({ id: 'e2', path: '#open', name: 'Open panel', fingerprint: { tag: 'button', role: 'button', name: 'Open panel', x: 0, y: 0 } });
const menuClosed = observation({ elements: [menuEl], text: 'menu' });
const menuOpen = observation({ elements: [menuEl, openEl], text: 'menu open' });
const menuOpened = observation({ elements: [menuEl, openEl], text: 'panel opened' });

test('T-r24-hover: a hover clause whose hover changed the page advances at step_done 0.5', async () => {
  const h = harness({
    observations: { p1: [menuClosed, menuOpen, menuOpen, menuOpened] },
    script: [
      CS({ action: ['hover', { hover: 0.95, none: 0.03 }] }),
      CS({ step_done: 0.6, action: ['hover', { hover: 0.5, click: 0.4 }], target: ['e2', { e2: 0.74, e1: 0.22 }] }),
      CS({ target: ['e2', { e2: 0.95, none: 0.03 }] }),
      ADV(),
    ],
  });
  const r = await h.call({ goal: 'r24-hover goal', steps: ['hover over the Menu button', 'click the Open panel button'] });
  assert.equal(r.status, 'done');
  assert.deepEqual(actsOf(h), [['hover', 'e1', undefined], ['click', 'e2', undefined]]);
  assert.equal(r24Rounds(h)[1].hoverEvidence, true);
});

test('T-r24-hover-gate: a hover act under a clause that does not name hover never advances on hover evidence', async () => {
  const none = () => CS({ step_done: 0.6, target: ['none', { none: 0.95 }] });
  const a = harness({
    observations: { p1: [menuClosed, menuOpen, menuOpen] },
    script: [CS({ action: ['hover', { hover: 0.95, none: 0.03 }] }), none(), none()],
  });
  const ra = await a.call({ goal: 'r24-hover-gate goal a', steps: ['open the Menu'] });
  assert.equal(ra.status, 'fallback');
  assert.equal(r24Rounds(a).filter((x) => x.hoverEvidence !== undefined).length, 0);
  // Leg B: the hover read 'no visible change'.
  const b = harness({
    observations: { p1: [menuClosed, menuClosed, menuClosed] },
    script: [CS({ action: ['hover', { hover: 0.95, none: 0.03 }] }), none(), none()],
  });
  const rb = await b.call({ goal: 'r24-hover-gate goal b', steps: ['hover over the Menu button'] });
  assert.equal(rb.status, 'fallback');
  assert.equal(r24Rounds(b).filter((x) => x.hoverEvidence !== undefined).length, 0);
});

// ---- r24 WP3: the press focus-sum commit ----

const todoEl = el({
  id: 'e1',
  path: '#todo',
  tag: 'input',
  role: 'textbox',
  name: 'New todo',
  editable: true,
  state: { disabled: false, filled: true },
  fingerprint: { tag: 'input', role: 'textbox', name: 'New todo', x: 0, y: 0 },
});
const todoFocus = { path: '#todo', role: 'textbox', name: 'New todo' };
const todoPage = observation({ elements: [todoEl], focus: todoFocus, text: 'todos' });
const todoAdded = observation({ elements: [todoEl], focus: todoFocus, text: 'todos item1' });
const splitNone = (): SeqEntry =>
  PRESS(0.5, 'Enter', { target: ['none', { none: 0.5, e1: 0.47, ambiguous: 0.03 }] });

test('T-r24-pressfocus: a press split between none and the focused field commits targetless', async () => {
  const a = harness({ observations: { p1: [todoPage, todoAdded] }, script: [splitNone(), ADV()] });
  const ra = await a.call({ goal: 'r24-pressfocus goal a', steps: ['press Enter to confirm'] });
  assert.equal(ra.status, 'done', `leg a: expected done, got ${ra.status}/${ra.reason}`);
  assert.deepEqual(actsOf(a), [['press', null, 'Enter']]);
  assert.equal(r24Rounds(a)[0].pressFocusSum, true);
  const b = harness({
    observations: { p1: [todoPage, todoAdded] },
    script: [PRESS(0.5, 'Enter', { target: ['e1', { e1: 0.52, none: 0.45, ambiguous: 0.03 }] }), ADV()],
  });
  const rb = await b.call({ goal: 'r24-pressfocus goal b', steps: ['press Enter to confirm'] });
  assert.equal(rb.status, 'done', `leg b: expected done, got ${rb.status}/${rb.reason}`);
  assert.deepEqual(actsOf(b), [['press', null, 'Enter']]);
  assert.equal(r24Rounds(b)[0].pressFocusSum, true);
  // Leg c: the legacy single-step entry.
  const c = harness({ observations: { p1: [todoPage, todoAdded] }, script: [splitNone(), { done: 0.9 }] });
  const rc = await c.call({ goal: 'r24-pressfocus goal c', step: 'press Enter to confirm' });
  assert.equal(rc.status, 'done', `leg c: expected done, got ${rc.status}/${rc.reason}`);
  assert.deepEqual(actsOf(c), [['press', null, 'Enter']]);
});

test('T-r24-pressfocus-guards: no focus, a non-editable focus or a third-element choice keeps the press uncommitted', async () => {
  const pressActs = (h: Harness) => h.driver.actCalls().filter((x) => x.op === 'press').length;
  const run = async (name: string, obs: Observation, script: SeqEntry[]) => {
    const h = harness({ observations: { p1: [obs] }, script });
    const r = await h.call({ goal: `r24-pressfocus-guards goal ${name}`, steps: ['press Enter to confirm'] });
    assert.equal(r.status, 'fallback', `leg ${name}: expected fallback, got ${r.status}/${r.reason}`);
    assert.equal(pressActs(h), 0, `leg ${name}: no press act`);
  };
  // (a) no focus
  await run('a', observation({ elements: [todoEl], text: 'todos' }), [splitNone()]);
  // (b) focus on a non-editable button
  const goEl = el({ id: 'e1', path: '#go', name: 'Go', editable: false });
  await run('b', observation({ elements: [goEl], focus: { path: '#go', role: 'button', name: 'Go' }, text: 'todos' }), [splitNone()]);
  // (c) a third element is the choice
  const sendEl = el({ id: 'e2', path: '#send', name: 'Send', fingerprint: { tag: 'button', role: 'button', name: 'Send', x: 0, y: 0 } });
  await run('c', observation({ elements: [todoEl, sendEl], focus: todoFocus, text: 'todos' }), [
    PRESS(0.5, 'Enter', { target: ['e2', { e2: 0.5, none: 0.45 }] }),
  ]);
  // (d) the sum is below the 0.7 takeover threshold
  await run('d', todoPage, [PRESS(0.4, 'Enter', { target: ['none', { none: 0.4, e1: 0.25, ambiguous: 0.35 }] })]);
  // (e) wingman_do keeps its own bar: the focus-sum never fires there
  for (const n of ['e1', 'e2']) {
    const h = harness({
      observations: { p1: [todoPage] },
      script: [PRESS(0.3, 'Enter', { target: ['none', { none: 0.3, e1: 0.25, ambiguous: 0.4 }] })],
    });
    await h.callDo({ goal: `r24-pressfocus-guards goal ${n}` });
    assert.equal(pressActs(h), 0, `leg ${n}: wingman_do never focus-sum commits`);
  }
  // (f) wingman_do with a sum >= 0.7 (none 0.4 is under its own 0.5 press-none bar): still no targetless press
  {
    const h = harness({
      observations: { p1: [todoPage] },
      script: [PRESS(0.4, 'Enter', { target: ['none', { none: 0.4, e1: 0.35, ambiguous: 0.25 }] })],
    });
    await h.callDo({ goal: 'r24-pressfocus-guards goal f' });
    assert.equal(pressActs(h), 0, 'leg f: wingman_do never focus-sum commits at a 0.75 sum');
  }
});

// ---- r24 WP5: verb coercion ----

const cbLinkEl = el({ id: 'e2', path: '#cb', tag: 'a', role: 'link', name: 'Checkboxes', fingerprint: { tag: 'a', role: 'link', name: 'Checkboxes', x: 0, y: 0 } });
const cbHub = observation({ url: 'https://example.com/', elements: [cbLinkEl] });
const cbPage = observation({ url: 'https://example.com/checkboxes', text: 'checkboxes' });

test('T-r24-coerce: a check decided on a committed link acts as click', async () => {
  const h = harness({
    observations: { p1: [cbHub, cbPage] },
    script: [CS({ action: ['check', { check: 0.53, click: 0.4 }], target: ['e2', { e2: 0.91, none: 0.09 }] }), ADV()],
  });
  const r = await h.call({ goal: 'r24-coerce goal', steps: ['open Checkboxes'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h), [['click', 'e2', undefined]]);
  assert.equal(r24Rounds(h)[0].verbCoerced, true);
});

test('T-r24-coerce-checkbox: a check on a checkbox stays a check', async () => {
  const box = el({
    id: 'e1',
    path: '#box',
    tag: 'input',
    role: 'checkbox',
    name: 'Accept',
    state: { disabled: false, checked: false },
    fingerprint: { tag: 'input', role: 'checkbox', name: 'Accept', x: 0, y: 0 },
  });
  const before = observation({ elements: [box], text: 'form' });
  const after = observation({
    elements: [el({ ...box, state: { disabled: false, checked: true } })],
    text: 'form checked',
  });
  const h = harness({
    observations: { p1: [before, after] },
    script: [CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['e1', { e1: 0.95, none: 0.03 }] }), ADV()],
  });
  const r = await h.call({ goal: 'r24-coerce-checkbox goal', steps: ['check the Accept box'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h), [['check', 'e1', undefined]]);
  assert.equal(r24Rounds(h)[0].verbCoerced, undefined);
});

test('T-r24-coerce-guards: only check/uncheck on a link or button, with click offered, coerces', async () => {
  // (a) uncheck on a button coerces too.
  const btn = el({ id: 'e3', path: '#tg', name: 'Toggle', fingerprint: { tag: 'button', role: 'button', name: 'Toggle', x: 0, y: 0 } });
  const a = harness({
    observations: { p1: [observation({ elements: [btn], text: 'tg' }), observation({ elements: [btn], text: 'tg done' })] },
    script: [CS({ action: ['uncheck', { uncheck: 0.55, click: 0.4 }], target: ['e3', { e3: 0.9, none: 0.08 }] }), ADV()],
  });
  const ra = await a.call({ goal: 'r24-coerce-guards goal a', steps: ['toggle it'] });
  assert.equal(ra.status, 'done', `leg a: expected done, got ${ra.status}/${ra.reason}`);
  assert.deepEqual(actsOf(a), [['click', 'e3', undefined]]);
  assert.equal(r24Rounds(a)[0].verbCoerced, true);
  // (b) another verb on a link is never rewritten to click.
  const b = harness({
    observations: { p1: [cbHub, cbHub] },
    script: [CS({ action: ['hover', { hover: 0.9, click: 0.05 }], target: ['e2', { e2: 0.91, none: 0.09 }] }), ADV()],
  });
  await b.call({ goal: 'r24-coerce-guards goal b', steps: ['hover Checkboxes'] });
  assert.deepEqual(actsOf(b).map((x) => x[0]), ['hover']);
  assert.equal(r24Rounds(b)[0].verbCoerced, undefined);
  // (c) a driver that does not offer click never gets the rewrite.
  const c = harness({
    observations: { p1: [cbHub, cbPage, cbPage] },
    script: [
      CS({ action: ['check', { check: 0.53, none: 0.4 }], target: ['e2', { e2: 0.91, none: 0.09 }] }),
      CS({ action: ['check', { check: 0.53, none: 0.4 }], target: ['e2', { e2: 0.91, none: 0.09 }] }),
      ADV(),
    ],
  });
  c.driver.ops = (OPS as readonly Op[]).filter((o) => o !== 'click') as never;
  await c.call({ goal: 'r24-coerce-guards goal c', steps: ['open Checkboxes'] });
  assert.equal(actsOf(c).filter((x) => x[0] === 'click').length, 0);
  assert.equal(r24Rounds(c).filter((x) => x.verbCoerced !== undefined).length, 0);
});

// ---- r24 WP7: one more stuck back when the target is two pages back ----

const stuckDeep = observation({ url: 'https://example.com/a/b', text: 'deep page' });
const stuckMid = observation({ url: 'https://example.com/a', text: 'mid page' });
const stuckTop = observation({ url: 'https://example.com/top', text: 'top page' });

test('T-r24-stuck2: a landed stuck back on a page that still lacks the target allows one more stuck back', async () => {
  const h = harness({
    observations: { p1: [stuckDeep, stuckDeep, stuckDeep, stuckMid, stuckMid, hub, formPage] },
    script: [NONE(), NONE(), STUCK('back'), NONE(), CS(), ADV()], // r24c F4: the second stuck round goes back without an ask
  });
  const r = await h.call({ goal: 'r24-stuck2 goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h), [['back', null, undefined], ['back', null, undefined], ['click', 'e1', undefined]]);
  assert.equal(stuckReqs(h).length, 1); // r24c F4: was 2
  assert.equal(r24Rounds(h)[4].stuckSecond, true);
});

test('T-r24-stuck2-limits: an unchanged stuck back or a used second stuck bounces without another stuck ask', async () => {
  // (a) the first back did not land (same page): no second stuck round.
  const a = harness({
    observations: { p1: [stuckDeep, stuckDeep, stuckDeep, stuckDeep, stuckDeep] },
    script: [NONE(), NONE(), STUCK('back'), NONE(), STUCK('back')],
  });
  const ra = await a.call({ goal: 'r24-stuck2-limits goal a', steps: ['open the Form page'] });
  assert.equal(ra.status, 'fallback');
  assert.equal(ra.step_review?.why, 'no-match');
  assert.equal(stuckReqs(a).length, 1, 'leg a: one stuck ask');
  assert.equal(actsOf(a).filter((x) => x[0] === 'back').length, 1, 'leg a: one back');
  // (b) a third stuck round never starts.
  const b = harness({
    observations: { p1: [stuckDeep, stuckDeep, stuckDeep, stuckMid, stuckMid, stuckTop, stuckTop, stuckTop] },
    script: [NONE(), NONE(), STUCK('back'), NONE(), NONE()], // r24c F4: the second stuck round goes back without an ask
  });
  const rb = await b.call({ goal: 'r24-stuck2-limits goal b', steps: ['open the Form page'] });
  assert.equal(rb.status, 'fallback');
  assert.equal(rb.step_review?.why, 'no-match');
  assert.equal(stuckReqs(b).length, 1, 'leg b: one stuck ask');
  assert.equal(actsOf(b).filter((x) => x[0] === 'back').length, 2, 'leg b: exactly two backs');
});

test('T-r24-stuck2-reset: a clause that advanced gets its own second stuck round', async () => {
  const z1 = observation({ url: 'https://example.com/z/y', text: 'z deep page' });
  const z2 = observation({ url: 'https://example.com/z', text: 'z mid page' });
  const h = harness({
    observations: { p1: [stuckDeep, stuckDeep, stuckDeep, stuckMid, stuckMid, hub, formPage, formPage, formPage, formPage, z1, z1, z2] },
    script: [NONE(), NONE(), STUCK('back'), NONE(), CS(), ADV(), NONE(), NONE(), STUCK('back'), NONE(), NONE()], // r24c F4: the second stuck round goes back without an ask
  });
  const r = await h.call({ goal: 'r24-stuck2-reset goal', steps: ['open the Form page', 'open the Check page'] });
  assert.equal(r.status, 'fallback');
  assert.equal(stuckReqs(h).length, 2, `clause 1 gets its own two stuck rounds (${r.status}/${r.reason})`); // r24c F4: was 4
  assert.equal(r24Rounds(h).filter((x) => x.stuckSecond === true).length, 2);
});

// ---- r24 WP2: ready-gate skip for a committed fresh click (.build-r24-spec.md WP2) ----

const readyStartEl = el({ id: 'e1', path: '#start', name: 'Start', fingerprint: { tag: 'button', role: 'button', name: 'Start', x: 0, y: 0 } });
const readyStart = observation({ url: 'https://example.com/start', title: 'Start', elements: [readyStartEl], text: 'start' });
const readyAfterStart = observation({ url: 'https://example.com/start', title: 'Start', elements: [], text: 'Loading...' });
const readyStartChanged = observation({ url: 'https://example.com/start', title: 'Start', elements: [readyStartEl], text: 'start pressed' });

test('T-r24-readyskip: a fresh clause whose click target commits at the takeover threshold skips the ready gate', async () => {
  const h = harness({
    observations: { p1: [readyStart, readyAfterStart] },
    script: [CS({ ready: 0.2 }), ADV()],
  });
  const r = await h.call({ goal: 'r24-readyskip goal', steps: ['click the Start button'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h), [['click', 'e1', undefined]]);
  assert.equal(r24Rounds(h)[0].readySkipped, true);
});

test('T-r24-readyskip-guards: any element act on the clause or a margin-only commit keeps the ready gate', async () => {
  // (a) a landed click already acted on the clause: the gate stays (post-action).
  const a = harness({
    observations: { p1: [readyStart, readyStartChanged, readyStartChanged, readyStartChanged] },
    script: [CS(), CS({ ready: 0.2 }), CS({ ready: 0.2 }), CS({ ready: 0.2 })],
  });
  const ra = await a.call({ goal: 'r24-readyskip-guards goal a', steps: ['click the Start button'] });
  assert.deepEqual(actsOf(a).map((x) => x[0]), ['click', 'wait', 'wait'], 'leg a');
  assert.equal(ra.status, 'fallback');
  assert.equal(ra.step_review?.why, 'post-action', 'leg a');
  // (b) a margin-only commit (0.6 < 0.7) keeps the gate.
  const b = harness({
    observations: { p1: [readyStart] },
    script: [CS({ ready: 0.2, target: ['e1', { e1: 0.6, none: 0.25, ambiguous: 0.15 }] })],
  });
  await b.call({ goal: 'r24-readyskip-guards goal b', steps: ['click the Start button'] });
  assert.equal(actsOf(b)[0][0], 'wait', 'leg b');
  // (c) the chain-e2e E7 shape: the click reads 'no visible change'; the second round must wait, never no-progress.
  const c = harness({
    observations: { p1: [readyStart, readyStart, readyStart, readyStart] },
    script: [CS(), CS({ ready: 0.2 }), CS({ ready: 0.2 }), CS({ ready: 0.2 })],
  });
  const rc = await c.call({ goal: 'r24-readyskip-guards goal c', steps: ['click the Start button'] });
  assert.deepEqual(actsOf(c).map((x) => x[0]), ['click', 'wait', 'wait'], 'leg c');
  assert.equal(rc.status, 'fallback');
  assert.equal(rc.step_review?.why, 'not-ready', 'leg c');
  assert.notEqual(rc.reason, 'no-progress', 'leg c');
  // (d) an obscured target: without the guard the skip fires and the call ends target-covered with zero acts.
  const covered = observation({
    url: 'https://example.com/start',
    title: 'Start',
    elements: [el({ ...readyStartEl, obscured: true, coveredBy: 'overlay' })],
    text: 'start',
  });
  const d = harness({ observations: { p1: [covered] }, script: [CS({ ready: 0.2 })] });
  await d.call({ goal: 'r24-readyskip-guards goal d', steps: ['click the Start button'] });
  assert.equal(actsOf(d)[0]?.[0], 'wait', 'leg d');
  // (e) a target id the observation does not list: the skip never fires (the round waits).
  const e = harness({ observations: { p1: [readyAfterStart] }, script: [CS({ ready: 0.2 })] });
  await e.call({ goal: 'r24-readyskip-guards goal e', steps: ['click the Start button'] });
  assert.equal(actsOf(e)[0]?.[0], 'wait', 'leg e');
  // (f) a file input: without the guard the skip fires and the call ends no-value with zero acts.
  const f = harness({ observations: { p1: [observation({ elements: [fileInput()] })] }, script: [CS({ ready: 0.2 })] });
  await f.call({ goal: 'r24-readyskip-guards goal f', steps: ['attach the document'] });
  assert.equal(actsOf(f)[0]?.[0], 'wait', 'leg f');
  // (g) readySkipped is telemetry for a round that WOULD have waited; a ready round never carries it.
  const g = harness({ observations: { p1: [readyStart, readyAfterStart] }, script: [CS(), ADV()] });
  await g.call({ goal: 'r24-readyskip-guards goal g', steps: ['click the Start button'] });
  assert.equal(actsOf(g)[0]?.[0], 'click', 'leg g');
  assert.equal(r24Rounds(g)[0].readySkipped, undefined, 'leg g');
});

// ---- r24 WP6 (spec .build-r24-spec.md, O2): t12 dialog split, characterization ----

// Pins today's mechanism: DIALOG_ACCEPT_RE matches the button label "Confirm" in the CLICK clause's text, so the
// confirm is accepted during clause 1; clause 2 ("accept the confirm dialog") then has nothing to act on and
// bounces no-match. O2 is RESOLVED as pin-only: no WP changes this behaviour, and this test must stay green and unchanged in every package.
test('T-r24-dialog-split: a confirm accepted from the click clause leaves the dialog clause nothing to do (characterization, O2)', async () => {
  const alertsEls = [
    el({ id: 'e1', path: '#alert', name: 'Click for JS Alert', fingerprint: { tag: 'button', role: 'button', name: 'Click for JS Alert', x: 0, y: 0 } }),
    el({ id: 'e2', path: '#confirm', name: 'Click for JS Confirm', fingerprint: { tag: 'button', role: 'button', name: 'Click for JS Confirm', x: 0, y: 40 } }),
  ];
  const alerts = observation({ elements: alertsEls, text: 'JavaScript Alerts' });
  const alertsOk = observation({ elements: alertsEls, text: 'You clicked: Ok' });
  const h = harness({
    observations: { p1: [alerts, alertsOk, alertsOk, alertsOk, alertsOk] },
    script: [CS({ target: ['e2', { e2: 0.97, none: 0.03 }] }), CS({ step_done: 0.65 }), NONE(), NONE(), STUCK('give-up')],
  });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'I am a JS Confirm' };
  const r = await h.call({ goal: 'r24-dialog-split goal', steps: ['click the Click for JS Confirm button', 'accept the confirm dialog'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'step-uncertain');
  assert.equal(r.step_review?.why, 'no-match');
  const answers = answerDialogEvents(h);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].accept, true);
  const rounds = h.records[0].phases?.rounds ?? [];
  assert.equal(rounds[0].dialog, 'accept');
  assert.deepEqual(actsOf(h), [['click', 'e2', undefined]]);
  assert.equal(stuckReqs(h).length, 1);
  assert.equal(rounds[4].stuck, 'give-up');
});

// ---- r24 recheck pass 1: sub-guards the first build left unpinned (each leg reds when its guard is dropped) ----

test('T-r24-samedoc-guards2: a key clause, a count clause or a press act keeps the same-document bar shut', async () => {
  const noEvidence = (h: Harness) => assert.equal(r24Rounds(h).filter((x) => x.sameDocEvidence !== undefined).length, 0);
  // (a) the clause names a key: the click alone is not the whole clause.
  const a = harness({
    observations: { p1: [cart0, cart1, cart1] },
    script: [CS(), R24_NONE_ROUND(0.4), R24_NONE_ROUND(0.4)],
  });
  const ra = await a.call({ goal: 'r24-samedoc-guards2 goal a', steps: ['click the Add button to press Enter'] });
  assert.equal(ra.status, 'fallback');
  noEvidence(a);
  // (b) the clause names an at-least count.
  const b = harness({
    observations: { p1: [cart0, cart1, cart1] },
    script: [CS(), R24_NONE_ROUND(0.4), R24_NONE_ROUND(0.4)],
  });
  const rb = await b.call({ goal: 'r24-samedoc-guards2 goal b', steps: ['click the Add button until at least 3 items show'] });
  assert.equal(rb.status, 'fallback');
  noEvidence(b);
  // (c) the one landed act is a PRESS on an element (CLICK_FAMILY_OPS holds press; a targetless press has no path, so only an element press reaches oneClick), not a click.
  const c = harness({
    observations: { p1: [cart0, cart1, cart1] },
    script: [PRESS(0.9, 'Enter', { target: ['e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 }] }), R24_NONE_ROUND(0.4), R24_NONE_ROUND(0.4)],
  });
  const rc = await c.call({ goal: 'r24-samedoc-guards2 goal c', steps: ['submit the cart'] });
  assert.equal(rc.status, 'fallback', `leg c: expected fallback, got ${rc.status}/${rc.reason}`);
  assert.equal(c.driver.actCalls().filter((x) => x.op === 'press').length, 1, 'leg c: the press landed');
  noEvidence(c);
});

test('T-r24-finalnav-error: a final-clause landing on a page that shows an error does not end done', async () => {
  const X = CS({ step_done: 0.3, error: 0.9, target: ['none', { none: 0.5, ambiguous: 0.3 }] });
  const h = harness({
    observations: { p1: [hub, formPage, formPage, formPage] },
    script: [CS(), X, X, X],
  });
  const r = await h.call({ goal: 'r24-finalnav-error goal', steps: ['open the Form page'] });
  assert.notEqual(r.status, 'done');
  assert.equal(r24Rounds(h).filter((x) => x.finalNavEvidence !== undefined).length, 0);
});

test('T-r24-hover-guards: step_done 0.45, an error page, a counted or value-naming hover clause keep the hover bar shut', async () => {
  const hoverFirst = CS({ action: ['hover', { hover: 0.95, none: 0.03 }] });
  const noEvidence = (h: Harness) => assert.equal(r24Rounds(h).filter((x) => x.hoverEvidence !== undefined).length, 0);
  const run = async (name: string, step: string, sd: number, error: number, values?: Record<string, string>) => {
    const none = () => CS({ step_done: sd, error, target: ['none', { none: 0.95 }] });
    const h = harness({
      observations: { p1: [menuClosed, menuOpen, menuOpen, menuOpen] },
      script: [hoverFirst, none(), none(), none()],
    });
    const r = await h.call({ goal: `r24-hover-guards goal ${name}`, steps: [step], ...(values ? { values } : {}) });
    assert.notEqual(r.status, 'done', `leg ${name}: ended ${r.status}/${r.reason}`);
    assert.equal(h.driver.actCalls().filter((x) => x.op === 'hover').length, 1, `leg ${name}: the hover landed`);
    noEvidence(h);
  };
  await run('a', 'hover over the Menu button', 0.45, 0.05); // under the 0.5 evidence bar
  await run('b', 'hover over the Menu button', 0.6, 0.6); // an error the page shows
  await run('c', 'hover over the Menu button twice', 0.6, 0.05); // a counted clause
  await run('d', 'hover over the value named item', 0.6, 0.05, { item: 'Menu' }); // a clause that names a value
});

test('T-r24-pressfocus-verb: a click split between none and the focused field never commits targetless', async () => {
  const h = harness({
    observations: { p1: [todoPage] },
    script: [CS({ action: ['click', { click: 0.9, none: 0.05 }], target: ['none', { none: 0.5, e1: 0.47, ambiguous: 0.03 }] })],
  });
  const r = await h.call({ goal: 'r24-pressfocus-verb goal', steps: ['click the New todo field'] });
  assert.equal(r.status, 'fallback', `expected fallback, got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().length, 0, 'no act');
  assert.equal(r24Rounds(h).filter((x) => x.pressFocusSum !== undefined).length, 0);
});

test('T-r24-finalnav-count: a counted final clause does not end done after its first landed click', async () => {
  const X = CS({ step_done: 0.3, target: ['none', { none: 0.5, ambiguous: 0.3 }] });
  const h = harness({
    observations: { p1: [hub, formPage, formPage, formPage] },
    script: [CS(), X, X, X],
  });
  const r = await h.call({ goal: 'r24-finalnav-count goal', steps: ['open the Form link twice'] });
  assert.notEqual(r.status, 'done', `ended ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().filter((x) => x.op === 'click').length, 1);
  assert.equal(r24Rounds(h).filter((x) => x.finalNavEvidence !== undefined).length, 0);
});

// ---- r24b (spec .build-r24b-spec.md WP-T): adjudication telemetry, set A ----

const r24bRounds = (h: Harness, i = 0) => h.records[i].phases!.rounds;

test("T-r24b-round-shape: records carry stance, caller steps, parents, and each round's cursor, url and executed act", async () => {
  const h = harness({
    observations: { p1: [hub, formEmpty, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.35), AHEAD(0.05), ADV()],
  });
  const r = await h.call({ goal: 'r24b round-shape goal', steps: NAV_STEPS, values: navValues });
  assert.equal(r.status, 'done');
  const record = h.records[0];
  assert.deepEqual(record.stance, { gate: 'off', policy: 'off' });
  assert.deepEqual(record.step_texts, NAV_STEPS);
  assert.deepEqual(record.step_parents, [0, 1]);
  const rs = r24bRounds(h);
  assert.deepEqual(rs.map((x) => x.els), [1, 1, 1, 1]);
  assert.deepEqual(rs.map((x) => x.text_h), ['1naxefc', 'syr4a3', 'syr4a3', 'syr4a3']);
  assert.deepEqual(rs.map((x) => x.cursor), [0, 0, 1, 1]);
  assert.deepEqual(rs.map((x) => x.url), [
    'https://example.com/',
    'https://example.com/form',
    'https://example.com/form',
    'https://example.com/form',
  ]);
  assert.deepEqual(rs[0].act, { verb: 'click', id: 'e1', role: 'link', tag: 'a', ok: true });
  assert.equal('act' in rs[1], false);
  assert.deepEqual(rs[2].act, { verb: 'fill', id: 'e2', role: 'textbox', tag: 'input', binding: 'email', ok: true });
  assertNoValues(JSON.stringify(record), navValues);

  const h2 = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  await h2.callDo({ goal: 'r24b stance do goal' });
  assert.equal(h2.records[0].tool, 'wingman_do');
  assert.deepEqual(h2.records[0].stance, { gate: 'off', policy: 'off' });
});

test('T-r24b-cands: the top-3 target grades carry role and tag and agree with target1/target2', async () => {
  const h = harness({
    observations: {
      p1: [observation({ elements: [el(), el({ id: 'e2', path: '#e2', tag: 'a', role: 'link', name: 'Docs', fingerprint: { tag: 'a', role: 'link', name: 'Docs', x: 0, y: 0 } })] })],
    },
    script: [CS({ target: ['e1', { e1: 0.8, e2: 0.12, none: 0.05, ambiguous: 0.03 }] }), ADV()],
  });
  await h.call({ goal: 'r24b cands goal', steps: ['click Details'] });
  const r0 = r24bRounds(h)[0];
  assert.deepEqual(r0.cands, [
    { id: 'e1', p: 0.8, role: 'button', tag: 'button' },
    { id: 'e2', p: 0.12, role: 'link', tag: 'a' },
    { id: 'none', p: 0.05 },
  ]);
  assert.equal(r0.cands![0].id, r0.target1);
  assert.equal(r0.cands![1].id, r0.target2);
});

test('T-r24b-gate: a live gate records the rule and element; a Jev-only gate records jev; the token act is marked', async () => {
  const goal = 'r24b gate goal A';
  const steps = ['click Place order'];
  const hA = harness({
    observations: { p1: [observation({ elements: [el({ type: 'submit', name: 'Place order' })] })] },
    script: [CS(), ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  const r1 = await hA.call({ goal, steps });
  assert.equal(r1.status, 'needs_confirmation');
  assert.equal(r1.reason, 'irreversible-heuristic');
  const rsA = r24bRounds(hA, 0);
  assert.deepEqual(rsA[rsA.length - 1].gate, { rule: 'type-submit', verb: 'click', id: 'e1', role: 'button', tag: 'button', type: 'submit', irreversibleP: 0.05 });
  assert.deepEqual(hA.records[0].stance, { gate: 'confirm', policy: 'enforce' });
  // Leg C: the confirmed token act.
  await hA.call({ goal, steps, confirm_token: r1.confirm_token });
  assert.deepEqual(r24bRounds(hA, 1)[0].act, { verb: 'click', id: 'e1', role: 'button', tag: 'button', token: true, ok: true });

  const hB = harness({
    observations: { p1: [observation()] },
    script: [CS({ irreversible: 0.9 }), ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  const rB = await hB.call({ goal: 'r24b gate goal B', steps });
  assert.equal(rB.reason, 'irreversible-jev');
  const rsB = r24bRounds(hB);
  assert.deepEqual(rsB[rsB.length - 1].gate, { rule: 'jev', verb: 'click', id: 'e1', role: 'button', tag: 'button', type: 'button', irreversibleP: 0.9 });

  const hD = harness({ observations: { p1: [observation({ elements: [el({ type: 'submit' })] })] }, script: [CS(), ADV()] });
  const rD = await hD.call({ goal: 'r24b gate goal D', steps });
  assert.equal(rD.status, 'done');
  assert.ok(r24bRounds(hD).every((x) => !('gate' in x)));
});

test('T-r24b-policy: a policy end records its reason and the signals that fired', async () => {
  const sig = observation({ signals: { ...cleanSignals, password: true } });
  const h = harness({ observations: { p1: [sig] }, script: [CS()], config: { policy: { mode: 'enforce' } } });
  const r = await h.call({ goal: 'r24b policy goal', steps: ['click Details'] });
  assert.equal(r.status, 'fallback');
  assert.equal(r.reason, 'sensitive-password');
  assert.deepEqual(r24bRounds(h)[0].policy, { reason: 'sensitive-password', signals: ['password'] });
  assert.equal(h.records[0].stance?.policy, 'enforce');
  const h2 = harness({ observations: { p1: [sig] }, script: [CS()] });
  await h2.call({ goal: 'r24b policy goal default', steps: ['click Details'] });
  assert.ok(r24bRounds(h2).every((x) => !('policy' in x)));
});

test('T-r24b-dialogs: dialogs are recorded by type and outcome, never by message', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  h.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Really remove?' };
  const r = await h.call({ goal: 'r24b dialog goal A', steps: ['click Remove and accept the dialog'] });
  assert.equal(r.status, 'done', `got ${r.status}/${r.reason}`);
  const r0 = r24bRounds(h)[0];
  assert.deepEqual(r0.dialogs, [{ type: 'confirm', outcome: 'accept' }]);
  assert.equal(r0.dialog, 'accept');
  assert.equal(JSON.stringify(h.records[0]).includes('Really remove?'), false);

  const h2 = harness({ observations: { p1: [observation()] }, script: [CS()] });
  h2.driver.dialogOnNextAct = { pageId: 'p1', type: 'confirm', message: 'Really remove?' };
  const r2 = await h2.call({ goal: 'r24b dialog goal B', steps: ['click Remove'] });
  assert.equal(r2.status, 'blocked');
  assert.equal(r2.reason, 'dialog-open');
  assert.deepEqual(r24bRounds(h2)[0].dialogs, [{ type: 'confirm', outcome: 'blocked' }]);
});

test('T-r24b-pick: a pick round records the pick and whether it resolved', async () => {
  const h = harness({ observations: { p1: [observation()] }, script: [ADV()] });
  await h.call({ goal: 'r24b pick goal A', steps: ['click Details'], pick: { role: 'button', name: 'Details', action: 'click' } });
  assert.deepEqual(r24bRounds(h)[0].pickArgs, { action: 'click', role: 'button', name: 'Details', resolved: true });
  const h2 = harness({ observations: { p1: [observation()] }, script: [ADV()] });
  const r2 = await h2.call({ goal: 'r24b pick goal B', steps: ['click Details'], pick: { role: 'button', name: 'Nope', action: 'click' } });
  assert.equal(r2.status, 'ambiguous');
  assert.equal(r2.reason, 'target-uncertain');
  assert.deepEqual(r24bRounds(h2)[0].pickArgs, { action: 'click', role: 'button', name: 'Nope', why: 'no-match' });
});

test('T-r24b-act-flip-fail: a flip lands in act.flip; a failed act has no ok and marks the nav retry', async () => {
  const agree = el({ tag: 'input', role: 'checkbox', type: 'checkbox', name: 'Agree', fingerprint: { tag: 'input', role: 'checkbox', name: 'Agree', x: 0, y: 0 } });
  const h = harness({
    observations: { p1: [observation({ elements: [agree] })] },
    script: [CS({ action: ['check', { check: 0.9, none: 0.05 }] }), ADV()],
  });
  h.driver.nextActResult = 'checked';
  await h.call({ goal: 'r24b flip goal', steps: ['tick the Agree checkbox'] });
  assert.deepEqual(r24bRounds(h)[0].act, { verb: 'check', id: 'e1', role: 'checkbox', tag: 'input', ok: true, flip: 'checked' });

  const h2 = harness({ observations: { p1: [observation()] }, script: [CS()] });
  let failsLeft = 2;
  const realAct = h2.driver.act.bind(h2.driver);
  h2.driver.act = async (pageId, elementId, op, value) => {
    if (failsLeft > 0) {
      failsLeft -= 1;
      throw new ActFailedError(V2_MESSAGE);
    }
    return realAct(pageId, elementId, op, value);
  };
  const r2 = await h2.call({ goal: 'r24b act-fail goal', steps: ['click Details'] });
  assert.equal(r2.reason, 'act-failed');
  assert.deepEqual(r24bRounds(h2)[0].act, { verb: 'click', id: 'e1', role: 'button', tag: 'button', navRetry: true });
  assert.ok(h2.records[0].act_error !== undefined);
});

test('T-r24b-bounds: every new string is redacted before it is cut and stays inside its cap', async () => {
  const values = { secret: 'SECRETVAL' };
  const h = harness({
    observations: {
      p1: [
        observation({
          url: 'https://example.com/' + 'a'.repeat(135) + 'SECRETVAL' + 'b'.repeat(500),
          elements: [el({ role: 'x'.repeat(100), tag: 'custom-' + 'y'.repeat(100) })],
        }),
      ],
    },
    script: [CS(), ADV()],
  });
  await h.call({ goal: 'r24b bounds goal', steps: ['click Details'], values });
  const r0 = r24bRounds(h)[0];
  assert.equal(r0.url, 'https://example.com/' + 'a'.repeat(135) + '<valu');
  assert.equal(r0.url!.length, 160);
  assert.equal(r0.cands![0].role, 'x'.repeat(20));
  assert.equal(r0.cands![0].tag, ('custom-' + 'y'.repeat(100)).slice(0, 20));
  assert.equal(r0.act!.role!.length, 20);
  assertNoValues(JSON.stringify(h.records[0]), values);
  const { url, cursor, els, text_h, cands, act } = r0;
  assert.ok(JSON.stringify({ url, cursor, els, text_h, cands, act }).length <= 760);

  const h2 = harness({ observations: { p1: [observation()] }, script: [ADV()] });
  await h2.call({
    goal: 'r24b bounds pick goal',
    steps: ['click Details'],
    values,
    pick: { role: 'button', name: 'z'.repeat(35) + 'SECRETVAL', action: 'click' },
  });
  assert.equal(r24bRounds(h2)[0].pickArgs!.name, 'z'.repeat(35) + '<valu');

  const h3 = harness({ observations: { p1: [observation({ text: 'x'.repeat(100000) })] }, script: [CS(), ADV()] });
  await h3.call({ goal: 'r24b bounds text goal', steps: ['click Details'] });
  assert.equal(r24bRounds(h3)[0].text_h, 'vyigw0'); // the first 3,000 characters only
  const line = JSON.stringify(h3.records[0]);
  assert.ok(line.length < 3000, `record line ${line.length}`);
  assert.equal(line.includes('xxxx'), false);
});

test('T-r24b-page-fingerprint: a click that adds an element changes els and text_h (the Add Element shape)', async () => {
  const del = el({ id: 'e2', path: '#e2', name: 'Delete', fingerprint: { tag: 'button', role: 'button', name: 'Delete', x: 0, y: 0 } });
  const h = harness({
    observations: { p1: [observation({ text: 'list before', elements: [el()] }), observation({ text: 'list after', elements: [el(), del] })] },
    script: [CS(), ADV()],
  });
  const r = await h.call({ goal: 'r24b fingerprint goal', steps: ['click Details'] });
  assert.equal(r.status, 'done');
  const rs = r24bRounds(h);
  assert.deepEqual(rs.map((x) => x.els), [1, 2]);
  assert.deepEqual(rs.map((x) => x.text_h), ['1x4jl1d', '1gmh5ga']);
  const j = JSON.stringify(h.records[0]);
  assert.ok(!j.includes('list before') && !j.includes('list after'));
});

test('T-r24b-labels: element labels and the page title reach the log only under deps.logLabels, redacted then cut', async () => {
  const docs = el({ id: 'e2', path: '#e2', tag: 'a', role: 'link', name: 'Docs', fingerprint: { tag: 'a', role: 'link', name: 'Docs', x: 0, y: 0 } });
  const candObs = () => observation({ title: 'T'.repeat(100), elements: [el(), docs] });
  const candScript = () => [CS({ target: ['e1', { e1: 0.8, e2: 0.12, none: 0.05, ambiguous: 0.03 }] }), ADV()];

  // Leg A: flag on.
  const a = harness({ observations: { p1: [candObs()] }, script: candScript() });
  a.deps.logLabels = true;
  await a.call({ goal: 'r24b labels goal A', steps: ['click Details'] });
  const ra = r24bRounds(a)[0];
  assert.equal(ra.title, 'T'.repeat(80));
  assert.deepEqual(ra.cands, [
    { id: 'e1', p: 0.8, role: 'button', tag: 'button', label: 'Details' },
    { id: 'e2', p: 0.12, role: 'link', tag: 'a', label: 'Docs' },
    { id: 'none', p: 0.05 },
  ]);
  assert.deepEqual(ra.act, { verb: 'click', id: 'e1', role: 'button', tag: 'button', label: 'Details', ok: true });

  // Leg B: flag off (same fixtures): no title, no label anywhere.
  const b = harness({ observations: { p1: [candObs()] }, script: candScript() });
  await b.call({ goal: 'r24b labels goal B', steps: ['click Details'] });
  for (const rd of r24bRounds(b)) {
    assert.equal('title' in rd, false);
    for (const c of rd.cands ?? []) assert.equal('label' in c, false);
    if (rd.gate) assert.equal('label' in rd.gate, false);
    if (rd.act) assert.equal('label' in rd.act, false);
  }
  assert.equal(JSON.stringify(b.records[0]).includes('TTTT'), false);

  // Redaction: values are replaced BEFORE the cut, so no partial value survives.
  const values = { secret: 'SECRETVAL' };
  const c = harness({
    observations: { p1: [observation({ title: 'T'.repeat(78) + 'SECRETVAL', elements: [el({ name: 'x'.repeat(36) + 'SECRETVAL' })] })] },
    script: [CS(), ADV()],
  });
  c.deps.logLabels = true;
  await c.call({ goal: 'r24b labels goal C', steps: ['click Details'], values });
  const rc = r24bRounds(c)[0];
  assert.equal(rc.cands![0].label, 'x'.repeat(36) + '<val');
  assert.equal(rc.title, 'T'.repeat(78) + '<v');
  assert.equal(rc.act!.label, 'x'.repeat(36) + '<val');
  assertNoValues(JSON.stringify(c.records[0]), values);

  // A typed (filled) bound value never appears, labels on.
  const d = harness({
    observations: { p1: [hub, formEmpty, formEmpty, formFilled] },
    script: [CS(), AHEAD(0.35), AHEAD(0.05), ADV()],
  });
  d.deps.logLabels = true;
  const rd = await d.call({ goal: 'r24b labels goal D', steps: NAV_STEPS, values: navValues });
  assert.equal(rd.status, 'done');
  assert.equal(r24bRounds(d)[0].title, 'Home');
  assertNoValues(JSON.stringify(d.records[0]), navValues);

  // Gate leg and token leg.
  const goal = 'r24b labels goal E';
  const steps = ['click Place order'];
  const e = harness({
    observations: { p1: [observation({ elements: [el({ type: 'submit', name: 'Place order' })] })] },
    script: [CS(), ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  e.deps.logLabels = true;
  const r1 = await e.call({ goal, steps });
  assert.equal(r1.status, 'needs_confirmation');
  const rse = r24bRounds(e, 0);
  assert.equal(rse[rse.length - 1].gate!.label, 'Place order');
  await e.call({ goal, steps, confirm_token: r1.confirm_token });
  const tact = r24bRounds(e, 1)[0].act!;
  assert.equal(tact.label, 'Place order');
  assert.equal(tact.token, true);
});

// r24b recheck: mutation survivors. Deleting the redaction of the caller's step texts, the redaction of the gate label or of the
// confirmed-token act label, or the query-dropping URL shape left every test green; each leg below fails against that deletion.
test('T-r24b-recheck-redaction: step texts and the gate and token-act labels are redacted, and the page address drops its query and fragment', async () => {
  const values = { secret: 'SECRETVAL' };

  const h = harness({ observations: { p1: [observation()] }, script: [CS(), ADV()] });
  await h.call({ goal: 'r24b recheck goal A', steps: ['click Details SECRETVAL'], values });
  assert.deepEqual(h.records[0].step_texts, ['click Details <value:secret>']);
  assertNoValues(JSON.stringify(h.records[0]), values);

  const hq = harness({
    observations: { p1: [observation({ url: 'https://example.com/path?token=abc123XYZ&k=1#frag' })] },
    script: [CS(), ADV()],
  });
  await hq.call({ goal: 'r24b recheck goal B', steps: ['click Details'] });
  assert.equal(r24bRounds(hq)[0].url, 'https://example.com/path');
  assert.equal(JSON.stringify(hq.records[0]).includes('abc123XYZ'), false);

  const goal = 'r24b recheck goal C';
  const steps = ['click Place order'];
  const g = harness({
    observations: { p1: [observation({ elements: [el({ type: 'submit', name: 'x'.repeat(36) + 'SECRETVAL' })] })] },
    script: [CS(), ADV()],
    config: { policy: { mode: 'enforce' } },
  });
  g.deps.logLabels = true;
  const r1 = await g.call({ goal, steps, values });
  assert.equal(r1.status, 'needs_confirmation');
  const rsg = r24bRounds(g, 0);
  assert.equal(rsg[rsg.length - 1].gate!.label, 'x'.repeat(36) + '<val');
  await g.call({ goal, steps, values, confirm_token: r1.confirm_token });
  assert.equal(r24bRounds(g, 1)[0].act!.label, 'x'.repeat(36) + '<val');
  for (const rec of g.records) assertNoValues(JSON.stringify(rec), values);
});

// ---- r24c: cross-call redaction (spec .build-r24c-redaction-spec.md § 4) ----

test('T-r24c-xcall: a value bound in call 1 is redacted in call 2\'s check and in call 3\'s log and Jev requests, and in call 4\'s pick', async () => {
  const SECRET = 'buy oat milk';
  const v = { item1: SECRET };
  const todoBox = (filled: boolean): ElementRecord =>
    el({
      id: 'e1', path: '#new', tag: 'input', role: 'textbox', name: 'New todo', type: 'text', editable: true,
      state: { disabled: false, filled },
      fingerprint: { tag: 'input', role: 'textbox', name: 'New todo', x: 0, y: 0 },
    });
  const todoCheck = (checked: boolean): ElementRecord =>
    el({
      id: 'e2', path: '#t1', tag: 'input', role: 'checkbox', name: SECRET, type: 'checkbox',
      state: { disabled: false, checked },
      fingerprint: { tag: 'input', role: 'checkbox', name: SECRET, x: 0, y: 0 },
    });
  const listEmpty = observation({ title: 'Todos', text: 'todos 0 items left', elements: [todoBox(false)] });
  const listFilled = observation({ title: 'Todos', text: 'todos typing', elements: [todoBox(true)] });
  const listOne = observation({ title: 'Todos: ' + SECRET, text: 'todos ' + SECRET + ' 1 item left', elements: [todoBox(false), todoCheck(false)] });
  const listDone = observation({ title: 'Todos: ' + SECRET, text: 'todos ' + SECRET + ' 0 items left', elements: [todoBox(false), todoCheck(true)] });
  const h = harness({
    observations: { p1: [listEmpty, listFilled, listOne, listOne, listDone, listDone, listOne] },
    script: [
      CS({ action: ['fill', { fill: 0.95, none: 0.03 }], target: ['e1', { e1: 0.97, none: 0.02 }], value: ['item1', { item1: 0.95 }] }),
      ADV(),
      {},
      CS({ action: ['check', { check: 0.95, none: 0.03 }], target: ['e2', { e2: 0.97, none: 0.02 }] }),
      ADV(),
      ADV(),
    ],
    valueMemory: new ValueMemory(),
    logLabels: true,
  });
  const hits0 = redactionBackstopHits();
  const r1 = await h.call({ goal: 'r24c-xcall goal 1', steps: ['type the value named item1 into the New todo field'], values: v });
  assert.equal(r1.status, 'done');
  const n1 = h.requests.length;
  const c1 = h.records.length;
  const r2 = await h.callCheck({ question: 'Is buy oat milk listed?' });
  const n2 = h.requests.length;
  const c2 = h.records.length;
  const r3 = await h.call({ goal: 'r24c-xcall goal 3', steps: ['check the buy oat milk todo'] });
  const n3 = h.requests.length;
  const c3 = h.records.length;
  const r4 = await h.call({ goal: 'r24c-xcall goal 4', steps: ['uncheck the buy oat milk todo'], pick: { role: 'checkbox', name: SECRET, action: 'uncheck' } });
  assert.equal(r2.status, 'done');
  assert.equal(r3.status, 'done');
  assert.equal(r4.status, 'done');
  // Calls 2-4 never carry the value: every request, record and result is clean.
  for (const req of h.requests.slice(n1)) assertNoValues(JSON.stringify(req), v);
  for (const rec of h.records.slice(c1)) assertNoValues(JSON.stringify(rec), v);
  for (const r of [r2, r3, r4]) assertNoValues(JSON.stringify(r), v);
  // Call 2: the check question and the page title ride redacted.
  const checkReq = h.requests[n1];
  assert.equal(n2 - n1, 1);
  assert.ok((checkReq.questions.answer as { instructions: string }).instructions.includes('Is <value:item1> listed?'));
  assert.equal((checkReq.state as { title: string }).title, 'Todos: <value:item1>');
  // Call 3: the step text, the target criteria, the log record.
  const call3First = h.requests[n2];
  assert.equal((call3First.state as { step: string }).step, 'check the <value:item1> todo');
  assert.ok((call3First.questions.target as { criteria: Record<string, string> }).criteria.e2.includes('<value:item1>'));
  assert.ok(n3 > n2);
  const rec3 = h.records[c2];
  assert.deepEqual(rec3.step_texts, ['check the <value:item1> todo']);
  const rd3 = rec3.phases!.rounds[0];
  assert.equal(rd3.step_text, 'check the <value:item1> todo');
  assert.equal(rd3.title, 'Todos: <value:item1>');
  const cand = rd3.cands!.find((c) => c.id === 'e2');
  assert.ok(cand !== undefined && cand.label !== undefined && cand.label.includes('<value:item1>'));
  // Call 4: the pick name is redacted in the record and the result label, while the raw-name pick still resolves.
  const rec4 = h.records[c3];
  assert.equal(rec4.phases!.rounds[0].pickArgs!.name, '<value:item1>');
  assert.equal(r4.last_action!.label, '<value:item1>');
  const acts = h.driver.actCalls().map((a) => [a.op, a.elementId, a.value]);
  const toggles = acts.filter((a) => a[0] === 'check' || a[0] === 'uncheck');
  assert.deepEqual(toggles, [['check', 'e2', undefined], ['uncheck', 'e2', undefined]]);
  assert.equal(redactionBackstopHits(), hits0);
});

test('T-r24c-pickrole: a pick role that equals a remembered value is redacted at the site, never by the backstop', async () => {
  const SECRET = 'buy oat milk';
  const m = new ValueMemory();
  m.bind({ item1: SECRET });
  const h = harness({ observations: { p1: [observation()] }, script: [CS()], valueMemory: m });
  const hits0 = redactionBackstopHits();
  const r = await h.call({ goal: 'r24c-pickrole goal', steps: ['click the Details button'], pick: { role: SECRET, name: 'Details', action: 'click' } });
  assert.equal(r.status, 'ambiguous');
  assert.equal(h.records[0].phases!.rounds[0].pickArgs!.role, '<value:item1>');
  assertNoValues(JSON.stringify(h.records[0]), { item1: SECRET });
  assert.equal(redactionBackstopHits(), hits0);
});

// ---- r24c: step fixes (F2 element-state evidence, F3 wait evidence, F4 second stuck back, WP3 key guard) ----
// Spec .build-r24c-redaction-spec.md § 2.5 / § 5; seeds .calib/r24/r24c-replays.ts.txt. F1 (coalesce) was DROPPED.

const r24cInEl = (filled: boolean): ElementRecord =>
  el({
    id: 'e1',
    path: '#email',
    tag: 'input',
    role: 'textbox',
    name: 'E-mail',
    editable: true,
    state: { disabled: false, filled },
    fingerprint: { tag: 'input', role: 'textbox', name: 'E-mail', x: 0, y: 0 },
  });
const r24cBtnEl = el({
  id: 'e2',
  path: '#go',
  name: 'Retrieve password',
  fingerprint: { tag: 'button', role: 'button', name: 'Retrieve password', x: 0, y: 0 },
});
const r24cFormObs = (filled: boolean, text: string): Observation => observation({ elements: [r24cInEl(filled), r24cBtnEl], text });
const r24cFILL = (over: SeqEntry = {}): SeqEntry =>
  CS({ action: ['fill', { fill: 0.9, none: 0.05 }], value: ['email', { email: 0.95 }], ...over });
const R24C_E1: [string, Record<string, number>] = ['e1', { e1: 0.9, none: 0.05 }];
const r24cEmailSteps = ['type the value named email into the E-mail field', 'click the Retrieve password button'];
const r24cStateRounds = (h: Harness) => r24Rounds(h).filter((x) => x.stateEvidence !== undefined);
const r24cWaitRounds = (h: Harness) => r24Rounds(h).filter((x) => x.waitEvidence !== undefined);

test('T-r24c-state: a landed fill, a refill after an under-graded first fill, and a landed check advance at 0.25', async () => {
  // Leg a (r24b t9 rep 1 shape): first landed fill read 0.35, the re-ask would refill; the 0.25 bar advances it.
  const a = harness({
    observations: { p1: [r24cFormObs(false, 'f0'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f2')] },
    script: [
      r24cFILL({ target: ['e1', { e1: 0.99, none: 0.01 }] }),
      r24cFILL({ step_done: 0.35, target: ['e1', { e1: 0.5, e2: 0.45, none: 0.05 }] }),
      CS({ target: ['e2', { e2: 0.95, none: 0.03 }] }),
      ADV(),
    ],
    config: FORCED,
  });
  const ra = await a.call({ goal: 'r24c-state goal a', steps: r24cEmailSteps, values: { email: 'a@b.c' } });
  assert.equal(ra.status, 'done', `leg a: expected done, got ${ra.status}/${ra.reason}`);
  assert.deepEqual(actsOf(a), [['fill', 'e1', 'a@b.c'], ['click', 'e2', undefined]]);
  assert.equal(r24Rounds(a)[1].stateEvidence, true, 'leg a: the advance carries stateEvidence');
  // Leg b (t11 item2 shape): the first read is 0.2 (no advance), the refill reads 0.3 and rides the first fill's evidence.
  const b = harness({
    observations: { p1: [r24cFormObs(false, 'f0'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f2')] },
    script: [
      r24cFILL({ target: ['e1', { e1: 0.99, none: 0.01 }] }),
      r24cFILL({ step_done: 0.2, target: R24C_E1 }),
      r24cFILL({ step_done: 0.3, target: R24C_E1 }),
      CS({ target: ['e2', { e2: 0.95, none: 0.03 }] }),
      ADV(),
    ],
    config: FORCED,
  });
  const rb = await b.call({ goal: 'r24c-state goal b', steps: r24cEmailSteps, values: { email: 'a@b.c' } });
  assert.equal(rb.status, 'done', `leg b: expected done, got ${rb.status}/${rb.reason}`);
  assert.deepEqual(actsOf(b), [['fill', 'e1', 'a@b.c'], ['fill', 'e1', 'a@b.c'], ['click', 'e2', undefined]]);
  assert.equal(r24Rounds(b)[2].stateEvidence, true, 'leg b: the refill round advances on the first fill');
  assert.equal(r24Rounds(b)[1].stateEvidence, undefined, 'leg b: the 0.2 read does not');
  // Leg c (r24b row 27 shape): a landed check read 0.29 with the target answer collapsed to none.
  const box = (checked: boolean): ElementRecord =>
    el({
      id: 'e1',
      path: '#box',
      tag: 'input',
      role: 'checkbox',
      name: 'Accept',
      state: { disabled: false, checked },
      fingerprint: { tag: 'input', role: 'checkbox', name: 'Accept', x: 0, y: 0 },
    });
  const c = harness({
    observations: { p1: [observation({ elements: [box(false)], text: 'c0' }), observation({ elements: [box(true)], text: 'c1' })] },
    script: [
      CS({ action: ['check', { check: 0.95, none: 0.03 }], target: ['e1', { e1: 0.97, none: 0.02 }] }),
      CS({ step_done: 0.29, action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.57, e1: 0.3 }] }),
    ],
    config: FORCED,
  });
  const rc = await c.call({ goal: 'r24c-state goal c', steps: ['check the Accept checkbox'] });
  assert.equal(rc.status, 'done', `leg c: expected done, got ${rc.status}/${rc.reason}`);
  assert.equal(c.driver.actCalls().filter((x) => x.op === 'check').length, 1, 'leg c: one check act');
});

test('T-r24c-state-guards: an error, two bindings or a pre-filled field never take the 0.25 bar', async () => {
  const runA = async (name: string, over: SeqEntry, obsList: Observation[], steps: string[], values: Record<string, string>, script?: SeqEntry[]) => {
    const h = harness({
      observations: { p1: obsList },
      script: script ?? [r24cFILL({ target: ['e1', { e1: 0.99, none: 0.01 }] }), r24cFILL(over), r24cFILL(over), r24cFILL(over)],
      config: FORCED,
    });
    const r = await h.call({ goal: `r24c-state-guards goal ${name}`, steps, values });
    assert.notEqual(r.status, 'done', `leg ${name}: must not end done (${r.status}/${r.reason})`);
    assert.equal(r24cStateRounds(h).length, 0, `leg ${name}: no round with stateEvidence`);
  };
  const std = (): Observation[] => [r24cFormObs(false, 'f0'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f1')]; // fresh per leg (the FakeDriver consumes it)
  // (1) an error on the page (errorP 0.6, recover give-up)
  await runA('1', { step_done: 0.35, error: 0.6, recover: ['give-up', { 'give-up': 0.9 }], target: R24C_E1 }, std(), r24cEmailSteps, { email: 'a@b.c' });
  // (1b) the strict gate: errorP 0.3 is under errorClear (0.5) but not under sameDocErrorMax (0.25)
  await runA('1b', { step_done: 0.35, error: 0.3, target: R24C_E1 }, std(), r24cEmailSteps, { email: 'a@b.c' });
  // (2) two bindings in one step
  await runA('2', { step_done: 0.35, target: R24C_E1 }, std(), ['type the value named email and the value named name into the form'], { email: 'a@b.c', name: 'Ann Lee' });
  // (3) the field was already filled before the act
  await runA('3', { step_done: 0.35, target: R24C_E1 }, [r24cFormObs(true, 'f0'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f1'), r24cFormObs(true, 'f1')], r24cEmailSteps, { email: 'a@b.c' });
  // (4) a second field: the fill landed on e2 (already filled in every observation), the evidence is for e1 only
  const backup = el({
    id: 'e2',
    path: '#backup',
    tag: 'input',
    role: 'textbox',
    name: 'Backup email',
    editable: true,
    state: { disabled: false, filled: true },
    fingerprint: { tag: 'input', role: 'textbox', name: 'Backup email', x: 0, y: 0 },
  });
  const two = (f1: boolean, text: string): Observation => observation({ elements: [r24cInEl(f1), backup], text });
  const E2: [string, Record<string, number>] = ['e2', { e2: 0.9, none: 0.05 }];
  await runA('4', {}, [two(false, 'g0'), two(true, 'g1'), two(true, 'g1'), two(true, 'g1')], ['type the value named email into the E-mail field'], { email: 'a@b.c' }, [
    r24cFILL({ target: ['e1', { e1: 0.99, none: 0.01 }] }),
    r24cFILL({ step_done: 0.1, target: E2 }),
    r24cFILL({ step_done: 0.35, target: E2 }),
    r24cFILL({ step_done: 0.35, target: E2 }),
  ]);
  // (5) an earlier clause's fill never counts for the next clause
  const h5 = harness({
    observations: { p1: [r24cFormObs(false, 'h0'), r24cFormObs(true, 'h1'), r24cFormObs(true, 'h2'), r24cFormObs(true, 'h2'), r24cFormObs(true, 'h2')] },
    script: [
      r24cFILL({ target: ['e1', { e1: 0.99, none: 0.01 }] }),
      r24cFILL({ step_done: 0.6, target: R24C_E1 }),
      r24cFILL({ target: ['e1', { e1: 0.99, none: 0.01 }] }),
      r24cFILL({ step_done: 0.35, target: R24C_E1 }),
      r24cFILL({ step_done: 0.35, target: R24C_E1 }),
    ],
    config: FORCED,
  });
  const r5 = await h5.call({
    goal: 'r24c-state-guards goal 5',
    steps: ['type the value named email into the E-mail field', 'type the value named email into the E-mail field again'],
    values: { email: 'a@b.c' },
  });
  assert.notEqual(r5.status, 'done', `leg 5: must not end done (${r5.status}/${r5.reason})`);
  assert.equal(r24cStateRounds(h5).length, 0, 'leg 5: clause 1 never rides clause 0\'s fill');
  // (6) a check that did not take: the box reads unchecked in both observations
  const box = el({
    id: 'e1',
    path: '#box',
    tag: 'input',
    role: 'checkbox',
    name: 'Accept',
    state: { disabled: false, checked: false },
    fingerprint: { tag: 'input', role: 'checkbox', name: 'Accept', x: 0, y: 0 },
  });
  const h6 = harness({
    observations: { p1: [observation({ elements: [box], text: 'c0' }), observation({ elements: [box], text: 'c1' })] },
    script: [
      CS({ action: ['check', { check: 0.95, none: 0.03 }], target: ['e1', { e1: 0.97, none: 0.02 }] }),
      CS({ step_done: 0.29, action: ['check', { check: 0.9, none: 0.05 }], target: ['none', { none: 0.57, e1: 0.3 }] }),
    ],
    config: FORCED,
  });
  const r6 = await h6.call({ goal: 'r24c-state-guards goal 6', steps: ['check the Accept checkbox'] });
  assert.notEqual(r6.status, 'done', `leg 6: must not end done (${r6.status}/${r6.reason})`);
  assert.equal(r24cStateRounds(h6).length, 0, 'leg 6: no stateEvidence');
  // (6b) an uncheck that did not take: the box reads checked in both observations (kills an uncheck arm that ignores the result)
  const tick = el({
    id: 'e1',
    path: '#box',
    tag: 'input',
    role: 'checkbox',
    name: 'Accept',
    state: { disabled: false, checked: true },
    fingerprint: { tag: 'input', role: 'checkbox', name: 'Accept', x: 0, y: 0 },
  });
  const h6b = harness({
    observations: { p1: [observation({ elements: [tick], text: 'u0' }), observation({ elements: [tick], text: 'u1' })] },
    script: [
      CS({ action: ['uncheck', { uncheck: 0.95, none: 0.03 }], target: ['e1', { e1: 0.97, none: 0.02 }] }),
      CS({ step_done: 0.29, action: ['uncheck', { uncheck: 0.9, none: 0.05 }], target: ['none', { none: 0.57, e1: 0.3 }] }),
    ],
    config: FORCED,
  });
  const r6b = await h6b.call({ goal: 'r24c-state-guards goal 6b', steps: ['uncheck the Accept checkbox'] });
  assert.notEqual(r6b.status, 'done', `leg 6b: must not end done (${r6b.status}/${r6b.reason})`);
  assert.equal(r24cStateRounds(h6b).length, 0, 'leg 6b: no stateEvidence');
});

const r24cStartObs = observation({
  elements: [el({ id: 'e1', path: '#start', name: 'Start', fingerprint: { tag: 'button', role: 'button', name: 'Start', x: 0, y: 0 } })],
  text: 'start',
});
const r24cLoadingObs = observation({ elements: [], text: 'Loading...' });
const r24cShownObs = observation({ elements: [], text: 'Hello World!' });
const R24C_WAIT = (s: number, over: SeqEntry = {}): SeqEntry =>
  CS({ step_done: s, action: ['wait', { wait: 0.97, none: 0.02 }], target: ['none', { none: 0.86, ambiguous: 0.1 }], ...over });
// A FACTORY: the FakeDriver consumes the array it is given (queue.shift()), so a shared const goes stale after the first test.
const r24cWaitObs = (): Observation[] => [r24cStartObs, r24cLoadingObs, r24cLoadingObs, r24cLoadingObs, r24cShownObs, r24cShownObs, r24cShownObs, r24cShownObs, r24cShownObs, r24cShownObs];
const r24cWaitSteps = ['click the Start button', 'wait until the hidden text appears'];

test('T-r24c-wait: a wait clause advances once the page text changed and step_done reaches 0.35', async () => {
  const h = harness({
    observations: { p1: r24cWaitObs() },
    script: [CS(), ADV(), R24C_WAIT(0.24), R24C_WAIT(0.28), R24C_WAIT(0.48), R24C_WAIT(0.48), R24C_WAIT(0.48), R24C_WAIT(0.48), R24C_WAIT(0.48)],
    config: FORCED,
  });
  const r = await h.call({ goal: 'r24c-wait goal', steps: r24cWaitSteps });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h).map((x) => x[0]), ['click', 'wait', 'wait']);
  assert.equal(r24Rounds(h)[4].waitEvidence, true);
  // Leg b: the text changes at a 0.3 read (below the bar); the 0.48 read comes on an already-stable page. The baseline is
  // the clause's FIRST wait, never the previous round's text.
  const b = harness({
    observations: { p1: r24cWaitObs() },
    script: [CS(), ADV(), R24C_WAIT(0.24), R24C_WAIT(0.28), R24C_WAIT(0.3), R24C_WAIT(0.48), R24C_WAIT(0.48)],
    config: FORCED,
  });
  const rb = await b.call({ goal: 'r24c-wait goal b', steps: r24cWaitSteps });
  assert.equal(rb.status, 'done', `leg b: expected done, got ${rb.status}/${rb.reason}`);
  assert.equal(r24Rounds(b)[5].waitEvidence, true, 'leg b: the advance rides the first-wait baseline');
});

test('T-r24c-wait-bar: a read of 0.34 holds a wait clause and 0.36 advances it (the 0.35 bar, not 0.3 or 0.4)', async () => {
  // r24c recheck: raising the bar to 0.4 left every test green (the legs read 0.3 and 0.48 only).
  const at = (x: number) => [CS(), ADV(), R24C_WAIT(0.24), R24C_WAIT(0.28), ...Array.from({ length: 5 }, () => R24C_WAIT(x))];
  const up = harness({ observations: { p1: r24cWaitObs() }, script: at(0.36), config: FORCED });
  const ru = await up.call({ goal: 'r24c-wait-bar goal up', steps: r24cWaitSteps });
  assert.equal(ru.status, 'done', `0.36: ${ru.status}/${ru.reason}`);
  assert.equal(r24Rounds(up)[4].waitEvidence, true);
  const down = harness({ observations: { p1: r24cWaitObs() }, script: at(0.34), config: FORCED });
  const rd = await down.call({ goal: 'r24c-wait-bar goal down', steps: r24cWaitSteps });
  assert.equal(rd.status, 'fallback', `0.34: ${rd.status}/${rd.reason}`);
  assert.equal(r24Rounds(down).filter((x) => x.waitEvidence !== undefined).length, 0);
});

test('T-r24c-wait-guards: unchanged page text, a read under 0.35 or an error never advance a wait clause', async () => {
  // (1) loading forever
  const h1 = harness({ observations: { p1: [r24cStartObs, r24cLoadingObs] }, script: [CS(), ADV(), R24C_WAIT(0.48)], config: FORCED });
  const r1 = await h1.call({ goal: 'r24c-wait-guards goal 1', steps: r24cWaitSteps });
  assert.equal(r1.status, 'fallback', `leg 1: ${r1.status}/${r1.reason}`);
  assert.equal(r24cWaitRounds(h1).length, 0, 'leg 1: no waitEvidence');
  // (2) the text changed but every read is 0.3
  const h2 = harness({
    observations: { p1: r24cWaitObs() },
    script: [CS(), ADV(), R24C_WAIT(0.24), R24C_WAIT(0.28), R24C_WAIT(0.3), R24C_WAIT(0.3), R24C_WAIT(0.3), R24C_WAIT(0.3), R24C_WAIT(0.3)],
    config: FORCED,
  });
  const r2 = await h2.call({ goal: 'r24c-wait-guards goal 2', steps: r24cWaitSteps });
  assert.equal(r2.status, 'fallback', `leg 2: ${r2.status}/${r2.reason}`);
  assert.equal(r24cWaitRounds(h2).length, 0, 'leg 2: a 0.3 read never advances');
  // (3) the text changed and the read is 0.48 but the page shows an error
  const E = R24C_WAIT(0.48, { error: 0.6, recover: ['give-up', { 'give-up': 0.9 }] });
  const h3 = harness({ observations: { p1: r24cWaitObs() }, script: [CS(), ADV(), R24C_WAIT(0.24), R24C_WAIT(0.28), E, E, E], config: FORCED });
  const r3 = await h3.call({ goal: 'r24c-wait-guards goal 3', steps: r24cWaitSteps });
  assert.notEqual(r3.status, 'done', `leg 3: ${r3.status}/${r3.reason}`);
  assert.equal(r24cWaitRounds(h3).length, 0, 'leg 3: an error never advances');
  // (3b) the strict gate: errorP 0.3 is under errorClear (0.5) but not under sameDocErrorMax (0.25)
  const E3 = R24C_WAIT(0.48, { error: 0.3 });
  const h3b = harness({ observations: { p1: r24cWaitObs() }, script: [CS(), ADV(), R24C_WAIT(0.24), R24C_WAIT(0.28), E3, E3, E3, E3, E3], config: FORCED });
  const r3b = await h3b.call({ goal: 'r24c-wait-guards goal 3b', steps: r24cWaitSteps });
  assert.notEqual(r3b.status, 'done', `leg 3b: ${r3b.status}/${r3b.reason}`);
  assert.equal(r24cWaitRounds(h3b).length, 0, 'leg 3b: errorP 0.3 never advances');
  // (4) two wait clauses: the first clause's stale waitBegin must not fire the second
  const h4 = harness({
    observations: { p1: [r24cLoadingObs, r24cLoadingObs, ...Array.from({ length: 9 }, () => r24cShownObs)] },
    script: [R24C_WAIT(0.2), R24C_WAIT(0.2), ...Array.from({ length: 8 }, () => R24C_WAIT(0.48))],
    config: FORCED,
  });
  const r4 = await h4.call({ goal: 'r24c-wait-guards goal 4', steps: ['wait until the first text appears', 'wait until the second text appears'] });
  assert.equal(r4.status, 'fallback', `leg 4: ${r4.status}/${r4.reason}`);
  assert.ok(r24cWaitRounds(h4).length <= 1, 'leg 4: at most one waitEvidence round');
  // (5) a clause that does not wait ('click ...') never takes the wait bar even when Jev decides wait and the text changes
  const h5 = harness({
    observations: { p1: [r24cStartObs, r24cLoadingObs, r24cLoadingObs, r24cLoadingObs] },
    script: [R24C_WAIT(0.2), R24C_WAIT(0.4), R24C_WAIT(0.4), R24C_WAIT(0.4)],
    config: FORCED,
  });
  const r5 = await h5.call({ goal: 'r24c-wait-guards goal 5', steps: ['click the Start button'] });
  assert.notEqual(r5.status, 'done', `leg 5: ${r5.status}/${r5.reason}`);
  assert.equal(r24cWaitRounds(h5).length, 0, 'leg 5: a click clause never takes the wait bar');
});

test('T-r24c-stuck2-auto: the second stuck round goes back even where Jev would answer give-up', async () => {
  const h = harness({
    observations: { p1: [stuckDeep, stuckDeep, stuckDeep, stuckMid, stuckMid, hub, formPage] },
    script: [NONE(), NONE(), STUCK('back'), NONE(), CS({ recover: ['give-up', { 'give-up': 0.9 }] }), ADV()],
  });
  const r = await h.call({ goal: 'r24c-stuck2-auto goal', steps: ['open the Form page'] });
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  assert.deepEqual(actsOf(h), [['back', null, undefined], ['back', null, undefined], ['click', 'e1', undefined]]);
  assert.equal(stuckReqs(h).length, 1);
});

test('T-r24c-pressfocus-keyclause: a press split onto the focused field never commits on a clause that names no key', async () => {
  const h = harness({
    observations: { p1: [todoPage] },
    script: [PRESS(0.36, 'Enter', { action: ['press', { press: 0.46, click: 0.44, none: 0.05 }], target: ['e1', { e1: 0.63, none: 0.36, ambiguous: 0.01 }] })],
  });
  const r = await h.call({ goal: 'r24c-pressfocus-keyclause goal', steps: ['click the New todo field'] });
  assert.equal(r.status, 'fallback', `expected fallback, got ${r.status}/${r.reason}`);
  assert.equal(h.driver.actCalls().filter((x) => x.op === 'press').length, 0, 'no press act');
  assert.equal(r24Rounds(h).filter((x) => x.pressFocusSum !== undefined).length, 0, 'no pressFocusSum round');
});

test('T-r24c-pressfocus-keyclause-legacy: the legacy single step and its takeover continuation never press on a clause that names no key', async () => {
  for (const input of [{ goal: 'r24c-pressfocus-keyclause goal legacy', step: 'click the New todo field' }, { goal: 'r24c-pressfocus-keyclause goal takeover', step: 'click the New todo field', takeover: true }]) {
    const l = harness({
      observations: { p1: [todoPage] },
      script: [PRESS(0.36, 'Enter', { action: ['press', { press: 0.46, click: 0.44, none: 0.05 }], target: ['none', { none: 0.5, e1: 0.47, ambiguous: 0.03 }] })],
    });
    await l.call(input);
    assert.equal(l.driver.actCalls().filter((x) => x.op === 'press').length, 0, `${JSON.stringify(input)}: no press act`);
  }
});

// r24c recheck: the cover named in target-covered evidence is the one value-bearing string of a RESULT that no
// backstop covers (the request and log backstops stop at Jev and the log); a site-deletion run left the chain-commit
// and pick sites green, so this pins both with a current-call value and a remembered one.
test('T-r24c-coveredby: a cover named like a bound value is redacted in target-covered evidence (chain commit and pick)', async () => {
  const SECRET = 'veil-oat-milk-91';
  for (const mode of ['commit', 'commit-remembered', 'pick'] as const) {
    const memory = new ValueMemory();
    if (mode === 'commit-remembered') memory.bind({ item1: SECRET });
    const h = harness({
      observations: { p1: [observation({ elements: [el({ obscured: true, coveredBy: SECRET })] })] },
      script: [CS()],
      ...(mode === 'commit-remembered' ? { valueMemory: memory } : {}),
    });
    const hits0 = redactionBackstopHits();
    const r = await h.call({
      goal: `r24c-coveredby goal ${mode}`,
      steps: ['click Details'],
      ...(mode === 'commit-remembered' ? {} : { values: { item1: SECRET } }),
      ...(mode === 'pick' ? { pick: { role: 'button', name: 'Details', action: 'click' } } : {}),
    });
    assert.equal(r.reason, 'target-covered', `${mode}: ${r.status}/${r.reason}`);
    assertNoValues(JSON.stringify(r), { item1: SECRET });
    assert.ok((r.step_review?.candidates ?? []).some((c) => c.label === '<value:item1>'), `${mode}: the cover is named by its marker`);
    assert.equal(redactionBackstopHits(), hits0, `${mode}: a site, not the backstop, redacted it`);
  }
});

// r24c recheck: the confirmed-token act labels its result's `last_action` from the element name; a site-deletion run
// left that site (the one result string of the token path no backstop covers) green.
test('T-r24c-token-label: a confirmed token act redacts a value-named element in last_action', async () => {
  const SECRET = 'veil-oat-milk-91';
  const placePage = observation({ elements: [el({ type: 'submit', name: 'Place ' + SECRET })] });
  const h = harness({
    observations: { p1: [placePage] },
    script: [NONE(), NONE()],
    config: { policy: { mode: 'enforce' } },
  });
  const goal = 'r24c-token-label goal';
  const steps = ['place the order'];
  const values = { item1: SECRET };
  const r1 = await h.call({ goal, steps, values, pick: { role: 'button', name: 'Place ' + SECRET, action: 'click' } });
  assert.equal(r1.status, 'needs_confirmation', `${r1.status}/${r1.reason}`);
  const r2 = await h.call({ goal, steps, values, confirm_token: r1.confirm_token });
  assert.equal(r2.last_action?.label, 'Place <value:item1>', `${r2.status}/${r2.reason} ${JSON.stringify(r2.last_action)}`);
  assertNoValues(JSON.stringify(r1), values);
  assertNoValues(JSON.stringify(r2), values);
});

// r24c recheck: the candidate labels of a RESULT (`step_review.candidates`, `candidates`) are built by candidateOf at five
// loop sites; a site-argument deletion run left four of them green (results carry no backstop).
test('T-r24c-candidates: a value in an element name is redacted in the candidates of pick and covered-target results', async () => {
  const SECRET = 'veil-oat-milk-91';
  const named = (id: string, extra: Record<string, unknown> = {}) => el({ id, path: '#' + id, name: 'Open ' + SECRET, ...extra });
  const values = { item1: SECRET };
  const labelsOf = (r: WingmanResult): string[] =>
    [...(r.step_review?.candidates ?? []), ...(r.candidates ?? [])].map((c) => (c as { label: string }).label);
  const legs: Array<{ name: string; elements: ElementRecord[]; pick?: Record<string, unknown>; reason: string }> = [
    { name: 'chain commit onto a covered element', elements: [named('e1', { obscured: true, coveredBy: 'div#veil' })], reason: 'target-covered' },
    { name: 'pick onto a covered element', elements: [named('e1', { obscured: true, coveredBy: 'div#veil' })], pick: { role: 'button', name: 'Open ' + SECRET, action: 'click' }, reason: 'target-covered' },
    { name: 'pick matching two elements', elements: [named('e1'), named('e2')], pick: { role: 'button', name: 'Open ' + SECRET, action: 'click' }, reason: 'target-uncertain' },
    { name: 'pick with a verb the element does not fit', elements: [named('e1')], pick: { role: 'button', name: 'Open ' + SECRET, action: 'check' }, reason: 'target-uncertain' },
  ];
  for (const leg of legs) {
    const h = harness({ observations: { p1: [observation({ elements: leg.elements })] }, script: [CS()] });
    const r = await h.call({ goal: `r24c-candidates goal ${leg.name}`, steps: ['click Open'], values, ...(leg.pick ? { pick: leg.pick } : {}) });
    assert.equal(r.reason, leg.reason, `${leg.name}: ${r.status}/${r.reason}`);
    assertNoValues(JSON.stringify(r), values);
    assert.ok(labelsOf(r).some((l) => l.includes('<value:item1>')), `${leg.name}: a candidate carries the marker (${labelsOf(r).join(' | ')})`);
  }
});

// r24c recheck: a seeded property run (250 random value sets, pages and call mixes, ~1 s). Every request, log record and result of
// every call must be free of every remembered value, and no backstop may fire (a site miss shows only there). It fails under
// KB_CROSS_CALL_REDACT (1,213 leaks) and under a deleted site (hits), so a green run is a real zero.
test('T-r24c-acterror: a thrown act error naming a bound or remembered value is redacted in the log record at its site', async () => {
  // r24c recheck: the loop's describeActError call argument survived deletion (only the unit test pinned the redaction; the log backstop repaired the rest).
  const SECRET = 'veil-oat-milk-91';
  for (const mode of ['bound', 'remembered'] as const) {
    const memory = new ValueMemory();
    if (mode === 'remembered') memory.bind({ item1: SECRET });
    const h = harness({ observations: { p1: [observation()] }, script: [CS()], ...(mode === 'remembered' ? { valueMemory: memory } : {}) });
    h.driver.act = async () => {
      throw new ActFailedError(`locator.click: ${SECRET} is not clickable`);
    };
    const hits0 = redactionBackstopHits();
    const r = await h.call({ goal: `r24c-acterror goal ${mode}`, steps: ['click Details'], ...(mode === 'bound' ? { values: { item1: SECRET } } : {}) });
    assert.equal(r.reason, 'act-failed', `${mode}: ${r.status}/${r.reason}`);
    assert.equal(h.records[0].act_error?.head, 'locator.click: <value:item1> is not clickable', mode);
    assertNoValues(JSON.stringify(h.records[0]), { item1: SECRET });
    assert.equal(redactionBackstopHits(), hits0, `${mode}: a site, not the backstop, redacted the error line`);
  }
});

test('T-r24c-repeat-candidate: a value in the repeated element name is redacted in the repeat guard evidence', async () => {
  // r24c recheck: the repeat guard's candidateOf argument was the last result-side call site that survived deletion.
  const SECRET = 'veil-oat-milk-91';
  const named = { ...retrieveEl, name: 'Retrieve ' + SECRET, fingerprint: { ...retrieveEl.fingerprint, name: 'Retrieve ' + SECRET } };
  const formA = observation({ url: 'https://example.com/reset', title: 'Reset', elements: [named], text: 'reset form' });
  const formB = observation({ url: 'https://example.com/reset', title: 'Error', elements: [named], text: 'Internal Server Error' });
  const values = { item1: SECRET };
  const h = harness({ observations: { p1: [formA, formB] }, script: [CS(), POST(), CS({ step_done: 0.1 })], config: FORCED });
  const r = await h.call({ goal: 'r24c-repeat-candidate goal', steps: SUBMIT_STEPS, values });
  assert.equal(r.step_review?.why, 'repeat', `${r.status}/${r.reason}`);
  assertNoValues(JSON.stringify(r), values);
  assert.ok((r.step_review?.candidates ?? []).some((c) => c.label.includes('<value:item1>')), 'the repeated element is named by its marker');
});

test('T-r24c-option: a value in an option label is redacted in the chunk requests and the final request of a native select', async () => {
  // r24c recheck: the local label match skips the option requests whenever the bound value equals a label, so no earlier
  // test reached buildOptionRequests / buildOptionFinalRequest with a value-bearing label (both call-site arguments survived deletion).
  const SECRET = 'veil-oat-milk-91';
  const options = Array.from({ length: 260 }, (_, i) => ({ value: 'o' + i, label: i === 3 ? SECRET : i === 255 ? 'x ' + SECRET.toUpperCase() : 'Opt ' + i }));
  const select = el({ id: 'e1', path: '#sel', name: 'Pick', role: 'combobox', tag: 'select', type: '', editable: false, state: { disabled: false, selected: 'Opt 0' }, options });
  const values = { pick: 'no-such-option', item1: SECRET };
  const h = harness({
    observations: { p1: [observation({ elements: [select] }), observation({ elements: [{ ...select, state: { disabled: false, selected: 'Opt 3' } }] })] },
    script: [
      CS({ action: ['select', { select: 0.9, none: 0.05 }], target: ['e1', { e1: 0.9, none: 0.05 }], value: ['pick', { pick: 0.9 }] }),
      { option: ['o4', { o4: 0.9, none: 0.05 }] },
      { option: ['o6', { o6: 0.9, none: 0.05 }] },
      { option: ['o1', { o1: 0.9, none: 0.05 }] },
      ADV(),
    ],
  });
  const hits0 = redactionBackstopHits();
  const r = await h.call({ goal: 'r24c-option goal', steps: ['select the value named pick in the Pick dropdown'], values });
  const optionReqs = h.requests.filter((q) => q.questions.option !== undefined);
  assert.equal(optionReqs.length, 3, `two chunk requests and one final request (${r.status}/${r.reason})`);
  for (const q of h.requests) assertNoValues(JSON.stringify(q), values);
  const crit = (q: JevRequest): string[] => Object.values((q.questions.option as { criteria: Record<string, string> }).criteria);
  assert.ok(crit(optionReqs[0]).includes('<value:item1>'), 'chunk 1 names the value by its marker');
  assert.ok(crit(optionReqs[1]).includes('x <value:item1>'), 'chunk 2 names the upper-cased value by its marker');
  assert.deepEqual(crit(optionReqs[2]).slice(0, 2), ['<value:item1>', 'x <value:item1>'], 'the final request carries both winners redacted');
  assert.equal(redactionBackstopHits(), hits0, 'a site, not the backstop, redacted the option labels');
});

test('T-r24c-fuzz: no remembered value reaches a request, a record or a result (250 random cross-call runs)', async () => {
  let seed = 987654321;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)];
  const POOL = ['zqovel', 'Kiwi-Plum', 'Orange Pie 7', 'a.b@zq.io', 'c++ guide', '(x)[y]', 'Ünïcode Wörd', 'zq_under_score', 'MiXeD CaSe Val', 'veil-oat-milk-91', 'jo$h^smith', 'weird\path', 'quote"d val', 'x.y.z.w'];
  const caseVar = (v: string) => pick([v, v.toUpperCase(), v.toLowerCase()]);
  const hits0 = redactionBackstopHits();
  const failures: string[] = [];
  for (let it = 0; it < 250; it += 1) {
    const mem = new ValueMemory(3 + Math.floor(rnd() * 5));
    const vals: Record<string, string> = {};
    const nv = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < nv; i += 1) vals['v' + i] = pick(POOL) + (rnd() < 0.5 ? '' : String(it));
    const V = Object.values(vals);
    const any = () => pick(V);
    const els = [
      el({ id: 'e1', path: '#new', name: 'New ' + any(), editable: true, role: 'textbox', tag: 'input', type: 'text' }),
      el({ id: 'e2', path: '#add', name: 'Add ' + any(), role: 'button', tag: 'button', editable: false }),
      el({ id: 'e3', path: '#chk', name: any(), role: 'checkbox', tag: 'input', type: 'checkbox', editable: false, state: { disabled: false, checked: false } }),
      el({ id: 'e4', path: '#sel', name: 'Pick', role: 'combobox', tag: 'select', type: '', editable: false, state: { disabled: false, selected: any() }, options: V.map((v, i) => ({ value: 'o' + i, label: v })) }),
      el({ id: 'e5', path: '#veil', name: 'Overlay ' + any(), role: 'button', tag: 'button', editable: false, obscured: rnd() < 0.4, coveredBy: rnd() < 0.5 ? any() : 'div#veil' }),
    ];
    const obs = () => observation({ url: 'https://example.com/p/' + (rnd() < 0.5 ? 'list' : (any().replace(/[^A-Za-z0-9._@-]/g, '') || 'x')), title: 'T ' + caseVar(any()), text: 'row ' + caseVar(any()) + ' done ' + any(), elements: els });
    const h = harness({
      observations: { p1: Array.from({ length: 6 }, obs) },
      script: [CS(), CS({ action: ['fill', { fill: 0.9, none: 0.05 }], target: ['e1', { e1: 0.9, none: 0.05 }], value: ['v0', { v0: 0.9 }] }), CS({ action: ['select', { select: 0.9, none: 0.05 }], target: ['e4', { e4: 0.9, none: 0.05 }], value: ['v0', { v0: 0.9 }], option: ['o0', { o0: 0.9, none: 0.05 }] }), CS({ action: ['check', { check: 0.9, none: 0.05 }], target: ['e3', { e3: 0.9, none: 0.05 }] }), CS({ target: ['e5', { e5: 0.9, none: 0.05 }] }), ADV()].map((e) => ({ ...e, group: ['g1', { g1: 0.9, g2: 0.05 }] as [string, Record<string, number>] })),
      valueMemory: mem,
      logLabels: rnd() < 0.7,
      // a third of the runs force the two-stage path (max_elements 4 < the five elements), so group and target requests carry the value-named elements too
      config: { ...(rnd() < 0.3 ? { policy: { mode: 'enforce' as const } } : {}), ...(rnd() < 0.35 ? { budgets: { ...DEFAULT_BUDGETS, max_elements: 4 } } : {}) },
    });
    let nreq = 0;
    let nrec = 0;
    const check = (what: string, r: WingmanResult | null) => {
      const blob = JSON.stringify([...h.requests.slice(nreq), ...h.records.slice(nrec), r]).toLowerCase();
      for (const [n, v] of Object.entries(vals)) {
        if (blob.includes(v.toLowerCase())) failures.push(`it${it} ${what}: leaked ${n}=${JSON.stringify(v)} in ${blob.slice(Math.max(0, blob.indexOf(v.toLowerCase()) - 80), blob.indexOf(v.toLowerCase()) + 60)}`);
      }
      nreq = h.requests.length;
      nrec = h.records.length;
    };
    const r1 = await h.call({ goal: 'fz g1 ' + it, steps: ['type the value named v0 into the New field', 'click the Add button'], values: vals });
    check('call1', r1);
    for (let k = 0; k < 3; k += 1) {
      const kind = pick(['step', 'check', 'pick', 'select', 'do']);
      const mention = `${pick(['find', 'check', 'open', 'press', 'select'])} ${caseVar(any())}${pick(['', '.', ' now', '!'])}`;
      let r: WingmanResult;
      if (kind === 'check') r = await h.callCheck({ question: `Is ${caseVar(any())} shown?` });
      else if (kind === 'pick') r = await h.call({ goal: 'fz gp ' + it + k, steps: [mention], pick: { role: pick(['button', 'checkbox', 'textbox']), name: pick(els).name, action: pick(['click', 'check']) } });
      else if (kind === 'do') r = await h.callDo({ goal: 'fz do ' + it + k + ' ' + caseVar(any()) });
      else r = await h.call({ goal: 'fz g ' + it + k + ' ' + caseVar(any()), steps: [mention, 'click ' + caseVar(any())], ...(kind === 'select' ? { values: { x0: any() } } : {}) });
      check(`call${k + 2}:${kind}`, r);
    }
  }
  assert.equal(failures.length, 0, `${failures.length} leaks, first: ${failures.slice(0, 3).join(' || ')}`);
  assert.equal(redactionBackstopHits(), hits0, 'a site missed a value (backstop repaired it)');
});

// ===================================================================
// r24e (spec .build-r24e-intake.md): a pick whose verb names the NEXT clause
// (r24d t11 rep 1: pick press on cursor 0 = "type item2", whose fill landed
// in the earlier call) must apply to that clause and advance past it, never
// re-run the earlier clause's act. Flag KB_PICK_VERB_ALIGN.
// ===================================================================

const r24eInput = (): ElementRecord =>
  el({
    id: 'e1',
    path: '#new-todo',
    tag: 'input',
    role: 'textbox',
    name: 'New Todo Input',
    type: 'text',
    editable: true,
    state: { disabled: false, filled: true },
    fingerprint: { tag: 'input', role: 'textbox', name: 'New Todo Input', x: 0, y: 0 },
  });
const r24ePick = (over: Record<string, unknown> = {}) => ({ role: 'textbox', name: 'New Todo Input', action: 'press', key: 'Enter', ...over });
const TYPE_ITEM2 = 'type the value named item2 into the new-todo field';
const TODO_VALUES = { item2: 'second entry' };

/** The r24d t11 caller: a type clause re-acts (fill at stepDone 0.1, the trace's 0.11-0.14) whenever it is the active
 * clause; every other clause reads done. A clause run on the wrong cursor therefore shows as fills. */
function r24eAsk(): JevAsk {
  return async (request) => {
    const step = (request.state as { step?: string }).step ?? '';
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 },
      blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.05 },
      error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 },
      right_page: { type: 'noul', noul: 0.95 },
      ready: { type: 'noul', noul: 0.95 },
    };
    if (/^type\b/.test(step)) {
      answers.step_done = { type: 'noul', noul: 0.1 };
      answers.action = choice('fill', { fill: 0.9, none: 0.05 });
      answers.target = choice('e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 });
      answers.value = choice('item2', { item2: 0.9, none: 0.05 });
    } else {
      answers.step_done = { type: 'noul', noul: 0.95 };
    }
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
}
const r24eOps = (h: Harness) => h.driver.actCalls().map((a) => a.op);
const r24eCursors = (h: Harness) => h.records[h.records.length - 1].phases!.rounds.map((r) => r.cursor);

test('T-r24e-align: a press pick on a type clause whose next clause presses applies to the press clause and advances past it', async () => {
  const h = harness({ observations: { p1: [observation({ elements: [r24eInput()] })] }, script: [], ask: r24eAsk() });
  const r = await h.call({
    goal: 'chain-r24e-align goal',
    steps: [`${TYPE_ITEM2} and press Enter`, "check the first todo item's complete checkbox"],
    values: TODO_VALUES,
    pick: r24ePick(),
  });
  assert.deepEqual(r24eOps(h), ['press'], 'exactly one submit of item2 and no re-run of the type clause');
  assert.equal(h.driver.actCalls()[0].value, 'Enter');
  assert.equal(r.status, 'done', `got ${r.status}/${r.reason}`);
  assert.deepEqual(r.progress, { step_index: 2, steps_done: 2, steps_total: 2 }, 'both caller steps done');
  const cursors = r24eCursors(h);
  assert.equal(cursors[0], 1, 'the pick round ran on the press clause');
  assert.ok(!cursors.includes(0), 'the type clause never ran');
  assert.deepEqual(cursors, [1, 1, 2], 'the pick acted under the press clause, which advanced to the check clause (past the press clause)');
});

test('T-r24e-guards: a pick that fits the current clause, or fits neither clause, behaves as before', async () => {
  const run = async (tag: string, steps: string[], pick: Record<string, unknown>, values: Record<string, string> = TODO_VALUES) => {
    const h = harness({ observations: { p1: [observation({ elements: [r24eInput(), el({ id: 'e2', path: '#go', name: 'Go' })] })] }, script: [], ask: r24eAsk() });
    await h.call({ goal: `chain-r24e-guards ${tag} goal`, steps, values, pick });
    return h;
  };
  // (a) the pick fits the CURRENT clause (it names press): no skip, though the next clause presses too.
  const a = await run('a', ['press Enter after you type the value named item2', 'press Enter again to confirm'], r24ePick());
  assert.equal(r24eCursors(a)[0], 0, 'a press pick on a press clause stays on it');
  // (b) neither clause fits a click pick: the pick runs on the current (type) clause.
  const b = await run('b', [TYPE_ITEM2, 'press Enter'], r24ePick({ action: 'click', name: 'Go', role: 'button', key: undefined }));
  assert.equal(r24eCursors(b)[0], 0, 'a click pick never aligns');
  // (c) the next clause does not press: no skip.
  const c = await run('c', [TYPE_ITEM2, "check the first todo item's complete checkbox"], r24ePick());
  assert.equal(r24eCursors(c)[0], 0, 'a press pick whose next clause does not press stays on the type clause');
  // (d) the current clause is not a type clause: no skip.
  const d = await run('d', ['click the Go button', 'press Enter'], r24ePick());
  assert.equal(r24eCursors(d)[0], 0, 'a press pick over a click clause stays on it');
  // (e) the next clause names another key: no skip.
  const e = await run('e', [TYPE_ITEM2, 'press Tab'], r24ePick());
  assert.equal(r24eCursors(e)[0], 0, 'a press pick naming Enter never takes a press Tab clause');
  // (f) a final type clause has no next clause.
  const f = await run('f', [TYPE_ITEM2], r24ePick());
  assert.equal(r24eCursors(f)[0], 0, 'no next clause, no skip');
});

// r24e verifier: the alignment skips a type clause on the strength of the caller's press pick alone. It must (a) need
// the press target to hold text (an empty field is no evidence the fill landed: the skip would end done with the value
// never typed) and (b) move the cursor only when the pick actually acts (the cursor is stored in chain memory).
const r24eInputAt = (filled: boolean, extra: Partial<ElementRecord> = {}): ElementRecord => ({ ...r24eInput(), state: { disabled: false, filled }, ...extra });
const R24E_STEPS = [`${TYPE_ITEM2} and press Enter`, "check the first todo item's complete checkbox"];

test('T-r24e-empty: a press pick on an EMPTY field does not skip the type clause (the fill still runs)', async () => {
  const h = harness({ observations: { p1: [observation({ elements: [r24eInputAt(false)] })] }, script: [], ask: r24eAsk() });
  await h.call({ goal: 'chain-r24e-empty goal', steps: R24E_STEPS, values: TODO_VALUES, pick: r24ePick() });
  assert.equal(r24eCursors(h)[0], 0, 'the pick round stays on the type clause');
  assert.ok(r24eOps(h).includes('fill'), `the value is typed, ops ${JSON.stringify(r24eOps(h))}`);
});

test('T-r24e-unresolved: a pick that does not act leaves the cursor on the type clause for the resume', async () => {
  const h = harness({ observations: { p1: [observation({ elements: [r24eInputAt(true)] })] }, script: [], ask: r24eAsk() });
  const r1 = await h.call({ goal: 'chain-r24e-unresolved goal', steps: R24E_STEPS, values: TODO_VALUES, pick: r24ePick({ name: 'No Such Box' }) });
  assert.equal(r1.reason, 'target-uncertain');
  await h.call({ goal: 'chain-r24e-unresolved goal', steps: R24E_STEPS, values: TODO_VALUES });
  assert.equal(r24eCursors(h)[0], 0, 'the resume starts on the type clause, not past it');
});

test('T-r24e-covered: a covered press target leaves the cursor on the type clause for the resume', async () => {
  const h = harness({ observations: { p1: [observation({ elements: [r24eInputAt(true, { obscured: true, coveredBy: 'div#overlay' })] })] }, script: [], ask: r24eAsk() });
  const r1 = await h.call({ goal: 'chain-r24e-covered goal', steps: R24E_STEPS, values: TODO_VALUES, pick: r24ePick() });
  assert.equal(r1.reason, 'target-covered');
  await h.call({ goal: 'chain-r24e-covered goal', steps: R24E_STEPS, values: TODO_VALUES });
  assert.equal(r24eCursors(h)[0], 0, 'the resume starts on the type clause, not past it');
});

// ---- r25: press-after-fill mechanical press ----

const r25Input = (filled: boolean): ElementRecord =>
  el({
    id: 'e1',
    path: '#new-todo',
    tag: 'input',
    role: 'textbox',
    name: 'New Todo Input',
    type: 'text',
    editable: true,
    state: { disabled: false, filled },
    fingerprint: { tag: 'input', role: 'textbox', name: 'New Todo Input', x: 0, y: 0 },
  });

/** The r25 ask: a type clause fills at step_done 0.3 (above the 0.25 stateAdvance
 * bar so the cursor advances after the fill lands); every other clause reads
 * done (step_done 0.95). A press clause that reaches Jev (the rule did NOT fire)
 * gets no action and bounces no-match — proving the rule skipped the ask. */
function r25Ask(): JevAsk {
  return async (request) => {
    const step = (request.state as { step?: string }).step ?? '';
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 },
      blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.05 },
      error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 },
      right_page: { type: 'noul', noul: 0.95 },
      ready: { type: 'noul', noul: 0.95 },
    };
    if (/^type\b/.test(step)) {
      answers.step_done = { type: 'noul', noul: 0.3 };
      answers.action = choice('fill', { fill: 0.9, none: 0.05 });
      answers.target = choice('e1', { e1: 0.9, none: 0.05, ambiguous: 0.05 });
      answers.value = choice('item1', { item1: 0.9, none: 0.05 });
    } else {
      answers.step_done = { type: 'noul', noul: 0.95 };
    }
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
}

const R25_VALUES = { item1: 'first entry' };
const R25_STEPS = ['type the value named item1 into the new-todo field', 'press Enter'];

test('T-r25-pressafterfill: a press clause right after a landed fill presses the key mechanically (no Jev ask)', async () => {
  const obs0 = observation({ elements: [r25Input(false)], text: 'todos' });
  const obs1 = observation({ elements: [r25Input(true)], text: 'todos' });
  const obs2 = observation({ elements: [r25Input(true)], text: 'todos first entry added' });
  // 4 observations: pre-fill, post-fill (advance), pre-press (same as post-fill), post-press (changed).
  const h = harness({ observations: { p1: [obs0, obs1, obs1, obs2] }, script: [], ask: r25Ask() });
  const r = await h.call({ goal: 'chain-r25-pressafterfill goal', steps: R25_STEPS, values: R25_VALUES });
  const ops = h.driver.actCalls().map((a) => a.op);
  assert.deepEqual(ops, ['fill', 'press'], `expected [fill, press], got ${JSON.stringify(ops)}`);
  assert.equal(ops.filter((o) => o === 'press').length, 1, 'exactly one press (no duplicate)');
  assert.equal(r.status, 'done', `got ${r.status}/${r.reason}`);
  assert.deepEqual(r.progress, { step_index: 2, steps_done: 2, steps_total: 2 }, 'both caller steps done');
});

test('T-r25-pressafterfill-guards: each guard prevents the rule from firing when it should not', async () => {
  const run = async (tag: string, opts: {
    steps: string[];
    values?: Record<string, string>;
    obs?: Observation[];
    ask?: JevAsk;
  }) => {
    const filled = observation({ elements: [r25Input(true)], text: 'todos' });
    const defaultObs = [
      observation({ elements: [r25Input(false)], text: 'todos' }),
      filled, filled,
      observation({ elements: [r25Input(true)], text: 'todos changed' }),
    ];
    const h = harness({ observations: { p1: opts.obs ?? defaultObs }, script: [], ask: opts.ask ?? r25Ask() });
    await h.call({ goal: `chain-r25-guards ${tag} goal`, steps: opts.steps, values: opts.values ?? R25_VALUES });
    return h;
  };
  // (a) the clause is not a press clause: no mechanical press.
  const a = await run('a', { steps: ['type the value named item1 into the new-todo field', 'check the first checkbox'] });
  assert.ok(!a.driver.actCalls().some((c) => c.op === 'press'), 'a non-press clause never mechanically presses');
  // (b) cursor 0 (first clause is a press, no previous fill). Non-vacuous: the
  // ask returns a press action with low step_done so the loop WOULD press if
  // the rule fired. The assertion checks the rule's telemetry marker is absent
  // (the rule didn't fire), not that no press happened — a Jev-decided press
  // is fine. The cursor===0 guard is redundant with the prev-clause check
  // (clauses[-1] is undefined, PICK_FILL_VERB_RE.test(undefined) is false),
  // but kept as defensive belt-and-suspenders.
  const bAsk: JevAsk = async (request) => {
    const step = (request.state as { step?: string }).step ?? '';
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 }, blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.05 }, error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 }, right_page: { type: 'noul', noul: 0.95 },
      ready: { type: 'noul', noul: 0.95 }, step_done: { type: 'noul', noul: 0.1 },
      action: choice('press', { press: 0.9 }),
      target: choice('e1', { e1: 0.9 }),
    };
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
  const bObs = [
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(false)], text: 'todos' }),
  ];
  const b = await run('b', { steps: ['press Enter'], obs: bObs, ask: bAsk });
  const bRounds = b.records[0]?.phases?.rounds ?? [];
  assert.ok(!bRounds.some((r) => r.pressAfterFill === true), 'a first-clause press never fires the rule (telemetry)');
  // (c) the previous clause is not a fill.
  const c = await run('c', { steps: ['click the Go button', 'press Enter'], values: {} });
  assert.ok(!c.driver.actCalls().some((c2) => c2.op === 'press'), 'a press after a click clause never fires the rule');
  // (d) the previous clause is also a press.
  const d = await run('d', { steps: ['press Tab', 'press Enter'] });
  assert.ok(!d.driver.actCalls().some((c2) => c2.op === 'press'), 'a press after a press clause never fires the rule');
  // (f) the last act was a click (not a fill) on the previous clause.
  const fObs = [
    observation({ elements: [r25Input(false), el({ id: 'e2', path: '#btn', name: 'Go', role: 'button', editable: false })], text: 'todos' }),
    observation({ elements: [r25Input(true), el({ id: 'e2', path: '#btn', name: 'Go', role: 'button', editable: false })], text: 'todos' }),
    observation({ elements: [r25Input(true), el({ id: 'e2', path: '#btn', name: 'Go', role: 'button', editable: false })], text: 'todos clicked' }),
    observation({ elements: [r25Input(true), el({ id: 'e2', path: '#btn', name: 'Go', role: 'button', editable: false })], text: 'todos clicked' }),
    observation({ elements: [r25Input(true), el({ id: 'e2', path: '#btn', name: 'Go', role: 'button', editable: false })], text: 'todos clicked done' }),
  ];
  const fAsk: JevAsk = async (request) => {
    const step = (request.state as { step?: string }).step ?? '';
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 }, blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.05 }, error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 }, right_page: { type: 'noul', noul: 0.95 },
      ready: { type: 'noul', noul: 0.95 },
    };
    if (/^type\b/.test(step)) {
      answers.step_done = { type: 'noul', noul: 0.1 };
      answers.action = choice('fill', { fill: 0.9 });
      answers.target = choice('e1', { e1: 0.9 });
      answers.value = choice('item1', { item1: 0.9 });
    } else if (/^click\b/.test(step)) {
      answers.step_done = { type: 'noul', noul: 0.1 };
      answers.action = choice('click', { click: 0.9 });
      answers.target = choice('e2', { e2: 0.9 });
    } else {
      answers.step_done = { type: 'noul', noul: 0.95 };
    }
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
  const f = await run('f', {
    steps: ['type the value named item1 into the new-todo field', 'click the Go button', 'press Enter'],
    obs: fObs, ask: fAsk,
  });
  assert.ok(!f.driver.actCalls().some((c2) => c2.op === 'press'), 'a press after a click (not a fill) never fires the rule');
  // (g) the fill result is not 'filled' (field still empty).
  const gObs = [
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(false)], text: 'todos' }),
  ];
  const g = await run('g', { steps: R25_STEPS, obs: gObs });
  assert.ok(!g.driver.actCalls().some((c2) => c2.op === 'press'), 'a fill that did not land (result not filled) never fires the rule');
  // (h) the filled element is gone from the page on the press round.
  const hObs = [
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(true)], text: 'todos' }),
    observation({ elements: [], text: 'todos gone' }),
    observation({ elements: [], text: 'todos gone' }),
  ];
  const h2 = await run('h', { steps: R25_STEPS, obs: hObs });
  assert.ok(!h2.driver.actCalls().some((c2) => c2.op === 'press'), 'a press after a fill whose element is gone never fires the rule');
  // (i) the filled element is not editable on the press round.
  const iObs = [
    observation({ elements: [r25Input(false)], text: 'todos' }),
    observation({ elements: [r25Input(true)], text: 'todos' }),
    observation({ elements: [{ ...r25Input(true), editable: false }], text: 'todos' }),
    observation({ elements: [{ ...r25Input(true), editable: false }], text: 'todos' }),
  ];
  const i = await run('i', { steps: R25_STEPS, obs: iObs });
  assert.ok(!i.driver.actCalls().some((c2) => c2.op === 'press'), 'a press on a non-editable element never fires the rule');
});

test('T-r25-pressafterfill-gate-confirm: the mechanical press goes through the gate under confirm; gate off stays mechanical', async () => {
  // The filled element is inside a <form> (form: 0); gateHeuristic's
  // enter-in-form rule fires on ANY element-targeted press in a form
  // (gate.ts: op === 'press' && el.form >= 0). The mechanical press must take
  // the same gate path as a Jev-decided press: under gate.mode confirm it
  // returns needs_confirmation BEFORE the press executes. Gate off (default):
  // gate:true is a no-op, the press fires with zero Jev asks.
  const forms = [{ index: 0, id: 'todo-form', name: 'todo', actionPath: '/add', method: 'post' }];
  const formEl = (filled: boolean): ElementRecord => ({ ...r25Input(filled), form: 0 });
  const mkObs = () => [
    observation({ elements: [formEl(false)], text: 'todos', forms }),
    observation({ elements: [formEl(true)], text: 'todos', forms }),
    observation({ elements: [formEl(true)], text: 'todos', forms }),
    observation({ elements: [formEl(true)], text: 'todos first entry added', forms }),
  ];
  // (a) confirm: needs_confirmation, press NOT executed.
  const h = harness({
    observations: { p1: mkObs() },
    script: [],
    ask: r25Ask(),
    config: { policy: { mode: 'enforce' as const } },
  });
  const r = await h.call({ goal: 'chain-r25-gate-confirm goal', steps: R25_STEPS, values: R25_VALUES });
  const ops = h.driver.actCalls().map((a) => a.op);
  assert.deepEqual(ops, ['fill'], `press must not execute before confirmation, got ${JSON.stringify(ops)}`);
  assert.equal(r.status, 'needs_confirmation', `enter-in-form must stop under confirm; got ${r.status}/${r.reason}`);
  assert.equal(r.reason, 'irreversible-heuristic');
  // (b) gate off: mechanical press fires, zero Jev asks on the press clause.
  let pressAsks = 0;
  const inner = r25Ask();
  const counting: JevAsk = async (request, ...rest) => {
    // Asks BEFORE the press act would be the decision ask; the post-press
    // verification ask is legitimate.
    const pressed = h2.driver.actCalls().some((a) => a.op === 'press');
    if (!pressed && /^press\b/.test((request.state as { step?: string }).step ?? '')) pressAsks += 1;
    return inner(request, ...rest);
  };
  const h2 = harness({
    observations: { p1: mkObs() },
    script: [],
    ask: counting,
  });
  const r2 = await h2.call({ goal: 'chain-r25-gate-off goal', steps: R25_STEPS, values: R25_VALUES });
  assert.deepEqual(h2.driver.actCalls().map((a) => a.op), ['fill', 'press']);
  assert.equal(r2.status, 'done', `gate off must stay mechanical; got ${r2.status}/${r2.reason}`);
  assert.equal(pressAsks, 0, 'the mechanical press asks Jev nothing before it fires');
});

test('T-r25-pressafterfill-gate-confirm-resume: confirming the gated mechanical press performs it exactly once', async () => {
  // Call 1 (confirm mode) stops at needs_confirmation with the press unexecuted;
  // call 2 carries the token: the token block presses once (runTokenAction books
  // it under the press clause), the next round's keyAdvance sees the page change
  // and the chain ends done. The pressAfterFill rule must NOT press a second time
  // (history ends in a press, not a landed fill) and the press must not be lost.
  const forms = [{ index: 0, id: 'todo-form', name: 'todo', actionPath: '/add', method: 'post' }];
  const formEl = (filled: boolean): ElementRecord => ({ ...r25Input(filled), form: 0 });
  const pre = (): Observation => observation({ elements: [formEl(true)], text: 'todos', forms });
  const h = harness({
    // call 1: pre-fill, post-fill (advance), pre-press (gated); call 2: pre-press (token), post-press (changed).
    observations: {
      p1: [
        observation({ elements: [formEl(false)], text: 'todos', forms }),
        pre(),
        pre(),
        pre(),
        observation({ elements: [formEl(true)], text: 'todos first entry added', forms }),
      ],
    },
    script: [],
    ask: r25Ask(),
    config: { policy: { mode: 'enforce' as const } },
  });
  const args = { goal: 'chain-r25-gate-resume goal', steps: R25_STEPS, values: R25_VALUES };
  const r1 = await h.call(args);
  assert.equal(r1.status, 'needs_confirmation', `${r1.status}/${r1.reason}`);
  assert.equal(r1.reason, 'irreversible-heuristic');
  assert.deepEqual(h.driver.actCalls().map((a) => a.op), ['fill'], 'press not executed before confirmation');
  const r2 = await h.call({ ...args, confirm_token: r1.confirm_token });
  const acts = h.driver.actCalls();
  assert.deepEqual(acts.map((a) => a.op), ['fill', 'press'], `exactly one press after confirm, got ${JSON.stringify(acts.map((a) => a.op))}`);
  assert.equal(r2.status, 'done', `${r2.status}/${r2.reason}`);
  assert.deepEqual(r2.progress, { step_index: 2, steps_done: 2, steps_total: 2 });
});

// ---- r26: login-goal-memory + wait-already-satisfied ----

test('T-r26-login-goal-memory: loginSeen survives a step trim (same goal, different clauses)', async () => {
  // The caller sends a chain whose login clause names a binding (login
  // suppressed on that clause) followed by a non-binding clause that ends
  // login (loginSeen=true stored in chain memory). Then re-sends a TRIMMED
  // chain (subset of clauses) for the SAME goal — a different [goal, clauses]
  // key. The goal-prefix search must carry loginSeen forward so the trimmed
  // call suppresses the login read again.
  const loginAsk: JevAsk = async (request) => {
    const step = (request.state as { step?: string }).step ?? '';
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 }, blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.9 }, error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 }, right_page: { type: 'noul', noul: 0.9 },
      ready: { type: 'noul', noul: 0.9 },
      action: choice('fill', { fill: 0.9 }),
      target: choice('e1', { e1: 0.9 }),
    };
    if (/^type\b/.test(step)) {
      answers.step_done = { type: 'noul', noul: 0.5 }; // above the 0.25 stateAdvance bar
    } else {
      answers.step_done = { type: 'noul', noul: 0.05 };
    }
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
  const el1 = el({ id: 'e1', path: '#username', tag: 'input', role: 'textbox', name: 'Username', editable: true, type: 'text', state: { disabled: false, filled: false } });
  const el1f = el({ id: 'e1', path: '#username', tag: 'input', role: 'textbox', name: 'Username', editable: true, type: 'text', state: { disabled: false, filled: true } });
  const obs0 = observation({ elements: [el1], text: 'login page' });
  const obs0f = observation({ elements: [el1f], text: 'login page' });
  // Call 1: fill user (login suppressed — binding arm) -> click Login
  // (login ENDS — no binding, loginSeen=true stored). Binding name 'username'
  // (not 'u') — 'u' is a substring of 'button', so bindingsInStep would
  // suppress login on the click clause too (substring match, not value-named).
  const h1 = harness({ observations: { p1: [obs0, obs0f, obs0f, obs0f, obs0f] }, script: [], ask: loginAsk, config: { policy: { mode: 'enforce' } } });
  const r1 = await h1.call({ goal: 'login then add item', steps: ['type the value named username into the username field', 'click the Login button'], values: { username: 'user' } });
  assert.equal(r1.status, 'login', `first call must end login (loginSeen stored); got ${r1.status}/${r1.reason}`);
  // Call 2: trimmed chain (just the click Login step) — same goal, different
  // clauses key. loginSeen carried forward via goal-prefix.
  const trimmedAsk: JevAsk = async (request) => {
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 }, blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.9 }, error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 }, right_page: { type: 'noul', noul: 0.9 },
      ready: { type: 'noul', noul: 0.9 },
      step_done: { type: 'noul', noul: 0.05 },
      action: choice('click', { click: 0.9 }),
      target: choice('e1', { e1: 0.9 }),
    };
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
  const h2 = harness({ observations: { p1: [obs0, obs0, obs0] }, script: [], ask: trimmedAsk, config: { policy: { mode: 'enforce' } } });
  await h2.call({ goal: 'login then add item', steps: ['click the Login button'], values: {} });
  const loginSuppressed = (h2.records[0]?.phases?.rounds ?? []).some((r) => r.loginSuppressed === true);
  assert.ok(loginSuppressed, 'loginSeen should be carried forward from the goal-prefix memory match');
});

test('T-r26-login-goal-memory-guards: the goal-prefix search only copies loginSeen', async () => {
  // (a) different goal -> no copy
  const ask: JevAsk = async (request) => {
    const answers: Record<string, JevAnswer> = {
      done: { type: 'noul', noul: 0.05 }, blocked: { type: 'noul', noul: 0.05 },
      login: { type: 'noul', noul: 0.9 }, error: { type: 'noul', noul: 0.05 },
      irreversible: { type: 'noul', noul: 0.05 }, right_page: { type: 'noul', noul: 0.9 },
      ready: { type: 'noul', noul: 0.9 },
      step_done: { type: 'noul', noul: 0.05 },
      action: choice('fill', { fill: 0.9 }),
      target: choice('e1', { e1: 0.9 }),
    };
    return { ok: true, answers, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 };
  };
  const el1 = el({ id: 'e1', path: '#username', tag: 'input', role: 'textbox', name: 'Username', editable: true, type: 'text', state: { disabled: false, filled: false } });
  const obs0 = observation({ elements: [el1], text: 'login page' });
  const h1 = harness({ observations: { p1: [obs0, obs0] }, script: [], ask, config: { policy: { mode: 'enforce' } } });
  await h1.call({ goal: 'login then add item', steps: ['type the value named u into the username field'], values: { u: 'user' } });
  // Different goal -> loginSeen NOT carried forward (no loginSuppressed).
  const h2 = harness({ observations: { p1: [obs0, obs0] }, script: [], ask, config: { policy: { mode: 'enforce' } } });
  const r2 = await h2.call({ goal: 'different goal entirely', steps: ['press Enter'], values: {} });
  const loginSuppressed = (h2.records[0]?.phases?.rounds ?? []).some((r) => r.loginSuppressed === true);
  assert.ok(!loginSuppressed, 'a different goal must not copy loginSeen');
});

test('T-r26-wait-satisfied: a wait clause whose expected text is already present advances without waiting', async () => {
  // The wait clause "wait until Hello World appears" is re-sent after a
  // hand-back. The page already contains "Hello World" — no wait act needed.
  const el1 = el({ id: 'e1', path: '#btn', tag: 'button', role: 'button', name: 'Go', editable: false });
  const obs0 = observation({ elements: [el1], text: 'page loaded Hello World is here' });
  const obs1 = observation({ elements: [el1], text: 'page loaded Hello World is here' });
  // Non-wait clause -> Jev is asked (the wait clause doesn't fire).
  const h = harness({ observations: { p1: [obs0, obs1] }, script: [], ask: async () => ({ ok: true, answers: { done: { type: 'noul', noul: 0.05 }, step_done: { type: 'noul', noul: 0.05 }, action: choice('click', { click: 0.9 }), target: choice('e1', { e1: 0.9 }) }, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 }) });
  const r = await h.call({ goal: 'do something', steps: ['wait until "Hello World" appears'], values: {} });
  // The wait clause should have advanced without a wait act.
  const waitActs = h.driver.actCalls().filter((c) => c.op === 'wait');
  assert.equal(waitActs.length, 0, 'a satisfied wait should not wait act');
  assert.equal(r.status, 'done', `expected done, got ${r.status}/${r.reason}`);
  const waitSatisfied = (h.records[0]?.phases?.rounds ?? []).some((r) => r.waitSatisfied === true);
  assert.ok(waitSatisfied, 'the waitSatisfied telemetry marker should be set');
});

test('T-r26-wait-satisfied-guards: the wait-already-satisfied rule is guarded', async () => {
  // (a) non-wait clause -> no advance (Jev is asked instead).
  const el1 = el({ id: 'e1', path: '#btn', tag: 'button', role: 'button', name: 'Go', editable: false });
  const obs0 = observation({ elements: [el1], text: 'page loaded Hello World is here' });
  const obs1 = observation({ elements: [el1], text: 'page loaded Hello World is here' });
  const h = harness({ observations: { p1: [obs0, obs1] }, script: [], ask: async () => ({ ok: true, answers: { done: { type: 'noul', noul: 0.05 }, step_done: { type: 'noul', noul: 0.05 }, action: choice('click', { click: 0.9 }), target: choice('e1', { e1: 0.9 }) }, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 }) });
  const r = await h.call({ goal: 'do something', steps: ['click the Go button'], values: {} });
  const clickActs = h.driver.actCalls().filter((c) => c.op === 'click');
  assert.ok(clickActs.length > 0, 'a non-wait clause must act (click), not advance silently');
});

function r26WaitRun(clause: string, text: string, tag: string) {
  const el1 = el({ id: 'e1', path: '#btn', tag: 'button', role: 'button', name: 'Go', editable: false });
  const mk = () => observation({ elements: [el1], text });
  const waitAsk: JevAsk = async () => ({ ok: true, answers: { done: { type: 'noul', noul: 0.05 }, step_done: { type: 'noul', noul: 0.05 }, action: choice('wait', { wait: 0.9 }) }, usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, status: 200, retries: 0 });
  const h = harness({ observations: { p1: [mk(), mk(), mk()] }, script: [], ask: waitAsk });
  return h.call({ goal: `r26-wait ${tag} ${clause}`, steps: [clause], values: {} }).then((r) => ({
    r,
    satisfied: (h.records[0]?.phases?.rounds ?? []).some((x) => x.waitSatisfied === true),
  }));
}

test('T-r26-wait-satisfied-absence: disappearance/finish/ended-state waits are never satisfied by the text being present', async () => {
  const clauses = [
    'wait until "Loading..." disappears',
    'wait for "Loading..." to disappear',
    'wait for "loading" to finish',
    'wait until "Loading..." is gone',
    'wait until "Loading..." is no longer visible',
    'wait for "Loading..." to go away',
    'wait until "Loading..." vanishes',
    'wait until "Loading..." is hidden',
    'wait for "Loading..." to complete',
    // r26 recheck additions
    'wait until "Loading..." is not visible',
    "wait until \"Loading...\" isn't visible",
    'wait until "Loading..." isn\u2019t visible',
    'wait while "Loading..." is showing',
    'wait until "Loading..." clears',
    'wait until "Loading..." ends',
    'wait until "Loading..." stops',
    'wait until "Loading..." is closed',
    'wait until "Loading..." is dismissed',
    'wait until "Loading..." is shown then hidden',
    'wait until "Loading..." is done',
    'wait until "Loading..." is complete',
    'wait for "Loading..." to end',
    'wait until "Loading..." leaves',
    'wait until "Loading..." goes',
    'wait until "Loading..." finishes',
    'wait until "Loading..." is replaced by "Saved"',
    'wait until "Name" and "Loading..." appear',
    // an apostrophe pair must not strip the absence word between them
    "wait for \"Loading...\" (Bob's spinner is gone, Bob's page)",
    "wait until \"Loading...\" appears (Bob's spinner is gone, Bob's page)",
    // no presence cue at all: absence vocabulary the deny list does not know proves nothing
    'wait until "Loading..." fades',
    'wait until "Loading..." expires',
    'wait until "Loading..." is out of view',
    'wait until "Loading..." drops',
    'wait until "Loading..." has loaded',
    'wait for "Loading..."',
    'wait 5 seconds for "Loading..."',
  ];
  for (const clause of clauses) {
    const { r, satisfied } = await r26WaitRun(clause, 'page Name Loading... please wait', 'absent');
    assert.ok(!satisfied, `${clause}: must not be marked waitSatisfied`);
    assert.ok(!(r.status === 'done' && r.reason === 'goal-met' && r.progress?.steps_done === 1), `${clause}: must not end done by the shortcut`);
  }
});

test('T-r26-wait-satisfied-presence: presence waits whose text is already shown still advance (the check can discriminate)', async () => {
  const cases: Array<[string, string]> = [
    ['wait until "Hello World" appears', 'page Hello World here'],
    ['wait for "Hello World" to appear', 'page Hello World here'],
    ["wait until 'Hello World' appears", 'page Hello World here'],
    // t6: "hidden" before the noun is not an absence word
    ['wait until the hidden text appears', 'page the hidden text here'],
    // a quoted absence-looking word is the needle, not the wait's verb
    ['wait until "Order complete" appears', 'page Order complete here'],
    ['wait until "Item removed" appears', 'page Item removed here'],
    ['wait until "Hello World" is visible', 'page Hello World here'],
    ['wait until "Hello World" shows up', 'page Hello World here'],
    ['wait for "Hello World" to be displayed', 'page Hello World here'],
  ];
  for (const [clause, text] of cases) {
    const { r, satisfied } = await r26WaitRun(clause, text, 'present');
    assert.ok(satisfied, `${clause}: presence wait with the text shown must be marked waitSatisfied`);
    assert.equal(r.status, 'done', `${clause}: ${r.status}/${r.reason}`);
  }
});
