// node --test src/vim/macros.test.js
//
// Macros end to end: keys go through the command loop into a real buffer.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import './test-dom.js';
import './index.js';
import '../commands/editing.js';
import { getBufferCreate, setBuffer } from '../core/buffer.js';
import { executeKeys, parseKeyString, processKey, noteUserInput, callInteractively } from '../core/command-loop.js';
import { setq, setHookErrorReporter } from '../core/registry.js';
import { getRegister, setRegister } from './registers.js';

setq('vim-clipboard', false, null);

// A bug in a command is reported (console.error) rather than thrown: fail the test on it.
let bugs = [];
console.error = (...args) => bugs.push(args);
setHookErrorReporter((hook, e) => bugs.push([hook, e]));
afterEach(() => { const found = bugs; bugs = []; assert.deepEqual(found, []); });

const tick = () => new Promise((r) => setTimeout(r, 0));
let b;
let n = 0;

beforeEach(() => {
  b = getBufferCreate(`macro-test-${n++}`);
  setBuffer(b);
  b.state = 'normal';
});

function fill(text) {
  b.setText(text);
  b.goto(0);
}

const run = (keys) => executeKeys(parseKeyString(keys));

/** Type keys as a user does: through the key handler's path, with an event. */
async function type(keys) {
  const event = { preventDefault() {}, stopPropagation() {} };
  for (const key of parseKeyString(keys)) {
    if ((b.state === 'insert') && key.length === 1) {
      noteUserInput({ text: key });
      await callInteractively('self-insert-command', { args: [key] });
    } else {
      processKey(key, event);
    }
    await tick();
  }
}

test('record and play, with a count', async () => {
  fill('one\ntwo\nthree\nfour');
  await type('qaA;<esc>jq');
  assert.equal((await getRegister('a')).text, 'A;<esc>j');
  await type('2@a');
  assert.equal(b.getText(0, b.length), 'one;\ntwo;\nthree;\nfour');
  await type('@@');
  assert.equal(b.getText(0, b.length), 'one;\ntwo;\nthree;\nfour;');
});

test('a failing command stops the macro', async () => {
  fill('a\nb\nc');
  setRegister('a', { text: 'I-<esc>j', type: 'char' });
  await type('100@a');
  assert.equal(b.getText(0, b.length), '-a\n-b\n-c');
});

test('qA appends, and Q replays the last recording', async () => {
  fill('abc\ndef');
  await type('qbxq');
  await type('qBjq');
  assert.equal((await getRegister('b')).text, 'xj');
  b.goto(0);
  await type('Q');
  assert.equal(b.getText(0, b.length), 'c\ndef');
  assert.equal(b.lineAt(), 1);
});

test('a macro may run another, and itself until a motion fails', async () => {
  fill('x1\nx2\nx3\nx4');
  setRegister('d', { text: 'x', type: 'char' });
  setRegister('r', { text: '@dj0@r', type: 'char' });
  await type('@r');
  assert.equal(b.getText(0, b.length), '1\n2\n3\n4');
});

test('a macro undoes in one step', async () => {
  fill('a\nb\nc');
  setRegister('a', { text: 'A!<esc>j', type: 'char' });
  await type('3@a');
  assert.equal(b.getText(0, b.length), 'a!\nb!\nc!');
  await type('u');
  assert.equal(b.getText(0, b.length), 'a\nb\nc');
});

test('prompts and character arguments read from the macro', async () => {
  fill('foo bar\nfoo bar');
  setRegister('s', { text: '/bar<cr>rB:s/foo/F/<cr>', type: 'char' });
  await type('@s');
  assert.equal(b.getText(0, b.length), 'F Bar\nfoo bar');
  await type('j@:');
  assert.equal(b.getText(0, b.length), 'F Bar\nF bar');
});

test(':normal runs macros on each line, a failure ending only that line', async () => {
  fill('a,b\ncd\ne,f');
  setRegister('c', { text: 'f,x', type: 'char' });
  await run(':%normal @c<cr>');
  assert.equal(b.getText(0, b.length), 'ab\ncd\nef');
});

test('C-g stops a macro that never ends', async () => {
  fill('abc');
  setRegister('l', { text: 'lh@l', type: 'char' });
  const { handleKeyEvent } = await import('../core/command-loop.js');
  const done = type('@l');
  await new Promise((r) => setTimeout(r, 20));
  const timer = setInterval(() => handleKeyEvent({ key: 'g', ctrlKey: true, preventDefault() {}, stopPropagation() {} }), 1);
  await done;
  await new Promise((r) => setTimeout(r, 300));
  clearInterval(timer);
  fill('abc');
  await type('l');
  assert.equal(b.point.pos, 1);
});
