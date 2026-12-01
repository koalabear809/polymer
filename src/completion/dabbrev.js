// The dabbrev backend: complete words that appear in the buffer (nearest first) and in
// other buffers of the same mode.

import { defvar, getVarOr } from '../core/registry.js';
import { bufferList } from '../core/buffer.js';
import { defineCompletionBackend } from './completion.js';

defvar('completion-dabbrev-word-chars', '\\p{L}\\p{N}_$', { doc: 'Characters words are made of, for completion-dabbrev (a regexp character class body, Unicode mode). Modes can set it buffer-locally, e.g. adding "-" for CSS.' });
defvar('completion-dabbrev-other-buffers', true, { doc: 'When true, completion-dabbrev also collects words from other buffers in the same major mode.' });
defvar('completion-dabbrev-scan-chars', 200000, { doc: 'How many characters around point completion-dabbrev reads from each buffer.' });
defvar('completion-dabbrev-limit', 5000, { doc: 'Most distinct words completion-dabbrev collects.' });

const regexps = new Map(); // character class -> { char, word }
function wordRegexps(b) {
  const cls = getVarOr('completion-dabbrev-word-chars', '\\p{L}\\p{N}_$', b);
  let r = regexps.get(cls);
  if (!r) {
    r = { char: new RegExp(`[${cls}]`, 'u'), word: new RegExp(`[${cls}]+`, 'gu') };
    regexps.set(cls, r);
  }
  return r;
}

function scanWords(b, around, re, words, limit, skipAt = -1) {
  const span = getVarOr('completion-dabbrev-scan-chars', 200000, b);
  const from = Math.max(0, around - span / 2);
  const to = Math.min(b.length, from + span);
  const text = b.getText(from, to);
  const found = [];
  for (const m of text.matchAll(re)) {
    if (from + m.index === skipAt || m[0].length < 2) continue;
    found.push({ word: m[0], dist: Math.abs(from + m.index - around) });
  }
  found.sort((x, y) => x.dist - y.dist);
  for (const { word } of found) {
    if (words.size >= limit) break;
    words.add(word);
  }
}

// Other buffers' words (nearest their point first), kept until the buffer changes.
const otherWords = new WeakMap(); // buffer -> { key, words }
function cachedWords(b, re, limit) {
  const key = `${b.textVersion}|${re.source}|${limit}`;
  let c = otherWords.get(b);
  if (c?.key !== key) {
    const words = new Set();
    scanWords(b, b.point.pos, re, words, limit);
    c = { key, words: [...words] };
    otherWords.set(b, c);
  }
  return c.words;
}

defineCompletionBackend('completion-dabbrev', {
  prefix(b, pos) {
    const re = wordRegexps(b).char;
    // Not in the middle of a word.
    if (pos < b.length && re.test(String.fromCodePoint(b.getText(pos, pos + 2).codePointAt(0)))) return null;
    // By code point, so letters outside the BMP (surrogate pairs) count.
    const chars = Array.from(b.getText(b.lineStart(b.lineAt(pos)), pos));
    let i = chars.length;
    while (i > 0 && re.test(chars[i - 1])) i--;
    const word = chars.slice(i).join('');
    // Words don't start with a digit.
    if (!word || /^\p{N}/u.test(word)) return null;
    return word;
  },
  candidates({ buffer: b, prefix, start }) {
    const re = wordRegexps(b).word;
    const limit = getVarOr('completion-dabbrev-limit', 5000, b);
    const words = new Set();
    scanWords(b, start, re, words, limit, start);
    if (getVarOr('completion-dabbrev-other-buffers', true, b)) {
      for (const other of bufferList()) {
        if (other === b || other.mode !== b.mode) continue;
        for (const w of cachedWords(other, re, limit)) {
          if (words.size >= limit) break;
          words.add(w);
        }
      }
    }
    words.delete(prefix);
    return [...words].filter((w) => !/^\p{N}/u.test(w)).map((w) => ({ label: w }));
  },
});
