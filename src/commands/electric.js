// Editing help in code buffers (major modes derived from prog-mode):
//
//   show-paren-mode      highlight the bracket matching the one at the cursor
//   electric-pair-mode   typing ( [ { " ' ` inserts the closing one too; typing the closer
//                        steps over it; DEL between an empty pair deletes both
//   electric-indent-mode RET indents the new line for the code above it (one level in
//                        after an open bracket, or a ':' in Python), a closing bracket
//                        typed at the start of a line lines up with its opener, RET
//                        between brackets puts the closer on its own line, and TAB in
//                        the indentation goes to the right column
//
// Indentation width comes from indent-width (the language's convention when null), and
// is guessed per file from its existing indentation (indent-guess).
//
// Each is a variable (setq('electric-pair-mode', false) in init.js, or setLocal in a mode
// hook for one language) and a command that toggles it: SPC t p, SPC t a, SPC t i.

import { defvar, defcommand, getVarOr, setq, setLocal, addHook } from '../core/registry.js';
import { currentBuffer } from '../core/buffer.js';
import { defineKey } from '../core/keymap.js';
import { message } from '../core/echo.js';
import { modeChain, derivedModeP } from '../core/modes.js';
import { Marker, makeOverlay, deleteOverlay } from '../core/marker.js';
import {
  OPENERS, CLOSERS, langFor, leadingCols, makeIndent, scanLine, inStringAt, findMatch, indentFor,
  pythonContinuationIndent, guessIndent,
} from './indent-rules.js';

defvar('show-paren-mode', true, { doc: 'When true, the bracket matching the one at the cursor is highlighted in code buffers (in insert state, also the one just before the cursor).' });
defvar('electric-pair-mode', true, { doc: 'When true, typing an opening bracket or quote in a code buffer inserts its closing partner, typing that closer steps over it, and DEL between an empty pair deletes both.' });
defvar('electric-indent-mode', true, { doc: 'When true, newline indents the new line: in code buffers for the code above it (see indent-width), elsewhere like the current line. Also a closing bracket typed at the start of a line lines up with its opener, and TAB in the indentation moves the line to its column.' });
defvar('electric-pair-pairs', null, { doc: 'Characters electric-pair-mode pairs, as a string of opener/closer pairs like "()[]{}\\"\\"". null: brackets plus the major mode\'s string quotes.' });
defvar('indent-width', null, { doc: 'Columns per indentation level (auto-indent, TAB, >, <, =). null: the major mode\'s convention (2 for JavaScript, 4 for Python, ...), or tab-width where there is none. Set buffer-locally from the file\'s own indentation when indent-guess is on.' });
defvar('indent-guess', true, { doc: 'When true, visiting a code file sets indent-width and indent-tabs-mode for its buffer from the indentation already in it.' });

const PAIR_STOP = /[\s)\]},;:>]/; // an opener pairs when followed by one of these (or the line's end)

/** True for buffers holding code: prog-mode and its descendants (not terminals). */
export const codeBuffer = (b) => !!b && !b.onTextInput && derivedModeP(b.mode, 'prog-mode');

const langCache = new Map();
export function langOf(b) {
  let lang = langCache.get(b.mode);
  if (!lang) {
    lang = langFor(modeChain(b.mode).map((m) => m.name));
    langCache.set(b.mode, lang);
  }
  return lang;
}

const tabWidth = (b) => getVarOr('tab-width', 4, b);

/** Columns per indentation level in `b`. */
export function indentWidth(b) {
  return getVarOr('indent-width', null, b) ?? langOf(b).width ?? tabWidth(b);
}

const indentOpts = (b) => ({ width: indentWidth(b), tw: tabWidth(b) });
const indentString = (b, cols) => makeIndent(cols, { tabs: getVarOr('indent-tabs-mode', false, b), tw: tabWidth(b) });

/** The buffer's lines as a doc for indent-rules, with lines replaced and/or inserted. */
function docOf(b, { replace = {}, insertAt = -1, inserted = [] } = {}) {
  return {
    lineCount: b.lineCount + inserted.length,
    lineText(l) {
      if (insertAt >= 0 && l >= insertAt) {
        if (l < insertAt + inserted.length) return inserted[l - insertAt];
        l -= inserted.length;
      }
      return l in replace ? replace[l] : b.lineText(l);
    },
  };
}

