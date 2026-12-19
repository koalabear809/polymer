// node --test src/agent/font.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { getVarOr, setq } from '../core/registry.js';
import { agentFontVars, setAgentFont } from './agent.js';
import { renderMarkdown } from './markdown.js';

test('agent-table-style defaults to "ui" and agent-font defaults to null', () => {
  assert.equal(getVarOr('agent-table-style', null, null), 'ui');
  assert.equal(getVarOr('agent-font', 'unset', null), null);
});

test('agentFontVars maps presets, custom families, sizes, code overrides, and raw CSS vars', () => {
  assert.deepEqual(agentFontVars(null), {});

  // String shorthand sets prose family
  assert.deepEqual(agentFontVars('Inter, sans-serif'), {
    '--agent-font-family': 'Inter, sans-serif',
  });

  // Prose & serif presets
  const prose = agentFontVars('prose');
  assert.ok(prose['--agent-font-family'].includes('--font-prose'));
  const serif = agentFontVars({ family: 'serif', size: 16, lineHeight: 1.65 });
  assert.ok(serif['--agent-font-family'].includes('Georgia'));
  assert.equal(serif['--agent-font-size'], '16px');
  assert.equal(serif['--agent-line-height'], '1.65');

  // Monospace preset also aligns default sizes/line-height with editor monospace
  const mono = agentFontVars('mono');
  assert.equal(mono['--agent-font-family'], 'var(--font)');
  assert.equal(mono['--agent-font-size'], 'var(--font-size)');
  assert.equal(mono['--agent-line-height'], 'var(--line-height)');
  assert.equal(mono['--agent-table-font-size'], 'var(--font-size)');

  // Separate prose, code, table, input, heading, and raw CSS variable overrides
  const full = agentFontVars({
    family: '"IBM Plex Sans", sans-serif',
    size: '15px',
    lineHeight: 1.6,
    codeFamily: '"Fira Code", monospace',
    codeSize: 13,
    codeLineHeight: 1.45,
    tableFamily: 'Inter, sans-serif',
    tableSize: 14,
    inputFamily: 'mono',
    headingFamily: 'serif',
    '--agent-custom': '1px',
  });
  assert.equal(full['--agent-font-family'], '"IBM Plex Sans", sans-serif');
  assert.equal(full['--agent-font-size'], '15px');
  assert.equal(full['--agent-line-height'], '1.6');
  assert.equal(full['--agent-code-font-family'], '"Fira Code", monospace');
  assert.equal(full['--agent-code-font-size'], '13px');
  assert.equal(full['--agent-code-line-height'], '1.45');
  assert.equal(full['--agent-table-font-family'], 'Inter, sans-serif');
  assert.equal(full['--agent-table-font-size'], '14px');
  assert.equal(full['--agent-input-font-family'], 'var(--font)');
  assert.ok(full['--agent-heading-font-family'].includes('Georgia'));
  assert.equal(full['--agent-custom'], '1px');
});

test('setAgentFont merges overrides, normalizes aliases, and clears/resets cleanly', () => {
  const prev = getVarOr('agent-font', null, null);
  try {
    setAgentFont(null);
    assert.equal(getVarOr('agent-font', null, null), null);

    setAgentFont({ font: 'Inter, sans-serif', fontSize: 15 });
    setAgentFont({ codeSize: 13 });
    assert.deepEqual(getVarOr('agent-font', null, null), {
      font: 'Inter, sans-serif',
      fontSize: 15,
      codeSize: 13,
    });

    // Updating canonical key replaces alias
    setAgentFont({ family: 'serif', size: 16 });
    assert.deepEqual(getVarOr('agent-font', null, null), {
      codeSize: 13,
      family: 'serif',
      size: 16,
    });

    // Clearing individual keys with null
    setAgentFont({ size: null, codeSize: null });
    assert.deepEqual(getVarOr('agent-font', null, null), { family: 'serif' });

    // String shorthand updates family while keeping other overrides
    setAgentFont({ codeFamily: 'Menlo, monospace' });
    setAgentFont('prose');
    assert.deepEqual(getVarOr('agent-font', null, null), {
      codeFamily: 'Menlo, monospace',
      family: 'prose',
    });

    // Resetting all overrides with null
    setAgentFont(null);
    assert.equal(getVarOr('agent-font', null, null), null);
  } finally {
    setq('agent-font', prev, null);
  }
});

test('renderMarkdown marks code blocks with agent-codeline start/end faces and raw mode with agent-raw', () => {
  const md = 'Normal prose with `inline()`.\n\n```js\nconst x = 1;\nconst y = 2;\n```\n';
  const lines = renderMarkdown(md, { tableStyle: 'ui' });
  const prose = lines[0];
  assert.equal(prose.lineFace, undefined);
  assert.ok(prose.decos.some((d) => d.face === 'agent-code' && prose.text.slice(d.from, d.to) === 'inline()'));

  const codeLines = lines.filter((l) => l.lineFace?.includes('agent-codeline'));
  assert.equal(codeLines.length, 4); // lang header + 2 body lines + closing line
  assert.ok(codeLines[0].lineFace.includes('agent-codeline-start'));
  assert.ok(codeLines.at(-1).lineFace.includes('agent-codeline-end'));

  const rawLines = renderMarkdown(md, { raw: true });
  assert.ok(rawLines.some((l) => l.lineFace === 'agent-raw'));
});

test('renderMarkdown styles blockquotes via CSS lineFace without literal pipe characters', () => {
  const md = [
    '> First quoted line with `code`',
    '>',
    '> > Nested quote line',
    '> - Quoted bullet',
  ].join('\n');
  const lines = renderMarkdown(md, { tableStyle: 'ui' });

  assert.equal(lines.length, 4);
  for (const l of lines) {
    assert.ok(!l.text.includes('│'), `expected no literal pipe in ${JSON.stringify(l.text)}`);
    assert.ok(l.lineFace?.includes('agent-quote-line'));
  }

  assert.equal(lines[0].text, 'First quoted line with code');
  assert.ok(lines[0].lineFace.includes('agent-quote-depth-1'));
  assert.ok(lines[0].decos.some((d) => d.face === 'agent-code' && lines[0].text.slice(d.from, d.to) === 'code'));

  assert.equal(lines[1].text, '');
  assert.ok(lines[1].lineFace.includes('agent-quote-depth-1'));

  assert.equal(lines[2].text, 'Nested quote line');
  assert.ok(lines[2].lineFace.includes('agent-quote-depth-2'));

  assert.equal(lines[3].text, '• Quoted bullet');
  assert.ok(lines[3].lineFace.includes('agent-quote-depth-1'));
});
