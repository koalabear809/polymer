// Agent session sidebar: a customizable left sidebar showing live session state,
// controls, usage, plan, active subagents, tools/terminals, touched files, queue,
// steering, active sessions in the current perspective, and transcript/meta info.
//
// Replaces the legacy top headerLine banner. Mutually exclusive with other sidebars on
// the same edge (e.g. filetree), and stays open when switching to non-agent buffers.
//
// Text-based customization (init.js):
//   setq('agent-sidebar-sections', ['session', 'model', 'usage', 'subagents', 'plan', 'tools', 'files', 'queue', 'steering', 'sessions', 'meta'])
//   setq('agent-sidebar-collapsed', ['files', 'meta'])
//   setq('agent-sidebar-compact', false)
//   setq('agent-sidebar-width', 300)
//   setq('agent-sidebar-side', 'left')
//   setq('agent-sidebar-auto-open', 'on-open')   // 'on-open' | 'always' | false
//   defineAgentSidebarSection('custom', { title: 'My Info', render: (ctx) => [...] })

import {
  defcommand, defvar, getVarOr, addHook, addVariableWatcher, call,
} from '../core/registry.js';
import { defineMajorMode } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { currentBuffer } from '../core/buffer.js';
import { selectedWindow, setWindowBuffer } from '../core/window.js';
import {
  defineSidebar, showSidebar, hideSidebar, toggleSidebar, refreshSidebar,
  isSidebarVisible, sidebarItemAtPoint, getSidebar,
} from '../core/sidebar.js';
import { abbreviateFileName, basename } from '../core/files.js';
import { perspBufferList, currentPersp } from '../persp/persp.js';
import { message } from '../core/echo.js';
import {
  modelsFor, flatChoices, compactNumber, withAgentBuffer, jumpToAgentItem,
} from './agent.js';

export const AGENT_SIDEBAR_ID = 'agent-session';

const DEFAULT_SECTIONS = [
  'session', 'model', 'usage', 'subagents', 'plan', 'tools', 'files', 'queue', 'steering', 'sessions', 'meta',
];

defvar('agent-sidebar-enabled', true, {
  doc: 'Use the left agent sidebar for session info instead of the legacy top banner.',
});
defvar('agent-sidebar-side', 'left', {
  doc: 'Which edge the agent sidebar docks on: "left" or "right".',
});
defvar('agent-sidebar-width', 300, {
  doc: 'Default width of the agent sidebar, in pixels.',
});
defvar('agent-sidebar-auto-open', 'on-open', {
  doc: 'When to open the agent sidebar automatically: "on-open" (when starting/opening an agent), "always" (when focusing any agent buffer), or false.',
});
defvar('agent-sidebar-sections', [...DEFAULT_SECTIONS], {
  doc: 'Ordered list of section IDs (or { id, title, render } objects) shown in the agent sidebar. Built-ins: session, model, usage, subagents, plan, tools, files, queue, steering, sessions, meta.',
});
defvar('agent-sidebar-collapsed', ['files', 'meta'], {
  doc: 'Section IDs that start collapsed in the agent sidebar (TAB toggles a section, S-TAB toggles all).',
});
defvar('agent-sidebar-compact', false, {
  doc: 'Use a tighter layout in the agent sidebar (no blank lines between sections).',
});
defvar('agent-sidebar-max-tools', 8, {
  doc: 'Maximum number of recent tool calls shown in the Tools section.',
});
defvar('agent-sidebar-max-files', 12, {
  doc: 'Maximum number of touched files shown in the Files section.',
});
defvar('agent-sidebar-max-completed-subagents', 0, {
  doc: 'Maximum number of completed/failed subagents kept visible in the Subagents section (0 shows active only).',
});
defvar('agent-sidebar-subagent-detectors', [], {
  doc: 'Extra detector functions (item, agent) => ({ id, role, type, model, status, summary, startedAt, endedAt, item }) | null for custom ACP agents.',
});

defineMajorMode('agent-sidebar-mode', {
  parent: 'sidebar-mode',
  lighter: 'AgentInfo',
  doc: 'Agent session sidebar. RET acts on the item at point, TAB/z a folds a section, S-TAB/z A folds all, g r refreshes, q hides.',
});

// ---------------------------------------------------------------------------
// State: tracked buffer per perspective, fold overrides, live tick timer

const pinnedByPersp = new Map(); // perspKey -> Buffer
const collapsedOverrides = new Map(); // sectionId -> boolean
let tickTimer = null;
let refreshPending = false;

const perspKey = () => currentPersp()?.name ?? '__default__';

/** Active (!dead) live agent buffers in the current perspective, most recent first. */
export function perspectiveAgentBuffers(persp = currentPersp()) {
  return perspBufferList(persp).filter((b) => b?.live && b.agent && !b.agent.dead);
}

/** Any live agent buffer in the current perspective (including disconnected ones). */
function perspectiveAllAgentBuffers(persp = currentPersp()) {
  return perspBufferList(persp).filter((b) => b?.live && b.agent);
}

/** Remember `b` as the active agent buffer for the current perspective. */
export function pinAgentBuffer(b) {
  if (b?.live && b.agent) pinnedByPersp.set(perspKey(), b);
}

/** Which agent buffer the sidebar currently inspects (scoped to the current perspective). */
export function resolveTargetAgentBuffer(persp = currentPersp()) {
  const inPersp = perspectiveAllAgentBuffers(persp);
  const cur = currentBuffer();
  if (cur?.live && cur.agent && inPersp.includes(cur)) {
    pinnedByPersp.set(persp?.name ?? '__default__', cur);
    return cur;
  }
  const pinned = pinnedByPersp.get(persp?.name ?? '__default__');
  if (pinned?.live && pinned.agent && inPersp.includes(pinned)) {
    // If pinned died and there is another live active session, keep pinned only while no active one is selected;
    // still allow restarting a disconnected pinned session.
    return pinned;
  }
  const active = inPersp.find((b) => !b.agent.dead);
  return active ?? inPersp[0] ?? null;
}

function isSectionCollapsed(id) {
  if (collapsedOverrides.has(id)) return collapsedOverrides.get(id);
  const def = getVarOr('agent-sidebar-collapsed', [], null);
  return Array.isArray(def) && def.includes(id);
}

// ---------------------------------------------------------------------------
// Formatting helpers

const STATUS_ICON = { pending: '…', in_progress: '⟳', running: '⟳', completed: '✓', failed: '✗', cancelled: '⊘', killed: '⊘' };
const PLAN_ICON = { pending: '○', in_progress: '⟳', completed: '✓', failed: '✗', skipped: '–' };

export function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function truncate(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!max || max <= 0 || s.length <= max) return s;
  return max <= 1 ? '…' : `${s.slice(0, max - 1)}…`;
}

