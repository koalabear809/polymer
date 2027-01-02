// node --test src/agent/agent.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { polymerMcpTool, parseAgentLink, permissionFormParams, localImagePath, localMediaPath, mediaInfoForPath, terminalAuthLaunch } from './agent.js';
import { createForm, formContent } from './form.js';
import { extractPlanApproval, openMarkdownBuffer, openPlanBuffer, syncPoppedMarkdown } from './plan-view.js';
import { initWindows } from '../core/window.js';
import { createAgentDiagram, updateAgentDiagram, listAgentDiagrams, closeAgentDiagram } from './draw-embed.js';
import './draw-embed-mcp.js';
import { normalizeMcpElement } from '../draw/mcp.js';
import '../draw/index.js';
import '../commands/language-modes.js';
import { getBufferCreate, generateNewBufferName } from '../core/buffer.js';
import { mcpTools } from '../mcp/mcp.js';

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

test('extractPlanApproval extracts full plan markdown across Claude Code, Antigravity, and content blocks', () => {
  const cc = extractPlanApproval(
    { title: 'ExitPlanMode' },
    { rawInput: { plan: '# Refactor Sidebar\n\n1. Remove steering\n2. Add plan viewer' } },
  );
  assert.deepEqual(cc, {
    title: 'Refactor Sidebar',
    markdown: '# Refactor Sidebar\n\n1. Remove steering\n2. Add plan viewer',
  });

  const agy = extractPlanApproval({
    title: 'write_file',
    rawInput: {
      Path: '/tmp/implementation_plan.md',
      Content: '## Overview\nUpdate chat embeds.\n',
      ArtifactMetadata: { RequestFeedback: true, UserFacing: true },
    },
  });
  assert.deepEqual(agy, {
    title: 'Overview',
    markdown: '## Overview\nUpdate chat embeds.',
    path: '/tmp/implementation_plan.md',
  });

  const fromContent = extractPlanApproval({
    title: 'ExitPlanMode',
    content: [{ type: 'content', content: { type: 'text', text: 'Step A\nStep B' } }],
  });
  assert.deepEqual(fromContent, {
    title: 'Implementation Plan',
    markdown: 'Step A\nStep B',
  });

  assert.equal(extractPlanApproval({ title: 'Run command', rawInput: { command: 'ls' } }), null);

  const planForm = permissionFormParams(
    'Claude Code',
    { title: 'ExitPlanMode' },
    [{ optionId: 'yes', kind: 'allow_once', name: 'Accept plan' }],
    { isPlanApproval: true, planTitle: 'Refactor Sidebar' },
  );
  assert.equal(
    planForm.message,
    'Claude Code wants to proceed with the plan above (Refactor Sidebar).',
  );
});

test('draw-embed registers MCP tools and manages inline draw-mode diagrams with bound arrows', () => {
  const names = new Set(mcpTools().map((t) => t.name));
  for (const expected of ['show_diagram', 'update_diagram', 'list_diagrams', 'close_diagram']) {
    assert.ok(names.has(expected), `missing MCP tool ${expected}`);
  }

  const agentBuf = getBufferCreate(generateNewBufferName('*AgentDrawTest*'));
  agentBuf.agent = { items: [], diagrams: [], redrawNow: () => {} };

  const diagram = createAgentDiagram(agentBuf, {
    title: 'Auth Flow',
    height: 360,
    normalize: normalizeMcpElement,
    elements: [
      { id: 'client', type: 'rect', x: 0, y: 0, w: 120, h: 60, label: 'Client' },
      { id: 'server', type: 'rect', x: 220, y: 0, w: 120, h: 60, label: 'Server' },
      { id: 'req', type: 'arrow', from: 'client', to: 'server', label: 'POST /login' },
    ],
  });

  assert.equal(diagram.drawBuf.mode, 'draw-mode');
  assert.equal(diagram.drawBuf.draw.scene.elements.length, 3);
  assert.equal(diagram.drawBuf.draw.scene.elements[2].startBinding.elementId, 'client');
  assert.equal(diagram.drawBuf.draw.scene.elements[2].endBinding.elementId, 'server');
  assert.equal(agentBuf.agent.items.length, 1);
  assert.equal(agentBuf.agent.items[0].type, 'draw');
  assert.equal(listAgentDiagrams(agentBuf).length, 1);

  updateAgentDiagram(diagram.id, {
    title: 'Auth Flow v2',
    height: 420,
    normalize: normalizeMcpElement,
    elements: [{ id: 'only', type: 'ellipse', x: 0, y: 0, w: 100, h: 60, label: 'Token' }],
  }, agentBuf);
  assert.equal(diagram.title, 'Auth Flow v2');
  assert.equal(diagram.height, 420);
  assert.equal(diagram.drawBuf.draw.scene.elements.length, 1);

  assert.equal(closeAgentDiagram(diagram.id, agentBuf), true);
  assert.equal(listAgentDiagrams(agentBuf).length, 0);
  assert.equal(agentBuf.agent.items.length, 0);
});