/** The column `line` should be indented to. */
export function computeIndent(b, line) {
  return indentFor(docOf(b), line, langOf(b), indentOpts(b));
}

/** Column for a new, empty line inserted at `line` (o and O). */
export function newLineIndent(b, line) {
  return indentFor(docOf(b, { insertAt: line, inserted: [''] }), line, langOf(b), indentOpts(b));
}

/** Re-indent `line` to `cols`, keeping point on the same text. */
export function setLineIndent(b, line, cols) {
  const text = b.lineText(line);
  const ws = /^[ \t]*/.exec(text)[0];
  const want = indentString(b, cols);
  if (ws === want) return;
  const start = b.lineStart(line);
  const p = b.point.pos;
  const fromEnd = b.lineEnd(line) - p;
  const inIndent = p - start <= ws.length;
  b.replaceText(start, start + ws.length, want);
  b.goto(inIndent ? start + want.length : b.lineEnd(line) - fromEnd);
}

/** Re-indent lines s..e (the = operator). Returns false where indentation is syntax. */
export function reindentLines(b, s, e) {
  if (langOf(b).significant) return false;
  for (let l = s; l <= e; l++) {
    const text = b.lineText(l);
    if (!text.trim()) {
      if (text) b.replaceText(b.lineStart(l), b.lineEnd(l), '');
      continue;
    }
    // Lines that start inside a string or comment keep their indentation.
    const prev = l > 0 ? b.lineText(l - 1) : '';
    if (scanLine(text, langOf(b)).inString || (prev && inStringAt(prev, prev.length, langOf(b)))) continue;
    setLineIndent(b, l, computeIndent(b, l));
  }
  return true;
}

// ---------------------------------------------------------------------------
// Electric pairs

function pairsOf(b) {
  const s = getVarOr('electric-pair-pairs', null, b) ?? `()[]{}${[...langOf(b).quotes].map((q) => q + q).join('')}`;
  const map = new Map();
  for (let i = 0; i + 1 < s.length; i += 2) map.set(s[i], s[i + 1]);
  return map;
}

// Closers electric-pair inserted, which typing the same character steps over.
function closers(b) {
  b.electricClosers ??= [];
  b.electricClosers = b.electricClosers.filter((m) => m.buffer === b);
  return b.electricClosers;
}

function forgetClosers(b) {
  for (const m of b.electricClosers ?? []) m.detach();
  b.electricClosers = [];
}

addHook('vim-state-change-hook', function electricForgetClosers(b, from, to) {
  if (to !== 'insert') forgetClosers(b);
});

const isWordChar = (c) => !!c && /[\p{L}\p{N}_]/u.test(c);

/**
 * Typing `ch` (one character, insert state) in a code buffer: pair it, step over an
 * inserted closer, or re-indent the line. Returns true if it inserted `ch` itself.
 */
export function electricSelfInsert(b, ch) {
  if (!codeBuffer(b) || b.state !== 'insert') return false;
  const p = b.point.pos;
  const next = b.getText(p, Math.min(b.length, p + 1));
  const prevCh = p > 0 ? b.getText(p - 1, p) : '';

  if (getVarOr('electric-pair-mode', true, b)) {
    const pairs = pairsOf(b);
    const list = closers(b);
    const auto = list.find((m) => m.pos === p);
    if (auto && next === ch) {
      // Step over the closer we inserted.
      auto.detach();
      b.goto(p + 1);
      return true;
    }
    const close = pairs.get(ch);
    const line = b.lineAt(p);
    const col = p - b.lineStart(line);
    const lineText = b.lineText(line);
    const quote = close === ch;
    const pair = close !== undefined
      && (!next || PAIR_STOP.test(next))
      && prevCh !== '\\'
      && (!quote || (!isWordChar(prevCh) && prevCh !== ch && !inStringAt(lineText, col, langOf(b))));
    if (pair) {
      b.insert(ch + close);
      b.goto(p + 1);
      const m = new Marker(b, p + 1, true);
      list.push(m);
      if (list.length > 50) list.shift().detach();
      return true;
    }
  }

  if (getVarOr('electric-indent-mode', true, b)) {
    const line = b.lineAt(p);
    const before = b.getText(b.lineStart(line), p);
    if (CLOSERS[ch] && !before.trim()) {
      b.insert(ch);
      setLineIndent(b, line, computeIndent(b, line));
      return true;
    }
    if (ch === ':' && langOf(b).significant) {
      b.insert(ch);
      const cols = pythonContinuationIndent(docOf(b), line, indentOpts(b));
      if (cols !== null) setLineIndent(b, line, cols);
      return true;
    }
  }
  return false;
}

