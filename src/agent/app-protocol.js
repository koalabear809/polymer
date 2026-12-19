// Pure MCP Apps protocol helpers and HTML document builder for interactive agent apps.
//
// Zero DOM or Tauri dependencies so it can be unit-tested directly with `node --test`.
// Speaks JSON-RPC 2.0 over postMessage using the MCP Apps (`ui/*`) protocol alongside a
// lightweight `window.polymer` convenience helper for agent-authored HTML.

export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

export const POLYMER_THEME_VARS = [
  '--bg', '--bg-alt', '--bg-hl', '--bg-sel',
  '--fg', '--fg-dim', '--fg-muted',
  '--accent', '--accent-2', '--match', '--error', '--green', '--yellow', '--cyan',
  '--border', '--font', '--font-size', '--line-height', '--font-prose', '--color-scheme',
];

/** Map Polymer theme CSS vars onto standard MCP Apps CSS custom properties. */
export function mapHostCssVars(vars = {}) {
  const out = {};
  for (const k of POLYMER_THEME_VARS) {
    if (vars[k]) out[k] = String(vars[k]);
  }
  const set = (dst, src) => { if (src && !out[dst]) out[dst] = src; };
  set('--color-background-primary', out['--bg']);
  set('--color-background-secondary', out['--bg-alt']);
  set('--color-background-tertiary', out['--bg-hl']);
  set('--color-background-inverse', out['--fg']);
  set('--color-background-ghost', 'transparent');
  set('--color-text-primary', out['--fg']);
  set('--color-text-secondary', out['--fg-muted']);
  set('--color-text-tertiary', out['--fg-dim']);
  set('--color-text-inverse', out['--bg']);
  set('--color-text-info', out['--accent']);
  set('--color-text-success', out['--green']);
  set('--color-text-warning', out['--yellow']);
  set('--color-text-danger', out['--error']);
  set('--color-border-primary', out['--border'] || out['--bg-hl']);
  set('--color-border-secondary', out['--bg-sel'] || out['--bg-hl']);
  set('--color-ring-primary', out['--accent']);
  set('--font-sans', out['--font-prose'] || 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif');
  set('--font-mono', out['--font'] || 'ui-monospace, SFMono-Regular, Menlo, monospace');
  return out;
}

/** Build the standard MCP Apps `hostContext` object for ui/initialize and updates. */
export function buildHostContext({
  theme = 'dark',
  cssVars = {},
  displayMode = 'inline',
  availableDisplayModes = ['inline', 'fullscreen'],
  containerDimensions = null,
} = {}) {
  const variables = mapHostCssVars(cssVars);
  const ctx = {
    theme: theme === 'light' ? 'light' : 'dark',
    displayMode,
    availableDisplayModes,
    styles: { variables },
    platform: 'desktop',
  };
  if (containerDimensions) ctx.containerDimensions = containerDimensions;
  return ctx;
}

/** Safe JSON serialization for embedding inside a `<script>` tag. */
export function safeInlineJson(value) {
  return JSON.stringify(value === undefined ? null : value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Build CSS declarations block for theme variables (escaping braces/semicolons conservatively). */
export function renderCssVars(vars = {}) {
  return Object.entries(vars)
    .filter(([k, v]) => /^--[a-z0-9-]+$/i.test(k) && v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `  ${k}: ${String(v).replace(/[;<>{}]/g, '')};`)
    .join('\n');
}

export function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

export function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message: String(message ?? 'Error') } };
}

export function jsonRpcNotification(method, params = {}) {
  return { jsonrpc: '2.0', method, params };
}

export function isJsonRpcMessage(data) {
  return !!data && typeof data === 'object' && data.jsonrpc === '2.0' && (typeof data.method === 'string' || 'id' in data);
}

/** Clamp an app-reported height to safe pixel bounds for inline cards. */
export function validateAppHeight(height, { min = 48, max = 640 } = {}) {
  const n = Number(height);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(min, Math.min(max, Math.ceil(n)));
}

/** Allow only safe external link schemes (http, https, mailto). */
export function safeExternalUrl(url) {
  if (typeof url !== 'string') return null;
  const cleaned = url.replace(/[\x00-\x20\x7f]/g, '');
  return /^(https?:|mailto:)/i.test(cleaned) ? cleaned : null;
}

/**
 * Extract plain text from an MCP Apps `ui/message` payload.
 * Accepts `{ content: [{ type: 'text', text }] }`, `{ content: { type: 'text', text } }`,
 * `{ content: 'string' }`, or `{ text: 'string' }`.
 */