function progressBar(fraction, width = 10) {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(clamped * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

function kvRow(label, value, { key, action, valueFace = 'sidebar-item', cols, data } = {}) {
  const prefix = `  ${label}: `;
  const avail = cols ? Math.max(6, cols - prefix.length) : 0;
  const shown = truncate(value, avail);
  const text = `${prefix}${shown}`;
  return {
    text,
    key,
    col: 2,
    action,
    data,
    faces: [
      { from: 2, to: 2 + label.length + 1, face: 'agent-sidebar-label' },
      { from: prefix.length, to: text.length, face: valueFace },
    ],
  };
}

// ---------------------------------------------------------------------------
// Subagent tracking (Antigravity, Claude Code, ACP _meta & native updates)

const ACTIVE_STATUSES = new Set(['pending', 'in_progress', 'running', 'working']);
const isSubagentActive = (s) => ACTIVE_STATUSES.has(s?.status);

function normalizeStatus(status) {
  if (!status) return 'in_progress';
  const s = String(status).toLowerCase();
  if (s === 'running' || s === 'working' || s === 'active' || s === 'started') return 'in_progress';
  if (s === 'done' || s === 'finished' || s === 'succeeded' || s === 'success') return 'completed';
  if (s === 'error' || s === 'errored') return 'failed';
  return s;
}

function toolNameOf(item) {
  return String(
    item.toolName
    ?? item._meta?.toolName
    ?? item._meta?.claudeCode?.toolName
    ?? item._meta?.antigravity?.toolName
    ?? ''
  );
}

function extractConversationId(item) {
  const out = item.rawOutput;
  if (out && typeof out === 'object') {
    if (out.conversationId) return String(out.conversationId);
    if (out.conversation_id) return String(out.conversation_id);
    if (out.subagentId) return String(out.subagentId);
  }
  const texts = [
    typeof out === 'string' ? out : '',
    ...(item.content ?? []).map((c) => c?.content?.text ?? ''),
  ].join('\n');
  const m = /conversation[_-]?id["']?\s*[:=]\s*["']?([a-zA-Z0-9_-]+)/i.exec(texts);
  return m ? m[1] : null;
}

function detectToolSubagent(item, agent) {
  const detectors = getVarOr('agent-sidebar-subagent-detectors', [], null);
  for (const fn of detectors) {
    if (typeof fn !== 'function') continue;
    try {
      const res = fn(item, agent);
      if (res) return res;
    } catch { /* ignore broken user detector */ }
  }

  const name = toolNameOf(item);
  const title = String(item.title ?? '');
  const raw = item.rawInput && typeof item.rawInput === 'object' ? item.rawInput : {};
  const meta = item._meta && typeof item._meta === 'object' ? item._meta : {};

  // 1. Antigravity: invoke_subagent / start_subagent / run_workflow
  const isAgySubagent = /^(invoke_subagent|start_subagent|run_workflow)$/i.test(name)
    || /\b(invoke_subagent|start_subagent|run_workflow)\b/i.test(title)
    || (raw.Role && raw.TypeName);
  if (isAgySubagent) {
    const isWorkflow = /run_workflow/i.test(name) || /run_workflow/i.test(title);
    const role = raw.Role || raw.TypeName || (isWorkflow ? 'Workflow' : null) || title || 'Subagent';
    const type = raw.TypeName || (isWorkflow ? 'workflow' : 'subagent');
    const model = raw.Model && raw.Model !== 'inherit' ? String(raw.Model) : null;
    const summary = String(raw.Description || raw.Prompt || title || '').split('\n')[0];
    return {
      id: item.id,
      conversationId: extractConversationId(item),
      role: String(role),
      type: String(type),
      model,
      status: normalizeStatus(item.status),
      summary,
      startedAt: item.startedAt ?? null,
      endedAt: item.endedAt ?? null,
      item,
    };
  }

  // 2. Claude Code: Agent / Task / SubagentHandback
  const isClaudeSubagent = /^(Agent|Task|SubagentHandback)$/i.test(name)
    || /^(Agent|Task|SubagentHandback)\b/.test(title)
    || Boolean(raw.subagent_type);
  if (isClaudeSubagent) {
    const role = raw.name || raw.description || raw.subagent_type || title || 'Subagent';
    const type = raw.subagent_type || 'agent';
    const model = raw.model ? String(raw.model) : null;
    const summary = String(raw.description || raw.prompt || title || '').split('\n')[0];
    return {
      id: item.id,
      conversationId: extractConversationId(item),
      role: String(role),
      type: String(type),
      model,
      status: normalizeStatus(item.status),
      summary,
      startedAt: item.startedAt ?? null,
      endedAt: item.endedAt ?? null,
      item,
    };
  }

  // 3. Generic ACP _meta signal
  if (meta.subagent || meta.isSubagent) {
    const sub = typeof meta.subagent === 'object' ? meta.subagent : {};
    return {
      id: sub.id ?? item.id,
      conversationId: sub.conversationId ?? extractConversationId(item),
      role: String(sub.role ?? sub.name ?? title ?? 'Subagent'),
      type: String(sub.type ?? 'subagent'),
      model: sub.model ? String(sub.model) : null,
      status: normalizeStatus(sub.status ?? item.status),
      summary: String(sub.summary ?? title ?? '').split('\n')[0],
      startedAt: sub.startedAt ?? item.startedAt ?? null,
      endedAt: sub.endedAt ?? item.endedAt ?? null,
      item,
    };
  }

  return null;
}

/** Record native/vendor subagent ACP updates (or child tool activity) on `b.agent`. */
export function recordSubagentUpdate(b, update) {
  const a = b?.agent;
  if (!a || !update) return;
  if (!a.subagentEvents) a.subagentEvents = new Map();

  const kind = String(update.sessionUpdate ?? '');
  if (/subagent|child_session/i.test(kind)) {
    const list = Array.isArray(update.subagents) ? update.subagents : [update.subagent ?? update];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.subagentId ?? raw.conversationId ?? raw.sessionId ?? raw.id ?? raw.toolCallId ?? '');
      if (!id) continue;
      const prev = a.subagentEvents.get(id) ?? { id, startedAt: Date.now() };
      const status = normalizeStatus(
        raw.status
        ?? (/completed|finished/i.test(kind) ? 'completed'
          : /failed|error/i.test(kind) ? 'failed'
            : /killed|cancel/i.test(kind) ? 'killed'
              : prev.status ?? 'in_progress')
      );
      const next = {
        ...prev,
        id,
        conversationId: raw.conversationId ?? prev.conversationId ?? null,
        toolCallId: raw.toolCallId ?? prev.toolCallId ?? null,
        role: String(raw.role ?? raw.name ?? raw.title ?? prev.role ?? 'Subagent'),
        type: String(raw.type ?? raw.agentType ?? prev.type ?? 'subagent'),
        model: raw.model ?? prev.model ?? null,
        status,
        summary: String(raw.summary ?? raw.activity ?? raw.message ?? prev.summary ?? ''),
        startedAt: raw.startedAt ?? prev.startedAt ?? Date.now(),
        endedAt: ACTIVE_STATUSES.has(status) ? null : (raw.endedAt ?? prev.endedAt ?? Date.now()),
      };
      a.subagentEvents.set(id, next);
    }
    return;
  }

  // Child tool activity linked via parentToolCallId or _meta.subagentId.
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const parentId = update.parentToolCallId ?? update._meta?.parentToolCallId ?? update._meta?.subagentId;
    if (parentId && update.title) {
      const prev = a.subagentEvents.get(String(parentId));
      if (prev) prev.lastActivity = String(update.title).split('\n')[0];
    }
  }
}