/** DEL between an empty pair, like (|), deletes both. Returns true if it did. */
export function electricDeletePair(b) {
  if (!codeBuffer(b) || b.state !== 'insert' || !getVarOr('electric-pair-mode', true, b)) return false;
  const p = b.point.pos;
  if (p === 0 || p >= b.length) return false;
  const pair = b.getText(p - 1, p + 1);
  if (pairsOf(b).get(pair[0]) !== pair[1]) return false;
  b.deleteText(p - 1, p + 1);
  return true;
}

// ---------------------------------------------------------------------------
// RET and TAB

/** RET in a code buffer, indenting the new line. Returns false if not in one. */
export function smartNewline(b) {
  if (!codeBuffer(b) || !getVarOr('electric-indent-mode', true, b)) return false;
  const p = b.point.pos;
  const line = b.lineAt(p);
  const start = b.lineStart(line);
  const text = b.lineText(line);
  const col = p - start;
  const before = text.slice(0, col);
  const after = text.slice(col);

  // At (or in) the indentation, the line just moves down, keeping its indentation.
  if (!before.trim()) {
    b.insertText(start, '\n');
    b.goto(start + 1 + col);
    return true;
  }

  const lang = langOf(b);
  const head = before.trimEnd();
  const tail = after.trimStart();

  // Inside a /* ... */ comment, continue it with " * ".
  if (lang.block?.[0] === '/*' && /^\s*(\/\*|\*(?!\/))/.test(head) && !head.includes('*/')) {
    const ws = /^[ \t]*/.exec(text)[0];
    const lead = /^\s*\/\*/.test(head) ? `${ws} ` : ws;
    b.replaceText(start + head.length, start + col + (after.length - tail.length), `\n${lead}* `);
    b.goto(start + head.length + 1 + lead.length + 2);
    return true;
  }

  const opts = indentOpts(b);
  const split = (rest) => docOf(b, { replace: { [line]: head }, insertAt: line + 1, inserted: rest });
  const cols = indentFor(split([tail]), line + 1, lang, opts);
  let insert = `\n${indentString(b, cols)}`;
  let cursor = insert.length;
  // Between brackets, the closer goes on a line of its own: {|} -> {\n  |\n}.
  const last = head.at(-1);
  if (OPENERS[last] && tail[0] === OPENERS[last]) {
    const inner = indentFor(split(['', tail]), line + 1, lang, opts);
    const innerText = `\n${indentString(b, inner)}`;
    cursor = innerText.length;
    insert = innerText + insert;
  }
  const from = start + head.length;
  b.replaceText(from, start + col + (after.length - tail.length), insert);
  b.goto(from + cursor);
  return true;
}

/**
 * TAB in the indentation of a code line indents it to where it belongs, when that's
 * further right. Returns false to let TAB insert a tab stop.
 */
export function smartTab(b) {
  if (!codeBuffer(b) || !getVarOr('electric-indent-mode', true, b)) return false;
  const line = b.lineAt();
  const text = b.lineText(line);
  const ws = /^[ \t]*/.exec(text)[0];
  if (b.point.pos - b.lineStart(line) > ws.length) return false;
  const tw = tabWidth(b);
  const want = computeIndent(b, line);
  if (want <= leadingCols(text, tw)) return false;
  setLineIndent(b, line, want);
  b.goto(b.lineStart(line) + /^[ \t]*/.exec(b.lineText(line))[0].length);
  return true;
}

// ---------------------------------------------------------------------------
// Indentation per buffer

/** Set indent-width and indent-tabs-mode for `b` from its text. */
export function guessBufferIndent(b) {
  const lines = [];
  for (let l = 0; l < Math.min(b.lineCount, 5000); l++) lines.push(b.lineText(l));
  const { width, tabs } = guessIndent(lines);
  if (tabs !== null) setLocal('indent-tabs-mode', tabs, b);
  if (width !== null) setLocal('indent-width', width, b);
}

// Modes that indent with tabs (Go, Makefiles) say so first; the mode's own hook runs after
// this and can change it; a guess from the file's text wins over both.
addHook('prog-mode-hook', function electricModeDefaults(b) {
  if (langOf(b).tabs) setLocal('indent-tabs-mode', true, b);
});

