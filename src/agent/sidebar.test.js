// node --test src/agent/sidebar.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { getBufferCreate, generateNewBufferName } from '../core/buffer.js';
import { setq, getVarOr } from '../core/registry.js';
import { initWindows } from '../core/window.js';
import { initPerspectives, perspSwitch, perspAddBuffer, currentPersp } from '../persp/persp.js';
import {
  extractPlan,
  extractSubagents,
  extractTouchedFiles,
  recordSubagentUpdate,
  renderAgentSidebarItems,
  defineAgentSidebarSection,
  perspectiveAgentBuffers,
  formatDuration,
} from './sidebar.js';

function makeFakeAgentBuffer(name, overrides = {}) {
  const b = getBufferCreate(generateNewBufferName(`*${name}*`));
  b.agent = {
    name: 'antigravity',
    label: 'Antigravity',
    cwd: '/Users/dev/project',
    items: [],
    meta: [],
    busy: false,
    dead: false,
    status: null,
    startedAt: 1_700_000_000_000,
    modes: { availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }] },
    currentMode: 'code',
    currentModel: 'gemini-4-neon',
    models: [{ modelId: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    effortOption: { id: 'effort', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
    commands: [{ name: 'compact', description: 'Compact context' }],
    mcpServers: [{ name: 'polymer', type: 'http', url: 'http://localhost:1234' }],
    subagentEvents: new Map(),
    promptQueue: [],
    steerPrompts: [],
    tokens: { input: 1200, output: 340 },
    context: { used: 42_000, size: 1_000_000 },
    cost: { amount: 0.0123, currency: 'USD' },
    transcript: { path: '/Users/dev/project/.polymer/agent/session.md' },
    client: { terminals: new Map() },
    ...overrides,
  };
  return b;
}

test('formatDuration formats mm:ss and h:mm:ss', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(14_900), '0:14');
  assert.equal(formatDuration(125_000), '2:05');
  assert.equal(formatDuration(3_661_000), '1:01:01');
});

test('extractSubagents detects Antigravity, Claude Code, native ACP updates, and kills', () => {
  const b = makeFakeAgentBuffer('SubagentTest', {
    items: [
      {
        type: 'tool',
        id: 'tc-1',
        toolName: 'invoke_subagent',
        title: 'invoke_subagent',
        status: 'in_progress',
        startedAt: 1000,
        rawInput: { TypeName: 'research', Role: 'Codebase Explorer', Model: 'flash', Prompt: 'Find all sidebars' },
        rawOutput: { conversationId: 'conv-1' },
      },
      {
        type: 'tool',
        id: 'tc-2',
        toolName: 'Task',
        title: 'Task: Check tests',
        status: 'completed',
        startedAt: 500,
        endedAt: 900,
        rawInput: { subagent_type: 'Explore', description: 'Check tests', model: 'haiku' },
      },
      {
        type: 'tool',
        id: 'tc-child',
        parentToolCallId: 'tc-1',
        title: 'Reading src/core/sidebar.js',
        status: 'in_progress',
      },
    ],
  });

  // Also test native protocol subagent update.
  recordSubagentUpdate(b, {
    sessionUpdate: 'subagent_started',
    subagentId: 'sub-native-1',
    role: 'Verifier',
    type: 'self',
    status: 'running',
    summary: 'Running suite',
    startedAt: 2000,
  });

  const subs = extractSubagents(b.agent);
  assert.equal(subs.length, 3);
  // Active first (newest first): Verifier (2000), Codebase Explorer (1000), then completed Check tests (500)
  assert.equal(subs[0].role, 'Verifier');
  assert.equal(subs[0].status, 'in_progress');
  assert.equal(subs[1].role, 'Codebase Explorer');
  assert.equal(subs[1].model, 'flash');
  assert.equal(subs[1].lastActivity, 'Reading src/core/sidebar.js');
  assert.equal(subs[2].role, 'Check tests');
  assert.equal(subs[2].status, 'completed');

  // Killing conv-1 via manage_subagents marks it killed.
  b.agent.items.push({
    type: 'tool',
    id: 'tc-kill',
    toolName: 'manage_subagents',
    status: 'completed',
    endedAt: 3000,
    rawInput: { Action: 'kill', ConversationIds: ['conv-1'] },
  });
  const afterKill = extractSubagents(b.agent);
  const explorer = afterKill.find((s) => s.id === 'tc-1');
  assert.equal(explorer.status, 'killed');
});