export function extractMessageText(params) {
  if (!params || typeof params !== 'object') return '';
  if (typeof params.text === 'string') return params.text;
  const c = params.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((block) => (typeof block === 'string' ? block : (block?.type === 'text' ? String(block.text ?? '') : '')))
      .filter(Boolean)
      .join('\n');
  }
  if (c && typeof c === 'object' && typeof c.text === 'string') return c.text;
  return '';
}

/** Escape minimal HTML characters for `<title>`. */
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Build the inline bootstrap script injected into every sandboxed HTML app.
 * Exposes `window.polymer` and stays compatible with standard `@modelcontextprotocol/ext-apps`.
 */
function buildBridgeScript(boot) {
  return `<script id="polymer-app-bridge">
(function () {
  var boot = ${safeInlineJson(boot)};
  var nextId = 1;
  var pending = Object.create(null);
  var listeners = Object.create(null);
  var initialized = false;
  var initSent = false;
  var lastHeight = 0;
  var resizeTimer = null;

  function applyVars(vars) {
    if (!vars || typeof vars !== 'object') return;
    var root = document.documentElement;
    for (var k in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, k) && /^--[a-z0-9-]+$/i.test(k)) {
        root.style.setProperty(k, String(vars[k]));
      }
    }
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme) {
      document.documentElement.dataset.theme = ctx.theme;
      polymer.theme = ctx.theme;
    }
    if (ctx.styles && ctx.styles.variables) {
      applyVars(ctx.styles.variables);
      polymer.cssVars = Object.assign({}, polymer.cssVars, ctx.styles.variables);
    }
    if (ctx.displayMode) polymer.displayMode = ctx.displayMode;
    emit('host-context', ctx);
    emit('theme', { theme: polymer.theme, variables: polymer.cssVars });
  }

  function emit(event, payload) {
    var list = listeners[event];
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      try { list[i](payload); } catch (e) { console.error('[polymer-app]', e); }
    }
  }

  function post(msg) {
    window.parent.postMessage(msg, '*');
  }

  function request(method, params) {
    var id = 'p_' + (nextId++);
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      if (method === 'ui/initialize') initSent = true;
      post({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
    });
  }

  function notify(method, params) {
    post({ jsonrpc: '2.0', method: method, params: params || {} });
  }

  function measureAndSendHeight(force) {
    if (polymer.displayMode !== 'inline') return;
    var body = document.body;
    if (!body) return;
    var h = Math.ceil(Math.max(body.scrollHeight, body.getBoundingClientRect().height));
    if (!h || (!force && Math.abs(h - lastHeight) < 2)) return;
    lastHeight = h;
    notify('ui/notifications/size-changed', { height: h });
  }

  function scheduleResize() {
    if (resizeTimer) return;
    resizeTimer = requestAnimationFrame(function () {
      resizeTimer = null;
      measureAndSendHeight(false);
    });
  }

  var polymer = {
    version: '1.0',
    appId: boot.appId,
    title: boot.title,
    displayMode: boot.displayMode || 'inline',
    theme: boot.theme || 'dark',
    cssVars: (boot.hostContext && boot.hostContext.styles && boot.hostContext.styles.variables) || {},
    toolInput: boot.toolInput,
    toolResult: boot.toolResult,
    state: boot.state,
    on: function (event, fn) {
      if (typeof fn !== 'function') return function () {};
      (listeners[event] || (listeners[event] = [])).push(fn);
      return function () {
        var list = listeners[event];
        if (!list) return;
        var idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    request: request,
    notify: notify,
    send: function (text, opts) {
      var content = (opts && opts.content) || [{ type: 'text', text: String(text == null ? '' : text) }];
      return request('ui/message', { role: 'user', content: content });
    },
    sendContext: function (text) {
      return request('ui/update-model-context', { content: [{ type: 'text', text: String(text == null ? '' : text) }] });
    },
    callTool: function (name, args) {
      return request('tools/call', { name: name, arguments: args || {} });
    },
    openLink: function (url) {
      return request('ui/open-link', { url: String(url) });
    },
    resize: function (height) {
      if (typeof height === 'number' && isFinite(height) && height > 0) {
        lastHeight = Math.ceil(height);
        notify('ui/notifications/size-changed', { height: lastHeight });
      } else {
        measureAndSendHeight(true);
      }
    },
    setState: function (next) {
      polymer.state = next;
      notify('polymer/state-changed', { state: next });
    },
  };

  Object.defineProperty(window, 'polymer', { value: polymer, writable: false, configurable: false });

  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if ('id' in msg && !msg.method) {
      var entry = pending[msg.id];
      if (!entry) return;
      delete pending[msg.id];
      if (msg.error) entry.reject(new Error(msg.error.message || 'Host error'));
      else entry.resolve(msg.result);
      return;
    }
    switch (msg.method) {
      case 'ui/notifications/tool-input':
        polymer.toolInput = msg.params && msg.params.arguments !== undefined ? msg.params.arguments : msg.params;
        emit('input', polymer.toolInput);
        break;
      case 'ui/notifications/tool-result':
        polymer.toolResult = msg.params;
        emit('result', polymer.toolResult);
        break;
      case 'ui/notifications/host-context-changed':
        applyHostContext(msg.params);
        break;
      case 'ui/resource-teardown':
        emit('teardown', msg.params || {});
        break;
    }
  });

  // Route normal external <a> clicks to the host's system browser.
  document.addEventListener('click', function (ev) {
    if (ev.defaultPrevented || ev.button !== 0 || !ev.target || !ev.target.closest) return;
    var a = ev.target.closest('a[href]');
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (/^(https?:|mailto:)/i.test(href)) {
      ev.preventDefault();
      polymer.openLink(href);
    }
  });

  function startObservers() {
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      var ro = new ResizeObserver(scheduleResize);
      ro.observe(document.body);
    }
    measureAndSendHeight(true);
    setTimeout(function () { measureAndSendHeight(false); }, 60);
    setTimeout(function () { measureAndSendHeight(false); }, 250);
  }

  function autoInit() {
    if (initialized) return;
    initialized = true;
    // Wait a tick so an ext-apps script that sends its own ui/initialize goes first.
    setTimeout(function () {
      if (!initSent) {
        request('ui/initialize', {
          protocolVersion: '${MCP_APPS_PROTOCOL_VERSION}',
          appInfo: { name: boot.title || 'polymer-app', version: '1.0.0' },
          appCapabilities: {},
        }).then(function (res) {
          if (res && res.hostContext) applyHostContext(res.hostContext);
          notify('ui/notifications/initialized', {});
        }).catch(function () {});
      }
      startObservers();
    }, 0);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInit, { once: true });
  } else {
    autoInit();
  }
  window.addEventListener('load', function () { measureAndSendHeight(false); });
})();
</script>`;
}

