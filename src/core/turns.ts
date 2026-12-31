// Sharing one browser between callers, as told by the plugin's `takenTabs` and
// `turn`. Used by loop.ts and page-tool.ts. A plugin that lacks them, or whose
// function throws, changes nothing: no tab is taken and every turn is granted.

import type { TurnContext, TurnResult } from '../contract/types.js';

export const TAKEN_TAB_MESSAGE = 'That tab belongs to another conversation. Open your own with the open action.';

export interface TurnDeps {
  takenTabs?: () => Promise<string[]>;
  turn?: (ctx: TurnContext) => Promise<TurnResult>;
}

/** The part of BrowserSession that says whose a popup is. */
export interface TabOwner {
  openers(): Promise<ReadonlyMap<string, string>>; // tab -> the tab that opened it
}

/**
 * Tabs this caller must not use: those the plugin names, and every tab opened
 * from one of them, directly or through other popups, since a popup has no owner
 * until its opener's next call. The caller's current tab is no exception: it may
 * be a popup followed from a tab that another caller has since taken over.
 */
export async function takenSet(deps: TurnDeps, session?: TabOwner): Promise<Set<string>> {
  let named: Set<string>;
  try {
    named = new Set(deps.takenTabs ? await deps.takenTabs() : []);
  } catch {
    return new Set();
  }
  if (named.size === 0 || !session) return named;
  const taken = new Set(named);
  const openers = await session.openers().catch(() => new Map<string, string>());
  for (let grew = true; grew;) {
    grew = false;
    for (const [tab, opener] of openers) {
      if (!taken.has(tab) && taken.has(opener)) {
        taken.add(tab);
        grew = true;
      }
    }
  }
  return taken;
}

/** null when the call may go on, else the plugin's sentence for the caller. */
export async function turnRefusal(deps: TurnDeps, ctx: TurnContext): Promise<string | null> {
  if (!deps.turn) return null;
  try {
    const r = await deps.turn(ctx);
    return r.ok === false ? String(r.message) : null;
  } catch {
    return null;
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
