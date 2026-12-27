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

test('perspectiveAgentBuffers only lists active (!dead) agent buffers in the current perspective, and sidebar omits steering and sessions sections', () => {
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
  assert.ok(!texts.some((t) => t.startsWith('▾ Sessions') || t.startsWith('▸ Sessions')));
  assert.ok(!texts.some((t) => t.startsWith('▾ Steering') || t.startsWith('▸ Steering')));
});

test('sections are customizable via agent-sidebar-sections, agent-sidebar-collapsed, and defineAgentSidebarSection', () => {
  const b = makeFakeAgentBuffer('CustomTest', {
    items: [
      { type: 'plan', entries: [{ content: 'Step 1', status: 'completed' }, { content: 'Step 2', status: 'in_progress' }] },
    ],
    promptQueue: ['Follow-up task'],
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
    setq('agent-sidebar-sections', ['my-custom', 'plan', 'queue'], null);
    setq('agent-sidebar-collapsed', ['queue'], null);
    setq('agent-sidebar-compact', true, null);

    const items = renderAgentSidebarItems(b, { cols: 40 });
    const texts = items.map((i) => (typeof i === 'string' ? i : i.text));

    assert.ok(texts.includes('▾ Factory (v1)'));
    assert.ok(texts.includes('  home-server: online'));
    assert.ok(texts.includes('▾ Plan (1/2)'));
    assert.ok(texts.includes('▸ Queue (1)'));
    assert.ok(!texts.some((t) => t.includes('Follow-up task'))); // collapsed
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

test('extractSubagents keeps async Antigravity invoke_subagent active during the current turn and ignores shell commands', () => {
  const b = makeFakeAgentBuffer('AgyAsyncSubs', {
    busy: true,
    turn: { start: 2, startedAt: 1000 },
    items: [
      { type: 'user', text: 'First turn' },
      {
        type: 'tool',
        id: 'old-sub',
        kind: 'other',
        title: 'Run invoke_subagent',
        status: 'completed',
        startedAt: 100,
        endedAt: 101,
        rawInput: { TypeName: 'research', Role: 'Old Turn Subagent', Prompt: 'Earlier work' },
      },
      { type: 'user', text: 'Second turn' },
      {
        type: 'tool',
        id: 'cur-sub',
        kind: 'other',
        title: 'Run invoke_subagent',
        status: 'completed',
        startedAt: 1000,
        endedAt: 1001,
        rawInput: { TypeName: 'self', Role: 'State Integrator', Prompt: 'Implement state' },
      },
      // Shell commands mentioning subagent tool names must not create or kill subagents.
      {
        type: 'tool',
        id: 'grep-sub',
        kind: 'execute',
        title: 'grep invoke_subagent src/',
        status: 'completed',
        startedAt: 1100,
        endedAt: 1105,
        rawInput: { CommandLine: 'grep invoke_subagent src/' },
      },
      {
        type: 'tool',
        id: 'grep-kill',
        kind: 'execute',
        title: 'grep manage_subagents src/',
        status: 'completed',
        startedAt: 1200,
        endedAt: 1205,
        rawInput: { Action: 'kill_all', CommandLine: 'grep manage_subagents src/' },
      },
    ],
  });

  const subs = extractSubagents(b.agent);
  assert.equal(subs.length, 2);
  const cur = subs.find((s) => s.id === 'cur-sub');
  const old = subs.find((s) => s.id === 'old-sub');
  assert.equal(cur.status, 'in_progress');
  assert.equal(cur.endedAt, null);
  assert.equal(cur.role, 'State Integrator');
  assert.equal(old.status, 'completed');

  // Once the turn finishes (busy: false), async subagents are no longer marked active.
  b.agent.busy = false;
  b.agent.turn = null;
  const afterTurn = extractSubagents(b.agent);
  assert.equal(afterTurn.find((s) => s.id === 'cur-sub').status, 'completed');
});

test('empty state renders cleanly when perspective has no agent session', () => {
  const items = renderAgentSidebarItems(null, { cols: 40, persp: { name: 'empty-p', buffers: new Set() } });
  const texts = items.map((i) => (typeof i === 'string' ? i : i.text));
  assert.ok(texts[0].includes('Agent [empty-p]'));
  assert.ok(texts.some((t) => t.includes('No agent session')));
  assert.ok(texts.some((t) => t.includes('[+ Open default agent]')));
});
