// wingman_page: what a caller needs a browser for besides acting on elements and
// reading: tabs, dialogs, screenshots, dragging, a click at a position, and the
// page's console. Nothing here asks the decision service.

import fs from 'node:fs';
import path from 'node:path';
import type { Driver, ElementRecord, WingmanConfig, WingmanLogRecord } from '../contract/types.js';
import type { BrowserSession, TabInfo } from '../browser/session.js';
import { gateHeuristic } from './gate.js';
import { gateModeOf } from './config.js';
import { TAKEN_TAB_MESSAGE, hostOf, takenSet, turnRefusal, type TurnDeps } from './turns.js';

export const PAGE_ACTIONS = [
  'tabs', 'open', 'select', 'close', 'screenshot', 'dialog', 'drag', 'click_at', 'console',
] as const;
export type PageAction = (typeof PAGE_ACTIONS)[number];
/** Actions that change something; shadow mode runs none of them. */
const CHANGING: readonly PageAction[] = ['open', 'select', 'close', 'dialog', 'drag', 'click_at'];

export interface PagePoint { x?: number; y?: number; text?: string; nth?: number }
export interface PageInput {
  action: PageAction;
  url?: string;
  tab?: string;
  accept?: boolean;
  text?: string;
  full_page?: boolean;
  width?: number;
  height?: number;
  save?: boolean;
  from?: PagePoint;
  to?: PagePoint;
  x?: number;
  y?: number;
}

export interface PageResult {
  ok: boolean;
  action: PageAction | 'invalid';
  tabs?: Array<TabInfo & { current?: true; in_use?: true }>;
  tab?: TabInfo;
  messages?: string[];
  file?: string;
  error?: string;
  image?: { data: string; mimeType: string };
  labels_untrusted: true;
}

export interface PageDeps extends TurnDeps {
  config: WingmanConfig;
  driverFactory: (config: WingmanConfig) => Driver;
  resolveEndpoint: () => Promise<string | null>;
  session: BrowserSession;
  mutex: { tryAcquire(): boolean; release(): void };
  lockCheck?: () => Promise<{ ok: true } | { ok: false; reason: 'lock-held' }>;
  writeLog: (r: WingmanLogRecord) => Promise<void>;
  home: string;
}

const LOAD_WAIT_MS = 10_000;
const FULL_PAGE_MAX_PX = 8_000;
const CONSOLE_MAX = 50;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class PageToolError extends Error {}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function validatePageInput(raw: unknown): { ok: true; input: PageInput } | { ok: false; message: string } {
  const bad = (message: string) => ({ ok: false as const, message });
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return bad('arguments must be an object');
  const i = raw as Record<string, unknown>;
  const known = ['action', 'url', 'tab', 'accept', 'text', 'full_page', 'width', 'height', 'save', 'from', 'to', 'x', 'y'];
  const extra = Object.keys(i).find((k) => !known.includes(k));
  if (extra !== undefined) return bad(`unknown argument ${extra}`);
  if (!(PAGE_ACTIONS as readonly unknown[]).includes(i.action)) return bad(`action must be one of ${PAGE_ACTIONS.join(', ')}`);
  for (const k of ['url', 'tab', 'text']) if (i[k] !== undefined && typeof i[k] !== 'string') return bad(`${k} must be text`);
  for (const k of ['accept', 'full_page', 'save']) if (i[k] !== undefined && typeof i[k] !== 'boolean') return bad(`${k} must be true or false`);
  for (const k of ['width', 'height', 'x', 'y']) if (i[k] !== undefined && !num(i[k])) return bad(`${k} must be a number`);
  for (const k of ['width', 'height']) {
    if (num(i[k]) && ((i[k] as number) < 200 || (i[k] as number) > 4_000)) return bad(`${k} must be between 200 and 4000`);
  }
  const point = (p: unknown): boolean => {
    if (p === null || typeof p !== 'object') return false;
    const q = p as PagePoint;
    return (typeof q.text === 'string' && q.text.trim() !== '') || (num(q.x) && num(q.y));
  };
  switch (i.action) {
    case 'open': {
      let u: URL | null = null;
      try {
        u = new URL(String(i.url));
      } catch {
        // reported below
      }
      if (!u || !(u.protocol === 'http:' || u.protocol === 'https:' || u.href === 'about:blank')) {
        return bad('open needs url, a full http or https address');
      }
      break;
    }
    case 'select':
      if (i.tab === undefined) return bad('select needs tab, an id from the tabs action');
      break;
    case 'dialog':
      if (i.accept === undefined) return bad('dialog needs accept: true or false');
      break;
    case 'drag':
      if (!point(i.from) || !point(i.to)) return bad('drag needs from and to, each with text or with x and y');
      break;
    case 'click_at':
      if (!num(i.x) || !num(i.y)) return bad('click_at needs x and y');
      break;
  }
  return { ok: true, input: i as unknown as PageInput };
}

