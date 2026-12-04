// node --test src/commands/electric.test.js
//
// Keys go through the command loop into real buffers in code modes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import './editing.js';
import './language-modes.js';
import '../vim/index.js';
import { getBufferCreate, setBuffer } from '../core/buffer.js';
import { setMajorMode } from '../core/modes.js';
import { executeKeys, parseKeyString } from '../core/command-loop.js';
import { setHookErrorReporter } from '../core/registry.js';

let bugs = [];
console.error = (...args) => bugs.push(args);
setHookErrorReporter((hook, e) => bugs.push([hook, e]));

let n = 0;
function buffer(mode, text = '') {
  const b = getBufferCreate(`electric-${n++}`);
  b.setText(text);
  setMajorMode(b, mode);
  setBuffer(b);
  b.state = 'normal';
  b.goto(0);
  return b;
}

async function keys(b, str) {
  await executeKeys(parseKeyString(str));
  assert.deepEqual(bugs, []);
  return b.getText(0, b.length);
}

const withCursor = (b) => { const t = b.getText(0, b.length); return `${t.slice(0, b.point.pos)}|${t.slice(b.point.pos)}`; };

test('brackets pair, and RET between them opens an indented line', async () => {
  const b = buffer('js-mode');
  await keys(b, 'ifunction f() {<cr>return [1, 2');
  assert.equal(withCursor(b), 'function f() {\n  return [1, 2|]\n}');
  await keys(b, ']');
  assert.equal(withCursor(b), 'function f() {\n  return [1, 2]|\n}');
});

test('quotes pair outside words and strings; DEL deletes an empty pair', async () => {
  const b = buffer('js-mode');
  await keys(b, 'iconst s = "');
  assert.equal(withCursor(b), 'const s = "|"');
  await keys(b, 'it\'s"');
  assert.equal(withCursor(b), 'const s = "it\'s"|');
  await keys(b, '; f(<bs>');
  assert.equal(withCursor(b), 'const s = "it\'s"; f|');
  await keys(b, 'x(y');
  assert.equal(withCursor(b), 'const s = "it\'s"; fx(y|)');
});

test('a closer typed at the start of a line lines up with its opener', async () => {
  const b = buffer('js-mode', 'if (a) {\n  b();\n  ');
  b.goto(b.length);
  b.state = 'insert';
  await keys(b, '}');
  assert.equal(withCursor(b), 'if (a) {\n  b();\n}|');
});

test('indentation is guessed from the file', async () => {
  const b = buffer('js-mode', 'if (a) {\n    b();\n    if (c) {\n        d();\n    }\n}');
  b.goto(b.lineEnd(1));
  await keys(b, 'oif (x) {<cr>y');
  assert.equal(b.lineText(3), '        y');
  await keys(b, '<esc>>>');
  assert.equal(b.lineText(3), '            y');
});

test('python: blocks after a colon, dedent after return, else lines up with if', async () => {
  const b = buffer('python-mode');
  await keys(b, 'idef f(a):<cr>if a:<cr>return 1<cr>x = 2<cr>else:');
  assert.equal(b.getText(0, b.length), 'def f(a):\n    if a:\n        return 1\n    x = 2\n    else:');
  const c = buffer('python-mode', 'if a:\n    b\n    ');
  c.goto(c.length);
  c.state = 'insert';
  await keys(c, 'else:');
  assert.equal(c.getText(0, c.length), 'if a:\n    b\nelse:');
});

test('o and O indent for the code around them; = re-indents', async () => {
  const b = buffer('js-mode', 'if (a) {\n}');
  await keys(b, 'ox<esc>');
  assert.equal(b.getText(0, b.length), 'if (a) {\n  x\n}');
  await keys(b, 'jOy<esc>');
  assert.equal(b.getText(0, b.length), 'if (a) {\n  x\n  y\n}');
  const c = buffer('js-mode', 'f(() => {\nfoo(1,\n2);\n        bar();\n    })\n');
  await keys(c, '=G');
  assert.equal(c.getText(0, c.length), 'f(() => {\n  foo(1,\n    2);\n  bar();\n})\n');
});

test('TAB in a line\'s indentation moves it to its column', async () => {
  const b = buffer('js-mode', 'if (a) {\nb\n}');
  b.goto(b.lineStart(1));
  b.state = 'insert';
  await keys(b, '<tab>');
  assert.equal(withCursor(b), 'if (a) {\n  |b\n}');
  await keys(b, '<tab>');
  assert.equal(withCursor(b), 'if (a) {\n    |b\n}');
});

test('the matching bracket is highlighted', async () => {
  const b = buffer('js-mode', 'f(a, [b], ")")');
  await keys(b, 'l');
  const faces = () => [...b.overlays].filter((o) => o.props?.face === 'show-paren-match').map((o) => o.start).sort((x, y) => x - y);
  assert.deepEqual(faces(), [1, 13]);
  await keys(b, 'fb');
  assert.deepEqual(faces(), []);
  await keys(b, 'l');
  assert.deepEqual(faces(), [5, 7]);
});

test('text buffers keep plain behaviour', async () => {
  const b = buffer('text-mode', '  note');
  await keys(b, 'A(<cr>x');
  assert.equal(b.getText(0, b.length), '  note(\n  x');
});

test('each feature toggles off and back on', async () => {
  const { setLocal } = await import('../core/registry.js');
  const b = buffer('js-mode', 'f(a)\n');
  await keys(b, 'l');
  assert.equal([...b.overlays].filter((o) => o.props?.face === 'show-paren-match').length, 2);
  await keys(b, ' tp');
  assert.deepEqual([...b.overlays].filter((o) => o.props?.face === 'show-paren-match'), []);
  await keys(b, ' tp');
  assert.equal([...b.overlays].filter((o) => o.props?.face === 'show-paren-match').length, 2);

  await keys(b, ' ta ti');
  await keys(b, 'jIif (x) {<cr>y<esc>');
  assert.equal(b.getText(0, b.length), 'f(a)\nif (x) {\ny');
  await keys(b, ' ta ti');
  await keys(b, 'oz(<esc>');
  assert.equal(b.lineText(3), 'z()');

  // A buffer's own setting wins over the toggle.
  setLocal('electric-pair-mode', false, b);
  await keys(b, 'o[<esc>');
  assert.equal(b.lineText(4), '[');
});
