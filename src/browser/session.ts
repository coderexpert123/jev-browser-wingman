// The browser session one wingman process keeps between calls. Each acting call
// attaches and detaches on its own; three things have to outlive a call:
//  - a JavaScript dialog: Chrome answers "No dialog is showing" to any client
//    that attached after it opened, so one connection stays attached to every
//    page and can answer it later (measured 2026-12-16);
//  - which tab this caller works in (`currentTab`): two callers sharing one
//    browser otherwise act on whichever tab happens to be in front;
//  - a tab the page itself opened from that tab, which becomes the current one.

import { CdpConnection } from '../adapters/cdp-connection.js';

export interface OpenDialog { type: string; message: string; defaultPrompt?: string }
export interface TabInfo { id: string; url: string; title: string; dialog?: OpenDialog }

interface TargetInfo { targetId: string; type: string; url: string; title: string; openerId?: string }

export class BrowserSession {
  private conn: CdpConnection | null = null;
  private endpoint: string | null = null;
  private connecting: Promise<CdpConnection> | null = null;
  private sessions = new Map<string, string>(); // targetId -> sessionId
  private targetOf = new Map<string, string>(); // sessionId -> targetId
  private dialogs = new Map<string, OpenDialog>(); // targetId -> dialog
  // targetId -> the target that opened it. Kept after the opener closes, so a
  // popup of a popup stays traceable.
  private openerOf = new Map<string, string>();
  currentTab: string | null = null;

  async connect(endpoint: string): Promise<CdpConnection> {
    if (this.conn && this.endpoint === endpoint) {
      try {
        await this.conn.send('Target.getTargets', {}, undefined, 3_000);
        return this.conn;
      } catch {
        await this.close();
      }
    }
    if (this.conn) await this.close();
    this.connecting ??= this.open(endpoint).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async open(endpoint: string): Promise<CdpConnection> {
    const conn = await CdpConnection.connect(endpoint);
    conn.on('Target.attachedToTarget', (p: { sessionId: string; targetInfo: TargetInfo }) => {
      if (p.targetInfo.type !== 'page') return;
      this.sessions.set(p.targetInfo.targetId, p.sessionId);
      this.targetOf.set(p.sessionId, p.targetInfo.targetId);
      if (p.targetInfo.openerId !== undefined) this.openerOf.set(p.targetInfo.targetId, p.targetInfo.openerId);
      // Never awaited: a page already stuck on a dialog does not answer.
      conn.send('Page.enable', {}, p.sessionId).catch(() => {});
      if (p.targetInfo.openerId !== undefined && p.targetInfo.openerId === this.currentTab) {
        this.currentTab = p.targetInfo.targetId;
      }
    });
    conn.on('Target.detachedFromTarget', (p: { sessionId: string }) => {
      const id = this.targetOf.get(p.sessionId);
      this.targetOf.delete(p.sessionId);
      if (id === undefined) return;
      this.sessions.delete(id);
      this.dialogs.delete(id);
      if (this.currentTab === id) this.currentTab = null;
    });
    conn.on('Page.javascriptDialogOpening', (p: { type: string; message: string; defaultPrompt?: string }, sid?: string) => {
      const id = sid === undefined ? undefined : this.targetOf.get(sid);
      if (id === undefined) return;
      this.dialogs.set(id, {
        type: p.type,
        message: p.message.slice(0, 1_000),
        ...(p.defaultPrompt ? { defaultPrompt: p.defaultPrompt.slice(0, 200) } : {}),
      });
    });
    conn.on('Page.javascriptDialogClosed', (_p: unknown, sid?: string) => {
      const id = sid === undefined ? undefined : this.targetOf.get(sid);
      if (id !== undefined) this.dialogs.delete(id);
    });
    await conn.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    this.conn = conn;
    this.endpoint = endpoint;
    return conn;
  }

  sessionOf(tabId: string): string | undefined {
    return this.sessions.get(tabId);
  }

  dialogOf(tabId: string): OpenDialog | undefined {
    return this.dialogs.get(tabId);
  }

  /** Who opened which tab, tabs opened before this session attached included. */
  async openers(): Promise<ReadonlyMap<string, string>> {
    if (this.conn) {
      const res = await this.conn.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
      for (const t of res.targetInfos) {
        if (t.type === 'page' && t.openerId !== undefined) this.openerOf.set(t.targetId, t.openerId);
      }
    }
    return this.openerOf;
  }

  async show(tabId: string): Promise<void> {
    await this.conn?.send('Target.activateTarget', { targetId: tabId });
  }

  forgetDialog(tabId: string): void {
    this.dialogs.delete(tabId);
  }

  /** The dialog that blocks this caller: the one on its current tab, or the only one open
   * on a tab that is not another caller's (`taken`). */
  blockingDialog(taken: ReadonlySet<string> = new Set()): { tab: string; dialog: OpenDialog } | null {
    if (this.currentTab !== null && !taken.has(this.currentTab)) {
      const dialog = this.dialogs.get(this.currentTab);
      return dialog ? { tab: this.currentTab, dialog } : null;
    }
    const open = [...this.dialogs].filter(([id]) => !taken.has(id));
    if (open.length !== 1) return null;
    const [tab, dialog] = open[0];
    return { tab, dialog };
  }

  async tabs(): Promise<TabInfo[]> {
    if (!this.conn) return [];
    const res = await this.conn.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
    return res.targetInfos
      .filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
      .map((t) => {
        const dialog = this.dialogs.get(t.targetId);
        return { id: t.targetId, url: t.url, title: t.title, ...(dialog ? { dialog } : {}) };
      });
  }

  async close(): Promise<void> {
    const conn = this.conn;
    this.conn = null;
    this.endpoint = null;
    this.sessions.clear();
    this.targetOf.clear();
    this.dialogs.clear();
    this.openerOf.clear();
    if (conn) await conn.close();
  }
}