/** Collect all active and recent subagents for an agent state object. */
export function extractSubagents(a) {
  if (!a) return [];
  const byId = new Map();
  const byConvId = new Map();
  const childActivity = new Map(); // parentToolCallId -> latest title

  for (const item of a.items ?? []) {
    if (item.type !== 'tool') continue;
    const parentId = item.parentToolCallId ?? item._meta?.parentToolCallId ?? item._meta?.subagentId;
    if (parentId && item.title) childActivity.set(String(parentId), String(item.title).split('\n')[0]);

    const sub = detectToolSubagent(item, a);
    if (sub) {
      byId.set(sub.id, sub);
      if (sub.conversationId) byConvId.set(sub.conversationId, sub);
      continue;
    }

    // Track explicit subagent kills via manage_subagents.
    const name = toolNameOf(item);
    const title = String(item.title ?? '');
    if ((/^manage_subagents$/i.test(name) || /\bmanage_subagents\b/i.test(title)) && item.status === 'completed') {
      const action = item.rawInput?.Action;
      if (action === 'kill_all') {
        for (const s of byId.values()) {
          if (isSubagentActive(s)) { s.status = 'killed'; s.endedAt = item.endedAt ?? Date.now(); }
        }
      } else if (action === 'kill' && Array.isArray(item.rawInput?.ConversationIds)) {
        for (const cid of item.rawInput.ConversationIds) {
          const s = byConvId.get(String(cid));
          if (s && isSubagentActive(s)) { s.status = 'killed'; s.endedAt = item.endedAt ?? Date.now(); }
        }
      }
    }
  }

  // Merge native/protocol subagent events.
  for (const ev of a.subagentEvents?.values() ?? []) {
    const existing = (ev.toolCallId && byId.get(ev.toolCallId))
      ?? (ev.conversationId && byConvId.get(ev.conversationId))
      ?? byId.get(ev.id);
    if (existing) {
      Object.assign(existing, {
        role: ev.role || existing.role,
        type: ev.type || existing.type,
        model: ev.model || existing.model,
        status: ev.status || existing.status,
        summary: ev.summary || existing.summary,
        lastActivity: ev.lastActivity || existing.lastActivity,
        endedAt: ev.endedAt ?? existing.endedAt,
      });
    } else {
      byId.set(ev.id, { ...ev });
    }
  }

  // Attach any observed child tool activity.
  for (const s of byId.values()) {
    const act = childActivity.get(s.id) ?? (s.conversationId && childActivity.get(s.conversationId));
    if (act) s.lastActivity = act;
  }

  const all = [...byId.values()];
  // Active first (newest first), then finished (newest first).
  all.sort((x, y) => {
    const xa = isSubagentActive(x) ? 0 : 1;
    const ya = isSubagentActive(y) ? 0 : 1;
    if (xa !== ya) return xa - ya;
    return (y.startedAt ?? 0) - (x.startedAt ?? 0);
  });
  return all;
}

// ---------------------------------------------------------------------------
// Touched files extraction

const EDIT_KINDS = new Set(['edit', 'delete', 'move']);

/** Distinct files touched in this session: [{ path, op: 'edit'|'delete'|'move'|'read', line, item }], newest first. */
export function extractTouchedFiles(a) {
  if (!a) return [];
  const map = new Map(); // normalized path -> entry
  const record = (path, op, line, item) => {
    if (!path || typeof path !== 'string') return;
    const norm = path.replace(/\\/g, '/');
    const prev = map.get(norm);
    // Upgrade 'read' to 'edit'/'delete'/'move' if later modified; always bump recency.
    const nextOp = prev && EDIT_KINDS.has(prev.op) && !EDIT_KINDS.has(op) ? prev.op : op;
    map.delete(norm);
    map.set(norm, { path: norm, op: nextOp, line: line ?? prev?.line ?? null, item });
  };

  for (const item of a.items ?? []) {
    if (item.type !== 'tool') continue;
    const op = EDIT_KINDS.has(item.kind) ? item.kind : 'read';
    for (const c of item.content ?? []) {
      if (c?.type === 'diff' && c.path) record(c.path, 'edit', null, item);
    }
    for (const loc of item.locations ?? []) {
      if (loc?.path) record(loc.path, op, loc.line ?? null, item);
    }
    const raw = item.rawInput;
    if (raw && typeof raw === 'object' && (item.kind === 'read' || EDIT_KINDS.has(item.kind))) {
      const p = raw.Path ?? raw.path ?? raw.file_path ?? raw.TargetFile;
      if (typeof p === 'string') record(p, op, null, item);
    }
  }
  return [...map.values()].reverse();
}

// ---------------------------------------------------------------------------
// Section registry (built-ins + user customization via defineAgentSidebarSection)

const sections = new Map(); // id -> { id, title, badge?, render(ctx) }

/**
 * Register or override a section in the agent sidebar.
 *   defineAgentSidebarSection('git', {
 *     title: 'Git',
 *     badge: (ctx) => branch,
 *     render: (ctx) => [{ text: '  main', face: 'sidebar-item' }],
 *   })
 */
export function defineAgentSidebarSection(id, def) {
  if (!id || typeof def?.render !== 'function') {
    throw new Error(`defineAgentSidebarSection(${id}): render must be a function`);
  }
  sections.set(id, { id, title: def.title ?? id, badge: def.badge ?? null, render: def.render });
  scheduleSidebarRefresh();
  return id;
}

export const agentSidebarSections = () => [...sections.keys()];

// Helper to run an agent command against the sidebar's tracked buffer.
const runAgentCmd = (b, cmd) => () => withAgentBuffer(b, () => call(cmd));

