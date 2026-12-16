// wingman_page, wingman_read and browse_step as a caller's ONLY browser tool:
// the real built CLI over stdio against a real headless Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { launchTestChrome } from './helpers/chrome.js';
import { fillDefaultAnswers, startTypeSafeStub } from './helpers/typesafe-stub.js';
import { startFixtureServer } from '../src/fixture-server.js';
import { PAGE_ACTIONS, validatePageInput } from '../src/core/page-tool.js';
import { WINGMAN_PAGE_SCHEMA } from '../src/surfaces/tool-text.js';

const mainJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'main.js');

let chrome: Awaited<ReturnType<typeof launchTestChrome>>;
let fixture: Awaited<ReturnType<typeof startFixtureServer>>;
let stub: Awaited<ReturnType<typeof startTypeSafeStub>>;

test.before(async () => {
  chrome = await launchTestChrome({ headless: true });
  fixture = await startFixtureServer();
  // Picks the element whose label the step quotes; nothing else is decided here.
  stub = await startTypeSafeStub((body) => {
    const q = (body.questions ?? {}) as Record<string, { type: string; criteria?: Record<string, string> }>;
    const answers: Record<string, unknown> = {};
    if ('action' in q) answers.action = { type: 'choice', choice: 'click', probabilities: { click: 0.95 }, confidence: 0.95 };
    if ('target' in q) {
      const criteria = q.target?.criteria ?? {};
      const state = JSON.stringify(body.state);
      const id = Object.keys(criteria).find((k) =>
        ['Open helper tab', 'Ask name'].some((n) => state.includes(`click ${n}`) && String(criteria[k]).includes(n))) ?? 'none';
      answers.target = { type: 'choice', choice: id, probabilities: { [id]: 0.95 }, confidence: 0.95 };
    }
    return { status: 200, body: { answers: fillDefaultAnswers(q, answers), usage: {} } };
  });
});

test.after(async () => {
  await stub.close();
  await fixture.close();
  await chrome.close();
});

type Json = Record<string, any>;
interface Caller { call(name: string, args: Json): Promise<Json & { image?: string }>; close(): Promise<void>; home: string; pid: number | null }

async function caller(config: Json = {}): Promise<Caller> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-page-test-'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    mode: 'on', adapter: 'playwright', window: 'headless', profile_dir: path.join(home, 'profile'), port: chrome.port, ...config,
  }));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(WINGMAN_|TYPESAFE_|PLAYWRIGHT_MCP_)/.test(k)) env[k] = v;
  const transport = new StdioClientTransport({
    command: process.execPath, args: [mainJs, 'mcp'],
    env: { ...env, WINGMAN_HOME: home, WINGMAN_CDP_ENDPOINT: chrome.endpoint, TYPESAFE_API_KEY: 'dummy-key', TYPESAFE_BASE_URL: stub.url },
  });
  const client = new Client({ name: 'page-tool-test', version: '0.0.0' });
  await client.connect(transport);
  return {
    home,
    pid: transport.pid,
    close: () => client.close(),
    async call(name, args) {
      const res = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as { isError?: boolean; content: Array<{ type: string; text?: string; data?: string }> };
      assert.notEqual(res.isError, true, res.content[0]?.text);
      const image = res.content.find((c) => c.type === 'image')?.data;
      return { ...(JSON.parse(res.content[0].text as string) as Json), ...(image ? { image } : {}) };
    },
  };
}

const page = (name: string): string => `${fixture.url}/${name}.html`;

test('the served actions and the accepted actions are the same list', () => {
  assert.deepEqual([...WINGMAN_PAGE_SCHEMA.properties.action.enum], [...PAGE_ACTIONS]);
});

test('bad arguments are refused before any browser contact', () => {
  for (const bad of [
    {}, { action: 'evaluate' }, { action: 'open' }, { action: 'open', url: 'file:///etc/passwd' }, { action: 'open', url: 'javascript:alert(1)' },
    { action: 'select' }, { action: 'dialog' }, { action: 'drag', from: { text: 'a' } }, { action: 'click_at', x: 1 },
    { action: 'screenshot', width: 50 }, { action: 'tabs', script: 'x' },
  ]) {
    assert.equal(validatePageInput(bad).ok, false, JSON.stringify(bad));
  }
});

