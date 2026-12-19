import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MCP_APPS_PROTOCOL_VERSION,
  buildAppDocument,
  buildHostContext,
  extractMessageText,
  isJsonRpcMessage,
  jsonRpcError,
  jsonRpcNotification,
  jsonRpcResult,
  mapHostCssVars,
  safeExternalUrl,
  safeInlineJson,
  validateAppHeight,
} from './app-protocol.js';
import { mcpTools } from '../mcp/mcp.js';
import './apps-mcp.js';

test('mapHostCssVars maps Polymer variables onto MCP Apps standard variables', () => {
  const mapped = mapHostCssVars({
    '--bg': '#1d2021',
    '--bg-alt': '#282828',
    '--bg-hl': '#3c3836',
    '--fg': '#ebdbb2',
    '--fg-muted': '#a89984',
    '--fg-dim': '#7c6f64',
    '--accent': '#83a598',
    '--border': '#504945',
    '--font': '"JetBrains Mono", monospace',
  });
  assert.equal(mapped['--color-background-primary'], '#1d2021');
  assert.equal(mapped['--color-background-secondary'], '#282828');
  assert.equal(mapped['--color-text-primary'], '#ebdbb2');
  assert.equal(mapped['--color-text-info'], '#83a598');
  assert.equal(mapped['--color-border-primary'], '#504945');
  assert.equal(mapped['--font-mono'], '"JetBrains Mono", monospace');
});

test('buildAppDocument wraps HTML fragments with theme vars and window.polymer bridge', () => {
  const doc = buildAppDocument('<button id="go">Go</button>', {
    appId: 'abc123',
    title: 'Demo <App>',
    theme: 'light',
    cssVars: { '--bg': '#ffffff', '--fg': '#111111', '--accent': '#0969da' },
    displayMode: 'inline',
    toolInput: { count: 3, scriptBreak: '</script><script>alert(1)</script>' },
  });
  assert.match(doc, /^<!doctype html>/i);
  assert.match(doc, /data-theme="light"/);
  assert.match(doc, /<title>Demo &lt;App&gt;<\/title>/);
  assert.match(doc, /--color-background-primary: #ffffff;/);
  assert.match(doc, /id="polymer-app-bridge"/);
  assert.match(doc, /<button id="go">Go<\/button>/);
  assert.ok(!doc.includes('</script><script>alert(1)</script>'), 'embedded JSON must escape </script>');
  assert.ok(doc.includes('\\u003c/script\\u003e'));
});

test('buildAppDocument injects into full HTML documents without clobbering existing head', () => {
  const raw = '<!doctype html><html><head><title>Custom</title><style>.x{color:red}</style></head><body><h1>Hi</h1></body></html>';
  const doc = buildAppDocument(raw, { appId: 'id1', title: 'Fallback', theme: 'dark', cssVars: { '--bg': '#000' } });
  assert.match(doc, /<title>Custom<\/title>/);
  assert.match(doc, /\.x\{color:red\}/);
  assert.match(doc, /id="polymer-app-theme"/);
  assert.match(doc, /id="polymer-app-bridge"/);
  assert.match(doc, /<h1>Hi<\/h1>/);
});

test('safeInlineJson escapes script-breaking characters and line separators', () => {
  const out = safeInlineJson({ s: '</script>&\u2028\u2029' });
  assert.ok(!out.includes('<'));
  assert.ok(!out.includes('>'));
  assert.ok(!out.includes('&'));
  assert.ok(out.includes('\\u2028'));
  assert.ok(out.includes('\\u2029'));
});

test('extractMessageText supports MCP Apps ui/message payload shapes', () => {
  assert.equal(extractMessageText({ content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] }), 'hello\nworld');
  assert.equal(extractMessageText({ content: { type: 'text', text: 'single' } }), 'single');
  assert.equal(extractMessageText({ content: 'plain' }), 'plain');
  assert.equal(extractMessageText({ text: 'shorthand' }), 'shorthand');
  assert.equal(extractMessageText({ content: [{ type: 'image', data: '...' }] }), '');
  assert.equal(extractMessageText(null), '');
});

test('validateAppHeight clamps values and rejects invalid inputs', () => {
  assert.equal(validateAppHeight(20, { min: 48, max: 640 }), 48);
  assert.equal(validateAppHeight(1200, { min: 48, max: 640 }), 640);
  assert.equal(validateAppHeight(250.2, { min: 48, max: 640 }), 251);
  assert.equal(validateAppHeight(0), null);
  assert.equal(validateAppHeight(-10), null);
  assert.equal(validateAppHeight(NaN), null);
  assert.equal(validateAppHeight('abc'), null);
});

test('safeExternalUrl allows only http, https, and mailto', () => {
  assert.equal(safeExternalUrl('https://example.com/docs'), 'https://example.com/docs');
  assert.equal(safeExternalUrl('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(safeExternalUrl('mailto:dev@example.com'), 'mailto:dev@example.com');
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('java\tscript:alert(1)'), null);
  assert.equal(safeExternalUrl('file:///etc/passwd'), null);
  assert.equal(safeExternalUrl('data:text/html,<h1>x</h1>'), null);
});

test('JSON-RPC helpers produce spec-compliant messages', () => {
  assert.equal(isJsonRpcMessage(jsonRpcResult(1, { ok: true })), true);
  assert.equal(isJsonRpcMessage(jsonRpcError(2, -32601, 'nope')), true);
  assert.equal(isJsonRpcMessage(jsonRpcNotification('ui/notifications/initialized')), true);
  assert.equal(isJsonRpcMessage({ type: 'other' }), false);
  const ctx = buildHostContext({ theme: 'dark', cssVars: { '--bg': '#111' }, displayMode: 'fullscreen' });
  assert.equal(ctx.theme, 'dark');
  assert.equal(ctx.displayMode, 'fullscreen');
  assert.equal(ctx.styles.variables['--color-background-primary'], '#111');
  assert.equal(MCP_APPS_PROTOCOL_VERSION, '2026-01-26');
});

test('apps MCP registers show_html, update_html, list_apps, and close_app', () => {
  const names = new Set(mcpTools().map((t) => t.name));
  for (const expected of ['show_html', 'update_html', 'list_apps', 'close_app']) {
    assert.ok(names.has(expected), `missing MCP tool ${expected}`);
  }
});