// 1. Session & Status
defineAgentSidebarSection('session', {
  title: 'Session',
  badge: ({ agent }) => (agent.dead ? 'offline' : agent.busy ? 'working' : agent.status || 'ready'),
  render: ({ buffer: b, agent: a, cols, now }) => {
    const rows = [];
    const focusBuf = () => setWindowBuffer(selectedWindow(), b);
    rows.push(kvRow('Agent', a.label, { key: 'session:agent', action: focusBuf, valueFace: 'agent-title', cols }));
    rows.push(kvRow('Dir', abbreviateFileName(a.cwd), { key: 'session:cwd', action: focusBuf, cols }));

    let statusText = a.status || (a.dead ? 'disconnected' : a.busy ? 'working' : 'ready');
    let statusFace = a.dead ? 'agent-status-failed' : a.busy ? 'agent-status-in_progress' : 'agent-status-completed';
    if (a.busy && a.turn?.startedAt) {
      statusText = `working (${formatDuration(now - a.turn.startedAt)})`;
    }
    rows.push(kvRow('Status', statusText, { key: 'session:status', action: focusBuf, valueFace: statusFace, cols }));

    if (a.form) {
      const focusForm = () => {
        setWindowBuffer(selectedWindow(), b);
        if (b.live) {
          b.point.set(b.length);
          b.state = 'insert';
        }
      };
      const waitingText = a.form.waitingLabel ?? (a.form.kind === 'permission' ? 'Waiting for permission' : 'Waiting for your answer');
      rows.push({
        text: truncate(`  ? ${waitingText}`, cols),
        key: 'session:form',
        col: 2,
        face: 'agent-form-mark',
        action: focusForm,
      });
    }
    if (a.sessionId) {
      const shortId = a.sessionId.length > 16 ? `${a.sessionId.slice(0, 15)}…` : a.sessionId;
      rows.push(kvRow('ID', shortId, { key: 'session:id', valueFace: 'sidebar-dim', cols }));
    }
    return rows;
  },
});

// 2. Model & Controls
defineAgentSidebarSection('model', {
  title: 'Controls',
  render: ({ buffer: b, agent: a, cols }) => {
    const rows = [];
    const models = modelsFor(b);
    const modelLabel = (a.currentModel && (models[a.currentModel]?.label || a.currentModel)) || 'default';
    rows.push(kvRow('Model', modelLabel, { key: 'model:model', action: runAgentCmd(b, 'select-model'), cols }));

    if (a.effortOption) {
      const cur = flatChoices(a.effortOption).find((o) => o.value === a.effortOption.currentValue);
      rows.push(kvRow('Effort', cur?.name ?? cur?.value ?? 'default', { key: 'model:effort', action: runAgentCmd(b, 'select-effort'), cols }));
    }

    const mode = a.modes?.availableModes?.find((m) => m.id === a.currentMode);
    if (mode || a.modes?.availableModes?.length) {
      rows.push(kvRow('Mode', mode?.name ?? a.currentMode ?? 'default', { key: 'model:mode', action: runAgentCmd(b, 'agent-set-mode'), cols }));
    }

    // Action links
    if (a.busy) {
      rows.push({
        text: '  [Cancel turn]',
        key: 'model:cancel',
        col: 2,
        faces: [{ from: 2, to: 15, face: 'agent-status-failed' }],
        action: runAgentCmd(b, 'agent-cancel'),
      });
    }
    rows.push({
      text: '  [New session]',
      key: 'model:new',
      col: 2,
      faces: [{ from: 2, to: 15, face: 'agent-sidebar-action' }],
      action: runAgentCmd(b, 'agent-new-session'),
    });
    rows.push({
      text: '  [Restart agent]',
      key: 'model:restart',
      col: 2,
      faces: [{ from: 2, to: 17, face: 'agent-sidebar-action' }],
      action: runAgentCmd(b, 'agent-restart'),
    });
    return rows;
  },
});

// 3. Usage & Context
defineAgentSidebarSection('usage', {
  title: 'Usage',
  badge: ({ agent: a }) => {
    if (a.context?.size) return `${Math.round(((a.context.used ?? 0) / a.context.size) * 100)}% ctx`;
    const total = (a.tokens?.input ?? 0) + (a.tokens?.output ?? 0);
    return total ? `${compactNumber(total)} tok` : null;
  },
  render: ({ buffer: b, agent: a, cols }) => {
    const rows = [];
    const c = a.context;
    if (c?.size) {
      const used = c.used ?? 0;
      const frac = used / c.size;
      const pct = Math.round(frac * 100);
      const barFace = pct >= 85 ? 'agent-status-failed' : pct >= 60 ? 'agent-status-in_progress' : 'agent-status-completed';
      rows.push(kvRow('Context', `${compactNumber(used)} / ${compactNumber(c.size)} (${pct}%)`, { key: 'usage:ctx', cols }));
      const barWidth = Math.max(8, Math.min(20, (cols || 28) - 6));
      const bar = `  [${progressBar(frac, barWidth)}]`;
      rows.push({
        text: bar,
        key: 'usage:bar',
        faces: [
          { from: 2, to: 3, face: 'sidebar-dim' },
          { from: 3, to: 3 + barWidth, face: barFace },
          { from: 3 + barWidth, to: bar.length, face: 'sidebar-dim' },
        ],
      });
    } else {
      rows.push(kvRow('Context', '–', { key: 'usage:ctx', valueFace: 'sidebar-dim', cols }));
    }

    const inp = a.tokens?.input ?? 0;
    const out = a.tokens?.output ?? 0;
    const total = inp + out;
    const tokText = total ? `${compactNumber(total)} (${compactNumber(inp)} in / ${compactNumber(out)} out)` : '0';
    rows.push(kvRow('Tokens', tokText, { key: 'usage:tokens', valueFace: total ? 'sidebar-item' : 'sidebar-dim', cols }));

    let costText = '–';
    if (a.cost?.amount !== undefined) {
      costText = a.cost.currency && a.cost.currency !== 'USD'
        ? `${a.cost.amount.toFixed(4)} ${a.cost.currency}`
        : `$${a.cost.amount.toFixed(4)}`;
    } else {
      const rates = a.currentModel && getVarOr('agent-token-costs', {}, b)[a.currentModel];
      if (rates && total) {
        costText = `~$${((inp / 1e6) * rates.input + (out / 1e6) * rates.output).toFixed(4)}`;
      }
    }
    rows.push(kvRow('Cost', costText, { key: 'usage:cost', valueFace: costText === '–' ? 'sidebar-dim' : 'sidebar-item', cols }));
    return rows;
  },
});

function normalizePlanStatus(status) {
  if (!status) return 'pending';
  const s = String(status).toLowerCase();
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished' || s === 'succeeded' || s === 'success') return 'completed';
  if (s === 'in_progress' || s === 'in-progress' || s === 'running' || s === 'working' || s === 'active') return 'in_progress';
  if (s === 'failed' || s === 'error' || s === 'errored') return 'failed';
  if (s === 'skipped' || s === 'cancelled' || s === 'canceled') return 'skipped';
  return 'pending';
}

