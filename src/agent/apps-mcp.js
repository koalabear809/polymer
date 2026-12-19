// MCP tools for interactive HTML apps in agent buffers (MCP Apps–style).
//
// Tools registered:
//   show_html     render an interactive HTML app inline, in a standalone buffer, or both
//   update_html   update an existing app's HTML and/or push reactive data/result updates
//   list_apps     list live interactive apps in the calling agent buffer
//   close_app     close and dispose an interactive app by ID

import { defineMcpTool, resolveMcpAgentBuffer } from '../mcp/mcp.js';
import {
  createAgentApp, updateAgentApp, listAgentApps, closeAgentApp,
} from './apps.js';

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const obj = (description) => ({ type: 'object', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required });

function requireAgentBuffer(context) {
  const b = resolveMcpAgentBuffer(context);
  if (!b?.live || !b.agent) {
    throw new Error('No live agent buffer found to display the HTML app');
  }
  return b;
}

defineMcpTool('show_html', {
  description: 'Display an interactive HTML app (dashboard, form, chart, calculator, visual walkthrough, preview) in the agent buffer inside a sandboxed iframe. '
    + 'Inline <script>, <style>, SVG, and Canvas work out of the box (offline sandbox by default). '
    + 'Polymer theme CSS variables (--bg, --fg, --accent, --border, --font, --font-sans, plus MCP Apps --color-background-*/--color-text-* vars) are automatically injected and kept live when the user switches themes. '
    + 'A window.polymer helper is available inside the app: polymer.send(text) replies to you in the chat, polymer.openLink(url) opens external links, polymer.callTool(name, args) calls Polymer MCP tools (subject to user policy), polymer.setState(obj) persists state, polymer.toolInput/toolResult hold data/result, and polymer.on("input"|"result"|"theme", fn) listens for live updates. '
    + 'Standard MCP Apps JSON-RPC 2.0 over postMessage (ui/initialize, ui/message, ui/open-link, ui/notifications/*) is also supported.',
  inputSchema: schema({
    html: str('HTML fragment or full <!doctype html> document. Scripts, styles, SVG, and Canvas are allowed.'),
    title: str('Short human-readable title shown in the card header and standalone buffer name.'),
    display: {
      type: 'string',
      enum: ['inline', 'standalone', 'both'],
      description: 'Where to render the app: "inline" card in the transcript (default; user can pop out with ↗), "standalone" *app: <title>* buffer beside the chat, or "both".',
    },
    height: int('Initial inline card height in pixels (auto-resized to content height once loaded).'),
    data: obj('Optional JSON payload exposed as window.polymer.toolInput and sent via ui/notifications/tool-input.'),
    result: obj('Optional JSON result exposed as window.polymer.toolResult and sent via ui/notifications/tool-result.'),
    appId: str('Optional existing appId to update in place instead of creating a new card.'),
  }, ['html']),
  handler: async (args, context) => {
    const b = requireAgentBuffer(context);
    const app = await createAgentApp(b, {
      html: args.html,
      title: args.title || 'Interactive App',
      display: args.display || 'inline',
      height: args.height ?? null,
      data: args.data ?? null,
      result: args.result ?? null,
      appId: args.appId ?? null,
    });
    return {
      appId: app.id,
      title: app.title,
      display: app.display,
      buffer: b.name,
      standaloneBuffer: app.standaloneBuf?.name ?? null,
      note: 'Use update_html with this appId to push live data/result updates (no reload) or replace the HTML.',
    };
  },
});

defineMcpTool('update_html', {
  description: 'Update an existing interactive HTML app by appId. Passing only `data` and/or `result` pushes a live ui/notifications/tool-input or tool-result update without reloading the iframe. Passing `html` replaces the document in place.',
  inputSchema: schema({
    appId: str('ID returned by show_html or list_apps.'),
    html: str('Optional new HTML document or fragment (reloads the app iframe while keeping persisted state).'),
    title: str('Optional new title.'),
    data: obj('Optional JSON payload pushed live via ui/notifications/tool-input.'),
    result: obj('Optional JSON payload pushed live via ui/notifications/tool-result.'),
    height: int('Optional inline card height in pixels.'),
  }, ['appId']),
  handler: async (args, context) => {
    const b = resolveMcpAgentBuffer(context);
    const app = await updateAgentApp(args.appId, {
      html: args.html,
      title: args.title,
      data: args.data,
      result: args.result,
      height: args.height,
    }, b);
    return {
      appId: app.id,
      title: app.title,
      version: app.version,
      reloaded: typeof args.html === 'string',
    };
  },
});

defineMcpTool('list_apps', {
  description: 'List live interactive HTML apps in the calling agent buffer.',
  handler: (_args, context) => {
    const b = requireAgentBuffer(context);
    return listAgentApps(b).map((app) => ({
      appId: app.id,
      title: app.title,
      display: app.display,
      height: app.height,
      version: app.version,
      standaloneBuffer: app.standaloneBuf?.name ?? null,
      allowNetwork: app.allowNetwork,
      createdAt: new Date(app.createdAt).toISOString(),
      updatedAt: new Date(app.updatedAt).toISOString(),
    }));
  },
});

defineMcpTool('close_app', {
  description: 'Close and remove an interactive HTML app by appId.',
  inputSchema: schema({
    appId: str('ID of the app to close.'),
  }, ['appId']),
  handler: ({ appId }, context) => {
    const b = resolveMcpAgentBuffer(context);
    const closed = closeAgentApp(appId, b);
    if (!closed) throw new Error(`No live app with id "${appId}"`);
    return { appId, closed: true };
  },
});
