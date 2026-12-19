// Interactive HTML apps for agent buffers (MCP Apps–style sandboxed iframes).
//
// Each app is served from Rust over the custom `polymer-app://` URI scheme with its own
// strict CSP header so inline scripts, styles, canvas, and SVG work safely without
// relaxing the editor's own CSP. Apps live inline inside the agent transcript as foldable
// cards and/or pop out into standalone `*app: <title>*` buffers (`agent-app-mode`).
//
// Communication uses JSON-RPC 2.0 over postMessage (MCP Apps `ui/*` methods) plus a
// lightweight `window.polymer` helper injected into each document.

import { defcommand, defvar, getVarOr, addHook } from '../core/registry.js';
import { defineMajorMode, setMajorMode } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, generateNewBufferName, currentBuffer, killBufferInternal, bufferList, renameBuffer } from '../core/buffer.js';
import { displayBuffer, windowList, replaceBufferInWindows } from '../core/window.js';
import { completingRead } from '../core/helm/helm.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { invoke, isTauri, appInfo } from '../core/host.js';
import { openExternal } from '../core/open-external.js';
import { focusInput } from '../core/focus.js';
import { disposeEmbed } from '../core/view.js';
import {
  MCP_APPS_PROTOCOL_VERSION,
  POLYMER_THEME_VARS,
  buildAppDocument,
  buildHostContext,
  extractMessageText,
  isJsonRpcMessage,
  jsonRpcError,
  jsonRpcNotification,
  jsonRpcResult,
  safeExternalUrl,
  validateAppHeight,
} from './app-protocol.js';

defvar('agent-apps-enabled', true, {
  doc: 'Allow agents to render interactive HTML apps inline in the transcript or in standalone *app* buffers.',
});
defvar('agent-app-send-mode', 'send', {
  doc: 'What happens when an interactive app calls window.polymer.send(...) / ui/message: "send" (default; send immediately, queueing if busy), "draft" (insert into the prompt for review), or "ask" (confirm inline in the agent buffer).',
});
defvar('agent-app-allow-network', false, {
  doc: 'When false (default), HTML apps run under a strict offline CSP (no external requests). When true, HTTPS resources are allowed; local IPC/loopback remain blocked.',
});
defvar('agent-app-allow-tools', 'ask', {
  doc: 'Allow interactive apps to invoke Polymer MCP tools via tools/call: "ask" (default; confirm inline in the agent buffer), true (allow without prompting; eval_js still obeys mcp-allow-eval), or false (disabled).',
});
defvar('agent-app-default-height', 240, {
  doc: 'Initial height (px) for inline HTML app cards before the app reports its natural height.',
});
defvar('agent-app-max-inline-height', 640, {
  doc: 'Maximum height (px) for inline HTML app cards (standalone *app* buffers fill their window).',
});

defineMajorMode('agent-app-mode', {
  parent: 'special-mode',
  lighter: 'App',
  doc: 'An interactive HTML app sent by an agent. g r reload, o back to agent buffer, q close.',
});

const userError = (msg) => new PolymerError('user-error', msg);

// Active mounted iframes across inline cards and standalone buffers.
// Each entry: { app, iframe, displayMode, ready }
const mountedFrames = new Set();
// Fallback ID counter when running outside Tauri (plain browser preview / tests).
let fallbackNextId = 1;
let cachedBaseUrl = null;
let messageListenerInstalled = false;

async function appBaseUrl() {
  if (cachedBaseUrl) return cachedBaseUrl;
  if (!isTauri) return null;
  try {
    const info = await appInfo();
    cachedBaseUrl = info?.platform === 'windows' ? 'http://polymer-app.localhost/' : 'polymer-app://localhost/';
  } catch {
    cachedBaseUrl = 'polymer-app://localhost/';
  }
  return cachedBaseUrl;
}

/** Snapshot current Polymer CSS theme variables for injection into app iframes. */
export function readHostTheme() {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return { theme: 'dark', cssVars: {} };
  }
  const style = getComputedStyle(document.documentElement);
  const cssVars = {};
  for (const k of POLYMER_THEME_VARS) {
    const v = style.getPropertyValue(k).trim();
    if (v) cssVars[k] = v;
  }
  const scheme = (cssVars['--color-scheme'] || '').toLowerCase();
  const theme = scheme.includes('light') ? 'light' : 'dark';
  return { theme, cssVars };
}