addHook('after-change-major-mode-hook', function electricGuessIndent(b) {
  if (codeBuffer(b) && b.length && getVarOr('indent-guess', true, b)) guessBufferIndent(b);
});

addHook('after-revert-hook', function electricGuessAfterRevert(b) {
  if (codeBuffer(b) && getVarOr('indent-guess', true, b)) guessBufferIndent(b);
});

// ---------------------------------------------------------------------------
// show-paren-mode

let parenOverlays = [];
let parenKey = null;

function clearParens() {
  for (const ov of parenOverlays) deleteOverlay(ov);
  parenOverlays = [];
  parenKey = null;
}

/** Offset of the bracket matching the one at `pos`, or null. */
export function matchingParen(b, pos) {
  const line = b.lineAt(pos);
  const i = pos - b.lineStart(line);
  const lang = langOf(b);
  const text = b.lineText(line);
  if (!inStringAt(text, i, lang)) {
    const m = findMatch(docOf(b), line, i, lang);
    return m ? b.lineStart(m.line) + m.i : null;
  }
  // In a string or comment: match brackets in the text itself, nearby.
  const ch = text[i];
  const forward = !!OPENERS[ch];
  const other = forward ? OPENERS[ch] : CLOSERS[ch];
  const limit = 20000;
  const s = b.getText(Math.max(0, pos - limit), Math.min(b.length, pos + limit + 1));
  const base = Math.max(0, pos - limit);
  let depth = 0;
  for (let k = pos - base; k >= 0 && k < s.length; k += forward ? 1 : -1) {
    if (s[k] === ch) depth++;
    else if (s[k] === other && --depth === 0) return base + k;
  }
  return null;
}

function bracketNearPoint(b) {
  const p = b.point.pos;
  const at = b.getText(p, Math.min(b.length, p + 1));
  if (OPENERS[at] || CLOSERS[at]) return p;
  if ((b.state === 'insert' || b.state === 'replace') && p > 0) {
    const before = b.getText(p - 1, p);
    if (OPENERS[before] || CLOSERS[before]) return p - 1;
  }
  return null;
}

/** Highlight the bracket at point and its match (show-paren-mode). */
export function updateShowParen() {
  const b = currentBuffer();
  const pos = b && codeBuffer(b) && getVarOr('show-paren-mode', true, b) ? bracketNearPoint(b) : null;
  if (pos === null) { if (parenOverlays.length) clearParens(); return; }
  const key = `${b.id ?? b.name}:${pos}:${b.textVersion}`;
  if (key === parenKey && parenOverlays.every((ov) => ov.buffer === b)) return;
  clearParens();
  const match = matchingParen(b, pos);
  if (match === null) return;
  parenKey = key;
  for (const at of [pos, match]) parenOverlays.push(makeOverlay(b, at, at + 1, { face: 'show-paren-match', priority: 30 }));
}

addHook('post-command-hook', function showParenAfterCommand() { updateShowParen(); });
addHook('mouse-set-point-hook', function showParenAfterClick() { updateShowParen(); });
addHook('window-selection-change-hook', function showParenWindowChange() { updateShowParen(); });

// ---------------------------------------------------------------------------
// Toggles

function deftoggle(name, variable, what) {
  defcommand(name, { doc: `Turn ${what} on or off everywhere (sets ${variable}). Called with an argument, turns it on if the argument is true, off if false.` }, (arg) => {
    const on = arg === undefined ? !getVarOr(variable, true, null) : !!arg;
    setq(variable, on, null);
    updateShowParen();
    const b = currentBuffer();
    const local = b?.locals?.has(variable) ? ` (this buffer has its own ${variable}: ${b.locals.get(variable)})` : '';
    message('%s %s%s', what[0].toUpperCase() + what.slice(1), on ? 'on' : 'off', local);
  });
}

deftoggle('show-paren-mode', 'show-paren-mode', 'matching bracket highlighting');
deftoggle('electric-pair-mode', 'electric-pair-mode', 'auto-closing brackets and quotes');
deftoggle('electric-indent-mode', 'electric-indent-mode', 'automatic indentation');

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  't p': 'show-paren-mode',
  't a': 'electric-pair-mode',
  't i': 'electric-indent-mode',
});