test('open, list, read, select and close; the caller keeps its own tab', async () => {
  const a = await caller();
  const b = await caller();
  try {
    const first = await a.call('wingman_page', { action: 'open', url: page('doctor') });
    assert.equal(first.ok, true, first.error);
    assert.match(first.tab.url, /doctor\.html/);
    // Another caller opens a tab in front; the first caller still reads its own.
    const other = await b.call('wingman_page', { action: 'open', url: page('form') });
    assert.equal(other.ok, true, other.error);
    const mine = await a.call('wingman_read', {});
    assert.match(mine.page.url, /doctor\.html/);
    const theirs = await b.call('wingman_read', {});
    assert.match(theirs.page.url, /form\.html/);

    const list = await a.call('wingman_page', { action: 'tabs' });
    assert.equal(list.tabs.filter((t: Json) => t.current).length, 1);
    assert.match(list.tabs.find((t: Json) => t.current).url, /doctor\.html/);
    const picked = await a.call('wingman_page', { action: 'select', tab: 'form.html' });
    assert.equal(picked.ok, true, picked.error);
    assert.match((await a.call('wingman_read', {})).page.url, /form\.html/);

    for (const [who, tab] of [[a, first.tab.id], [b, other.tab.id]] as const) {
      const closed = await who.call('wingman_page', { action: 'close', tab });
      assert.equal(closed.ok, true, closed.error);
      assert.ok(!closed.tabs.some((t: Json) => t.id === tab));
    }
  } finally {
    await a.close();
    await b.close();
  }
});

test('read gives the tree without typed passwords; find narrows; offset continues', async () => {
  const a = await caller();
  try {
    const { tab } = await a.call('wingman_page', { action: 'open', url: page('page-tool') });
    const all = await a.call('wingman_read', {});
    assert.equal(all.status, 'done');
    assert.match(all.page.content, /Pay now/);
    assert.match(all.page.content, /Bottom line of the page/);
    assert.ok(!JSON.stringify(all).includes('hunter2'), 'a typed password left the page');
    const part = await a.call('wingman_read', { max_chars: 200 });
    assert.equal(part.page.next_offset, 200);
    const rest = await a.call('wingman_read', { max_chars: 60_000, offset: 200 });
    assert.equal(part.page.content + rest.page.content, all.page.content);
    await a.call('wingman_page', { action: 'close', tab: tab.id });
  } finally {
    await a.close();
  }
});

test('drag by text, click at a position, console, screenshots', async () => {
  const a = await caller();
  try {
    const { tab } = await a.call('wingman_page', { action: 'open', url: page('page-tool') });
    const drag = await a.call('wingman_page', { action: 'drag', from: { text: 'Blue card' }, to: { text: 'Done column' } });
    assert.equal(drag.ok, true, drag.error);
    assert.match((await a.call('wingman_read', {})).page.content, /dropped card/);
    const click = await a.call('wingman_page', { action: 'click_at', x: 71, y: 161 });
    assert.equal(click.ok, true, click.error);
    assert.match((await a.call('wingman_read', {})).page.content, /map 50/);
    const missing = await a.call('wingman_page', { action: 'drag', from: { text: 'No such card' }, to: { text: 'Done column' } });
    assert.equal(missing.ok, false);

    const log = await a.call('wingman_page', { action: 'console' });
    assert.ok(log.messages.some((m: string) => /warning: fixture warning 41/.test(m)), JSON.stringify(log.messages));
    assert.ok(log.messages.some((m: string) => /fixture failure 42/.test(m)), JSON.stringify(log.messages));

    const size = (b64: string): { w: number; h: number } => {
      const d = Buffer.from(b64, 'base64');
      for (let i = 2; i < d.length;) {
        const marker = d[i + 1];
        if (marker >= 0xc0 && marker <= 0xc2) return { h: d.readUInt16BE(i + 5), w: d.readUInt16BE(i + 7) };
        i += 2 + d.readUInt16BE(i + 2);
      }
      throw new Error('no size');
    };
    const shot = await a.call('wingman_page', { action: 'screenshot', width: 390, height: 800 });
    assert.deepEqual(size(shot.image as string), { w: 390, h: 800 });
    assert.equal(shot.file, undefined);
    const full = await a.call('wingman_page', { action: 'screenshot', full_page: true, save: true });
    assert.ok(size(full.image as string).h >= 2_300);
    assert.ok(full.file.startsWith(a.home) && fs.statSync(full.file).size > 0);
    await a.call('wingman_page', { action: 'close', tab: tab.id });
  } finally {
    await a.close();
  }
});

