// node --test src/commands/indent-rules.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { langFor, findMatch, indentFor, inStringAt, guessIndent, pythonContinuationIndent } from './indent-rules.js';

const js = langFor(['js-mode', 'prog-mode']);
const py = langFor(['python-mode', 'prog-mode']);
const doc = (src) => { const lines = src.split('\n'); return { lineCount: lines.length, lineText: (l) => lines[l] }; };
const opts = { width: 2, tw: 4 };

test('brackets match across lines, ignoring strings and comments', () => {
  const d = doc('f(a, ")", // )\n  b(c))');
  assert.deepEqual(findMatch(d, 0, 1, js), { line: 1, i: 6 });
  assert.deepEqual(findMatch(d, 1, 6, js), { line: 0, i: 1 });
  assert.deepEqual(findMatch(d, 1, 3, js), { line: 1, i: 5 });
  assert.equal(findMatch(doc('(('), 0, 0, js), null);
});

test('strings and comments', () => {
  assert.equal(inStringAt('a = "x(y"', 6, js), true);
  assert.equal(inStringAt('a = "x" + (y)', 10, js), false);
  assert.equal(inStringAt('f() // (', 7, js), true);
  assert.equal(inStringAt(" * (", 3, js), true);
});

test('indentation follows brackets', () => {
  const d = doc('if (a) {\n\n}');
  assert.equal(indentFor(d, 1, js, opts), 2);
  assert.equal(indentFor(d, 2, js, opts), 0);
  assert.equal(indentFor(doc('  } else {\nx'), 1, js, opts), 4);
  // A call spread over lines: back to where it started.
  assert.equal(indentFor(doc('  foo(a,\n    b);\nx'), 2, js, opts), 2);
  assert.equal(indentFor(doc('  foo(a,\nx'), 1, js, opts), 4);
  assert.equal(indentFor(doc('const s = "{";\nx'), 1, js, opts), 0);
  assert.equal(indentFor(doc('  /**\n   * doc\n   */\nx'), 3, js, opts), 2);
});

test('python blocks', () => {
  const o = { width: 4, tw: 4 };
  assert.equal(indentFor(doc('def f():  # c\nx'), 1, py, o), 4);
  assert.equal(indentFor(doc('    if a:\n        return 1\nx'), 2, py, o), 4);
  assert.equal(pythonContinuationIndent(doc('if a:\n    x\n    else:'), 2, o), 0);
  assert.equal(pythonContinuationIndent(doc('if a:\n    if b:\n        y\n        else:'), 3, o), 4);
  assert.equal(pythonContinuationIndent(doc('x = 1\n    else:'), 1, o), null);
});

test('guessing indentation', () => {
  const two = ['a {', '  b {', '    c', '  }', '  d', '}'];
  assert.deepEqual(guessIndent(two), { width: 2, tabs: false });
  const four = ['def f():', '    if a:', '        b', '    c', 'x = 1', 'def g():', '    pass'];
  assert.deepEqual(guessIndent(four), { width: 4, tabs: false });
  assert.deepEqual(guessIndent(['a {', '\tb', '\tc {', '\t\td', '\t}', '}']), { width: null, tabs: true });
  assert.deepEqual(guessIndent(['a', 'b']), { width: null, tabs: null });
});