/**
 * Wrap an HTML fragment or full document with Polymer's theme stylesheet and MCP Apps bridge.
 * Preserves any existing `<!doctype>`, `<html>`, `<head>`, and user styles.
 */
export function buildAppDocument(html, {
  appId = '',
  title = 'App',
  theme = 'dark',
  cssVars = {},
  displayMode = 'inline',
  toolInput = null,
  toolResult = null,
  state = null,
} = {}) {
  const source = String(html ?? '');
  const hostContext = buildHostContext({ theme, cssVars, displayMode });
  const varsCss = renderCssVars(hostContext.styles.variables);

  const themeStyle = `<style id="polymer-app-theme">
:root {
${varsCss}
  color-scheme: ${hostContext.theme};
}
:where(*, *::before, *::after) { box-sizing: border-box; }
:where(html) { margin: 0; padding: 0; }
:where(body) {
  margin: 0;
  padding: 14px 16px;
  background: var(--bg, #1d2021);
  color: var(--fg, #ebdbb2);
  font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 13.5px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
:where(code, pre, kbd, samp) {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
:where(a) { color: var(--accent, #83a598); }
:where(button) {
  font: inherit;
  color: var(--fg, #ebdbb2);
  background: var(--bg-hl, #3c3836);
  border: 1px solid var(--bg-sel, #504945);
  border-radius: 6px;
  padding: 5px 12px;
  cursor: pointer;
}
:where(button:hover) { filter: brightness(1.08); }
:where(input, select, textarea) {
  font: inherit;
  color: var(--fg, #ebdbb2);
  background: var(--bg-alt, #1d2021);
  border: 1px solid var(--bg-sel, #504945);
  border-radius: 6px;
  padding: 5px 8px;
}
:where(input:focus, select:focus, textarea:focus, button:focus-visible) {
  outline: 2px solid var(--accent, #83a598);
  outline-offset: 1px;
}
</style>`;

  const bridge = buildBridgeScript({
    appId,
    title,
    theme: hostContext.theme,
    displayMode,
    hostContext,
    toolInput,
    toolResult,
    state,
  });

  const headInject = `${themeStyle}\n${bridge}`;

  // Full HTML document: inject inside <head> (or create <head> right after <html>).
  if (/^\s*<!doctype\b/i.test(source) || /<html[\s>]/i.test(source)) {
    if (/<head[\s>]/i.test(source)) {
      return source.replace(/<head([^>]*)>/i, (m) => `${m}\n${headInject}\n`);
    }
    return source.replace(/<html([^>]*)>/i, (m) => `${m}\n<head>\n${headInject}\n</head>\n`);
  }

  // HTML fragment: wrap cleanly in a minimal document shell.
  return `<!doctype html>
<html lang="en" data-theme="${hostContext.theme}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
${headInject}
</head>
<body>
${source}
</body>
</html>`;
}