function buildRenderedDoc(app, displayMode) {
  const { theme, cssVars } = readHostTheme();
  return buildAppDocument(app.html, {
    appId: app.id,
    title: app.title,
    theme,
    cssVars,
    displayMode,
    toolInput: app.toolInput,
    toolResult: app.toolResult,
    state: app.state,
  });
}

function postToFrame(entry, payload) {
  try {
    entry.iframe.contentWindow?.postMessage(payload, '*');
  } catch { /* frame gone */ }
}

function broadcastToApp(app, method, params) {
  for (const entry of mountedFrames) {
    if (entry.app === app) postToFrame(entry, jsonRpcNotification(method, params));
  }
}

function broadcastThemeChange() {
  if (!mountedFrames.size) return;
  const { theme, cssVars } = readHostTheme();
  for (const entry of mountedFrames) {
    const ctx = buildHostContext({
      theme,
      cssVars,
      displayMode: entry.displayMode === 'standalone' ? 'fullscreen' : 'inline',
    });
    postToFrame(entry, jsonRpcNotification('ui/notifications/host-context-changed', ctx));
  }
}

addHook('after-load-theme-hook', function agentAppsSyncTheme() {
  broadcastThemeChange();
});

async function registerBackendHtml(app) {
  const doc = buildRenderedDoc(app, 'inline');
  if (!isTauri) {
    if (app.blobUrl) URL.revokeObjectURL(app.blobUrl);
    app.id = app.id || `local-${fallbackNextId++}`;
    app.blobUrl = typeof URL !== 'undefined' && URL.createObjectURL
      ? URL.createObjectURL(new Blob([doc], { type: 'text/html' }))
      : null;
    app.url = app.blobUrl || 'about:blank';
    return app;
  }
  const base = await appBaseUrl();
  const id = await invoke('app_register', { html: doc, allowNetwork: !!app.allowNetwork });
  app.id = id;
  app.url = `${base}${id}`;
  return app;
}

async function updateBackendHtml(app) {
  const doc = buildRenderedDoc(app, 'inline');
  if (!isTauri) {
    if (app.blobUrl) URL.revokeObjectURL(app.blobUrl);
    app.blobUrl = typeof URL !== 'undefined' && URL.createObjectURL
      ? URL.createObjectURL(new Blob([doc], { type: 'text/html' }))
      : null;
    app.url = app.blobUrl || 'about:blank';
    return;
  }
  await invoke('app_update', { id: app.id, html: doc, allowNetwork: !!app.allowNetwork });
}

