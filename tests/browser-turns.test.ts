// Sharing one browser: the plugin's takenTabs/turn and a window per opened tab.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createWingman } from '../src/lib.js';
import { BrowserSession } from '../src/browser/session.js';
import { runPage, type PageDeps } from '../src/core/page-tool.js';
import { TAKEN_TAB_MESSAGE, takenSet } from '../src/core/turns.js';
import { createMutex } from '../src/core/mutex.js';
import { createPlaywrightDriver } from '../src/adapters/playwright.js';
import { FakeDriver } from './helpers/fake-driver.js';
import { launchTestChrome } from './helpers/chrome.js';
import type { JevAsk, Observation, PageInfo, TurnContext, WingmanConfig } from '../src/contract/types.js';

const noSignals = {
  password: false, currentPassword: false, newPassword: false, otpAutocomplete: false,
  ccAutocomplete: false, otpText: false, captcha: false,
};
const obs = (url: string): Observation => ({
  url, title: 'List', elements: [], forms: [], signals: { ...noSignals }, text: 'plain page text', truncated: false,
});
const pageAt = (id: string, url = 'https://example.com/' + id): PageInfo => ({ id, url, title: id, visible: true });
const failingAsk: JevAsk = async () => ({ ok: false, error: 'network', latencyMs: 1, retries: 0 });

/** A BrowserSession that never connects: enough for the loop's tab choice. */
function offlineSession(currentTab: string | null = null): BrowserSession {
  const s = new BrowserSession();
  s.connect = async () => { throw new Error('offline'); };
  s.currentTab = currentTab;
  return s;
}

interface Shared { seen: TurnContext[]; taken: string[]; refuse: ((c: TurnContext) => string | null) | null; throws: boolean }

/** A real plugin module on disk, loaded by createWingman through config.plugin. */
async function loop(opts: { pages: PageInfo[]; observations?: Record<string, Observation[]>; session?: BrowserSession; handoff?: string; shared?: Partial<Shared> }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-turns-'));
  const key = path.basename(home);
  const shared: Shared = { seen: [], taken: [], refuse: null, throws: false, ...opts.shared };
  (globalThis as any)[key] = shared;
  fs.writeFileSync(path.join(home, 'plugin.mjs'), `
    const s = () => globalThis[${JSON.stringify(key)}];
    export const wingmanPlugin = {
      name: 'turns-test',
      takenTabs: async () => { if (s().throws) throw new Error('x'); return s().taken; },
      turn: async (c) => {
        s().seen.push(c);
        if (s().throws) throw new Error('x');
        const m = s().refuse && s().refuse(c);
        return m ? { ok: false, message: m } : { ok: true };
      },
    };`);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    mode: 'on', plugin: path.join(home, 'plugin.mjs'), ...(opts.handoff ? { handoff: { mode: opts.handoff } } : {}),
  }));
  const driver = new FakeDriver({
    pages: opts.pages,
    observations: opts.observations ?? Object.fromEntries(opts.pages.map((p) => [p.id, [obs(p.url)]])),
  });
  const w = await createWingman({
    env: { WINGMAN_HOME: home, WINGMAN_CDP_ENDPOINT: 'http://127.0.0.1:1', TYPESAFE_API_KEY: 'k' },
    driver, ask: failingAsk, ...(opts.session ? { session: opts.session } : {}),
  });
  return { w, shared, driver };
}

test('loop: a taken tab is not used; the one free tab is, and turn is told about it', async () => {
  const { w, shared } = await loop({ pages: [pageAt('p1'), pageAt('p2')], shared: { taken: ['p1'] } });
  const r = await w.do({ goal: 'turns free tab' });
  assert.notEqual(r.reason, 'tab-ambiguous');
  assert.notEqual(r.reason, 'lock-held');
  assert.deepEqual(shared.seen, [{ tool: 'wingman_do', acting: true, tabId: 'p2', host: 'example.com' }]);
});

