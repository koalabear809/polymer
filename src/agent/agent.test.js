// node --test src/agent/agent.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { polymerMcpTool, parseAgentLink, permissionFormParams } from './agent.js';
import { createForm, formContent } from './form.js';

test('polymerMcpTool recognizes Claude Code and Antigravity MCP tool call formats', () => {
  // Claude Code style: mcp__<server>__<tool>
  assert.equal(polymerMcpTool({ title: 'mcp__polymer__eval_js' }), 'eval_js');
  assert.equal(polymerMcpTool({ title: 'mcp__polymer__run_command' }), 'run_command');
  assert.equal(polymerMcpTool({ title: 'mcp__other__eval_js' }), null);

  // Antigravity (agy acp) style: ServerName / ToolName in rawInput
  assert.equal(
    polymerMcpTool({ title: 'MCP Tool eval_js', rawInput: { ServerName: 'polymer', ToolName: 'eval_js' } }),
    'eval_js',
  );
  assert.equal(
    polymerMcpTool({ title: 'MCP Tool list_buffers', rawInput: { ServerName: 'polymer', ToolName: 'list_buffers' } }),
    'list_buffers',
  );
  assert.equal(
    polymerMcpTool({ title: 'MCP Tool eval_js', rawInput: { ServerName: 'other', ToolName: 'eval_js' } }),
    null,
  );

  // Fallback to stored tool record when permission params omit rawInput
  assert.equal(
    polymerMcpTool({ title: 'MCP Tool get_buffer_text' }, { rawInput: { serverName: 'polymer', toolName: 'get_buffer_text' } }),
    'get_buffer_text',
  );
});

test('parseAgentLink handles web, mail, file URLs with line ranges, relative paths, and unsafe schemes', () => {
  assert.deepEqual(
    parseAgentLink('https://github.com/koalabear809/polymer'),
    { kind: 'external', url: 'https://github.com/koalabear809/polymer' },
  );
  assert.deepEqual(
    parseAgentLink('mailto:test@example.com'),
    { kind: 'external', url: 'mailto:test@example.com' },
  );
  assert.deepEqual(
    parseAgentLink('file:///Users/bryan/Programs/polymer/src/agent/agent.js#L1205-L1217'),
    { kind: 'file', path: '/Users/bryan/Programs/polymer/src/agent/agent.js', line: 1204, col: 0 },
  );
  assert.deepEqual(
    parseAgentLink('file:///Users/bryan/my%20file.md#L10'),
    { kind: 'file', path: '/Users/bryan/my file.md', line: 9, col: 0 },
  );
  assert.deepEqual(
    parseAgentLink('file:///C:/foo/bar.js#L3'),
    { kind: 'file', path: 'C:/foo/bar.js', line: 2, col: 0 },
  );
  assert.deepEqual(
    parseAgentLink('src/agent/agent.js:42:7', '/Users/bryan/Programs/polymer'),
    { kind: 'file', path: '/Users/bryan/Programs/polymer/src/agent/agent.js', line: 41, col: 6 },
  );
  assert.deepEqual(
    parseAgentLink('javascript:alert(1)'),
    { kind: 'unsupported', url: 'javascript:alert(1)' },
  );
});

test('permissionFormParams builds a single-choice in-buffer form without Other', () => {
  const params = permissionFormParams(
    'Antigravity',
    { title: 'Run command', rawInput: { CommandLine: 'npm test' } },
    [
      { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' },
    ],
  );
  const form = createForm(params);
  assert.equal(form.steps.length, 1);
  assert.equal(form.steps[0].kind, 'single');
  assert.equal(form.steps[0].otherKey, null);
  assert.equal(form.steps[0].required, true);
  assert.equal(form.steps[0].title, 'Permission');
  assert.equal(form.steps[0].prompt, 'Antigravity wants to: Run command\n$ npm test');
  assert.deepEqual(form.steps[0].options, [
    { value: 'allow-1', label: 'Allow once', description: 'Allow' },
    { value: 'reject-1', label: 'Reject', description: '' },
  ]);
  assert.deepEqual(formContent(form), { permission: 'allow-1' });
});