test('openPlanBuffer and openMarkdownBuffer pop markdown sections into standalone viewer buffers and sync updates', () => {
  const scratch = getBufferCreate(generateNewBufferName('*md-popout-scratch*'));
  initWindows(null, scratch);

  const planItem = {
    type: 'plan-doc',
    id: 'plan-1',
    title: 'API Migration',
    markdown: '# API Migration\n\n- Step 1\n- Step 2',
  };
  const planViewer = openPlanBuffer(planItem, { cwd: '/tmp', otherWindow: true });
  assert.equal(planViewer.mode, 'markdown-view-mode');
  assert.equal(planItem.sourceBuf.mode, 'markdown-mode');
  assert.equal(planItem.sourceBuf.getText(), '# API Migration\n\n- Step 1\n- Step 2\n');
  assert.equal(openPlanBuffer(planItem, { cwd: '/tmp', otherWindow: true }), planViewer);

  planItem.markdown = '# API Migration\n\n- Step 1\n- Step 2\n- Step 3';
  syncPoppedMarkdown(planItem);
  assert.equal(planItem.sourceBuf.getText(), '# API Migration\n\n- Step 1\n- Step 2\n- Step 3\n');

  const msgItem = {
    type: 'assistant',
    text: '## Summary\n\nAll checks passed.',
  };
  const msgViewer = openMarkdownBuffer(msgItem, { cwd: '/tmp', otherWindow: true });
  assert.equal(msgViewer.mode, 'markdown-view-mode');
  assert.ok(msgViewer.name.includes('Summary'));
  assert.equal(msgItem.sourceBuf.getText(), '## Summary\n\nAll checks passed.\n');
});

test('localImagePath resolves local image links and skips non-images, remote URLs, and data URLs', () => {
  assert.equal(
    localImagePath('file:///Users/bryan/scratch/assistant-markdown-preview.png', '/repo'),
    '/Users/bryan/scratch/assistant-markdown-preview.png',
  );
  assert.equal(
    localImagePath('file:///Users/bryan/my%20shot.webp?v=2#top', '/repo'),
    '/Users/bryan/my shot.webp',
  );
  assert.equal(
    localImagePath('assets/diagram.svg', '/repo/app'),
    '/repo/app/assets/diagram.svg',
  );
  assert.equal(
    localImagePath('file:///C:/Users/dev/out.jpg', '/repo'),
    'C:/Users/dev/out.jpg',
  );
  assert.equal(localImagePath('file:///repo/src/Markdown.svelte', '/repo'), null);
  assert.equal(localImagePath('https://example.com/pic.png', '/repo'), null);
  assert.equal(localImagePath('data:image/png;base64,abc', '/repo'), null);
});

test('localMediaPath and mediaInfoForPath resolve local video/audio links and skip others', () => {
  assert.equal(
    localMediaPath('file:///Users/bryan/recordings/demo.mp4', '/repo'),
    '/Users/bryan/recordings/demo.mp4',
  );
  assert.equal(
    localMediaPath('file:///Users/bryan/voice%20memo.m4a?v=1#t=5', '/repo'),
    '/Users/bryan/voice memo.m4a',
  );
  assert.equal(
    localMediaPath('assets/preview.webm', '/repo/app'),
    '/repo/app/assets/preview.webm',
  );
  assert.equal(
    localMediaPath('file:///C:/Users/dev/out.wav', '/repo'),
    'C:/Users/dev/out.wav',
  );
  assert.equal(localMediaPath('file:///repo/pic.png', '/repo'), null);
  assert.equal(localMediaPath('file:///repo/src/app.js', '/repo'), null);
  assert.equal(localMediaPath('https://example.com/demo.mp4', '/repo'), null);
  assert.equal(localMediaPath('data:video/mp4;base64,abc', '/repo'), null);

  assert.deepEqual(mediaInfoForPath('/tmp/a.mp4'), { kind: 'video', mime: 'video/mp4' });
  assert.deepEqual(mediaInfoForPath('/tmp/a.MOV'), { kind: 'video', mime: 'video/quicktime' });
  assert.deepEqual(mediaInfoForPath('/tmp/a.mp3'), { kind: 'audio', mime: 'audio/mpeg' });
  assert.deepEqual(mediaInfoForPath('/tmp/a.opus'), { kind: 'audio', mime: 'audio/ogg' });
  assert.equal(mediaInfoForPath('/tmp/a.png'), null);
});

test('terminalAuthLaunch appends method args and merges env maps or name/value arrays', () => {
  assert.deepEqual(
    terminalAuthLaunch({ command: 'agy', args: ['acp'] }, { id: 'terminal-login', type: 'terminal', args: ['--login'] }),
    { command: 'agy', args: ['acp', '--login'], env: undefined },
  );
  assert.deepEqual(
    terminalAuthLaunch(
      { command: 'agent', args: ['--stdio'], env: { FOO: '1', KEEP: 'yes' } },
      { type: 'terminal', args: ['login'], env: [{ name: 'FOO', value: '2' }, { name: 'BAR', value: '3' }] },
    ),
    { command: 'agent', args: ['--stdio', 'login'], env: { FOO: '2', KEEP: 'yes', BAR: '3' } },
  );
  assert.deepEqual(
    terminalAuthLaunch(
      { command: 'agent', env: { A: '1' } },
      { type: 'terminal', env: { B: '2' } },
    ),
    { command: 'agent', args: [], env: { A: '1', B: '2' } },
  );
});
