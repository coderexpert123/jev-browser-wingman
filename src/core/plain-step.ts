// Steps with exactly one possible reading need no decision service: open this
// address, reload, wait for the page to load. Anything with extra words falls
// through to Jev.

export type PlainStep =
  | { kind: 'open'; url: string }
  | { kind: 'open-binding'; binding: string }
  | { kind: 'reload' }
  | { kind: 'wait-load' };

const OPEN_RE = /^\s*(?:please\s+)?(?:open|go to|goto|navigate to|visit|load)\s+(.+?)\s*$/i;
const URL_ONLY_RE = /^["'<(]?(https?:\/\/[^\s"'<>]+)["'>]?\)?[.,]?$/i;
const FILLER_RE =
  /\b(?:the|a|web|website|site|page|address|url|link|in|at|from|value|named|called|supplied|given|values)\b|[\s"'<>().,:`]/gi;
const RELOAD_RE = /^\s*(?:please\s+)?(?:reload|refresh)(?:\s+(?:the|this)?\s*(?:current\s+)?(?:web\s?)?page)?\s*\.?\s*$/i;
const WAIT_LOAD_RE =
  /^\s*(?:please\s+)?wait\s+(?:for|until|till)\s+(?:the|this)\s+(?:web\s?)?page(?:\s+content)?\s+(?:to\s+|has\s+|is\s+)?(?:(?:fully|completely)\s+)?(?:finish(?:es|ed)?\s+)?(?:load(?:s|ed|ing)?)(?:\s+(?:fully|completely))?\s*\.?\s*$/i;

/** The address of a step that says only "open <address>", else undefined. */
export function plainOpenUrl(step: string): string | undefined {
  const m = OPEN_RE.exec(step);
  if (!m) return undefined;
  const u = URL_ONLY_RE.exec(m[1]);
  if (!u) return undefined;
  // The sentence's own punctuation and wrapping bracket go; a bracket opened
  // inside the address (".../Mercury_(planet)") is part of it.
  let url = u[1].replace(/[.,]$/, '');
  if (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1);
  return url;
}

/** Two spellings of one address ("https://x.test" and "https://x.test/"). */
export function sameAddress(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

export function parsePlainStep(step: string, urls: Record<string, string>): PlainStep | null {
  if (RELOAD_RE.test(step)) return { kind: 'reload' };
  if (WAIT_LOAD_RE.test(step)) return { kind: 'wait-load' };
  const url = plainOpenUrl(step);
  if (url !== undefined) return { kind: 'open', url };
  const m = OPEN_RE.exec(step);
  if (!m) return null;
  // "open the web address in the value named target": one URL binding's name
  // and nothing but filler around it.
  const named = Object.keys(urls).filter((n) => new RegExp(`(?:^|[^a-z0-9_])${n}(?:[^a-z0-9_]|$)`, 'i').test(m[1]));
  if (named.length !== 1 || !/value|named|called|address|url|_/i.test(m[1])) return null;
  const left = m[1].replace(new RegExp(named[0], 'i'), ' ').replace(FILLER_RE, '');
  return left === '' ? { kind: 'open-binding', binding: named[0] } : null;
}
