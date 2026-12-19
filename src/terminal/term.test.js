// node --test src/terminal/term.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { getVarOr, setq } from '../core/registry.js';
import { termColorVars, setTermColors } from './term.js';

test('term-colors defaults to black background', () => {
  const def = getVarOr('term-colors', null, null);
  assert.deepEqual(def, { bg: '#000000' });
  assert.deepEqual(termColorVars(def), { '--term-bg': '#000000' });
});

test('termColorVars maps bg, fg, cursor, palette array/object, and numeric keys', () => {
  assert.deepEqual(termColorVars({ bg: null }), { '--term-bg': 'var(--bg)' });
  assert.deepEqual(termColorVars({ bg: 'theme' }), { '--term-bg': 'var(--bg)' });
  assert.deepEqual(
    termColorVars({
      bg: '#0a0a0f',
      fg: '#e5e5e5',
      cursor: '#7aa2f7',
      palette: { 1: '#ff5555', 16: '#bad', '-1': '#bad' },
      4: '#61afef',
    }),
    {
      '--term-bg': '#0a0a0f',
      '--term-fg': '#e5e5e5',
      '--term-cursor': '#7aa2f7',
      '--term-override-1': '#ff5555',
      '--term-override-4': '#61afef',
    },
  );
  assert.deepEqual(
    termColorVars({ palette: ['#000000', '#ff0000'] }),
    { '--term-override-0': '#000000', '--term-override-1': '#ff0000' },
  );
});

test('setTermColors merges overrides and palette cleanly', () => {
  setq('term-colors', { bg: '#000000' }, null);
  setTermColors({ fg: '#ffffff', palette: { 1: '#ff5555' } });
  setTermColors({ palette: { 2: '#50fa7b' } });
  assert.deepEqual(getVarOr('term-colors', null, null), {
    bg: '#000000',
    fg: '#ffffff',
    palette: { 1: '#ff5555', 2: '#50fa7b' },
  });
  setTermColors({ palette: null, bg: null });
  assert.deepEqual(getVarOr('term-colors', null, null), {
    bg: null,
    fg: '#ffffff',
  });
  // Restore default.
  setq('term-colors', { bg: '#000000' }, null);
});
