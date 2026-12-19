// MCP tools for agent-generated and agent-edited diagrams in draw-mode.
//
// Tools registered:
//   draw_get_scene       inspect an open draw buffer's .pdraw scene
//   draw_set_scene       create or replace a diagram in a live draw buffer
//   draw_add_elements    append elements (with `from`/`to` arrow binding shorthand)
//   draw_update_elements patch existing elements by id
//   draw_delete_elements remove elements by id (clearing dangling bindings)
//   draw_export_svg      export a draw buffer to SVG text or write an .svg file

import { defineMcpTool } from '../mcp/mcp.js';
import {
  bufferList, getBuffer, getBufferCreate, generateNewBufferName, currentBuffer, findBufferVisiting,
} from '../core/buffer.js';
import { setMajorMode } from '../core/modes.js';
import { selectedWindow, setWindowBuffer, displayBuffer } from '../core/window.js';
import { expandFileName, writeTextFile, abbreviateFileName } from '../core/files.js';

import {
  createElement, cloneData, LINEAR_TYPES, SHAPE_TYPES, readThemePalette,
} from './schema.js';
import { updateBoundConnectors } from './geometry.js';
import { measureTextBox } from './canvas.js';
import { sceneToSvg } from './svg.js';

const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const num = (description) => ({ type: 'number', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required });

const ELEMENT_SPEC_DESC = 'Element objects. Types: rect, diamond, ellipse, line, arrow, freedraw, text. '
  + 'Shapes take { id?, type, x, y, w, h, label?, stroke?, fill?, fillStyle?, strokeWidth?, strokeStyle?, roughness?, roundness?, fontSize?, fontFamily? }. '
  + 'Arrows/lines take { id?, type, x?, y?, points?, from?, to?, label?, startArrow?, endArrow?, stroke?, strokeStyle? } — passing `from` and/or `to` (element IDs) automatically binds and routes endpoints to those shapes. '
  + 'Text takes { id?, type: "text", x, y, text, fontSize?, fontFamily?, stroke? }. '
  + 'Semantic theme colors: fg, muted, accent, green, yellow, orange, red, purple, cyan, bg-alt, bg-hl, transparent (or any #hex).';

/**
 * Convert an agent-supplied element spec into a normalized draw element,
 * expanding `from` / `to` shorthand into `startBinding` / `endBinding` and auto-sizing text.
 */
export function normalizeMcpElement(spec, palette = null) {
  if (!spec || typeof spec !== 'object') throw new Error('Each element must be an object');
  const raw = { ...spec };
  const fromId = typeof raw.from === 'string' && raw.from ? raw.from : null;
  const toId = typeof raw.to === 'string' && raw.to ? raw.to : null;
  delete raw.from;
  delete raw.to;

  if (LINEAR_TYPES.has(raw.type)) {
    if (fromId && !raw.startBinding) raw.startBinding = { elementId: fromId, anchor: raw.fromAnchor ?? 'auto', gap: 4 };
    if (toId && !raw.endBinding) raw.endBinding = { elementId: toId, anchor: raw.toAnchor ?? 'auto', gap: 4 };
    delete raw.fromAnchor;
    delete raw.toAnchor;
    if (!Array.isArray(raw.points) || raw.points.length < 2) {
      raw.points = [[0, 0], [100, 0]];
    }
  }

  if (SHAPE_TYPES.has(raw.type)) {
    if (!Number.isFinite(raw.w)) raw.w = 160;
    if (!Number.isFinite(raw.h)) raw.h = 72;
  }

  if (raw.type === 'text') {
    const dims = measureTextBox(raw.text ?? '', raw.fontSize ?? 18, raw.fontFamily ?? 'hand', palette);
    if (!Number.isFinite(raw.w)) raw.w = dims.w;
    if (!Number.isFinite(raw.h)) raw.h = dims.h;
  }

  return createElement(raw.type, raw);
}

/** Find an existing draw buffer by name/path, or current / first open draw buffer. */
function findDrawBuffer({ buffer, path } = {}) {
  if (path) {
    const b = findBufferVisiting(expandFileName(path));
    if (!b) throw new Error(`No open buffer visits ${path}`);
    if (b.mode !== 'draw-mode' || !b.draw) throw new Error(`Buffer ${b.name} is not in draw-mode`);
    return b;
  }
  if (buffer) {
    const b = getBuffer(buffer);
    if (!b) throw new Error(`No buffer named ${buffer}`);
    if (b.mode !== 'draw-mode' || !b.draw) throw new Error(`Buffer ${b.name} is not in draw-mode`);
    return b;
  }
  const cur = currentBuffer();
  if (cur?.mode === 'draw-mode' && cur.draw) return cur;
  const any = bufferList({ all: true }).find((b) => b.mode === 'draw-mode' && b.draw);
  if (any) return any;
  throw new Error('No open draw-mode buffer (pass title/path to draw_set_scene to create one)');
}