/** Extract the active plan from native ACP plan items or tool calls (Antigravity update_steps, Claude Code TodoWrite). */
export function extractPlan(a) {
  const items = a?.items;
  if (!Array.isArray(items)) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item) continue;
    if (item.type === 'plan' && Array.isArray(item.entries)) {
      return {
        item,
        entries: item.entries.map((e) => ({
          content: String(e?.content ?? e?.title ?? ''),
          status: normalizePlanStatus(e?.status),
        })),
      };
    }
    if (item.type !== 'tool') continue;
    const name = toolNameOf(item);
    const title = String(item.title ?? '');
    const raw = item.rawInput && typeof item.rawInput === 'object' ? item.rawInput : null;
    if (!raw) continue;
    // Antigravity: update_steps ({ steps: [{ title, status }] })
    if ((/^update_steps$/i.test(name) || /\bupdate_steps\b/i.test(title)) && Array.isArray(raw.steps)) {
      return {
        item,
        entries: raw.steps.map((s) => ({
          content: String(s?.title ?? s?.content ?? ''),
          status: normalizePlanStatus(s?.status),
        })),
      };
    }
    // Claude Code: TodoWrite ({ todos: [{ content, status }] })
    if ((/^TodoWrite$/i.test(name) || /\bTodoWrite\b/i.test(title)) && Array.isArray(raw.todos)) {
      return {
        item,
        entries: raw.todos.map((t) => ({
          content: String(t?.content ?? t?.title ?? ''),
          status: normalizePlanStatus(t?.status),
        })),
      };
    }
  }
  return null;
}

// 4. Plan
defineAgentSidebarSection('plan', {
  title: 'Plan',
  badge: ({ agent: a }) => {
    const plan = extractPlan(a);
    if (!plan?.entries?.length) return null;
    const done = plan.entries.filter((e) => e.status === 'completed').length;
    return `${done}/${plan.entries.length}`;
  },
  render: ({ buffer: b, agent: a, cols }) => {
    const plan = extractPlan(a);
    if (!plan?.entries?.length) return [{ text: '  (no active plan)', key: 'plan:empty', face: 'sidebar-dim' }];
    return plan.entries.map((e, idx) => {
      const icon = PLAN_ICON[e.status] ?? '○';
      const iconFace = e.status === 'skipped' ? 'agent-status-cancelled' : `agent-status-${e.status}`;
      const prefix = `  ${icon} `;
      const body = truncate(e.content, cols ? Math.max(8, cols - prefix.length) : 0);
      const text = `${prefix}${body}`;
      return {
        text,
        key: `plan:${idx}`,
        col: 2,
        faces: [
          { from: 2, to: 3, face: iconFace },
          { from: prefix.length, to: text.length, face: e.status === 'completed' || e.status === 'skipped' ? 'agent-done' : 'sidebar-item' },
        ],
        action: () => jumpToAgentItem(b, plan.item),
      };
    });
  },
});

// 5. Active Subagents
defineAgentSidebarSection('subagents', {
  title: 'Subagents',
  badge: ({ subagents }) => {
    if (!subagents.length) return null;
    const active = subagents.filter(isSubagentActive).length;
    if (active) return `${active} active`;
    const maxDone = getVarOr('agent-sidebar-max-completed-subagents', 0, null);
    return maxDone > 0 ? `${subagents.length}` : null;
  },
  render: ({ buffer: b, subagents, cols, now, compact }) => {
    const maxDone = getVarOr('agent-sidebar-max-completed-subagents', 0, null);
    const active = subagents.filter(isSubagentActive);
    const done = maxDone > 0 ? subagents.filter((s) => !isSubagentActive(s)).slice(0, maxDone) : [];
    const shown = [...active, ...done];
    if (!shown.length) return [{ text: '  (none active)', key: 'subagents:empty', face: 'sidebar-dim' }];

    const rows = [];
    for (const s of shown) {
      const icon = STATUS_ICON[s.status] ?? '•';
      const isAct = isSubagentActive(s);
      const elapsed = s.startedAt ? formatDuration((isAct ? now : (s.endedAt ?? now)) - s.startedAt) : '';
      const suffix = elapsed ? ` ${elapsed}` : '';
      const prefix = `  ${icon} `;
      const avail = cols ? Math.max(8, cols - prefix.length - suffix.length) : 0;
      const titleText = truncate(s.role, avail);
      const line = `${prefix}${titleText}${suffix}`;
      rows.push({
        text: line,
        key: `subagent:${s.id}`,
        col: 2,
        faces: [
          { from: 2, to: 3, face: `agent-status-${s.status}` },
          { from: prefix.length, to: prefix.length + titleText.length, face: isAct ? 'sidebar-item' : 'sidebar-dim' },
          ...(suffix ? [{ from: line.length - suffix.length, to: line.length, face: 'sidebar-dim' }] : []),
        ],
        action: s.item ? () => jumpToAgentItem(b, s.item) : () => setWindowBuffer(selectedWindow(), b),
      });
      if (!compact) {
        const metaParts = [s.type && s.type !== s.role ? s.type : null, s.model, s.lastActivity || s.summary].filter(Boolean);
        if (metaParts.length) {
          const detail = `    ${truncate(metaParts.join(' · '), cols ? Math.max(8, cols - 4) : 0)}`;
          rows.push({
            text: detail,
            key: `subagent:${s.id}:detail`,
            face: 'sidebar-dim',
            action: s.item ? () => jumpToAgentItem(b, s.item) : undefined,
          });
        }
      }
    }
    if (maxDone > 0) {
      const hiddenDone = subagents.filter((s) => !isSubagentActive(s)).length - done.length;
      if (hiddenDone > 0) {
        rows.push({ text: `  … ${hiddenDone} more finished`, key: 'subagents:more', face: 'sidebar-dim' });
      }
    }
    return rows;
  },
});