function unregisterBackendHtml(app) {
  if (app.blobUrl) {
    try { URL.revokeObjectURL(app.blobUrl); } catch { /* ignore */ }
    app.blobUrl = null;
  }
  if (isTauri && app.id) {
    invoke('app_remove', { id: app.id }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Host message handling (JSON-RPC 2.0 over postMessage)

function findEntryBySource(source) {
  if (!source) return null;
  for (const entry of mountedFrames) {
    if (entry.iframe.contentWindow === source) return entry;
  }
  return null;
}

async function deliverAppMessage(app, text) {
  const b = app.agentBuffer;
  if (!b?.live || !b.agent) throw new Error('The owning agent buffer is no longer open');
  const { agentSend, askAgentBufferChoice } = await import('./agent.js');
  const mode = getVarOr('agent-app-send-mode', 'send', b);

  const insertDraft = () => {
    const start = b.readOnlyBefore?.pos ?? b.length;
    const existing = b.getText(start, b.length);
    const next = existing.trim() ? `${existing.replace(/\s+$/, '')}\n${text}` : text;
    b.replaceText(start, b.length, next, { undo: false });
    b.point.set(b.length);
    displayBuffer(b);
    b.state = 'insert';
    b.touch();
    message('Inserted message from app "%s" into draft', app.title);
  };

  const sendOrQueue = async () => {
    if (b.agent.dead || !b.agent.sessionId) {
      insertDraft();
      message('Agent disconnected; inserted app message into draft');
      return;
    }
    if (b.agent.busy) {
      b.agent.promptQueue.push(text);
      message('Queued message from app "%s" (%d waiting)', app.title, b.agent.promptQueue.length);
      b.agent.redrawNow?.();
      return;
    }
    // Fire without blocking the postMessage response on the whole LLM turn.
    agentSend(b, text).catch((e) => message('App message failed: %s', e.message ?? e));
  };

  if (mode === 'draft') {
    insertDraft();
    return { action: 'draft' };
  }
  if (mode === 'ask') {
    const preview = text.length > 160 ? `${text.slice(0, 157)}…` : text;
    const choice = await askAgentBufferChoice(b, {
      title: `App message (${app.title})`,
      prompt: `Send this message from "${app.title}" to ${b.agent.label}?\n${preview}`,
      options: [
        { value: 'send', label: 'Send to agent', description: b.agent.busy ? 'Queues behind current turn' : 'Starts a new turn' },
        { value: 'draft', label: 'Put in draft', description: 'Review and edit before sending' },
        { value: 'cancel', label: 'Cancel', description: 'Discard this message' },
      ],
      kind: 'app-message',
      summaryLabel: `App message (${app.title})`,
      cancelText: `Cancelled message from app: ${app.title}`,
    });
    if (choice === 'send') { await sendOrQueue(); return { action: 'sent' }; }
    if (choice === 'draft') { insertDraft(); return { action: 'draft' }; }
    return { isError: true, action: 'cancelled' };
  }
  await sendOrQueue();
  return { action: 'sent' };
}

async function handleAppToolCall(app, params) {
  const b = app.agentBuffer;
  const allow = getVarOr('agent-app-allow-tools', 'ask', b);
  const name = params?.name;
  if (!name || typeof name !== 'string') throw new Error('Missing tool name');
  if (allow === false) throw new Error('Tool calls from interactive apps are disabled (agent-app-allow-tools)');
  if (allow === 'ask') {
    if (!b?.live || !b.agent || b.agent.dead) throw new Error('Cannot confirm tool call without a live agent buffer');
    const { askAgentBufferChoice } = await import('./agent.js');
    const choice = await askAgentBufferChoice(b, {
      title: `App tool call (${app.title})`,
      prompt: `Interactive app "${app.title}" wants to call Polymer tool "${name}". Allow?`,
      options: [
        { value: 'allow', label: 'Allow once', description: `Run ${name}` },
        { value: 'deny', label: 'Deny', description: 'Block this request' },
      ],
      kind: 'app-tool',
      summaryLabel: `App tool (${name})`,
      cancelText: `Denied tool call from ${app.title}: ${name}`,
    });
    if (choice !== 'allow') throw new Error('User declined tool call');
  }
  const { handleMcpRequest } = await import('../mcp/mcp.js');
  return handleMcpRequest('tools/call', params, { agentBufferName: b?.name, source: 'app' });
}

async function onWindowMessage(ev) {
  const entry = findEntryBySource(ev.source);
  if (!entry) return;
  const { app, iframe, displayMode } = entry;
  const msg = ev.data;
  if (!isJsonRpcMessage(msg)) return;
  if (app.dead) return;

  const hasId = 'id' in msg && msg.id !== undefined;
  const reply = (res) => { if (hasId) postToFrame(entry, jsonRpcResult(msg.id, res)); };
  const fail = (code, errMsg) => { if (hasId) postToFrame(entry, jsonRpcError(msg.id, code, errMsg)); };

  try {
    switch (msg.method) {
      case 'ui/initialize': {
        const { theme, cssVars } = readHostTheme();
        const hostContext = buildHostContext({
          theme,
          cssVars,
          displayMode: displayMode === 'standalone' ? 'fullscreen' : 'inline',
        });
        reply({
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: { name: 'polymer', version: '1.0.0' },
          hostCapabilities: {
            openLinks: {},
            serverTools: {},
            updateModelContext: {},
          },
          hostContext,
        });
        break;
      }
      case 'ui/notifications/initialized':
        entry.ready = true;
        if (app.toolInput !== null && app.toolInput !== undefined) {
          postToFrame(entry, jsonRpcNotification('ui/notifications/tool-input', { arguments: app.toolInput }));
        }
        if (app.toolResult !== null && app.toolResult !== undefined) {
          postToFrame(entry, jsonRpcNotification('ui/notifications/tool-result', app.toolResult));
        }
        break;
      case 'ui/notifications/size-changed': {
        if (displayMode !== 'inline') break;
        const max = getVarOr('agent-app-max-inline-height', 640, app.agentBuffer);
        const h = validateAppHeight(msg.params?.height, { min: 48, max });
        if (h && h !== app.height) {
          app.height = h;
          iframe.style.height = `${h}px`;
        }
        break;
      }
      case 'ui/message': {
        const text = extractMessageText(msg.params).trim();
        if (!text) { reply({ isError: true }); break; }
        const res = await deliverAppMessage(app, text);
        reply(res);
        break;
      }
      case 'ui/update-model-context':
        app.modelContext = extractMessageText(msg.params);
        reply({});
        break;
      case 'ui/open-link': {
        const url = safeExternalUrl(msg.params?.url);
        if (!url) { fail(-32602, `Blocked unsupported URL: ${msg.params?.url ?? ''}`); break; }
        await openExternal(url);
        reply({});
        break;
      }
      case 'tools/call':
        reply(await handleAppToolCall(app, msg.params));
        break;
      case 'polymer/state-changed':
        app.state = msg.params?.state ?? null;
        break;
      default:
        if (hasId) fail(-32601, `Unsupported method: ${msg.method}`);
        break;
    }
  } catch (e) {
    fail(-32000, e?.message ?? String(e));
  }
}

function ensureMessageListener() {
  if (messageListenerInstalled || typeof window === 'undefined') return;
  window.addEventListener('message', onWindowMessage);
  messageListenerInstalled = true;
}

// ---------------------------------------------------------------------------
// Creating, updating, listing, closing apps

function ensureAppsList(b) {
  if (!b.agent.apps) b.agent.apps = [];
  return b.agent.apps;
}

export function findAgentApp(agentBuf, appId) {
  if (!agentBuf?.agent || !appId) return null;
  return ensureAppsList(agentBuf).find((x) => x.id === appId && !x.dead) ?? null;
}

export function listAgentApps(agentBuf) {
  if (!agentBuf?.agent) return [];
  return ensureAppsList(agentBuf).filter((x) => !x.dead);
}

/** Reload all mounted iframes for an app (e.g. after HTML update or user reload). */
export function reloadAgentApp(app) {
  if (!app || app.dead) return;
  const target = app.url || 'about:blank';
  for (const entry of mountedFrames) {
    if (entry.app !== app) continue;
    entry.ready = false;
    entry.iframe.src = `${target}${target.includes('?') ? '&' : '?'}v=${app.version}`;
  }
}

/** Create an interactive HTML app (or update in place if `appId` matches an existing one). */
export async function createAgentApp(agentBuf, {
  html,
  title = 'Interactive App',
  display = 'inline',
  height = null,
  data = null,
  result = null,
  appId = null,
} = {}) {
  if (!agentBuf?.live || !agentBuf.agent) throw userError('No live agent buffer');
  if (!getVarOr('agent-apps-enabled', true, agentBuf)) {
    throw userError('Interactive HTML apps are disabled (agent-apps-enabled is false)');
  }
  if (appId) {
    const existing = findAgentApp(agentBuf, appId);
    if (existing) {
      return updateAgentApp(existing, { html, title, data, result, height }, agentBuf);
    }
  }
  if (typeof html !== 'string' || !html.trim()) {
    throw userError('html must be a non-empty string');
  }
  ensureMessageListener();
  const maxH = getVarOr('agent-app-max-inline-height', 640, agentBuf);
  const defH = getVarOr('agent-app-default-height', 240, agentBuf);
  const initialH = validateAppHeight(height, { min: 48, max: maxH }) ?? defH;
  const app = {
    id: null,
    agentBuffer: agentBuf,
    title: String(title || 'Interactive App').slice(0, 120),
    html,
    display: display === 'standalone' || display === 'both' ? display : 'inline',
    collapsed: display === 'standalone',
    height: initialH,
    allowNetwork: !!getVarOr('agent-app-allow-network', false, agentBuf),
    toolInput: data ?? null,
    toolResult: result ?? null,
    state: null,
    modelContext: null,
    standaloneBuf: null,
    url: null,
    blobUrl: null,
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    dead: false,
  };
  await registerBackendHtml(app);
  ensureAppsList(agentBuf).push(app);
  agentBuf.agent.items.push({ type: 'app', app, collapsed: display === 'standalone' });
  agentBuf.agent.redrawNow?.();
  if (app.display === 'standalone' || app.display === 'both') {
    openAgentAppStandalone(app, { otherWindow: true });
  }
  return app;
}

/** Update an existing app's HTML and/or push reactive data/result without spawning a new card. */
export async function updateAgentApp(appOrId, { html, title, data, result, height } = {}, agentBuf = null) {
  const app = typeof appOrId === 'string'
    ? (findAgentApp(agentBuf, appOrId) ?? bufferList({ all: true }).map((b) => findAgentApp(b, appOrId)).find(Boolean))
    : appOrId;
  if (!app || app.dead) throw userError(`No live app with id "${appOrId}"`);
  let needsReload = false;
  if (typeof title === 'string' && title.trim()) {
    app.title = title.trim().slice(0, 120);
    if (app.standaloneBuf?.live && !app.standaloneBuf.userNamed) {
      renameBuffer(app.standaloneBuf, generateNewBufferName(`*app: ${app.title}*`));
    }
    for (const entry of mountedFrames) {
      if (entry.app !== app) continue;
      const titleEl = entry.iframe.closest('.agent-app-card, .agent-app-standalone')?.querySelector('.agent-app-title');
      if (titleEl) titleEl.textContent = app.title;
    }
  }
  if (data !== undefined) app.toolInput = data;
  if (result !== undefined) app.toolResult = result;
  if (height !== undefined && height !== null) {
    const maxH = getVarOr('agent-app-max-inline-height', 640, app.agentBuffer);
    const h = validateAppHeight(height, { min: 48, max: maxH });
    if (h) {
      app.height = h;
      for (const entry of mountedFrames) {
        if (entry.app === app && entry.displayMode === 'inline') entry.iframe.style.height = `${h}px`;
      }
    }
  }
  if (typeof html === 'string' && html !== app.html) {
    app.html = html;
    app.version++;
    await updateBackendHtml(app);
    needsReload = true;
  }
  app.updatedAt = Date.now();
  if (needsReload) {
    reloadAgentApp(app);
  } else {
    if (data !== undefined) broadcastToApp(app, 'ui/notifications/tool-input', { arguments: data });
    if (result !== undefined) broadcastToApp(app, 'ui/notifications/tool-result', result);
  }
  app.agentBuffer?.agent?.redrawNow?.();
  return app;
}

/** Dispose one app: unmount iframes, close standalone buffer, remove from Rust store. */
export function closeAgentApp(appOrId, agentBuf = null) {
  const app = typeof appOrId === 'string'
    ? (findAgentApp(agentBuf, appOrId) ?? bufferList({ all: true }).map((b) => findAgentApp(b, appOrId)).find(Boolean))
    : appOrId;
  if (!app || app.dead) return false;
  app.dead = true;
  broadcastToApp(app, 'ui/resource-teardown', {});
  for (const entry of [...mountedFrames]) {
    if (entry.app === app) mountedFrames.delete(entry);
  }
  disposeEmbed(`app:${app.id}`, windowList());
  if (app.standaloneBuf?.live) {
    const sb = app.standaloneBuf;
    app.standaloneBuf = null;
    sb.agentApp = null;
    replaceBufferInWindows(sb);
    killBufferInternal(sb);
  }
  unregisterBackendHtml(app);
  const owner = app.agentBuffer;
  if (owner?.agent) {
    owner.agent.apps = (owner.agent.apps ?? []).filter((x) => x !== app);
    owner.agent.items = owner.agent.items.filter((it) => !(it.type === 'app' && it.app === app));
    owner.agent.redrawNow?.();
  }
  return true;
}

/** Dispose every app belonging to an agent buffer (on kill-buffer / new-session). */
export function disposeAllAgentApps(agentBuf) {
  if (!agentBuf?.agent?.apps?.length) return;
  for (const app of [...agentBuf.agent.apps]) closeAgentApp(app, agentBuf);
}

// ---------------------------------------------------------------------------
// Inline card embed (for view.js `{ embed }` decorator)

function createSandboxIframe(app, displayMode) {
  const iframe = document.createElement('iframe');
  iframe.className = displayMode === 'inline' ? 'agent-app-frame' : 'agent-app-standalone-frame';
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.setAttribute('title', app.title);
  if (displayMode === 'inline') iframe.style.height = `${app.height}px`;
  iframe.src = app.url || 'about:blank';
  const entry = { app, iframe, displayMode, ready: false };
  mountedFrames.add(entry);
  return { iframe, entry };
}

function makeToolButton(label, title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'agent-app-btn';
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

/** Decorator payload `{ key, build, update, destroy }` for an inline app card. */
export function buildAppEmbed(app, { onToggle } = {}) {
  return {
    key: `app:${app.id}`,
    build() {
      ensureMessageListener();
      const card = document.createElement('div');
      card.className = 'agent-app-card';
      card.dataset.appId = app.id;

      const bar = document.createElement('div');
      bar.className = 'agent-app-toolbar';

      const left = document.createElement('div');
      left.className = 'agent-app-toolbar-left';
      const badge = document.createElement('span');
      badge.className = 'agent-app-badge';
      badge.textContent = 'HTML';
      const titleEl = document.createElement('span');
      titleEl.className = 'agent-app-title';
      titleEl.textContent = app.title;
      left.append(badge, titleEl);

      const right = document.createElement('div');
      right.className = 'agent-app-toolbar-right';
      right.append(
        makeToolButton('↗', 'Open in standalone buffer', () => openAgentAppStandalone(app, { otherWindow: true })),
        makeToolButton('↻', 'Reload app', () => reloadAgentApp(app)),
        makeToolButton('−', 'Collapse inline card', () => {
          onToggle?.(app);
          focusInput();
        }),
      );
      bar.append(left, right);

      const { iframe, entry } = createSandboxIframe(app, 'inline');
      card.pmAppEntry = entry;
      card.append(bar, iframe);
      return card;
    },
    update(el) {
      const titleEl = el.querySelector('.agent-app-title');
      if (titleEl && titleEl.textContent !== app.title) titleEl.textContent = app.title;
      if (el.pmAppEntry?.iframe && el.pmAppEntry.displayMode === 'inline') {
        el.pmAppEntry.iframe.style.height = `${app.height}px`;
      }
    },
    destroy(el) {
      if (el.pmAppEntry) {
        mountedFrames.delete(el.pmAppEntry);
        el.pmAppEntry = null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Standalone *app: <title>* buffer (agent-app-mode)

function renderStandaloneApp(win, el) {
  const b = win.buffer;
  const app = b.agentApp;
  if (!app || app.dead) {
    el.replaceChildren(Object.assign(document.createElement('div'), {
      className: 'agent-app-empty',
      textContent: 'This app is no longer active.',
    }));
    return;
  }
  if (el.firstChild?.dataset?.appId === app.id) {
    const titleEl = el.firstChild.querySelector('.agent-app-title');
    if (titleEl && titleEl.textContent !== app.title) titleEl.textContent = app.title;
    return;
  }
  ensureMessageListener();
  const root = document.createElement('div');
  root.className = 'agent-app-standalone';
  root.dataset.appId = app.id;

  const bar = document.createElement('div');
  bar.className = 'agent-app-toolbar agent-app-standalone-bar';

  const left = document.createElement('div');
  left.className = 'agent-app-toolbar-left';
  const badge = document.createElement('span');
  badge.className = 'agent-app-badge';
  badge.textContent = 'APP';
  const titleEl = document.createElement('span');
  titleEl.className = 'agent-app-title';
  titleEl.textContent = app.title;
  left.append(badge, titleEl);

  const right = document.createElement('div');
  right.className = 'agent-app-toolbar-right';
  right.append(
    makeToolButton('← Agent', 'Switch to owning agent buffer', () => {
      if (app.agentBuffer?.live) displayBuffer(app.agentBuffer);
      focusInput();
    }),
    makeToolButton('↻', 'Reload app', () => reloadAgentApp(app)),
    makeToolButton('×', 'Close standalone view', async () => {
      const { call } = await import('../core/registry.js');
      await call('quit-window');
      focusInput();
    }),
  );
  bar.append(left, right);

  const { iframe, entry } = createSandboxIframe(app, 'standalone');
  b.pmStandaloneEntry = entry;
  root.append(bar, iframe);
  el.replaceChildren(root);
}

/** Open (or focus) an app in a standalone `*app: <title>*` buffer. */
export function openAgentAppStandalone(app, { otherWindow = true } = {}) {
  if (!app || app.dead) throw userError('This app is no longer active');
  if (app.standaloneBuf?.live) {
    displayBuffer(app.standaloneBuf, { otherWindow });
    return app.standaloneBuf;
  }
  const b = getBufferCreate(generateNewBufferName(`*app: ${app.title}*`));
  setMajorMode(b, 'agent-app-mode');
  b.binary = true;
  b.undoEnabled = false;
  b.customRenderer = renderStandaloneApp;
  b.customPointer = true;
  b.agentApp = app;
  b.modeLineInfo = () => (app.allowNetwork ? 'HTTPS' : 'sandbox');
  app.standaloneBuf = b;
  app.agentBuffer?.agent?.redrawNow?.();
  displayBuffer(b, { otherWindow });
  return b;
}

addHook('kill-buffer-hook', function agentAppBufferKilled(b) {
  if (b.pmStandaloneEntry) {
    mountedFrames.delete(b.pmStandaloneEntry);
    b.pmStandaloneEntry = null;
  }
  if (b.agentApp?.standaloneBuf === b) {
    const app = b.agentApp;
    app.standaloneBuf = null;
    app.agentBuffer?.agent?.redrawNow?.();
  }
});

// ---------------------------------------------------------------------------
// Commands & keybindings

defcommand('agent-open-app', { doc: 'Open an interactive HTML app from the current agent buffer in a standalone buffer.' }, async () => {
  const b = currentBuffer();
  const apps = b?.agent ? listAgentApps(b) : bufferList({ all: true }).flatMap((x) => (x.agent ? listAgentApps(x) : []));
  if (!apps.length) throw userError('No interactive apps in this session');
  const app = apps.length === 1
    ? apps[0]
    : await completingRead('App: ', apps.map((a) => ({ label: a.title, value: a, annotation: a.id.slice(0, 8) })));
  return openAgentAppStandalone(app, { otherWindow: true });
});

defcommand('agent-close-app', { doc: 'Close and remove an interactive HTML app.' }, async () => {
  const b = currentBuffer();
  const apps = b?.agentApp ? [b.agentApp] : (b?.agent ? listAgentApps(b) : bufferList({ all: true }).flatMap((x) => (x.agent ? listAgentApps(x) : [])));
  if (!apps.length) throw userError('No interactive apps to close');
  const app = apps.length === 1
    ? apps[0]
    : await completingRead('Close app: ', apps.map((a) => ({ label: a.title, value: a, annotation: a.id.slice(0, 8) })));
  closeAgentApp(app, app.agentBuffer);
  message('Closed app: %s', app.title);
});

defcommand('agent-app-reload', { doc: 'Reload the interactive HTML app in this buffer.' }, () => {
  const app = currentBuffer()?.agentApp;
  if (!app) throw userError('Not an app buffer');
  reloadAgentApp(app);
  message('Reloaded %s', app.title);
});

defcommand('agent-app-focus-agent', { doc: 'Switch back to the agent buffer that created this app.' }, () => {
  const app = currentBuffer()?.agentApp;
  if (!app?.agentBuffer?.live) throw userError('Owning agent buffer is no longer open');
  displayBuffer(app.agentBuffer);
});

defineKey({ keymaps: 'agent-app-mode-map', states: 'normal' }, {
  'g r': 'agent-app-reload',
  'o': 'agent-app-focus-agent',
  'q': 'quit-window',
});