test('loop: only taken tabs match -> lock-held with the sentence in note', async () => {
  for (const handoff of ['forced', 'optional']) {
    const { w, shared } = await loop({ pages: [pageAt('p1')], handoff, shared: { taken: ['p1'] } });
    for (const r of [await w.do({ goal: 'turns all taken' }), await w.step({ goal: 'turns all taken ' + handoff, steps: ['click Save'] }), await w.read({})]) {
      assert.deepEqual([r.status, r.reason, r.note], ['blocked', 'lock-held', TAKEN_TAB_MESSAGE]);
    }
    assert.equal(shared.seen.length, 0);
  }
  // No match at all stays what it was.
  const { w } = await loop({ pages: [pageAt('p1')], shared: { taken: ['p1'] } });
  assert.equal((await w.do({ goal: 'turns no match', url_match: 'nowhere' })).reason, 'tab-ambiguous');
});

test('loop: read and check do not wait and use the current tab', async () => {
  const session = offlineSession('p1');
  const { w, shared } = await loop({ pages: [pageAt('p1'), pageAt('p2')], session, shared: { taken: ['p2'] } });
  assert.equal((await w.read({})).status, 'done');
  await w.check({ question: 'is it there?' });
  assert.deepEqual(shared.seen.map((c) => [c.tool, c.acting, c.tabId]), [['wingman_read', false, 'p1'], ['wingman_check', false, 'p1']]);
});

test('loop: a refused turn ends lock-held with the plugin message and nothing is observed', async () => {
  for (const handoff of ['forced', 'optional']) {
    const { w, driver } = await loop({ pages: [pageAt('p1')], handoff, shared: { refuse: () => 'Busy on this site.' } });
    for (const r of [await w.do({ goal: 'turns refused' }), await w.step({ goal: 'turns refused ' + handoff, steps: ['click Save'] })]) {
      assert.deepEqual([r.status, r.reason, r.note], ['blocked', 'lock-held', 'Busy on this site.']);
    }
    assert.equal(driver.events.filter((e) => e.kind === 'observe').length, 0);
  }
});

test('loop: a current tab the plugin names is not used, and a refused turn keeps the current tab for the retry', async () => {
  const named = await loop({ pages: [pageAt('p1')], session: offlineSession('p1'), shared: { taken: ['p1'] } });
  assert.equal((await named.w.read({})).reason, 'lock-held');
  for (const shared of [{ refuse: () => 'Busy.' }, { refuse: (c: TurnContext) => (c.host === 'other.example.org' ? 'Busy.' : null) }]) {
    const session = offlineSession('p1');
    const { w } = await loop({ pages: [pageAt('p1')], observations: { p1: [obs('https://other.example.org/x')] }, session, shared });
    assert.equal((await w.step({ goal: 'turns keep current', steps: ['click Save'] })).reason, 'lock-held');
    assert.equal(session.currentTab, 'p1');
  }
});

test("a popup of a tab another caller took over is taken, even when it became this caller's current tab", async () => {
  const session = Object.assign(offlineSession('popup'), { openers: async () => new Map([['popup', 'home']]) });
  assert.deepEqual([...await takenSet({ takenTabs: async () => ['home'] }, session)].sort(), ['home', 'popup']);
});

test('loop: browse_step keeps the tab it settled on; wingman_do does not', async () => {
  const session = offlineSession();
  const { w } = await loop({ pages: [pageAt('p1')], session });
  await w.do({ goal: 'turns do keeps none' });
  assert.equal(session.currentTab, null);
  await w.step({ goal: 'turns step keeps tab', steps: ['click Save'] });
  assert.equal(session.currentTab, 'p1');
});

test('loop: a page that moved to another host asks for a turn there and stops if refused, keeping progress', async () => {
  const { w, shared } = await loop({
    pages: [pageAt('p1')], observations: { p1: [obs('https://other.example.org/x')] },
    shared: { refuse: (c) => (c.host === 'other.example.org' ? 'Busy there.' : null) },
  });
  const r = await w.step({ goal: 'turns moved host', steps: ['click Save'] });
  assert.deepEqual([r.status, r.reason, r.note], ['blocked', 'lock-held', 'Busy there.']);
  assert.deepEqual(r.progress, { step_index: 1, steps_done: 0, steps_total: 1 });
  assert.deepEqual(shared.seen.map((c) => c.host), ['example.com', 'other.example.org']);
});