test('extractTouchedFiles deduplicates and upgrades read -> edit while keeping recency', () => {
  const b = makeFakeAgentBuffer('FilesTest', {
    items: [
      { type: 'tool', id: 't1', kind: 'read', locations: [{ path: '/Users/dev/project/a.js', line: 10 }] },
      { type: 'tool', id: 't2', kind: 'read', locations: [{ path: '/Users/dev/project/b.js' }] },
      { type: 'tool', id: 't3', kind: 'edit', content: [{ type: 'diff', path: '/Users/dev/project/a.js', oldText: '1', newText: '2' }] },
    ],
  });
  const files = extractTouchedFiles(b.agent);
  assert.deepEqual(files.map((f) => [f.path, f.op]), [
    ['/Users/dev/project/a.js', 'edit'],
    ['/Users/dev/project/b.js', 'read'],
  ]);
});

test('sessions section only lists active (!dead) agent buffers in the current perspective', () => {
  const scratch = getBufferCreate('*test-persp-scratch*');
  initWindows(null, scratch);
  initPerspectives();

  perspSwitch('alpha');
  const aLive = makeFakeAgentBuffer('AlphaLive', { cwd: '/repo/alpha' });
  const aDead = makeFakeAgentBuffer('AlphaDead', { cwd: '/repo/alpha-dead', dead: true });
  perspAddBuffer(aLive);
  perspAddBuffer(aDead);

  perspSwitch('beta');
  const bLive = makeFakeAgentBuffer('BetaLive', { cwd: '/repo/beta' });
  perspAddBuffer(bLive);

  assert.deepEqual(perspectiveAgentBuffers(currentPersp()), [bLive]);

  perspSwitch('alpha');
  assert.deepEqual(perspectiveAgentBuffers(currentPersp()), [aLive]);

  const items = renderAgentSidebarItems(aLive, { cols: 36, now: 1_700_000_010_000 });
  const texts = items.map((i) => (typeof i === 'string' ? i : i.text));
  assert.ok(texts.some((t) => t.includes('alpha') && t.includes('●')));
  assert.ok(!texts.some((t) => t.includes('beta')));
  assert.ok(!texts.some((t) => t.includes('alpha-dead')));
});

test('sections are customizable via agent-sidebar-sections, agent-sidebar-collapsed, and defineAgentSidebarSection', () => {
  const b = makeFakeAgentBuffer('CustomTest', {
    items: [
      { type: 'plan', entries: [{ content: 'Step 1', status: 'completed' }, { content: 'Step 2', status: 'in_progress' }] },
    ],
    promptQueue: ['Follow-up task'],
    steerPrompts: [{ label: 'Concise', prompt: 'Be concise' }],
  });

  defineAgentSidebarSection('my-custom', {
    title: 'Factory',
    badge: () => 'v1',
    render: () => [{ text: '  home-server: online', key: 'factory:status' }],
  });

  const prevSections = getVarOr('agent-sidebar-sections', null, null);
  const prevCollapsed = getVarOr('agent-sidebar-collapsed', null, null);
  const prevCompact = getVarOr('agent-sidebar-compact', null, null);
  try {
    setq('agent-sidebar-sections', ['my-custom', 'plan', 'queue', 'steering'], null);
    setq('agent-sidebar-collapsed', ['queue'], null);
    setq('agent-sidebar-compact', true, null);

    const items = renderAgentSidebarItems(b, { cols: 40 });
    const texts = items.map((i) => (typeof i === 'string' ? i : i.text));

    assert.ok(texts.includes('▾ Factory (v1)'));
    assert.ok(texts.includes('  home-server: online'));
    assert.ok(texts.includes('▾ Plan (1/2)'));
    assert.ok(texts.includes('▸ Queue (1)'));
    assert.ok(!texts.some((t) => t.includes('Follow-up task'))); // collapsed
    assert.ok(texts.includes('▾ Steering (1)'));
    assert.ok(texts.some((t) => t.includes('Concise')));
    // Compact mode has no blank separator lines.
    assert.ok(!texts.includes(''));
  } finally {
    setq('agent-sidebar-sections', prevSections, null);
    setq('agent-sidebar-collapsed', prevCollapsed, null);
    setq('agent-sidebar-compact', prevCompact, null);
  }
});