test('with policy enforced a final press is refused at a position, by click and by a drag in place', async () => {
  const a = await caller({ policy: { mode: 'enforce' } });
  try {
    const { tab } = await a.call('wingman_page', { action: 'open', url: page('page-tool') });
    for (const args of [
      { action: 'click_at', x: 60, y: 280 },
      { action: 'drag', from: { x: 60, y: 280 }, to: { x: 64, y: 282 } },
      { action: 'drag', from: { text: 'Pay now' }, to: { text: 'Pay now' } },
    ]) {
      const r = await a.call('wingman_page', args);
      assert.equal(r.ok, false, JSON.stringify(args));
      assert.match(r.error, /final step/);
    }
    assert.doesNotMatch((await a.call('wingman_read', {})).page.content, /paid/);
    assert.equal((await a.call('wingman_page', { action: 'click_at', x: 71, y: 161 })).ok, true);
    await a.call('wingman_page', { action: 'close', tab: tab.id });
  } finally {
    await a.close();
  }
});

test('a dialog a step leaves open is named, blocks at once, and is answered by the next call', async () => {
  const a = await caller();
  try {
    const { tab } = await a.call('wingman_page', { action: 'open', url: page('page-tool') });
    const step = await a.call('browse_step', { goal: 'give my name', steps: ['click Ask name'] });
    assert.equal(step.reason, 'dialog-open', JSON.stringify(step));
    assert.match(step.page.content, /prompt dialog: Your name\?/);
    assert.match(step.note, /wingman_page/);
    const t0 = Date.now();
    const again = await a.call('wingman_read', {});
    assert.equal(again.reason, 'dialog-open');
    assert.ok(Date.now() - t0 < 2_000, 'a known dialog must not cost a timeout');
    const answered = await a.call('wingman_page', { action: 'dialog', accept: true, text: 'Asha' });
    assert.equal(answered.ok, true, answered.error);
    assert.match((await a.call('wingman_read', {})).page.content, /said Asha/);
    assert.equal((await a.call('wingman_page', { action: 'dialog', accept: true })).ok, false);
    await a.call('wingman_page', { action: 'close', tab: tab.id });
  } finally {
    await a.close();
  }
});

test('a tab the page opens becomes the caller\'s tab; browse_step acts and reads in one call', async () => {
  const a = await caller();
  try {
    const { tab } = await a.call('wingman_page', { action: 'open', url: page('page-tool') });
    await a.call('browse_step', { goal: 'open the helper', steps: ['click Open helper tab'], max_steps: 1 });
    assert.match((await a.call('wingman_read', {})).page.url, /doctor\.html/);
    await a.call('wingman_page', { action: 'close' });
    await a.call('wingman_page', { action: 'select', tab: tab.id });
    const go = await a.call('browse_step', { goal: 'see the form', steps: [`open ${page('form')}`], read: true });
    assert.equal(go.status, 'done', JSON.stringify(go));
    assert.equal(go.cost.jev_calls, 0);
    assert.match(go.page.url, /form\.html/);
    assert.ok(go.page.content.length > 50);
    await a.call('wingman_page', { action: 'close' });
  } finally {
    await a.close();
  }
});

test('shadow mode changes nothing', async () => {
  const a = await caller({ mode: 'shadow' });
  try {
    const before = await a.call('wingman_page', { action: 'tabs' });
    const r = await a.call('wingman_page', { action: 'open', url: page('doctor') });
    assert.equal(r.ok, false);
    assert.equal((await a.call('wingman_page', { action: 'tabs' })).tabs.length, before.tabs.length);
  } finally {
    await a.close();
  }
});

test('the server exits when its client goes away', async () => {
  const a = await caller();
  await a.call('wingman_page', { action: 'tabs' });
  const pid = a.pid as number;
  const t0 = Date.now();
  await a.close();
  let alive = true;
  while (alive && Date.now() - t0 < 5_000) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false);
  // The SDK signals a server that has not left 2 s after its input closed.
  assert.ok(Date.now() - t0 < 1_900, 'the server had to be killed');
});