// 6. Tools & Terminals
defineAgentSidebarSection('tools', {
  title: 'Tools',
  badge: ({ agent: a }) => {
    const tools = (a.items ?? []).filter((i) => i.type === 'tool');
    if (!tools.length) return null;
    const ok = tools.filter((t) => t.status === 'completed').length;
    const run = tools.filter((t) => t.status === 'in_progress' || t.status === 'pending').length;
    const err = tools.filter((t) => t.status === 'failed').length;
    return [run && `${run}⟳`, ok && `${ok}✓`, err && `${err}✗`].filter(Boolean).join(' ');
  },
  render: ({ buffer: b, agent: a, cols, now }) => {
    const tools = (a.items ?? []).filter((i) => i.type === 'tool');
    const terminals = [...(a.client?.terminals?.values() ?? [])];
    if (!tools.length && !terminals.length) return [{ text: '  (no tool calls yet)', key: 'tools:empty', face: 'sidebar-dim' }];

    const maxTools = getVarOr('agent-sidebar-max-tools', 8, null);
    const active = tools.filter((t) => t.status === 'in_progress' || t.status === 'pending');
    const recent = tools.filter((t) => t.status !== 'in_progress' && t.status !== 'pending').slice(-Math.max(0, maxTools - active.length)).reverse();
    const shown = [...active.reverse(), ...recent];

    const rows = shown.map((t) => {
      const icon = STATUS_ICON[t.status] ?? '•';
      const elapsed = (t.status === 'in_progress' || t.status === 'pending') && t.startedAt
        ? ` ${formatDuration(now - t.startedAt)}`
        : '';
      const prefix = `  ${icon} `;
      const rawTitle = t.kind === 'execute' ? (t.rawInput?.command ?? t.title ?? 'Command') : (t.title ?? t.kind ?? 'Tool');
      const avail = cols ? Math.max(8, cols - prefix.length - elapsed.length) : 0;
      const body = truncate(String(rawTitle).split('\n')[0], avail);
      const text = `${prefix}${body}${elapsed}`;
      return {
        text,
        key: `tool:${t.id}`,
        col: 2,
        faces: [
          { from: 2, to: 3, face: `agent-status-${t.status}` },
          { from: prefix.length, to: prefix.length + body.length, face: t.status === 'in_progress' ? 'sidebar-item' : 'agent-tool' },
          ...(elapsed ? [{ from: text.length - elapsed.length, to: text.length, face: 'sidebar-dim' }] : []),
        ],
        action: () => jumpToAgentItem(b, t),
      };
    });

    if (terminals.length) {
      const running = terminals.filter((t) => !t.exit);
      const list = running.length ? running : terminals.slice(-2);
      for (const term of list) {
        const icon = term.exit ? (term.exit.exitCode === 0 ? '✓' : '✗') : '⟳';
        const face = term.exit ? (term.exit.exitCode === 0 ? 'agent-status-completed' : 'agent-status-failed') : 'agent-status-in_progress';
        const prefix = `  $ ${icon} `;
        const body = truncate(term.command, cols ? Math.max(8, cols - prefix.length) : 0);
        const text = `${prefix}${body}`;
        rows.push({
          text,
          key: `term:${term.id}`,
          col: 2,
          faces: [
            { from: 2, to: 3, face: 'agent-prompt' },
            { from: 4, to: 5, face },
            { from: prefix.length, to: text.length, face: 'sidebar-dim' },
          ],
          action: () => setWindowBuffer(selectedWindow(), b),
        });
      }
    }
    return rows;
  },
});

// 7. Files Touched
defineAgentSidebarSection('files', {
  title: 'Files',
  badge: ({ files }) => (files.length ? `${files.length}` : null),
  render: ({ agent: a, files, cols }) => {
    if (!files.length) return [{ text: '  (no files touched)', key: 'files:empty', face: 'sidebar-dim' }];
    const max = getVarOr('agent-sidebar-max-files', 12, null);
    const root = a.cwd.endsWith('/') ? a.cwd : `${a.cwd}/`;
    const badgeOf = { edit: 'M', delete: 'D', move: 'R', read: '·' };
    const faceOf = { edit: 'agent-status-in_progress', delete: 'agent-status-failed', move: 'agent-status-in_progress', read: 'sidebar-dim' };
    const rows = files.slice(0, max).map((f) => {
      const badge = badgeOf[f.op] ?? '·';
      const rel = f.path.startsWith(root) ? f.path.slice(root.length) : abbreviateFileName(f.path);
      const prefix = `  ${badge} `;
      const shown = truncate(rel, cols ? Math.max(8, cols - prefix.length) : 0);
      const text = `${prefix}${shown}`;
      return {
        text,
        key: `file:${f.path}`,
        col: 2,
        faces: [
          { from: 2, to: 3, face: faceOf[f.op] ?? 'sidebar-dim' },
          { from: prefix.length, to: text.length, face: f.op === 'read' ? 'sidebar-dim' : 'sidebar-item' },
        ],
        action: async () => {
          const { openFile } = await import('../commands/files.js');
          const fb = await openFile(f.path);
          if (f.line) fb.point.set(fb.offsetAt(Math.max(0, f.line - 1), 0));
        },
      };
    });
    if (files.length > max) {
      rows.push({ text: `  … ${files.length - max} more`, key: 'files:more', face: 'sidebar-dim' });
    }
    return rows;
  },
});

// 8a. Queue
defineAgentSidebarSection('queue', {
  title: 'Queue',
  badge: ({ agent: a }) => (a.promptQueue?.length ? `${a.promptQueue.length}` : null),
  render: ({ buffer: b, agent: a, cols }) => {
    const q = a.promptQueue ?? [];
    if (!q.length) return [{ text: '  (empty)', key: 'queue:empty', face: 'sidebar-dim' }];
    const rows = q.map((p, idx) => {
      const prefix = `  ${idx + 1}. `;
      const body = truncate(p, cols ? Math.max(8, cols - prefix.length) : 0);
      return {
        text: `${prefix}${body}`,
        key: `queue:${idx}`,
        col: 2,
        faces: [
          { from: 2, to: prefix.length, face: 'sidebar-dim' },
          { from: prefix.length, to: prefix.length + body.length, face: 'sidebar-item' },
        ],
        action: runAgentCmd(b, 'agent-view-queue'),
      };
    });
    return rows;
  },
});

// 8b. Steering
defineAgentSidebarSection('steering', {
  title: 'Steering',
  badge: ({ agent: a }) => (a.steerPrompts?.length ? `${a.steerPrompts.length}` : null),
  render: ({ buffer: b, agent: a, cols }) => {
    const steers = a.steerPrompts ?? [];
    const rows = steers.map((s, idx) => {
      const prefix = '  • ';
      const body = truncate(s.label, cols ? Math.max(8, cols - prefix.length) : 0);
      return {
        text: `${prefix}${body}`,
        key: `steer:${idx}:${s.label}`,
        col: 2,
        faces: [
          { from: 2, to: 3, face: 'agent-prompt' },
          { from: prefix.length, to: prefix.length + body.length, face: 'sidebar-item' },
        ],
        action: runAgentCmd(b, 'agent-remove-steer'),
      };
    });
    rows.push({
      text: '  [+ Add steering]',
      key: 'steer:add',
      col: 2,
      faces: [{ from: 2, to: 18, face: 'agent-sidebar-action' }],
      action: runAgentCmd(b, 'agent-add-steer'),
    });
    return rows;
  },
});

// 9. Active Sessions (current perspective only)
defineAgentSidebarSection('sessions', {
  title: 'Sessions',
  badge: ({ sessions }) => (sessions.length ? `${sessions.length}` : null),
  render: ({ buffer: current, sessions, cols }) => {
    if (!sessions.length) {
      return [{
        text: '  [+ Open agent]',
        key: 'sessions:open',
        col: 2,
        faces: [{ from: 2, to: 16, face: 'agent-sidebar-action' }],
        action: () => call('agent'),
      }];
    }
    return sessions.map((sb) => {
      const sa = sb.agent;
      const isCur = sb === current;
      const mark = isCur ? '●' : '○';
      const stateIcon = sa.form ? '?' : (sa.busy ? '⟳' : '✓');
      const stateFace = sa.form ? 'agent-form-mark' : (sa.busy ? 'agent-status-in_progress' : 'agent-status-completed');
      const prefix = `  ${mark} ${stateIcon} `;
      const label = `${sa.label}: ${basename(sa.cwd)}`;
      const shown = truncate(label, cols ? Math.max(8, cols - prefix.length) : 0);
      const text = `${prefix}${shown}`;
      return {
        text,
        key: `session-buf:${sb.name}`,
        col: 2,
        faces: [
          { from: 2, to: 3, face: isCur ? 'agent-prompt' : 'sidebar-dim' },
          { from: 4, to: 5, face: stateFace },
          { from: prefix.length, to: text.length, face: isCur ? 'agent-title' : 'sidebar-item' },
        ],
        action: () => {
          pinAgentBuffer(sb);
          setWindowBuffer(selectedWindow(), sb);
          scheduleSidebarRefresh();
        },
      };
    });
  },
});

