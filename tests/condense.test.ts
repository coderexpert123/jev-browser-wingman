import test from 'node:test';
import assert from 'node:assert/strict';
import { condense, excerptTree, fitChars, focusWords } from '../src/core/condense.js';
import { parsePlainStep, plainOpenUrl } from '../src/core/plain-step.js';

const filler = (n: number): string => Array.from({ length: n }, (_, i) => `Sentence ${i} talks about ordinary things.`).join(' ');

test('condense: a page that fits passes through unchanged', () => {
  assert.equal(condense('short page', 'anything', 100), 'short page');
});

test('condense: a long page keeps its opening and the passage the question is about, in page order', () => {
  const text = `OPENING ${filler(3000)} The refund window is 45 days. ${filler(3000)} Contact the Zanzibar office. ${filler(500)}`;
  const out = condense(text, 'Does the Zanzibar office give a refund?', 6_000);
  assert.ok(out.length <= 6_000);
  assert.ok(out.startsWith('OPENING'));
  assert.ok(out.indexOf('refund window is 45 days') > 0);
  assert.ok(out.indexOf('Zanzibar') > out.indexOf('refund window'));
});

test('condense: never longer than asked, whatever the text or the words', () => {
  for (const text of [filler(2000), 'x'.repeat(50_000), 'कॉफ़ी की कीमत '.repeat(4000)]) {
    for (const max of [0, 1, 100, 900, 5_000]) {
      for (const focus of ['', 'the and of', 'कीमत', 'Sentence 1999']) assert.ok(condense(text, focus, max).length <= max);
    }
  }
});

test('fitChars: English keeps the whole budget; scripts that cost more tokens get fewer characters', () => {
  assert.equal(fitChars(filler(3000), 60_000), 60_000);
  const hindi = fitChars('भारत की राजधानी नई दिल्ली है। '.repeat(3000), 60_000);
  assert.ok(hindi > 20_000 && hindi < 35_000, String(hindi));
  const japanese = fitChars('東京都は日本の首都である。'.repeat(5000), 60_000);
  assert.ok(japanese > 14_000 && japanese < 20_000, String(japanese));
  assert.equal(fitChars('', 60_000), 60_000);
});

test('focusWords: drops filler, keeps numbers and other scripts', () => {
  assert.deepEqual(focusWords('Does the page mention status code 418?'), ['status', 'code', '418']);
  assert.ok(focusWords('पेज पर कीमत है?').includes('कीमत'));
});

test('excerptTree: returns matching lines with their ancestors', () => {
  const tree = ['- main:', '  - list:', ...Array.from({ length: 2000 }, (_, i) => `    - listitem: row ${i}`), '  - region "Totals":', '    - text: Grand total 91'].join('\n');
  const out = excerptTree(tree, 'grand total', 800);
  assert.ok(out.length <= 800);
  assert.match(out, /Grand total 91/);
  assert.match(out, /- main:/);
  assert.match(out, /region "Totals"/);
});

test('plain steps: one reading only', () => {
  assert.deepEqual(parsePlainStep('open https://example.com/a?b=1', {}), { kind: 'open', url: 'https://example.com/a?b=1' });
  assert.deepEqual(parsePlainStep('Go to the web address in the value named target_url', { target_url: 'https://x.test/' }), { kind: 'open-binding', binding: 'target_url' });
  assert.deepEqual(parsePlainStep('reload the page', {}), { kind: 'reload' });
  assert.deepEqual(parsePlainStep('wait for the page to finish loading', {}), { kind: 'wait-load' });
});

test('plain steps: anything with more to it goes to Jev', () => {
  for (const s of [
    'open https://example.com and sign in', 'open the Issues tab', 'reload the page twice', 'click reload', 'wait for the results to load',
    'open the file named target_url in the list', 'wait for the page to load and click Next',
  ]) assert.equal(parsePlainStep(s, { target_url: 'https://x.test/' }), null, s);
  // A bracket that belongs to the address stays; one that wraps the address goes.
  assert.equal(plainOpenUrl('open https://en.wikipedia.org/wiki/Mercury_(planet)'), 'https://en.wikipedia.org/wiki/Mercury_(planet)');
  assert.equal(plainOpenUrl('open https://en.wikipedia.org/wiki/Mercury_(planet).'), 'https://en.wikipedia.org/wiki/Mercury_(planet)');
  assert.equal(plainOpenUrl('open (https://en.wikipedia.org/wiki/Mercury_(planet))'), 'https://en.wikipedia.org/wiki/Mercury_(planet)');
  assert.equal(plainOpenUrl('open (https://example.com/a).'), 'https://example.com/a');
  assert.equal(plainOpenUrl('open "https://example.com/a".'), 'https://example.com/a');
  assert.equal(plainOpenUrl('open <https://example.com/a>,'), 'https://example.com/a');
  assert.equal(plainOpenUrl('open javascript:alert(1)'), undefined);
  assert.equal(plainOpenUrl('open file:///etc/passwd'), undefined);
});
