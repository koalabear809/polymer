// node --test src/vim/macro-keys.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeMacro, decodeMacro } from './macro-keys.js';

test('keys are written in Vim notation and read back', () => {
  const keys = ['c', 'i', 'w', 'SPC', 'RET', 'TAB', 'DEL', 'ESC', 'C-w', 'C-S-a', 'M-<', 'C->', 'C-SPC', 'C-<up>', '<delete>', '<f5>', 'S-TAB'];
  const text = encodeMacro(keys);
  assert.equal(text, 'ciw <cr><tab><bs><esc><C-w><C-S-a><M-lt><C-gt><C-space><C-up><del><f5><S-tab>');
  assert.deepEqual(decodeMacro(text), keys);
});

test('a typed < is escaped only where it would read as a key', () => {
  assert.equal(encodeMacro(['<', '<', 'j']), '<<j');
  assert.equal(encodeMacro([...'<div>']), '<div>');
  const typed = [...'<esc>'];
  assert.equal(encodeMacro(typed), '<lt>esc>');
  assert.deepEqual(decodeMacro('<lt>esc>'), typed);
});

test('inserted text becomes keys', () => {
  assert.equal(encodeMacro(['i', { text: 'a b\n' }, 'ESC']), 'ia b<cr><esc>');
});

test('hand-written and yanked registers', () => {
  assert.deepEqual(decodeMacro('A;<ESC>j\n'), ['A', ';', 'ESC', 'j', 'RET']);
  assert.deepEqual(decodeMacro('<C-R>a\x1b<a>'), ['C-r', 'a', 'ESC', '<', 'a', '>']);
});