test('extractPlan reads Antigravity update_steps, Claude Code TodoWrite, and native ACP plans', () => {
  const agy = {
    items: [
      {
        type: 'tool',
        id: 'u1',
        title: 'Run update_steps',
        rawInput: { steps: [{ title: 'Old step', status: 'in_progress' }] },
      },
      {
        type: 'tool',
        id: 'u2',
        title: 'Run update_steps',
        rawInput: {
          steps: [
            { title: 'Inspect code', status: 'done' },
            { title: 'Patch sidebar', status: 'in_progress' },
            { title: 'Optional cleanup', status: 'skipped' },
            { title: 'Verify fix', status: 'failed' },
          ],
        },
      },
      // In-flight call with no rawInput yet should fall back to u2.
      { type: 'tool', id: 'u3', title: 'Run update_steps' },
    ],
  };
  const extracted = extractPlan(agy);
  assert.equal(extracted.item.id, 'u2');
  assert.deepEqual(extracted.entries, [
    { content: 'Inspect code', status: 'completed' },
    { content: 'Patch sidebar', status: 'in_progress' },
    { content: 'Optional cleanup', status: 'skipped' },
    { content: 'Verify fix', status: 'failed' },
  ]);

  const b = makeFakeAgentBuffer('AgyPlan', { items: agy.items });
  const prevSections = getVarOr('agent-sidebar-sections', null, null);
  try {
    setq('agent-sidebar-sections', ['plan'], null);
    const texts = renderAgentSidebarItems(b, { cols: 40 }).map((i) => (typeof i === 'string' ? i : i.text));
    assert.ok(texts.includes('▾ Plan (1/4)'));
    assert.ok(texts.includes('  ✓ Inspect code'));
    assert.ok(texts.includes('  ⟳ Patch sidebar'));
    assert.ok(texts.includes('  – Optional cleanup'));
    assert.ok(texts.includes('  ✗ Verify fix'));
  } finally {
    setq('agent-sidebar-sections', prevSections, null);
  }

  const claude = {
    items: [
      {
        type: 'tool',
        id: 't1',
        title: 'TodoWrite',
        rawInput: {
          todos: [
            { content: 'Write tests', status: 'completed' },
            { content: 'Run tests', status: 'pending' },
          ],
        },
      },
    ],
  };
  assert.deepEqual(extractPlan(claude).entries, [
    { content: 'Write tests', status: 'completed' },
    { content: 'Run tests', status: 'pending' },
  ]);

  const native = {
    items: [{ type: 'plan', entries: [{ content: 'Native step', status: 'in_progress' }] }],
  };
  assert.deepEqual(extractPlan(native).entries, [
    { content: 'Native step', status: 'in_progress' },
  ]);
});

test('subagents section shows active subagents only by default', () => {
  const b = makeFakeAgentBuffer('ActiveOnlySubs', {
    items: [
      {
        type: 'tool',
        id: 's-active',
        toolName: 'invoke_subagent',
        title: 'invoke_subagent',
        status: 'in_progress',
        startedAt: 1_700_000_000_000,
        rawInput: { TypeName: 'research', Role: 'Active Explorer', Prompt: 'Working' },
      },
      {
        type: 'tool',
        id: 's-done',
        toolName: 'invoke_subagent',
        title: 'invoke_subagent',
        status: 'completed',
        startedAt: 1_699_999_990_000,
        endedAt: 1_699_999_995_000,
        rawInput: { TypeName: 'research', Role: 'Finished Explorer', Prompt: 'Done' },
      },
    ],
  });

  const prevSections = getVarOr('agent-sidebar-sections', null, null);
  try {
    setq('agent-sidebar-sections', ['subagents'], null);
    const texts = renderAgentSidebarItems(b, { cols: 40, now: 1_700_000_010_000 }).map((i) => (typeof i === 'string' ? i : i.text));
    assert.ok(texts.includes('▾ Subagents (1 active)'));
    assert.ok(texts.some((t) => t.includes('Active Explorer')));
    assert.ok(!texts.some((t) => t.includes('Finished Explorer')));
    assert.ok(!texts.some((t) => t.includes('more finished')));

    // When only completed subagents remain, show clean empty state with no count badge.
    b.agent.items[0].status = 'completed';
    const doneTexts = renderAgentSidebarItems(b, { cols: 40, now: 1_700_000_010_000 }).map((i) => (typeof i === 'string' ? i : i.text));
    assert.ok(doneTexts.includes('▾ Subagents'));
    assert.ok(doneTexts.includes('  (none active)'));
    assert.ok(!doneTexts.some((t) => t.includes('Finished Explorer')));
    assert.ok(!doneTexts.some((t) => t.includes('more finished')));
  } finally {
    setq('agent-sidebar-sections', prevSections, null);
  }
});

test('empty state renders cleanly when perspective has no agent session', () => {
  const items = renderAgentSidebarItems(null, { cols: 40, persp: { name: 'empty-p', buffers: new Set() } });
  const texts = items.map((i) => (typeof i === 'string' ? i : i.text));
  assert.ok(texts[0].includes('Agent [empty-p]'));
  assert.ok(texts.some((t) => t.includes('No agent session')));
  assert.ok(texts.some((t) => t.includes('[+ Open default agent]')));
});