test('loop: a throwing plugin changes nothing', async () => {
  const { w } = await loop({ pages: [pageAt('p1')], shared: { throws: true, taken: ['p1'] } });
  const r = await w.do({ goal: 'turns throwing' });
  assert.notEqual(r.reason, 'lock-held');
  assert.notEqual(r.reason, 'tool-fault');
});

// ---- real Chrome: a window per opened tab, and wingman_page's side of both functions ----

/** One button that counts its own presses in the title. */
const server = http.createServer((_req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<title>0</title><button style="position:fixed;inset:0;width:100%;height:100%" onclick="document.title=String(+document.title+1)">press</button>');
});

test('two callers: each opens a tab in its own window, both stay visible, neither uses the other\'s', async () => {
  // New headless reports a background tab of a shared window as hidden, so this can fail.
  const chrome = await launchTestChrome({ headless: true });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const current = new Map<string, string>(); // caller -> the tab it works in
  const seen: Array<TurnContext & { who: string }> = [];
  let refuse: string | null = null;
  const sessions: BrowserSession[] = [];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-turns-'));
  const caller = (who: string) => {
    const session = new BrowserSession();
    sessions.push(session);
    const deps: PageDeps = {
      config: { mode: 'on', adapter: 'playwright', sensitive_hosts: {} } as unknown as WingmanConfig,
      driverFactory: () => { throw new Error('unused'); },
      resolveEndpoint: async () => chrome.endpoint,
      session, mutex: createMutex(), writeLog: async () => {}, home,
      takenTabs: async () => [...current].filter(([k]) => k !== who).map(([, v]) => v),
      turn: async (c) => {
        seen.push({ who, ...c });
        if (refuse) return { ok: false, message: refuse };
        current.set(who, c.tabId);
        return { ok: true };
      },
    };
    return { session, deps, run: (input: Record<string, unknown>) => runPage(input, deps) };
  };
  try {
    const a = caller('a');
    const b = caller('b');
    const first = await a.run({ action: 'open', url });
    assert.equal(first.ok, true, first.error);
    // b starts with nothing of its own: a's tab is not reused, read or picked.
    const theirs = await b.run({ action: 'console' });
    assert.equal(theirs.error, TAKEN_TAB_MESSAGE);
    const second = await b.run({ action: 'open', url });
    assert.equal(second.ok, true, second.error);
    const idA = first.tab!.id;
    const idB = second.tab!.id;
    assert.notEqual(idA, idB);

    const conn = await a.session.connect(chrome.endpoint);
    const evaluate = async (id: string, expression: string): Promise<string> =>
      (await conn.send('Runtime.evaluate', { expression, returnByValue: true }, a.session.sessionOf(id), 5_000)).result.value;
    const windowOf = async (targetId: string): Promise<number> => (await conn.send('Browser.getWindowForTarget', { targetId })).windowId;
    assert.notEqual(await windowOf(idA), await windowOf(idB));
    assert.deepEqual([await evaluate(idA, 'document.visibilityState'), await evaluate(idB, 'document.visibilityState')], ['visible', 'visible']);

    for (const args of [{ action: 'select', tab: idA }, { action: 'close', tab: idA }, { action: 'screenshot', tab: idA }, { action: 'dialog', accept: true, tab: idA }, { action: 'click_at', x: 5, y: 5, tab: idA }]) {
      assert.equal((await b.run(args)).error, TAKEN_TAB_MESSAGE, args.action);
    }
    const list = (await b.run({ action: 'tabs' })).tabs!;
    assert.deepEqual(list.filter((t) => t.id === idA).map((t) => [t.in_use, t.current]), [[true, undefined]]);
    assert.deepEqual(list.filter((t) => t.id === idB).map((t) => [t.in_use, t.current]), [[undefined, true]]);

    // Each acts on its own page in turn; the other's count does not move.
    a.deps.driverFactory = b.deps.driverFactory = () => createPlaywrightDriver();
    for (const [who, want] of [[a, ['1', '0']], [b, ['1', '1']], [a, ['2', '1']]] as const) {
      const r = await who.run({ action: 'click_at', x: 50, y: 50 });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual([await evaluate(idA, 'document.title'), await evaluate(idB, 'document.title')], want);
    }
    assert.deepEqual(
      seen.map((c) => [c.who, c.action, c.acting, c.host]),
      [['a', 'open', false, '127.0.0.1'], ['b', 'open', false, '127.0.0.1'],
        ['a', 'click_at', true, '127.0.0.1'], ['b', 'click_at', true, '127.0.0.1'], ['a', 'click_at', true, '127.0.0.1']],
    );

    refuse = 'Wait your turn.';
    const refused = await a.run({ action: 'click_at', x: 50, y: 50 });
    assert.deepEqual([refused.ok, refused.error], [false, 'Wait your turn.']);
    assert.equal(await evaluate(idA, 'document.title'), '2');
  } finally {
    for (const s of sessions) await s.close();
    server.close();
    await chrome.close();
  }
});