/** Find or create a draw buffer for write operations. */
function ensureDrawBuffer({ buffer, path, title, display = true } = {}) {
  let b = null;
  if (path) {
    const abs = expandFileName(path);
    b = findBufferVisiting(abs);
    if (!b) {
      const name = abs.split('/').pop() || 'diagram.pdraw';
      b = getBufferCreate(generateNewBufferName(name));
      b.file = abs;
      setMajorMode(b, 'draw-mode');
    } else if (b.mode !== 'draw-mode') {
      setMajorMode(b, 'draw-mode');
    }
  } else if (buffer) {
    b = getBuffer(buffer);
    if (!b) {
      b = getBufferCreate(buffer);
      setMajorMode(b, 'draw-mode');
    } else if (b.mode !== 'draw-mode') {
      setMajorMode(b, 'draw-mode');
    }
  } else if (title) {
    const name = title.startsWith('*') ? title : `*draw: ${title}*`;
    b = getBuffer(name) ?? getBufferCreate(name);
    if (b.mode !== 'draw-mode') setMajorMode(b, 'draw-mode');
  } else {
    const cur = currentBuffer();
    if (cur?.mode === 'draw-mode' && cur.draw) {
      b = cur;
    } else {
      b = getBufferCreate(generateNewBufferName('*draw*'));
      setMajorMode(b, 'draw-mode');
    }
  }

  if (display && typeof selectedWindow === 'function') {
    try {
      const cur = currentBuffer();
      if (cur !== b) {
        if (typeof displayBuffer === 'function') displayBuffer(b, { otherWindow: true });
        else setWindowBuffer(selectedWindow(), b);
      }
    } catch {
      // Headless / test environment without windows.
    }
  }
  return b;
}

