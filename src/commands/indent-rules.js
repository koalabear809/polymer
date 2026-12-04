// Bracket matching and indentation rules for code. No editor imports, so it can be
// tested under node; commands/electric.js applies it to buffers.
//
// Lines are read through a `doc`: { lineCount, lineText(line) }. Strings and comments
// are recognized line by line from the language's quotes and comment syntax, which is
// enough for indentation (multi-line strings and block comments are approximated).

import { modeCommentSyntax } from '../vim/comment-lines.js';

export const OPENERS = { '(': ')', '[': ']', '{': '}' };
export const CLOSERS = { ')': '(', ']': '[', '}': '{' };

const C_LIKE = 'js-mode typescript-mode c-mode c++-mode java-mode kotlin-mode scala-mode php-mode csharp-mode swift-mode zig-mode dart-mode go-mode rust-mode css-mode gleam-mode protobuf-mode groovy-mode';

// Per-mode facts: quotes that delimit strings, indentation conventions, and for
// indentation-sensitive languages, block openers ending in ':'.
const LANGS = {
  'js-mode': { quotes: '"\'`', width: 2 },
  'typescript-mode': { quotes: '"\'`', width: 2 },
  'json-mode': { quotes: '"', width: 2 },
  'css-mode': { quotes: '"\'', width: 2 },
  'html-mode': { quotes: '"\'', width: 2 },
  'yaml-mode': { quotes: '"\'', width: 2, colon: true },
  'python-mode': {
    quotes: '"\'',
    width: 4,
    colon: true,
    significant: true,
    dedentAfter: /^\s*(return|pass|break|continue|raise)\b/,
  },
  'rust-mode': { quotes: '"', width: 4 }, // ' starts lifetimes as often as chars
  'go-mode': { quotes: '"\'`', width: 4, tabs: true },
  'makefile-mode': { quotes: '"\'', tabs: true },
  'lua-mode': { quotes: '"\'', width: 2 },
  'ruby-mode': { quotes: '"\'', width: 2 },
  'elixir-mode': { quotes: '"\'', width: 2 },
  'nix-mode': { quotes: '"', width: 2 },
  'dart-mode': { quotes: '"\'', width: 2 },
  'terraform-mode': { quotes: '"', width: 2 },
  'elm-mode': { quotes: '"', width: 4 },
  'haskell-mode': { quotes: '"', width: 2 },
  'ocaml-mode': { quotes: '"', width: 2 },
  'scala-mode': { quotes: '"', width: 2 },
  'gleam-mode': { quotes: '"', width: 2 },
  'clojure-mode': { quotes: '"', width: 2 },
  'emacs-lisp-mode': { quotes: '"', width: 2 },
  'sh-mode': { quotes: '"\'', width: 2 },
};

/**
 * Language facts for a mode, given its chain of mode names (most specific first):
 * { comment, block, quotes, width, tabs, colon, significant, dedentAfter }.
 */
export function langFor(modes) {
  const own = modes.map((m) => LANGS[m]).find(Boolean) ?? {};
  const syntax = modes.map((m) => modeCommentSyntax(m)).find(Boolean) ?? null;
  let comment = null;
  let block = null;
  if (syntax?.end) block = [syntax.start, syntax.end];
  else if (syntax) comment = syntax.start;
  if (modes.some((m) => C_LIKE.split(' ').includes(m))) block ??= ['/*', '*/'];
  return { quotes: '"\'', ...own, comment, block };
}

// ---------------------------------------------------------------------------
// Scanning a line

/** Visual width of a line's leading whitespace. */
export function leadingCols(text, tw) {
  let c = 0;
  for (const ch of text) {
    if (ch === ' ') c++;
    else if (ch === '\t') c += tw - (c % tw);
    else break;
  }
  return c;
}

export function makeIndent(cols, { tabs = false, tw = 4 } = {}) {
  cols = Math.max(0, cols);
  return tabs ? '\t'.repeat(Math.floor(cols / tw)) + ' '.repeat(cols % tw) : ' '.repeat(cols);
}

/** A line that continues a block comment (" * text"), for C-like comments. */
const commentContinuation = (text, lang) => lang.block?.[0] === '/*' && /^\s*(\*|\/\*)/.test(text);

/**
 * Brackets in code on a line (not in strings or comments), and the index of the last
 * character of code (-1 if none). With `upTo`, `inString` tells whether that column is
 * inside a string or comment.
 */
export function scanLine(text, lang, upTo = -1) {
  const brackets = [];
  let last = -1;
  const at = (i, s) => s && text.startsWith(s, i);
  const result = (inString) => ({ brackets, last, inString });
  if (commentContinuation(text, lang)) return result(true);
  for (let i = 0; i < text.length; i++) {
    if (i === upTo) return result(false);
    const c = text[i];
    if (at(i, lang.comment)) return result(upTo >= 0);
    if (at(i, lang.block?.[0])) {
      const end = text.indexOf(lang.block[1], i + lang.block[0].length);
      if (end < 0 || (upTo >= 0 && upTo < end + lang.block[1].length)) return result(upTo >= 0);
      i = end + lang.block[1].length - 1;
      continue;
    }
    if (lang.quotes.includes(c)) {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      if (upTo > i && upTo <= j) return result(true);
      last = Math.min(j, text.length - 1);
      i = j;
      continue;
    }
    if (c !== ' ' && c !== '\t') last = i;
    if (OPENERS[c] || CLOSERS[c]) brackets.push({ i, ch: c });
  }
  return result(false);
}