test('createWingman hands the plugin file to wingman_page; a failed new window falls back to an activated tab', async () => {
  const chrome = await launchTestChrome({ headless: true });
  const session = new BrowserSession();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-turns-'));
  const key = path.basename(home);
  const seen: TurnContext[] = [];
  (globalThis as any)[key] = seen;
  fs.writeFileSync(path.join(home, 'plugin.mjs'), `export const wingmanPlugin = {
    name: 'page-turns', turn: async (c) => { globalThis[${JSON.stringify(key)}].push(c); return { ok: true }; } };`);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    mode: 'on', window: 'headless', port: chrome.port, plugin: path.join(home, 'plugin.mjs'),
  }));
  try {
    const conn = await session.connect(chrome.endpoint);
    // A browser that refuses newWindow: the plain call is made and the tab is activated.
    const send = conn.send.bind(conn);
    const activated: string[] = [];
    conn.send = (async (method: string, params: any, ...rest: any[]) => {
      if (method === 'Target.createTarget' && params.newWindow) throw new Error('no new windows');
      if (method === 'Target.activateTarget') activated.push(params.targetId);
      return (send as any)(method, params, ...rest);
    }) as typeof conn.send;
    await conn.send('Target.createTarget', { url: 'data:text/html,x' });
    const w = await createWingman({ env: { WINGMAN_HOME: home, WINGMAN_CDP_ENDPOINT: chrome.endpoint }, session });
    const r = await w.page({ action: 'open', url: 'about:blank' });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(activated, [r.tab!.id]);
    assert.deepEqual(seen, [{ tool: 'wingman_page', action: 'open', acting: false, tabId: r.tab!.id, host: '' }]);
  } finally {
    await session.close();
    await chrome.close();
  }
});

test('a lone blank tab another caller works in is not reused', async () => {
  const chrome = await launchTestChrome({ headless: true });
  const session = new BrowserSession();
  try {
    await session.connect(chrome.endpoint);
    const before = await session.tabs();
    assert.equal(before.length, 1);
    const r = await runPage({ action: 'open', url: 'about:blank' }, {
      config: { mode: 'on', adapter: 'playwright' } as unknown as WingmanConfig,
      driverFactory: () => { throw new Error('unused'); },
      resolveEndpoint: async () => chrome.endpoint,
      session, mutex: createMutex(), writeLog: async () => {}, home: os.tmpdir(),
      takenTabs: async () => [before[0].id],
    });
    assert.equal(r.ok, true, r.error);
    assert.notEqual(r.tab!.id, before[0].id);
  } finally {
    await session.close();
    await chrome.close();
  }
});

// ---- two callers, one browser, one shared turn store ----

