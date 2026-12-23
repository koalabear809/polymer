// MCP tools for inline draw-mode diagram cards in agent buffers.
//
// Tools registered:
//   show_diagram    embed a new or existing draw-mode diagram inline in the chat
//   update_diagram  replace elements, title, or height of an inline diagram card
//   list_diagrams   list live inline diagrams in the calling agent buffer
//   close_diagram   remove an inline diagram card from the chat

import { defineMcpTool, resolveMcpAgentBuffer } from '../mcp/mcp.js';
import { normalizeMcpElement } from '../draw/mcp.js';
import {
  createAgentDiagram, updateAgentDiagram, listAgentDiagrams, closeAgentDiagram,
} from './draw-embed.js';

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required });

const ELEMENT_SPEC_DESC = 'Draw-mode elements. Types: rect, diamond, ellipse, line, arrow, freedraw, text. '
  + 'Shapes: { id?, type, x, y, w, h, label?, stroke?, fill?, fillStyle?, strokeWidth?, strokeStyle?, roughness?, roundness?, fontSize?, fontFamily? }. '
  + 'Arrows/lines: { id?, type, x?, y?, points?, from?, to?, label?, startArrow?, endArrow?, stroke?, strokeStyle? } (`from`/`to` auto-bind to shape IDs). '
  + 'Text: { id?, type: "text", x, y, text, fontSize?, fontFamily?, stroke? }. '
  + 'Theme colors: fg, muted, accent, green, yellow, orange, red, purple, cyan, bg-alt, bg-hl, transparent (or any #hex).';

function requireAgentBuffer(context) {
  const b = resolveMcpAgentBuffer(context);
  if (!b?.live || !b.agent) {
    throw new Error('No live agent buffer found to display the diagram');
  }
  return b;
}

defineMcpTool('show_diagram', {
  description: 'Display a live draw-mode diagram card inline inside the agent chat buffer (and optionally in a standalone draw-mode window). '
    + 'Users can pan, Ctrl/Cmd-wheel zoom, fit, or click ↗ to edit it in full draw-mode. '
    + 'Pass `elements` to create/populate a diagram, or pass `buffer`/`path` to embed an existing .pdraw/draw-mode buffer.',
  inputSchema: schema({
    title: str('Short title for the diagram card.'),
    elements: { type: 'array', description: ELEMENT_SPEC_DESC, items: { type: 'object' } },
    buffer: str('Optional existing draw-mode buffer name to embed or populate.'),
    path: str('Optional .pdraw file path to embed or populate.'),
    height: int('Inline card height in pixels (default: 320).'),
    display: {
      type: 'string',
      enum: ['inline', 'standalone', 'both'],
      description: 'Where to show the diagram: "inline" (default), "standalone" draw-mode buffer, or "both".',
    },
    diagramId: str('Optional existing diagramId to update in place.'),
  }),
  handler: (args = {}, context) => {
    const b = requireAgentBuffer(context);
    if (!Array.isArray(args.elements) && !args.buffer && !args.path && !args.diagramId) {
      throw new Error('Pass `elements` or an existing `buffer`/`path` to show_diagram');
    }
    const diagram = createAgentDiagram(b, { ...args, normalize: normalizeMcpElement });
    const els = diagram.drawBuf?.draw?.scene?.elements ?? [];
    return {
      diagramId: diagram.id,
      title: diagram.title,
      buffer: diagram.drawBuf?.name ?? null,
      elementCount: els.length,
      ids: els.map((e) => e.id),
      note: 'Use update_diagram with this diagramId to replace the scene, or call draw_add_elements/draw_update_elements/draw_delete_elements/draw_export_svg with `buffer`.',
    };
  },
});

defineMcpTool('update_diagram', {
  description: 'Update an inline draw-mode diagram card by diagramId (replace elements, change title, or resize height).',
  inputSchema: schema({
    diagramId: str('ID returned by show_diagram or list_diagrams.'),
    elements: { type: 'array', description: ELEMENT_SPEC_DESC, items: { type: 'object' } },
    title: str('Optional new title.'),
    height: int('Optional inline card height in pixels.'),
    fit: bool('Re-fit diagram to card viewport (default: true when replacing elements).'),
  }, ['diagramId']),
  handler: (args, context) => {
    const b = resolveMcpAgentBuffer(context);
    const diagram = updateAgentDiagram(args.diagramId, { ...args, normalize: normalizeMcpElement }, b);
    return {
      diagramId: diagram.id,
      title: diagram.title,
      buffer: diagram.drawBuf?.name ?? null,
      version: diagram.version,
      elementCount: diagram.drawBuf?.draw?.scene?.elements?.length ?? 0,
    };
  },
});

defineMcpTool('list_diagrams', {
  description: 'List live inline draw-mode diagrams in the calling agent buffer.',
  handler: (_args, context) => {
    const b = requireAgentBuffer(context);
    return listAgentDiagrams(b).map((d) => ({
      diagramId: d.id,
      title: d.title,
      buffer: d.drawBuf?.name ?? null,
      height: d.height,
      version: d.version,
      elementCount: d.drawBuf?.draw?.scene?.elements?.length ?? 0,
    }));
  },
});

defineMcpTool('close_diagram', {
  description: 'Remove an inline draw-mode diagram card from the chat by diagramId.',
  inputSchema: schema({
    diagramId: str('ID of the diagram card to close.'),
  }, ['diagramId']),
  handler: ({ diagramId }, context) => {
    const b = resolveMcpAgentBuffer(context);
    const closed = closeAgentDiagram(diagramId, b);
    if (!closed) throw new Error(`No live diagram with id "${diagramId}"`);
    return { diagramId, closed: true };
  },
});