/** Register all `draw_*` MCP tools. `hooks`: `{ markDirty, redraw, fitView }`. */
export function registerDrawMcpTools(hooks) {
  defineMcpTool('draw_get_scene', {
    description: 'Read the .pdraw scene (view and elements) from an open draw-mode buffer.',
    inputSchema: schema({
      buffer: str('Draw buffer name (default: current or first open draw buffer)'),
      path: str('File path of an open .pdraw buffer'),
    }),
    handler: ({ buffer, path } = {}) => {
      const b = findDrawBuffer({ buffer, path });
      const { view, elements } = b.draw.scene;
      return {
        buffer: b.name,
        file: b.file ? abbreviateFileName(b.file) : null,
        modified: !!b.modified,
        view: cloneData(view),
        elementCount: elements.length,
        elements: cloneData(elements),
      };
    },
  });

  defineMcpTool('draw_set_scene', {
    description: 'Create or replace a diagram in a live Polymer draw-mode buffer. Supports `from`/`to` element ID shorthand on arrows/lines for automatic shape binding.',
    inputSchema: schema({
      buffer: str('Existing or new buffer name (optional)'),
      path: str('File path for a .pdraw file (optional)'),
      title: str('Short diagram title used to name a new *draw: <title>* buffer (optional)'),
      elements: { type: 'array', description: ELEMENT_SPEC_DESC, items: { type: 'object' } },
      view: { type: 'object', description: 'Optional view overrides ({ grid, gridSize, snap, x, y, zoom })' },
      fit: bool('Fit diagram to window after updating (default: true)'),
      display: bool('Show the draw buffer in a window (default: true)'),
    }, ['elements']),
    handler: ({ buffer, path, title, elements = [], view, fit = true, display = true }) => {
      const b = ensureDrawBuffer({ buffer, path, title, display });
      const st = b.draw;
      st.history.record(st.scene.elements, st.selection);
      const created = elements.map((spec) => normalizeMcpElement(spec, st.palette));
      updateBoundConnectors(created, null);
      st.scene.elements = created;
      if (view && typeof view === 'object') Object.assign(st.scene.view, view);
      st.selection = new Set();
      if (fit) {
        st.needsFit = true;
        hooks.fitView?.(b);
      }
      hooks.markDirty(b);
      hooks.redraw(b);
      return {
        buffer: b.name,
        file: b.file ? abbreviateFileName(b.file) : null,
        elementCount: created.length,
        ids: created.map((e) => e.id),
      };
    },
  });

  defineMcpTool('draw_add_elements', {
    description: 'Append shapes, text, lines, or bound arrows (`from`/`to`) to a live draw-mode buffer.',
    inputSchema: schema({
      buffer: str('Target draw buffer name (optional)'),
      path: str('File path of target .pdraw buffer (optional)'),
      title: str('Title if creating a new buffer (optional)'),
      elements: { type: 'array', description: ELEMENT_SPEC_DESC, items: { type: 'object' } },
      fit: bool('Fit diagram to window after adding (default: false)'),
      display: bool('Show the draw buffer in a window (default: true)'),
    }, ['elements']),
    handler: ({ buffer, path, title, elements = [], fit = false, display = true }) => {
      const b = ensureDrawBuffer({ buffer, path, title, display });
      const st = b.draw;
      st.history.record(st.scene.elements, st.selection);
      const added = elements.map((spec) => normalizeMcpElement(spec, st.palette));
      st.scene.elements.push(...added);
      updateBoundConnectors(st.scene.elements, null);
      if (fit) {
        st.needsFit = true;
        hooks.fitView?.(b);
      }
      hooks.markDirty(b);
      hooks.redraw(b);
      return {
        buffer: b.name,
        addedIds: added.map((e) => e.id),
        elementCount: st.scene.elements.length,
      };
    },
  });

  defineMcpTool('draw_update_elements', {
    description: 'Update existing elements in a draw-mode buffer by id (position, size, label, text, style, bindings). Connected arrows follow moved/resized shapes automatically.',
    inputSchema: schema({
      buffer: str('Target draw buffer name (optional)'),
      path: str('File path of target .pdraw buffer (optional)'),
      updates: {
        type: 'array',
        description: 'Array of { id, ...fieldsToUpdate } patches',
        items: { type: 'object', properties: { id: str('Element id') }, required: ['id'] },
      },
    }, ['updates']),
    handler: ({ buffer, path, updates = [] }) => {
      const b = findDrawBuffer({ buffer, path });
      const st = b.draw;
      const byId = new Map(st.scene.elements.map((e) => [e.id, e]));
      const updatedIds = [];
      const notFound = [];
      const movedShapes = new Set();

      const valid = updates.filter((u) => {
        if (!u?.id || !byId.has(u.id)) {
          if (u?.id) notFound.push(u.id);
          return false;
        }
        return true;
      });
      if (!valid.length) return { buffer: b.name, updatedIds, notFound };

      st.history.record(st.scene.elements, st.selection);
      for (const patch of valid) {
        const el = byId.get(patch.id);
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'id' || k === 'type') continue;
          if (k === 'from' && LINEAR_TYPES.has(el.type)) {
            el.startBinding = v ? { elementId: v, anchor: 'auto', gap: 4 } : null;
          } else if (k === 'to' && LINEAR_TYPES.has(el.type)) {
            el.endBinding = v ? { elementId: v, anchor: 'auto', gap: 4 } : null;
          } else {
            el[k] = v;
          }
        }
        if (el.type === 'text' && (patch.text !== undefined || patch.fontSize !== undefined || patch.fontFamily !== undefined)) {
          const dims = measureTextBox(el.text, el.fontSize, el.fontFamily, st.palette);
          if (patch.w === undefined) el.w = dims.w;
          if (patch.h === undefined) el.h = dims.h;
        }
        if (SHAPE_TYPES.has(el.type)) movedShapes.add(el.id);
        updatedIds.push(el.id);
      }

      updateBoundConnectors(st.scene.elements, movedShapes.size ? movedShapes : null);
      hooks.markDirty(b);
      hooks.redraw(b);
      return { buffer: b.name, updatedIds, notFound };
    },
  });

  defineMcpTool('draw_delete_elements', {
    description: 'Delete elements by id from a draw-mode buffer (and clear any arrow bindings pointing to them).',
    inputSchema: schema({
      buffer: str('Target draw buffer name (optional)'),
      path: str('File path of target .pdraw buffer (optional)'),
      ids: { type: 'array', description: 'Element IDs to remove', items: { type: 'string' } },
    }, ['ids']),
    handler: ({ buffer, path, ids = [] }) => {
      const b = findDrawBuffer({ buffer, path });
      const st = b.draw;
      const toRemove = new Set(ids);
      const deletedIds = st.scene.elements.filter((e) => toRemove.has(e.id)).map((e) => e.id);
      if (!deletedIds.length) return { buffer: b.name, deletedIds, elementCount: st.scene.elements.length };

      st.history.record(st.scene.elements, st.selection);
      const removedSet = new Set(deletedIds);
      st.scene.elements = st.scene.elements.filter((e) => !removedSet.has(e.id));
      for (const el of st.scene.elements) {
        if (el.startBinding && removedSet.has(el.startBinding.elementId)) el.startBinding = null;
        if (el.endBinding && removedSet.has(el.endBinding.elementId)) el.endBinding = null;
      }
      for (const id of removedSet) st.selection.delete(id);
      hooks.markDirty(b);
      hooks.redraw(b);
      return { buffer: b.name, deletedIds, elementCount: st.scene.elements.length };
    },
  });

  defineMcpTool('draw_export_svg', {
    description: 'Export a draw-mode buffer to standalone SVG markup, or write it directly to an output .svg path.',
    inputSchema: schema({
      buffer: str('Target draw buffer name (optional)'),
      path: str('File path of target .pdraw buffer (optional)'),
      outputPath: str('If given, write the SVG to this file path instead of returning raw SVG text'),
      background: bool('Include solid background rect (default: true)'),
      padding: num('Padding around diagram in px (default: 24)'),
    }),
    handler: async ({ buffer, path, outputPath, background = true, padding = 24 } = {}) => {
      const b = findDrawBuffer({ buffer, path });
      const pal = b.draw.palette ?? readThemePalette(typeof document !== 'undefined' ? document.documentElement : null);
      const svg = sceneToSvg(b.draw.scene, { palette: pal, background, padding });
      if (outputPath) {
        const abs = expandFileName(outputPath);
        await writeTextFile(abs, svg, false);
        return { buffer: b.name, outputPath: abbreviateFileName(abs), bytes: svg.length };
      }
      return svg;
    },
  });
}