/** In-page: what a click at a position would land on, as far as this document can see. */
function hitExpression(x: number, y: number): string {
  return `(() => {
    let el = document.elementFromPoint(${x}, ${y});
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(${x}, ${y});
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el) return null;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return { frame: true };
    const c = el.closest('button,a,input,select,textarea,summary,label,[role],[onclick]') || el;
    const f = c.form || c.closest('form');
    const s = (v) => String(v == null ? '' : v).replace(/\\s+/g, ' ').trim().slice(0, 80);
    return {
      tag: c.tagName.toLowerCase(), type: s(c.type || ''), name: s(c.getAttribute('aria-label') || c.value || c.innerText),
      attrName: s(c.getAttribute('name')), ariaLabel: s(c.getAttribute('aria-label')),
      form: f ? { id: s(f.id), name: s(f.getAttribute('name')), action: s(f.getAttribute('action')) } : null,
    };
  })()`;
}

/** In-page: the centre of the smallest visible element showing this text. */
function findTextExpression(text: string, nth: number | undefined): string {
  return `(() => {
    const want = ${JSON.stringify(text.trim().toLowerCase())}; const nth = ${nth ?? 0};
    const norm = (v) => String(v || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const label = (e) => [norm(e.innerText), norm(e.getAttribute('aria-label')), norm(e.getAttribute('title')), norm(e.getAttribute('alt')), norm(e.id)];
    const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    const all = Array.from(document.querySelectorAll('body *')).filter((e) => label(e).includes(want) && shown(e));
    const leaf = all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
    if (leaf.length === 0) return { count: 0 };
    if (leaf.length > 1 && !nth) return { count: leaf.length };
    const e = leaf[nth ? nth - 1 : 0];
    if (!e) return { count: leaf.length };
    const box = e.closest('[draggable=true]') || e;
    box.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = box.getBoundingClientRect();
    return { count: 1, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`;
}

