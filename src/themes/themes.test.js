// node --test src/themes/themes.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import '../vim/test-dom.js';
import { BUILTIN_THEMES, themeColorsFrom } from './themes.js';
import { modeLineStyleVars, setModeLineStyle } from '../core/window.js';
import { getVarOr, setq } from '../core/registry.js';

test('themeColorsFrom maps modeLine group to --ml-* variables', () => {
  const vars = themeColorsFrom({
    modeLine: {
      bg: '#aaaaaa',
      fg: '#000000',
      rightFg: '#222222',
      borderTop: '1px solid #ffffff',
      stateNormalBg: '#ffff55',
      stateNormalFg: '#000000',
    },
  });
  assert.deepEqual(vars, {
    '--ml-bg': '#aaaaaa',
    '--ml-fg': '#000000',
    '--ml-right-fg': '#222222',
    '--ml-border-top': '1px solid #ffffff',
    '--ml-state-normal-bg': '#ffff55',
    '--ml-state-normal-fg': '#000000',
  });
});

test('modeLineStyleVars and setModeLineStyle merge, pass raw CSS vars, and clear keys', () => {
  setq('mode-line-style', null, null);
  setModeLineStyle({ bg: '#111111', fg: '#eeeeee', '--ml-pad-left': '4px' });
  setModeLineStyle({ rightFg: '#cccccc' });
  assert.deepEqual(getVarOr('mode-line-style', null, null), {
    bg: '#111111',
    fg: '#eeeeee',
    '--ml-pad-left': '4px',
    rightFg: '#cccccc',
  });
  assert.deepEqual(modeLineStyleVars(getVarOr('mode-line-style', null, null)), {
    '--ml-bg': '#111111',
    '--ml-fg': '#eeeeee',
    '--ml-pad-left': '4px',
    '--ml-right-fg': '#cccccc',
  });
  setModeLineStyle({ fg: null, bg: null, '--ml-pad-left': null, rightFg: null });
  assert.equal(getVarOr('mode-line-style', null, null), null);
});

test('new 80s DOS themes are registered and export valid theme palettes + modeLine', () => {
  for (const name of ['dos-blue', 'dos-amber', 'dos-green']) {
    assert.ok(BUILTIN_THEMES.includes(name), `${name} missing from BUILTIN_THEMES`);
    const src = readFileSync(new URL(`./builtin/${name}.js`, import.meta.url), 'utf8');
    const mod = { exports: {} };
    new Function('module', 'exports', src)(mod, mod.exports);
    const t = mod.exports;
    assert.equal(typeof t.label, 'string');
    assert.ok(t.ui?.bg && t.ui?.fg, `${name} needs ui.bg and ui.fg`);
    assert.ok(t.syn?.keyword && t.syn?.string, `${name} needs syn colors`);
    assert.equal(t.term?.length, 16, `${name} needs 16 terminal colors`);
    assert.ok(t.modeLine?.bg && t.modeLine?.fg, `${name} needs modeLine.bg and modeLine.fg`);
  }
});