/** /: a link that opens a popup; /next: a button that opens another. */
const popups = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  const full = 'style="position:fixed;inset:0;width:100%;height:100%;display:block"';
  if (req.url === '/') res.end(`<title>home</title><a ${full} href="/next" target="_blank">open</a>`);
  else if (req.url === '/next') res.end(`<title>next</title><button ${full} onclick="window.open('/third')">more</button>`);
  else res.end('<title>third</title>end');
});

async function shared() {
  const chrome = await launchTestChrome({ headless: true });
  await new Promise<void>((done) => popups.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(popups.address() as { port: number }).port}/`;
  const claims = new Map<string, string>(); // caller -> the tab it works in
  const sessions: BrowserSession[] = [];
  /** `stale`: this many takenTabs reads answer before the other caller's claim lands. */
  const caller = (who: string, opts: { stale?: number; gate?: () => Promise<void> } = {}) => {
    const session = new BrowserSession();
    sessions.push(session);
    let stale = opts.stale ?? 0;
    const takenTabs = async (): Promise<string[]> => {
      const now = stale-- > 0 ? [] : [...claims].filter(([k]) => k !== who).map(([, v]) => v);
      await opts.gate?.();
      return now;
    };
    const turn = async (c: TurnContext) => {
      if ([...claims].some(([k, v]) => k !== who && v === c.tabId)) return { ok: false as const, message: 'Taken meanwhile.' };
      claims.set(who, c.tabId);
      return { ok: true as const };
    };
    const deps: PageDeps = {
      config: { mode: 'on', adapter: 'playwright', sensitive_hosts: {} } as unknown as WingmanConfig,
      driverFactory: () => createPlaywrightDriver(),
      resolveEndpoint: async () => chrome.endpoint,
      session, mutex: createMutex(), writeLog: async () => {}, home: os.tmpdir(), takenTabs, turn,
    };
    /** The same caller's browse_step and wingman_read, through a plugin file. */
    const wingman = async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-turns-'));
      const key = path.basename(home);
      (globalThis as any)[key] = { takenTabs, turn };
      fs.writeFileSync(path.join(home, 'plugin.mjs'), `const s = () => globalThis[${JSON.stringify(key)}];
        export const wingmanPlugin = { name: who, takenTabs: () => s().takenTabs(), turn: (c) => s().turn(c) };`.replace('name: who', `name: '${who}'`));
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
        mode: 'on', window: 'headless', port: chrome.port, plugin: path.join(home, 'plugin.mjs'),
      }));
      return createWingman({ env: { WINGMAN_HOME: home, WINGMAN_CDP_ENDPOINT: chrome.endpoint }, ask: failingAsk, session });
    };
    return { session, wingman, run: (input: Record<string, unknown>) => runPage(input, deps) };
  };
  const ids = async (): Promise<string[]> => (await sessions[0].tabs()).map((t) => t.id);
  const close = async (): Promise<void> => {
    for (const s of sessions) await s.close();
    popups.close();
    await chrome.close();
  };
  return { url, claims, caller, ids, close, chrome };
}

async function until<T>(get: () => Promise<T | undefined>): Promise<T> {
  for (let n = 0; n < 200; n += 1) {
    const v = await get();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out');
}

test('two callers open on a fresh browser at once: each gets its own tab and cannot close the other\'s', async () => {
  const s = await shared();
  try {
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((done) => { release = done; });
    const gate = async (): Promise<void> => {
      if (++waiting === 2) release();
      await both;
    };
    const a = s.caller('a', { gate });
    const b = s.caller('b', { gate });
    const [ra, rb] = await Promise.all([a.run({ action: 'open', url: s.url }), b.run({ action: 'open', url: s.url })]);
    assert.equal(ra.ok, true, ra.error);
    assert.equal(rb.ok, true, rb.error);
    assert.notEqual(ra.tab!.id, rb.tab!.id);
    assert.deepEqual([a.session.currentTab, b.session.currentTab], [ra.tab!.id, rb.tab!.id]);
    assert.equal((await b.run({ action: 'close' })).ok, true);
    const left = await s.ids();
    assert.ok(left.includes(ra.tab!.id) && !left.includes(rb.tab!.id));
  } finally {
    await s.close();
  }
});

test('browse_step on one left-over tab: the refused caller does not keep it and cannot close it', async () => {
  const s = await shared();
  try {
    const a = s.caller('a');
    const b = s.caller('b', { stale: 1 });
    await a.session.connect(s.chrome.endpoint);
    const [tab] = await s.ids();
    const wa = await a.wingman();
    const wb = await b.wingman();
    await wa.step({ goal: 'turns left over a', steps: ['click open'] });
    assert.equal(a.session.currentTab, tab);
    const refused = await wb.step({ goal: 'turns left over b', steps: ['click open'] });
    assert.deepEqual([refused.reason, refused.note], ['lock-held', 'Taken meanwhile.']);
    assert.equal(b.session.currentTab, null);
    assert.equal((await b.run({ action: 'close' })).error, TAKEN_TAB_MESSAGE);
    assert.ok((await s.ids()).includes(tab));
  } finally {
    await s.close();
  }
});

test('a current tab another caller works in (left from before a restart) is never closed', async () => {
  const s = await shared();
  try {
    const a = s.caller('a');
    const b = s.caller('b');
    const open = await a.run({ action: 'open', url: s.url });
    assert.equal(open.ok, true, open.error);
    b.session.currentTab = open.tab!.id;
    for (const args of [{ action: 'close' }, { action: 'close', tab: open.tab!.id }, { action: 'select', tab: open.tab!.id }]) {
      assert.equal((await b.run(args)).error, TAKEN_TAB_MESSAGE, JSON.stringify(args));
    }
    assert.ok((await s.ids()).includes(open.tab!.id));
    // Refused at the turn itself (the claim landed after takenTabs was read).
    const c = s.caller('c', { stale: 1 });
    c.session.currentTab = open.tab!.id;
    assert.equal((await c.run({ action: 'close' })).error, 'Taken meanwhile.');
    assert.ok((await s.ids()).includes(open.tab!.id));
  } finally {
    await s.close();
  }
});

test('a popup, and its popup, belong to the opener\'s caller before that caller calls again', async () => {
  const s = await shared();
  try {
    const a = s.caller('a');
    const b = s.caller('b');
    const open = await a.run({ action: 'open', url: s.url });
    assert.equal(open.ok, true, open.error);
    const home = open.tab!.id;
    const b1 = await b.run({ action: 'open', url: 'about:blank' });
    assert.equal(b1.ok, true, b1.error);
    const at = async (suffix: string) => until(async () => (await a.session.tabs()).find((t) => t.url.endsWith(suffix))?.id);
    assert.equal((await a.run({ action: 'click_at', x: 50, y: 50 })).ok, true);
    const popup = await at('/next');
    // a has not called since: the store still names only the opener.
    s.claims.set('a', home);
    const refuse = async (who: { run: (i: Record<string, unknown>) => Promise<{ error?: string }> }, tab: string) => {
      for (const args of [{ action: 'click_at', x: 50, y: 50, tab }, { action: 'select', tab }, { action: 'close', tab }]) {
        assert.equal((await who.run(args)).error, TAKEN_TAB_MESSAGE, args.action);
      }
    };
    await refuse(b, popup);
    const listed = (await b.run({ action: 'tabs' })) as { tabs?: Array<{ id: string; in_use?: true }> };
    assert.equal(listed.tabs!.find((t) => t.id === popup)!.in_use, true);
    const read = await (await b.wingman()).read({ url_match: '/next' });
    assert.deepEqual([read.reason, read.note], ['lock-held', TAKEN_TAB_MESSAGE]);

    // The popup opens its own popup; a caller that attaches only now sees whose both are.
    assert.equal((await a.run({ action: 'click_at', x: 50, y: 50, tab: popup })).ok, true);
    const third = await at('/third');
    s.claims.set('a', home);
    const late = s.caller('late');
    await refuse(late, popup);
    await refuse(late, third);
    // Its own popups stay usable to the caller that opened them.
    assert.equal((await a.run({ action: 'console', tab: third })).error, undefined);
  } finally {
    await s.close();
  }
});