// 10. Transcript & Meta
defineAgentSidebarSection('meta', {
  title: 'Meta',
  render: ({ buffer: b, agent: a, cols }) => {
    const rows = [];
    const transcriptLabel = a.transcript?.path ? basename(a.transcript.path) : '(unsaved)';
    rows.push(kvRow('Transcript', transcriptLabel, {
      key: 'meta:transcript',
      action: runAgentCmd(b, 'agent-open-transcript'),
      valueFace: a.transcript?.path ? 'agent-sidebar-action' : 'sidebar-dim',
      cols,
    }));

    const mcps = a.mcpServers ?? [];
    const mcpText = mcps.length ? `${mcps.length} (${mcps.map((m) => m.name || m.url || 'mcp').join(', ')})` : '0';
    rows.push(kvRow('MCP', mcpText, { key: 'meta:mcp', valueFace: mcps.length ? 'sidebar-item' : 'sidebar-dim', cols }));

    const cmds = a.commands ?? [];
    rows.push(kvRow('Commands', `${cmds.length} slash`, {
      key: 'meta:commands',
      action: cmds.length ? runAgentCmd(b, 'agent-slash-command') : undefined,
      valueFace: cmds.length ? 'agent-sidebar-action' : 'sidebar-dim',
      cols,
    }));

    if (a.startedAt) {
      rows.push(kvRow('Started', new Date(a.startedAt).toLocaleTimeString(), { key: 'meta:started', valueFace: 'sidebar-dim', cols }));
    }
    return rows;
  },
});

// ---------------------------------------------------------------------------
// Sidebar rendering

export function renderAgentSidebarItems(targetBuffer, { cols = null, now = Date.now(), persp = currentPersp() } = {}) {
  const perspName = persp?.name ?? null;
  const sessions = perspectiveAgentBuffers(persp);
  const items = [];

  const titleLeft = 'Agent';
  const titleRight = perspName ? ` [${perspName}]` : '';
  const titleText = truncate(`${titleLeft}${titleRight}`, cols);
  items.push({
    text: titleText,
    key: ':header',
    faces: [
      { from: 0, to: Math.min(titleLeft.length, titleText.length), face: 'sidebar-heading' },
      ...(titleRight && titleText.length > titleLeft.length
        ? [{ from: titleLeft.length, to: titleText.length, face: 'sidebar-dim' }]
        : []),
    ],
  });

  if (!targetBuffer?.agent) {
    items.push('');
    items.push({ text: '  No agent session in this perspective.', key: ':empty', face: 'sidebar-dim' });
    items.push('');
    items.push({
      text: '  [+ Open default agent]',
      key: ':open-default',
      col: 2,
      faces: [{ from: 2, to: 24, face: 'agent-sidebar-action' }],
      action: () => call('agent'),
    });
    items.push({
      text: '  [+ Select agent]',
      key: ':open-select',
      col: 2,
      faces: [{ from: 2, to: 18, face: 'agent-sidebar-action' }],
      action: () => call('agent-select'),
    });
    return items;
  }

  const a = targetBuffer.agent;
  const compact = !!getVarOr('agent-sidebar-compact', false, null);
  const subagents = extractSubagents(a);
  const files = extractTouchedFiles(a);
  const ctx = { buffer: targetBuffer, agent: a, cols, now, compact, subagents, files, sessions, persp };

  const configured = getVarOr('agent-sidebar-sections', DEFAULT_SECTIONS, null);
  for (const entry of configured) {
    const def = typeof entry === 'string'
      ? sections.get(entry)
      : (entry && typeof entry.render === 'function' ? { id: entry.id ?? entry.title ?? 'custom', title: entry.title ?? entry.id ?? 'Custom', badge: entry.badge ?? null, render: entry.render } : null);
    if (!def) continue;

    if (!compact) items.push('');
    const collapsed = isSectionCollapsed(def.id);
    const arrow = collapsed ? '▸' : '▾';
    const badge = typeof def.badge === 'function' ? def.badge(ctx) : def.badge;
    const badgeStr = badge ? ` (${badge})` : '';
    const headBase = `${arrow} ${def.title}`;
    const headText = truncate(`${headBase}${badgeStr}`, cols);
    const toggle = () => {
      collapsedOverrides.set(def.id, !isSectionCollapsed(def.id));
      refreshSidebar(AGENT_SIDEBAR_ID).catch(() => {});
    };
    items.push({
      text: headText,
      key: `section:${def.id}`,
      col: 0,
      data: { kind: 'section', id: def.id },
      faces: [
        { from: 0, to: 1, face: 'agent-fold' },
        { from: 2, to: Math.min(headBase.length, headText.length), face: 'agent-sidebar-section' },
        ...(badgeStr && headText.length > headBase.length
          ? [{ from: headBase.length, to: headText.length, face: 'sidebar-dim' }]
          : []),
      ],
      action: toggle,
    });

    if (collapsed) continue;
    let rows = [];
    try {
      rows = def.render(ctx) ?? [];
    } catch (e) {
      rows = [{ text: `  (error: ${e.message ?? e})`, face: 'agent-error' }];
    }
    for (const r of rows) {
      const normalized = typeof r === 'string' ? { text: r } : { ...r };
      normalized.data = { ...(normalized.data ?? {}), sectionId: def.id };
      items.push(normalized);
    }
  }

  return items;
}

function render(sidebar) {
  const target = resolveTargetAgentBuffer();
  updateTickTimer(target);
  return renderAgentSidebarItems(target, { cols: sidebar?.columns ?? null });
}

function registerSidebar() {
  defineSidebar(AGENT_SIDEBAR_ID, {
    side: getVarOr('agent-sidebar-side', 'left', null),
    width: getVarOr('agent-sidebar-width', 300, null),
    exclusive: true,
    title: 'Agent',
    buffer: '*Agent*',
    mode: 'agent-sidebar-mode',
    render,
  });
}

registerSidebar();

// ---------------------------------------------------------------------------
// Live refresh & timer

