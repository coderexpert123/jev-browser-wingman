// Fits a long page into the text budget without a writing model. Short pages
// pass through whole. A longer page keeps its opening, then the passages that
// share words with the current step or question, in page order. Everything is
// local: no text leaves the machine to be condensed.

/** Change signals keep reading the opening only, so a ticking footer never counts as "the page changed". */
export const TEXT_SIGNAL_CHARS = 3_000;
export const CONDENSE_GAP = ' … ';

/** Page text's share of the decision service's 32,000-token limit. */
const TEXT_TOKENS = 20_000;
const CJK_RE = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/g;
const OTHER_SCRIPT_RE = /[^\x00-\u024f\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/g;

/** `max` characters, or fewer when this page's script costs more tokens per
 * character (measured 2026-12-16: English 0.25, Hindi and Russian 0.67,
 * Japanese 1.05). Judged on samples from the whole page. */
export function fitChars(text: string, max: number): number {
  if (text.length === 0) return max;
  const step = Math.max(1, Math.floor(text.length / 8));
  let sample = '';
  for (let at = 0; at < text.length; at += step) sample += text.slice(at, at + 500);
  const cjk = (sample.match(CJK_RE) ?? []).length / sample.length;
  const other = (sample.match(OTHER_SCRIPT_RE) ?? []).length / sample.length;
  const perChar = 0.3 * (1 - cjk - other) + 1.15 * cjk + 0.85 * other;
  return Math.min(max, Math.floor(TEXT_TOKENS / perChar));
}

const PASSAGE_CHARS = 280;
const HEAD_SHARE = 0.35;
const STOP = new Set(
  ('the a an and or of to in on at for from with by is are was were be been this that these those it its as if then ' +
    'does do did has have had not no yes page text click open press type select choose button link field value named into ' +
    'mention mentions mentioned show shows shown list describe define called any there which what').split(' '),
);

export function focusWords(focus: string): string[] {
  const words = focus.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}_-]*/gu) ?? [];
  return [...new Set(words.filter((w) => (w.length > 2 || /\p{N}/u.test(w)) && !STOP.has(w)))];
}

function passages(text: string): string[] {
  const out: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(text.length, at + PASSAGE_CHARS);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > at + PASSAGE_CHARS / 2) end = space;
    }
    out.push(text.slice(at, end).trim());
    at = end;
  }
  return out;
}

/** `text` in at most `max` characters. Identity when it already fits. */
export function condense(text: string, focus: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  const words = focusWords(focus);
  const cutHead = (n: number): string => text.slice(0, Math.max(0, n - 1)) + '…';
  if (words.length === 0 || max < PASSAGE_CHARS * 3) return cutHead(max);

  const headLen = Math.floor(max * HEAD_SHARE);
  const rest = passages(text.slice(headLen));
  const lower = rest.map((p) => p.toLowerCase());
  // A word found in few passages says more about where the answer is.
  const weight = words.map((w) => {
    const n = lower.reduce((c, p) => c + (p.includes(w) ? 1 : 0), 0);
    return n === 0 ? 0 : Math.log(1 + rest.length / n);
  });
  const ranked = lower
    .map((p, i) => ({ i, score: words.reduce((s, w, k) => s + (p.includes(w) ? weight[k] : 0), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i);

  const keep = new Set<number>();
  let used = headLen;
  const add = (i: number): void => {
    if (i < 0 || i >= rest.length || keep.has(i)) return;
    const cost = rest[i].length + CONDENSE_GAP.length;
    if (used + cost > max) return;
    keep.add(i);
    used += cost;
  };
  for (const { i } of ranked) {
    add(i);
    add(i + 1); // the passage after a match usually finishes the thought
  }
  // Room left over: carry on reading from where the opening stopped.
  for (let i = 0; i < rest.length && used < max; i++) {
    const before = used;
    add(i);
    if (used === before && !keep.has(i)) break;
  }
  const parts = [text.slice(0, headLen).trim()];
  for (const i of [...keep].sort((a, b) => a - b)) parts.push(rest[i]);
  return parts.join(CONDENSE_GAP).slice(0, max);
}

/** The lines of an accessibility tree that match any focus word, each with its
 * ancestors and a little context; the opening when nothing matches. */
export function excerptTree(tree: string, focus: string, max: number): string {
  if (tree.length <= max) return tree;
  const words = focusWords(focus);
  const lines = tree.split('\n');
  const indent = (s: string): number => s.length - s.trimStart().length;
  const lower = lines.map((l) => l.toLowerCase());
  const weight = words.map((w) => {
    const n = lower.reduce((c, l) => c + (l.includes(w) ? 1 : 0), 0);
    return n === 0 ? 0 : Math.log(1 + lines.length / n);
  });
  const ranked = lower
    .map((l, i) => ({ i, score: words.reduce((s, w, k) => s + (l.includes(w) ? weight[k] : 0), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i);
  if (ranked.length === 0) return tree.slice(0, Math.max(0, max - 1)) + '…';
  const keep = new Set<number>();
  let used = 0;
  for (const { i } of ranked) {
    const want: number[] = [];
    for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 4); k++) want.push(k);
    let level = indent(lines[i]);
    for (let k = i - 1; k >= 0 && level > 0; k--) {
      if (lines[k].trim() !== '' && indent(lines[k]) < level) {
        want.push(k);
        level = indent(lines[k]);
      }
    }
    const fresh = want.filter((k) => !keep.has(k));
    const cost = fresh.reduce((s, k) => s + lines[k].length + 3, 0);
    if (used + cost > max) break;
    for (const k of fresh) keep.add(k);
    used += cost;
  }
  if (keep.size === 0) return lines[ranked[0].i].trim().slice(0, max);
  const out: string[] = [];
  let prev = -1;
  for (const k of [...keep].sort((a, b) => a - b)) {
    if (prev >= 0 && k > prev + 1) out.push('…');
    out.push(lines[k]);
    prev = k;
  }
  return out.join('\n').slice(0, max);
}
