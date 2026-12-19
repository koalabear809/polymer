// node --test src/agent/agent.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { polymerMcpTool } from './agent.js';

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