export async function runPage(raw: unknown, deps: PageDeps): Promise<PageResult> {
  const startedAt = Date.now();
  const validated = validatePageInput(raw);
  if (!validated.ok) {
    return { ok: false, action: 'invalid', error: `Invalid input: ${validated.message}`, labels_untrusted: true };
  }
  const input = validated.input;
  const { session } = deps;
  let host = '';

  const end = async (r: Omit<PageResult, 'action' | 'labels_untrusted'>): Promise<PageResult> => {
    await deps.writeLog({
      ts: new Date().toISOString(), tool: 'wingman_page', mode: deps.config.mode, adapter: deps.config.adapter,
      status: r.ok ? 'done' : 'error', reason: r.ok ? 'page-action' : 'act-failed', steps: 0, host, gate_hits: 0,
      jev_calls: 0, input_tokens: 0, output_tokens: 0, ms: Date.now() - startedAt, page_action: input.action,
    }).catch(() => {});
    return { ...r, action: input.action, labels_untrusted: true };
  };
  const fail = (error: string) => end({ ok: false, error });

  if (deps.config.mode === 'off') return fail('wingman is turned off in its config.');
  if (deps.config.mode === 'shadow' && CHANGING.includes(input.action)) {
    return fail('wingman is in shadow mode and changes nothing. Do this with your own browser tools.');
  }
  if (!deps.mutex.tryAcquire()) return fail('Another wingman call is still running. Try again when it ends.');
  try {
    if (deps.lockCheck && !(await deps.lockCheck()).ok) return await fail('Another session holds the browser.');
    const endpoint = await deps.resolveEndpoint();
    if (!endpoint) return await fail('No browser is running. Run jev-browser-wingman doctor, which names the fix.');
    const conn = await session.connect(endpoint);
    await sleep(0);

    const tabs = await session.tabs();
    // Tabs other callers work in, their popups included.
    const taken = await takenSet(deps, session);
    const usable = tabs.filter((t) => !taken.has(t.id));
    const notTaken = (t: TabInfo): TabInfo => {
      if (taken.has(t.id)) throw new PageToolError(TAKEN_TAB_MESSAGE);
      return t;
    };
    const myTurn = async (t: TabInfo, acting: boolean, url: string = t.url): Promise<void> => {
      const refused = await turnRefusal(deps, {
        tool: 'wingman_page', action: input.action, acting, tabId: t.id, host: hostOf(url),
      });
      // The current tab stays, so a retry after a busy site acts on the same page;
      // one another caller holds is in `taken` and is skipped everywhere.
      if (refused !== null) throw new PageToolError(refused);
    };
    const findTab = (want: string): TabInfo => {
      const hits = tabs.filter((t) => t.id === want || t.id.startsWith(want) || t.url.includes(want));
      const exact = hits.find((t) => t.id === want) ?? (hits.length === 1 ? hits[0] : undefined);
      if (!exact) throw new PageToolError(hits.length === 0 ? 'No open tab matches that.' : 'Several tabs match that; use the id from the tabs action.');
      return exact;
    };
    const visible = async (id: string): Promise<boolean> => {
      const sid = session.sessionOf(id);
      if (sid === undefined) return false;
      if (session.dialogOf(id)) return true;
      try {
        const r = await conn.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, sid, 2_000);
        return r.result.value === 'visible';
      } catch {
        return false;
      }
    };
    const target = async (): Promise<TabInfo> => {
      if (input.tab !== undefined) return notTaken(findTab(input.tab));
      const current = tabs.find((t) => t.id === session.currentTab);
      if (current && !taken.has(current.id)) return current;
      if (usable.length === 1) return usable[0];
      const shown: TabInfo[] = [];
      for (const t of usable) if (await visible(t.id)) shown.push(t);
      if (shown.length === 1) return shown[0];
      if (tabs.length === 0) throw new PageToolError('No tab is open. Use the open action.');
      throw new PageToolError(usable.length === 0 ? TAKEN_TAB_MESSAGE : 'Several tabs could be the page; pass tab, an id from the tabs action.');
    };
    const sidOf = (t: TabInfo): string => {
      const sid = session.sessionOf(t.id);
      if (sid === undefined) throw new PageToolError('That tab is not reachable. List the tabs again.');
      return sid;
    };
    const free = (t: TabInfo): void => {
      if (session.dialogOf(t.id)) throw new PageToolError('A dialog is open on that tab. Answer it first with the dialog action.');
    };
    const evalIn = async <T>(sid: string, expression: string): Promise<T> => {
      const r = await conn.send('Runtime.evaluate', { expression, returnByValue: true }, sid, 5_000);
      if (r.exceptionDetails) throw new PageToolError('The page did not answer.');
      return r.result.value as T;
    };
    const fresh = async (id: string): Promise<TabInfo> => {
      const t = (await session.tabs()).find((x) => x.id === id);
      if (!t) throw new PageToolError('The tab closed.');
      return t;
    };
    const setHost = (t: TabInfo): void => {
      try {
        host = new URL(t.url).hostname;
      } catch {
        host = '';
      }
    };

    switch (input.action) {
      case 'tabs': {
        const out = [];
        for (const t of tabs) {
          const inUse = taken.has(t.id);
          const current = !inUse && (session.currentTab === null ? usable.length === 1 || (await visible(t.id)) : t.id === session.currentTab);
          out.push({
            ...t, url: t.url.slice(0, 300), title: t.title.slice(0, 120),
            ...(current ? { current: true as const } : {}), ...(inUse ? { in_use: true as const } : {}),
          });
        }
        return await end({ ok: true, tabs: out });
      }
      case 'open': {
        // A lone blank tab is the one a fresh browser starts with: use it.
        const blank = tabs.length === 1 && !taken.has(tabs[0].id) && /^(about:blank|chrome:\/\/new-?tab|chrome:\/\/newtab)/.test(tabs[0].url) ? tabs[0] : undefined;
        // Otherwise the tab gets its own window, so it is visible without coming
        // to the front of, or hiding, another caller's tab.
        let ownWindow = false;
        const create = async (): Promise<string> => {
          try {
            const made = await conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow: true, background: true });
            ownWindow = true;
            return made.targetId;
          } catch {
            return (await conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
          }
        };
        const claim = (tabId: string): Promise<void> => myTurn({ id: tabId, url: 'about:blank', title: '' }, false, input.url as string);
        let id = blank ? blank.id : await create();
        // Another caller may claim the blank tab at the same moment: then open a window of our own.
        const gotBlank = blank !== undefined && (await claim(blank.id).then(() => true, (e: unknown) => {
          if (e instanceof PageToolError) return false;
          throw e;
        }));
        if (blank && !gotBlank) id = await create();
        for (let n = 0; n < 40 && session.sessionOf(id) === undefined; n += 1) await sleep(25);
        const sid = session.sessionOf(id);
        if (sid === undefined) throw new PageToolError('The new tab did not answer.');
        if (!gotBlank) await claim(id);
        session.currentTab = id;
        if (!ownWindow) await conn.send('Target.activateTarget', { targetId: id });
        let loaded = false;
        const off = conn.on('Page.loadEventFired', (_p: unknown, s?: string) => {
          if (s === sid) loaded = true;
        });
        try {
          const nav = await conn.send<{ errorText?: string }>('Page.navigate', { url: input.url }, sid, 30_000).catch((e: Error) => {
            if (session.dialogOf(id)) return {} as { errorText?: string };
            throw e;
          });
          if (nav.errorText) throw new PageToolError(`The address did not open: ${nav.errorText}`);
          const until = Date.now() + LOAD_WAIT_MS;
          while (!loaded && !session.dialogOf(id) && Date.now() < until && input.url !== 'about:blank') await sleep(50);
        } finally {
          off();
        }
        const tab = await fresh(id);
        setHost(tab);
        return await end({ ok: true, tab });
      }
      case 'select': {
        const t = notTaken(findTab(input.tab as string));
        setHost(t);
        await myTurn(t, false);
        await conn.send('Target.activateTarget', { targetId: t.id });
        session.currentTab = t.id;
        return await end({ ok: true, tab: t });
      }
      case 'close': {
        // Closing is refused outright when the current tab is another caller's: never close a different one instead.
        if (input.tab === undefined && session.currentTab !== null && taken.has(session.currentTab)) throw new PageToolError(TAKEN_TAB_MESSAGE);
        const t = await target();
        setHost(t);
        await myTurn(t, false);
        // Chrome quits with its last tab, so leave a blank one behind.
        if (tabs.length === 1) await conn.send('Target.createTarget', { url: 'about:blank' });
        await conn.send('Target.closeTarget', { targetId: t.id });
        for (let n = 0; n < 40 && (await session.tabs()).some((x) => x.id === t.id); n += 1) await sleep(50);
        const left = await session.tabs();
        if (left.some((x) => x.id === t.id)) return await fail('The tab did not close. It may be asking to confirm; use the dialog action.');
        return await end({ ok: true, tabs: left });
      }
      case 'dialog': {
        const open = input.tab !== undefined ? notTaken(findTab(input.tab)) : undefined;
        const at = open ? (open.dialog ? { tab: open.id, dialog: open.dialog } : null) : session.blockingDialog(taken);
        if (!at) {
          return await fail('wingman sees no open dialog it can answer. One opened before this session started can only be cleared by closing its tab.');
        }
        const sid = session.sessionOf(at.tab);
        const on = tabs.find((x) => x.id === at.tab);
        if (on) await myTurn(on, true);
        await conn.send('Page.handleJavaScriptDialog', {
          accept: input.accept, ...(input.accept && input.text !== undefined ? { promptText: input.text } : {}),
        }, sid);
        session.forgetDialog(at.tab);
        await sleep(150);
        const next = session.dialogOf(at.tab);
        const tab = (await session.tabs()).find((x) => x.id === at.tab);
        return await end({ ok: true, ...(tab ? { tab: next ? { ...tab, dialog: next } : tab } : {}) });
      }
      case 'screenshot': {
        const t = await target();
        free(t);
        setHost(t);
        const sid = sidOf(t);
        await myTurn(t, false);
        if (!(await visible(t.id))) await conn.send('Target.activateTarget', { targetId: t.id });
        const sized = input.width !== undefined || input.height !== undefined;
        if (sized) {
          const now = await evalIn<{ w: number; h: number }>(sid, '({ w: innerWidth, h: innerHeight })');
          const width = Math.round(input.width ?? now.w);
          await conn.send('Emulation.setDeviceMetricsOverride', {
            width, height: Math.round(input.height ?? now.h), deviceScaleFactor: 1, mobile: width < 600,
          }, sid);
          await sleep(400);
        }
        try {
          const params: Record<string, unknown> = { format: 'jpeg', quality: 85 };
          if (input.full_page) {
            const m = await conn.send('Page.getLayoutMetrics', {}, sid);
            const size = m.cssContentSize ?? m.contentSize;
            params.captureBeyondViewport = true;
            params.clip = { x: 0, y: 0, width: size.width, height: Math.min(size.height, FULL_PAGE_MAX_PX), scale: 1 };
          }
          const shot = await conn.send<{ data: string }>('Page.captureScreenshot', params, sid, 20_000);
          let saved: string | undefined;
          if (input.save) {
            const dir = path.join(deps.home, 'screenshots');
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            saved = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`);
            fs.writeFileSync(saved, Buffer.from(shot.data, 'base64'), { mode: 0o600 });
          }
          return await end({ ok: true, tab: t, ...(saved ? { file: saved } : {}), image: { data: shot.data, mimeType: 'image/jpeg' } });
        } finally {
          if (sized) await conn.send('Emulation.clearDeviceMetricsOverride', {}, sid).catch(() => {});
        }
      }
      case 'console': {
        const t = await target();
        free(t);
        setHost(t);
        const sid = sidOf(t);
        await myTurn(t, false);
        // Both domains replay what the page logged before they were enabled.
        const lines: string[] = [];
        const add = (level: string, text: string): void => {
          lines.push(`${level}: ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
        };
        const offs = [
          conn.on('Runtime.consoleAPICalled', (p: { type: string; args: Array<{ value?: unknown; description?: string }> }, s?: string) => {
            if (s === sid) add(p.type, p.args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
          }),
          conn.on('Runtime.exceptionThrown', (p: { exceptionDetails: { text: string; exception?: { description?: string } } }, s?: string) => {
            if (s === sid) add('exception', p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
          }),
          conn.on('Log.entryAdded', (p: { entry: { level: string; text: string; url?: string } }, s?: string) => {
            if (s === sid) add(p.entry.level, `${p.entry.text} ${p.entry.url ?? ''}`);
          }),
        ];
        try {
          await conn.send('Runtime.enable', {}, sid);
          await conn.send('Log.enable', {}, sid);
          await sleep(200);
        } finally {
          for (const off of offs) off();
          await conn.send('Runtime.disable', {}, sid).catch(() => {});
          await conn.send('Log.disable', {}, sid).catch(() => {});
        }
        return await end({ ok: true, tab: t, messages: lines.slice(-CONSOLE_MAX) });
      }
      case 'click_at':
      case 'drag': {
        const t = await target();
        free(t);
        setHost(t);
        const sid = sidOf(t);
        await myTurn(t, true);
        if (!(await visible(t.id))) await conn.send('Target.activateTarget', { targetId: t.id });
        const place = async (p: PagePoint): Promise<{ x: number; y: number }> => {
          if (p.text === undefined) return { x: p.x as number, y: p.y as number };
          const r = await evalIn<{ count: number; x?: number; y?: number }>(sid, findTextExpression(p.text, p.nth));
          if (r.x === undefined || r.y === undefined) {
            throw new PageToolError(r.count === 0 ? `Nothing on the page shows exactly "${p.text}".` : `${r.count} places show "${p.text}"; add nth, or use x and y.`);
          }
          return { x: r.x, y: r.y };
        };
        let from: { x: number; y: number };
        let to: { x: number; y: number } | null = null;
        if (input.action === 'click_at') {
          from = { x: input.x as number, y: input.y as number };
        } else {
          // The first end is placed twice: finding the second may scroll it.
          await place(input.from as PagePoint);
          to = await place(input.to as PagePoint);
          from = await place(input.from as PagePoint);
        }
        if (gateModeOf(deps.config) === 'confirm') {
          // Same rule as every other act: a final press needs the user's yes,
          // which only browse_step can ask for. A drag is checked too, since a
          // press and release on one button is a click.
          const hit = await evalIn<null | { frame?: true; tag: string; type: string; name: string; attrName: string; ariaLabel: string; form: null | { id: string; name: string; action: string } }>(sid, hitExpression(from.x, from.y));
          if (hit?.frame) return await fail('That spot is inside an embedded frame wingman cannot check. Ask the user to do this.');
          if (hit) {
            const el = { ...hit, role: '', form: hit.form ? 0 : -1 } as unknown as ElementRecord;
            const form = hit.form ? { index: 0, id: hit.form.id, name: hit.form.name, actionPath: hit.form.action, method: '' } : undefined;
            if (gateHeuristic(el, form, 'click').hit) {
              return await fail('That spot looks like a final step such as sending, paying or deleting. Use browse_step with pick for it, which asks for the user\'s confirmation.');
            }
          }
        }
        const driver = deps.driverFactory(deps.config);
        if (!driver.pointer) return await fail('The active adapter cannot do this. Set adapter to playwright in the wingman config.');
        await driver.attach({ cdpEndpoint: endpoint });
        try {
          await driver.pages();
          await driver.pointer(t.id, from, to);
          await driver.settle(t.id, 1_500).catch(() => {});
        } finally {
          await driver.detach().catch(() => {});
        }
        const at = session.currentTab === null ? t.id : session.currentTab;
        return await end({ ok: true, tab: await fresh(at).catch(() => t) });
      }
    }
  } catch (e) {
    return await fail(e instanceof PageToolError ? e.message : `The browser did not do this: ${(e as Error).message.split('\n')[0].slice(0, 200)}`);
  } finally {
    deps.mutex.release();
  }
}