/** True if column `col` of `text` is inside a string or comment. */
export const inStringAt = (text, col, lang) => scanLine(text, lang, col).inString;

// ---------------------------------------------------------------------------
// Matching brackets

/**
 * The bracket matching the one at (line, i): { line, i }, or null. Brackets in strings
 * and comments don't count. Gives up after `maxLines` lines.
 */
export function findMatch(doc, line, i, lang, maxLines = 5000) {
  const ch = doc.lineText(line)[i];
  const forward = !!OPENERS[ch];
  const other = forward ? OPENERS[ch] : CLOSERS[ch];
  if (!other) return null;
  let depth = 0;
  const stop = forward ? Math.min(doc.lineCount, line + maxLines) : Math.max(-1, line - maxLines);
  for (let l = line; l !== stop; l += forward ? 1 : -1) {
    let { brackets } = scanLine(doc.lineText(l), lang);
    if (l === line) brackets = brackets.filter((b) => (forward ? b.i >= i : b.i <= i));
    if (!forward) brackets = [...brackets].reverse();
    for (const b of brackets) {
      if (b.ch === ch) depth++;
      else if (b.ch === other && --depth === 0) return { line: l, i: b.i };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Indentation

const isBlank = (text) => !text.trim();

function prevCodeLine(doc, line) {
  for (let l = line - 1; l >= 0; l--) if (!isBlank(doc.lineText(l))) return l;
  return -1;
}

/**
 * The column `line` should be indented to, from the lines above it: one level deeper
 * after a line that leaves a bracket open (or ends a Python block header with ':'),
 * back to the opening line for a line that starts with a closing bracket.
 * opts: { width, tw }
 */
export function indentFor(doc, line, lang, { width, tw }) {
  const text = doc.lineText(line);
  const first = text.search(/\S/);
  // A closing bracket lines up with the line that opened it.
  if (first >= 0 && CLOSERS[text[first]]) {
    const m = findMatch(doc, line, first, lang);
    if (m) return leadingCols(doc.lineText(m.line), tw);
  }
  const prev = prevCodeLine(doc, line);
  if (prev < 0) return 0;
  const ptext = doc.lineText(prev);
  let base = leadingCols(ptext, tw);
  // A block comment's " * " lines are one column in from the code around them.
  if (commentContinuation(ptext, lang) && /^\s*\*/.test(ptext) && base % width === 1) base--;
  const { brackets, last } = scanLine(ptext, lang);
  // Brackets closed on the previous line that opened further up (the end of a call
  // spread over lines) put the indentation back to where they opened.
  const open = [];
  for (const b of brackets) {
    if (OPENERS[b.ch]) open.push(b);
    else if (open.length) open.pop();
    else {
      const m = findMatch(doc, prev, b.i, lang);
      if (m) base = leadingCols(doc.lineText(m.line), tw);
    }
  }
  const opens = open.length > 0 || (lang.colon && last >= 0 && ptext[last] === ':');
  if (opens) base += width;
  if (lang.dedentAfter?.test(ptext)) base -= width;
  if (first >= 0 && CLOSERS[text[first]] && opens) base -= width;
  return Math.max(0, base);
}

const PY_CONTINUATION = /^\s*(else|elif\b.*|except\b.*|finally)\s*:/;
const PY_HEADER = /^\s*(if|elif|else|for|while|try|except|async\s+for|async\s+with|with)\b/;

/**
 * For a Python line like `else:` or `except E:`, the column of the block header it
 * continues (the nearest `if`/`try`/... at or left of it), or null.
 */
export function pythonContinuationIndent(doc, line, { tw }) {
  const text = doc.lineText(line);
  if (!PY_CONTINUATION.test(text)) return null;
  const cols = leadingCols(text, tw);
  for (let l = line - 1; l >= 0; l--) {
    const t = doc.lineText(l);
    if (isBlank(t)) continue;
    const c = leadingCols(t, tw);
    if (c > cols) continue;
    if (PY_HEADER.test(t)) return c;
    if (c < cols) return null;
  }
  return null;
}

/**
 * Guess a file's indentation from its lines: { width, tabs } (either may be null when
 * there's too little indentation to tell).
 */
export function guessIndent(lines, { maxLines = 5000 } = {}) {
  let tabLines = 0;
  let spaceLines = 0;
  const deltas = new Map();
  let prev = 0;
  for (const text of lines.slice(0, maxLines)) {
    if (isBlank(text) || /^\s*\*/.test(text)) continue;
    const ws = /^[ \t]*/.exec(text)[0];
    if (ws.startsWith('\t')) tabLines++;
    else if (ws.length >= 2) spaceLines++;
    if (!ws.includes('\t')) {
      const d = Math.abs(ws.length - prev);
      if (d >= 2 && d <= 8) deltas.set(d, (deltas.get(d) ?? 0) + 1);
      prev = ws.length;
    }
  }
  let width = null;
  let best = 0;
  for (const [d, n] of deltas) {
    // Prefer the smaller width on near ties: 2-space files also have some 4-steps.
    if (n > best * 1.5 || (n >= best && d < width)) { width = d; best = n; }
  }
  if (best < 3) width = null;
  const tabs = tabLines + spaceLines < 3 ? null : tabLines > spaceLines;
  return { width: tabs ? null : width, tabs };
}
