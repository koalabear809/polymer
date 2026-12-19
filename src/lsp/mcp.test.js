// node --test src/lsp/mcp.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { getBufferCreate, generateNewBufferName } from '../core/buffer.js';
import { mcpTools, resolveMcpAgentBuffer } from '../mcp/mcp.js';
import { choiceFormParams } from '../agent/agent.js';
import { createForm, formContent } from '../agent/form.js';
import { lspInstallChoiceSpec } from './mcp.js';
import { findSymbolColumnOnLine, resolveLspPosition } from './lsp.js';
import { isMissingServerOutput } from './client.js';

test('LSP MCP registers the five read-only tools with symbol-friendly schemas', () => {
  const byName = new Map(mcpTools().map((t) => [t.name, t]));
  for (const expected of ['lsp_diagnostics', 'lsp_definition', 'lsp_references', 'lsp_hover', 'lsp_symbols']) {
    assert.ok(byName.has(expected), `expected tool ${expected} to be registered`);
  }
  for (const posTool of ['lsp_definition', 'lsp_references', 'lsp_hover']) {
    const s = byName.get(posTool).inputSchema;
    assert.ok(s.properties.symbol, `${posTool} should accept symbol`);
    assert.deepEqual(s.required, ['path']);
  }
});

test('findSymbolColumnOnLine prefers whole-identifier matches over substrings', () => {
  assert.equal(findSymbolColumnOnLine('const foobar = bar + 1;', 'bar'), 16);
  assert.equal(findSymbolColumnOnLine('  foo.bar(baz)', 'bar'), 7);
  assert.equal(findSymbolColumnOnLine('const foobar = 1;', 'bar'), 10); // fallback to substring
  assert.equal(findSymbolColumnOnLine('const x = 1;', 'missing'), null);
});

test('resolveLspPosition resolves by symbol (exact line, nearby line, whole buffer) or line+column', () => {
  const b = getBufferCreate(generateNewBufferName('*lsp-pos-test*'));
  b.setText([
    'import { alpha } from "./a.js";',
    '',
    'function render(node) {',
    '  const rendered = alpha(node);',
    '  return rendered;',
    '}',
  ].join('\n'));

  // Exact line + symbol (skips "rendered" substring and finds exact match)
  assert.deepEqual(resolveLspPosition(b, { line: 3, symbol: 'render' }), { line: 2, character: 9 });
  // Off-by-2 line estimate + symbol finds nearby occurrence
  assert.deepEqual(resolveLspPosition(b, { line: 5, symbol: 'render' }), { line: 2, character: 9 });
  // Symbol without line finds first match in buffer
  assert.deepEqual(resolveLspPosition(b, { symbol: 'alpha' }), { line: 0, character: 9 });
  // Explicit 1-based line + column
  assert.deepEqual(resolveLspPosition(b, { line: 4, column: 20 }), { line: 3, character: 19 });
  // Missing both line and symbol throws
  assert.throws(() => resolveLspPosition(b, {}), /Provide `line`/);
});

test('lspInstallChoiceSpec builds a valid in-buffer choice form without Other', () => {
  const spec = lspInstallChoiceSpec('Antigravity', { name: 'rust-analyzer' }, { mode: 'rust-mode', installLabel: 'rustup' });
  const params = choiceFormParams(spec.title, spec.prompt, spec.options);
  const form = createForm(params);
  assert.equal(form.steps.length, 1);
  assert.equal(form.steps[0].kind, 'single');
  assert.equal(form.steps[0].otherKey, null);
  assert.equal(form.steps[0].title, 'Install LSP server');
  assert.match(form.steps[0].prompt, /rust-analyzer/);
  assert.deepEqual(
    form.steps[0].options.map((o) => o.value),
    ['install', 'no', 'never'],
  );
  assert.deepEqual(formContent(form), { choice: 'install' });
});

test('isMissingServerOutput detects rustup shims and missing typescript dependency', () => {
  assert.equal(
    isMissingServerOutput("error: Unknown binary 'rust-analyzer' in official toolchain 'stable-aarch64-apple-darwin'."),
    true,
  );
  assert.equal(
    isMissingServerOutput('Could not find a valid TypeScript installation. Please ensure that the "typescript" dependency is installed'),
    true,
  );
  assert.equal(isMissingServerOutput('rust-analyzer exited (1)'), false);
});

test('resolveMcpAgentBuffer prefers header, then busy buffer matching cwd', () => {
  const b1 = getBufferCreate(generateNewBufferName('*Antigravity: projA*'));
  b1.agent = { name: 'antigravity', label: 'Antigravity', cwd: '/work/projA/', busy: true, dead: false };
  const b2 = getBufferCreate(generateNewBufferName('*Antigravity: projB*'));
  b2.agent = { name: 'antigravity', label: 'Antigravity', cwd: '/work/projB/', busy: true, dead: false };

  // Header wins even when targetPath is elsewhere.
  assert.equal(
    resolveMcpAgentBuffer({ agentBufferName: encodeURIComponent(b1.name) }, '/work/projB/src/main.rs'),
    b1,
  );
  // Without header, falls back to busy agent whose cwd matches targetPath.
  assert.equal(
    resolveMcpAgentBuffer({}, '/work/projB/src/main.rs'),
    b2,
  );

  b1.agent.dead = true;
  b2.agent.dead = true;
});