function needsLiveTick(b) {
  if (!isSidebarVisible(AGENT_SIDEBAR_ID) || !b?.agent) return false;
  const a = b.agent;
  if (a.busy) return true;
  if (extractSubagents(a).some(isSubagentActive)) return true;
  for (const t of a.client?.terminals?.values() ?? []) if (!t.exit) return true;
  return false;
}

function updateTickTimer(target) {
  if (needsLiveTick(target)) {
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        const curTarget = resolveTargetAgentBuffer();
        if (!needsLiveTick(curTarget)) {
          clearInterval(tickTimer);
          tickTimer = null;
          return;
        }
        refreshSidebar(AGENT_SIDEBAR_ID).catch(() => {});
      }, 1000);
    }
  } else if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

export function scheduleSidebarRefresh() {
  if (!isSidebarVisible(AGENT_SIDEBAR_ID)) {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    return;
  }
  if (refreshPending) return;
  refreshPending = true;
  const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
  schedule(() => {
    refreshPending = false;
    if (isSidebarVisible(AGENT_SIDEBAR_ID)) refreshSidebar(AGENT_SIDEBAR_ID).catch(() => {});
  });
}

export async function toggleAgentSidebar() {
  registerSidebar(); // pick up changed side / width
  await toggleSidebar(AGENT_SIDEBAR_ID);
  updateTickTimer(resolveTargetAgentBuffer());
}

export async function refreshAgentSidebar() {
  if (isSidebarVisible(AGENT_SIDEBAR_ID)) await refreshSidebar(AGENT_SIDEBAR_ID);
}

// ---------------------------------------------------------------------------
// Hooks & variable watchers

addHook('agent-update-hook', function agentSidebarTrackUpdate(b, update) {
  recordSubagentUpdate(b, update);
  scheduleSidebarRefresh();
});

addHook('agent-redraw-hook', function agentSidebarOnRedraw() {
  scheduleSidebarRefresh();
});

addHook('agent-session-started-hook', function agentSidebarOnStart(b) {
  pinAgentBuffer(b);
  scheduleSidebarRefresh();
});

addHook('agent-turn-finished-hook', function agentSidebarOnTurnEnd() {
  scheduleSidebarRefresh();
});

addHook('agent-question-hook', function agentSidebarOnQuestion() {
  scheduleSidebarRefresh();
});

addHook('agent-opened-hook', function agentSidebarOnOpen(b) {
  pinAgentBuffer(b);
  if (!getVarOr('agent-sidebar-enabled', true, null)) return;
  const auto = getVarOr('agent-sidebar-auto-open', 'on-open', null);
  if (auto === 'on-open' || auto === 'always') {
    registerSidebar();
    showSidebar(AGENT_SIDEBAR_ID, { select: false }).then(() => scheduleSidebarRefresh()).catch(() => {});
  } else {
    scheduleSidebarRefresh();
  }
});

function onBufferFocus() {
  const b = currentBuffer();
  if (b?.live && b.agent) {
    pinAgentBuffer(b);
    if (getVarOr('agent-sidebar-enabled', true, null) && getVarOr('agent-sidebar-auto-open', 'on-open', null) === 'always' && !isSidebarVisible(AGENT_SIDEBAR_ID)) {
      registerSidebar();
      showSidebar(AGENT_SIDEBAR_ID, { select: false }).catch(() => {});
      return;
    }
  }
  scheduleSidebarRefresh();
}

addHook('window-buffer-change-hook', onBufferFocus);
addHook('window-selection-change-hook', onBufferFocus);
addHook('persp-switch-hook', () => scheduleSidebarRefresh());
addHook('kill-buffer-hook', (b) => {
  for (const [k, v] of pinnedByPersp) if (v === b) pinnedByPersp.delete(k);
  scheduleSidebarRefresh();
});

// React live to text-based config updates (setq in init.js or eval).
for (const v of [
  'agent-sidebar-sections', 'agent-sidebar-compact',
  'agent-sidebar-max-tools', 'agent-sidebar-max-files', 'agent-sidebar-max-completed-subagents',
  'agent-sidebar-subagent-detectors',
]) {
  addVariableWatcher(v, () => scheduleSidebarRefresh());
}
addVariableWatcher('agent-sidebar-collapsed', () => {
  collapsedOverrides.clear();
  scheduleSidebarRefresh();
});
addVariableWatcher('agent-sidebar-side', () => {
  const visible = isSidebarVisible(AGENT_SIDEBAR_ID);
  registerSidebar();
  if (visible) showSidebar(AGENT_SIDEBAR_ID, { select: false }).catch(() => {});
});
addVariableWatcher('agent-sidebar-width', () => {
  const s = getSidebar(AGENT_SIDEBAR_ID);
  if (s) s.width = getVarOr('agent-sidebar-width', 300, null);
  scheduleSidebarRefresh();
});
addVariableWatcher('agent-sidebar-enabled', (_name, val) => {
  if (!val && isSidebarVisible(AGENT_SIDEBAR_ID)) hideSidebar(AGENT_SIDEBAR_ID);
});

// ---------------------------------------------------------------------------
// Commands & keybindings

defcommand('agent-toggle-sidebar', { doc: 'Show or hide the agent session sidebar (SPC a b, C-c b).' }, () => toggleAgentSidebar());

defcommand('agent-sidebar-toggle-section', { doc: 'Collapse or expand the section at point in the agent sidebar (TAB, z a).' }, () => {
  const item = sidebarItemAtPoint();
  const id = item?.data?.id ?? item?.data?.sectionId;
  if (!id) return;
  collapsedOverrides.set(id, !isSectionCollapsed(id));
  refreshSidebar(AGENT_SIDEBAR_ID, { focus: `section:${id}` }).catch(() => {});
});

defcommand('agent-sidebar-toggle-all', { doc: 'Collapse or expand all sections in the agent sidebar (S-TAB, z A).' }, () => {
  const ids = getVarOr('agent-sidebar-sections', DEFAULT_SECTIONS, null)
    .map((e) => (typeof e === 'string' ? e : e?.id))
    .filter(Boolean);
  if (!ids.length) return;
  const collapse = ids.some((id) => !isSectionCollapsed(id));
  for (const id of ids) collapsedOverrides.set(id, collapse);
  refreshSidebar(AGENT_SIDEBAR_ID).catch(() => {});
  message(collapse ? 'Agent sidebar sections collapsed' : 'Agent sidebar sections expanded');
});

defineKey({ keymaps: 'agent-sidebar-mode-map', states: 'normal' }, {
  'TAB': 'agent-sidebar-toggle-section',
  'z a': 'agent-sidebar-toggle-section',
  'S-TAB': 'agent-sidebar-toggle-all',
  'z A': 'agent-sidebar-toggle-all',
});

defineKey({ keymaps: 'agent-mode-map', states: ['normal', 'insert'] }, {
  'C-c b': 'agent-toggle-sidebar',
});

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'a b': 'agent-toggle-sidebar',
});
