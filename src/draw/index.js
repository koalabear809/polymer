// draw-mode: Polymer-native diagramming & sketching mode (.pdraw JSON files).
//
//   SPC o d / M-x draw-new   open a new diagram buffer
//   1/v select   h hand/pan   2/r rect   3/d diamond   4/o ellipse
//   5/a arrow    6/l line     7/p draw   8/t text
//   u / C-r undo/redo   x/Del delete   y / P copy/paste   C-d duplicate
//   [ / ] z-order   g grid   S snap   K lock tool   +/-/0 zoom/fit
//   RET / i / double-click edit label   e toggle raw JSON source   q quit

import { defcommand, defvar, getVarOr, setq, addHook } from '../core/registry.js';
import { defineMajorMode, setMajorMode, majorModeInfo } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, generateNewBufferName, currentBuffer, bufferList } from '../core/buffer.js';
import { selectedWindow, setWindowBuffer, selectWindow, windowList } from '../core/window.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { scheduleRedisplay } from '../core/redisplay.js';
import {
  readTextFile, writeTextFile, writeBinaryFile, basename, dirname, extension, expandFileName, abbreviateFileName,
} from '../core/files.js';
import { writeClipboardText, writeClipboardImage } from '../core/clipboard.js';
import { readFileName } from '../commands/files.js';

import {
  DEFAULT_STYLE, cloneData, generateId, randomSeed, parseScene, serializeScene,
  readThemePalette, SHAPE_TYPES, LINEAR_TYPES,
} from './schema.js';
import {
  updateBoundConnectors, fitViewToElements, zoomAtScreenPoint,
} from './geometry.js';
import { DrawHistory } from './history.js';
import { renderCanvas, measureTextBox } from './canvas.js';
import { attachCanvasInteractions } from './tools.js';
import { createDrawUI } from './ui.js';
import { sceneToSvg, renderSceneToPng } from './svg.js';
import { registerDrawMcpTools } from './mcp.js';

defvar('draw-zoom-step', 1.2, { doc: 'Factor for each zoom in/out step in draw-mode.' });
defvar('draw-default-roughness', 1, { doc: 'Default sketch roughness for new draw-mode shapes: 0 (clean), 1 (sketch), or 2 (rough).' });

const userError = (msg) => new PolymerError('user-error', msg);

export const isDrawFile = (path) => extension(path).toLowerCase() === 'pdraw';

// Internal clipboard shared across draw buffers (supports pasting into another diagram).
let drawClipboard = [];
let pasteOffsetCount = 0;

// ---------------------------------------------------------------------------
// Buffer state & lifecycle

function createDrawState(scene) {
  const defaultRoughness = [0, 1, 2].includes(getVarOr('draw-default-roughness', 1, null))
    ? getVarOr('draw-default-roughness', 1, null)
    : 1;
  return {
    scene,
    tool: 'select',
    toolLocked: false,
    selection: new Set(),
    style: { ...DEFAULT_STYLE, roughness: defaultRoughness },
    history: new DrawHistory(150),
    marquee: null,
    bindTargetId: null,
    editingId: null,
    palette: null,
    needsFit: scene.elements.length > 0 && scene.view.x === 0 && scene.view.y === 0 && scene.view.zoom === 1,
    wasDrawBuffer: true,
  };
}

function activeStyleOf(state) {
  const firstId = state.selection.values().next().value;
  if (!firstId) return state.style;
  const el = state.scene.elements.find((e) => e.id === firstId);
  if (!el) return state.style;
  return {
    ...state.style,
    stroke: el.stroke ?? state.style.stroke,
    fill: el.fill ?? state.style.fill,
    fillStyle: el.fillStyle ?? state.style.fillStyle,
    strokeWidth: el.strokeWidth ?? state.style.strokeWidth,
    strokeStyle: el.strokeStyle ?? state.style.strokeStyle,
    roughness: el.roughness ?? state.style.roughness,
    fontSize: el.fontSize ?? state.style.fontSize,
    fontFamily: el.fontFamily ?? state.style.fontFamily,
    endArrow: el.endArrow ?? state.style.endArrow,
  };
}

function notifyDrawListeners(buf) {
  const set = buf?.drawListeners;
  if (!set) return;
  for (const fn of [...set]) {
    try { fn(buf); } catch (e) { console.error('draw listener error:', e); }
  }
}

/** Subscribe to redraws/theme updates of a draw-mode buffer (returns unsubscribe fn). */
export function addDrawListener(buf, fn) {
  if (!buf.drawListeners) buf.drawListeners = new Set();
  buf.drawListeners.add(fn);
  return () => {
    buf.drawListeners?.delete(fn);
  };
}

function redrawBuffer(buf) {
  for (const win of windowList()) {
    if (win.buffer === buf && win.drawCtl) {
      win.drawCtl.render(true);
    }
  }
  notifyDrawListeners(buf);
  buf.touch();
  scheduleRedisplay();
}

function markBufferDirty(buf) {
  buf.modified = true;
  buf.touch();
  scheduleRedisplay();
}

function syncBufferText(buf) {
  if (!buf.draw?.scene) return;
  const wasMod = buf.modified;
  buf.setText(serializeScene(buf.draw.scene));
  buf.modified = wasMod;
}

function cleanupWindowDraw(win) {
  if (!win?.drawCtl) return;
  win.drawCtl.destroy();
  win.drawCtl = null;
}

function cleanupBufferDraw(buf) {
  for (const win of windowList()) {
    if (win.buffer === buf || win.drawCtl?.buf === buf) cleanupWindowDraw(win);
  }
  buf.customRenderer = null;
  buf.customPointer = false;
  buf.onWheel = null;
  buf.onTextScale = null;
  buf.modeLineInfo = null;
  buf.revertFunction = null;
}

function initDrawBuffer(buf) {
  let scene;
  const raw = buf.getText();
  try {
    scene = parseScene(raw);
  } catch (e) {
    scene = parseScene('');
    message('draw-mode: could not parse JSON (%s); starting empty scene', e.message ?? e);
  }

  buf.undoEnabled = false;
  buf.draw = createDrawState(scene);
  buf.wasDrawBuffer = true;
  buf.customRenderer = renderDraw;
  buf.customPointer = true;

  buf.modeLineInfo = () => {
    const st = buf.draw;
    if (!st) return '';
    const v = st.scene.view;
    const count = st.scene.elements.length;
    const sel = st.selection.size;
    const flags = [v.grid ? 'grid' : null, v.snap ? 'snap' : null, st.toolLocked ? 'lock' : null].filter(Boolean);
    return `${st.tool}  ${Math.round(v.zoom * 100)}%  ${sel ? `${sel}/${count}` : count}${flags.length ? `  [${flags.join(' ')}]` : ''}`;
  };

  buf.onWheel = (e, win) => {
    if (win.drawCtl) return win.drawCtl.handleWheel(e);
    return false;
  };

  buf.onTextScale = (steps) => {
    if (steps === 0) resetZoom(buf);
    else zoomBy(buf, steps);
  };

  buf.revertFunction = async (b) => {
    if (!b.file) throw userError(`Buffer ${b.name} is not visiting a file`);
    const contents = await readTextFile(b.file);
    b.setText(contents.text);
    b.fileInfo = { crlf: contents.crlf, mtimeMs: contents.mtimeMs };
    b.modified = false;
    b.draw = createDrawState(parseScene(contents.text));
    redrawBuffer(b);
    message('Reverted %s', basename(b.file));
  };
}

defineMajorMode('draw-mode', {
  parent: 'special-mode',
  lighter: 'Draw',
  setup: initDrawBuffer,
  doc: 'Interactive diagramming & sketching mode (.pdraw). 1/v select, h pan, 2/r rect, 3/d diamond, 4/o ellipse, 5/a arrow, 6/l line, 7/p freedraw, 8/t text, e JSON source, q quit.',
});

// Register .pdraw in auto-mode-alist so both existing and new .pdraw files enter draw-mode.
{
  const alist = [...getVarOr('auto-mode-alist', [], null)];
  if (!alist.some(([, mode]) => mode === 'draw-mode')) {
    alist.push([/\.pdraw$/i, 'draw-mode']);
    setq('auto-mode-alist', alist, null);
  }
}

addHook('before-save-hook', function drawSerializeBeforeSave(buf) {
  if (buf.mode === 'draw-mode' && buf.draw) {
    syncBufferText(buf);
  }
});

addHook('change-major-mode-hook', function drawTeardownOnModeChange(buf) {
  if (buf.mode === 'draw-mode') {
    if (buf.draw) syncBufferText(buf);
    cleanupBufferDraw(buf);
    buf.readOnly = false;
  }
});

addHook('kill-buffer-hook', function drawCleanupOnKill(buf) {
  if (buf.mode === 'draw-mode' || buf.draw) cleanupBufferDraw(buf);
});

addHook('after-load-theme-hook', function drawReapplyTheme() {
  for (const buf of bufferList({ all: true })) {
    if (buf.mode === 'draw-mode' && buf.draw) {
      buf.draw.palette = null;
      redrawBuffer(buf);
    }
  }
});

// ---------------------------------------------------------------------------
// Custom window renderer

function mountWindowDraw(win, el, buf) {
  cleanupWindowDraw(win);

  const root = document.createElement('div');
  root.className = 'draw-root';
  const canvas = document.createElement('canvas');
  canvas.className = 'draw-canvas';
  root.appendChild(canvas);
  el.replaceChildren(root);

  const state = buf.draw;
  let ui = null;
  let tools = null;

  const ctl = {
    buf,
    get state() { return buf.draw; },
    selectWindow() {
      if (selectedWindow() !== win) selectWindow(win);
    },
    markDirty() {
      markBufferDirty(buf);
    },
    syncUi() {
      ui?.sync();
    },
    render(sync = false) {
      const st = buf.draw;
      if (!st) return;
      if (st.needsFit && root.clientWidth && root.clientHeight) {
        st.needsFit = false;
        const fitted = fitViewToElements(st.scene.elements, root.clientWidth, root.clientHeight);
        st.scene.view.x = fitted.x;
        st.scene.view.y = fitted.y;
        st.scene.view.zoom = fitted.zoom;
      }
      renderCanvas(canvas, root, st);
      if (sync) {
        ui?.sync();
        // Refresh mode line counters without triggering a full redraw loop.
        scheduleRedisplay();
      }
    },
    setTool(tool, quiet = false) {
      setTool(buf, tool, quiet);
    },
    toggleToolLock() { toggleToolLock(buf); },
    toggleGrid() { toggleGrid(buf); },
    toggleSnap() { toggleSnap(buf); },
    undo() { drawUndo(buf); },
    redo() { drawRedo(buf); },
    resetZoom() { resetZoom(buf); },
    fitView() { fitView(buf, win); },
    exportSvg() { exportSvgInteractive(buf); },
    exportPng() { exportPngInteractive(buf); },
    copySvg() { copySvgToClipboard(buf); },
    copyPng() { copyPngToClipboard(buf); },
    activeStyle() { return activeStyleOf(buf.draw); },
    applyStyle(patch) { applyStyle(buf, patch); },
    duplicateSelection() { duplicateSelection(buf); },
    bringForward() { reorderSelection(buf, 1); },
    sendBackward() { reorderSelection(buf, -1); },
    deleteSelection() { deleteSelection(buf); },
    openTextEditor(targetEl, opts) { ui?.openTextEditor(targetEl, opts); },
    closeTextEditor(commit = true) { ui?.closeTextEditor(commit); },
    handleWheel(e) { return tools ? tools.handleWheel(e) : false; },
    destroy() {
      ro?.disconnect();
      tools?.destroy();
      ui?.destroy();
    },
  };

  ui = createDrawUI(root, ctl);
  tools = attachCanvasInteractions(canvas, ctl);

  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => ctl.render(false));
    ro.observe(root);
  }

  win.drawCtl = ctl;
  ctl.render(true);
}

function renderDraw(win, el) {
  const buf = win.buffer;
  if (!buf.draw) return;
  if (!win.drawCtl || win.drawCtl.buf !== buf || !el.querySelector('.draw-root')) {
    mountWindowDraw(win, el, buf);
  } else {
    win.drawCtl.render(false);
    win.drawCtl.syncUi();
  }
}

// ---------------------------------------------------------------------------
// Scene operations (usable by both commands and future MCP tools)

function requireDraw() {
  const b = currentBuffer();
  if (b.mode !== 'draw-mode' || !b.draw) throw userError('Not a draw-mode buffer');
  return b;
}

function setTool(buf, tool, quiet = false) {
  const st = buf.draw;
  if (st.tool === tool) return;
  st.tool = tool;
  if (tool !== 'select') st.selection = new Set();
  redrawBuffer(buf);
  if (!quiet) message('Draw tool: %s', tool);
}

function toggleToolLock(buf) {
  buf.draw.toolLocked = !buf.draw.toolLocked;
  redrawBuffer(buf);
  message('Tool lock %s', buf.draw.toolLocked ? 'on' : 'off');
}

function toggleGrid(buf) {
  buf.draw.scene.view.grid = !buf.draw.scene.view.grid;
  redrawBuffer(buf);
  message('Grid %s', buf.draw.scene.view.grid ? 'on' : 'off');
}

function toggleSnap(buf) {
  buf.draw.scene.view.snap = !buf.draw.scene.view.snap;
  redrawBuffer(buf);
  message('Snap to grid %s', buf.draw.scene.view.snap ? 'on' : 'off');
}

export function applyStyle(buf, patch) {
  const st = buf.draw;
  Object.assign(st.style, patch);
  const selectedEls = st.scene.elements.filter((e) => st.selection.has(e.id));
  if (selectedEls.length) {
    st.history.record(st.scene.elements, st.selection, { coalesceKey: `style:${Object.keys(patch).sort().join(',')}` });
    for (const el of selectedEls) {
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'fill' || k === 'fillStyle') {
          if (SHAPE_TYPES.has(el.type)) el[k] = v;
        } else if (k === 'endArrow' || k === 'startArrow') {
          if (LINEAR_TYPES.has(el.type)) el[k] = v;
        } else if (k === 'fontSize' || k === 'fontFamily' || k === 'textAlign') {
          el[k] = v;
          if (el.type === 'text') {
            const dims = measureTextBox(el.text, el.fontSize, el.fontFamily, st.palette);
            el.w = dims.w;
            el.h = dims.h;
          }
        } else {
          el[k] = v;
        }
      }
    }
    markBufferDirty(buf);
  }
  redrawBuffer(buf);
}

function drawUndo(buf) {
  const st = buf.draw;
  const prev = st.history.undo(st.scene.elements, st.selection);
  if (!prev) { message('Nothing to undo'); return; }
  st.scene.elements = prev.elements;
  st.selection = new Set(prev.selection);
  markBufferDirty(buf);
  redrawBuffer(buf);
  message('Undo');
}

function drawRedo(buf) {
  const st = buf.draw;
  const next = st.history.redo(st.scene.elements, st.selection);
  if (!next) { message('Nothing to redo'); return; }
  st.scene.elements = next.elements;
  st.selection = new Set(next.selection);
  markBufferDirty(buf);
  redrawBuffer(buf);
  message('Redo');
}

function deleteSelection(buf) {
  const st = buf.draw;
  if (!st.selection.size) return;
  st.history.record(st.scene.elements, st.selection);
  const removed = st.selection;
  st.scene.elements = st.scene.elements.filter((e) => !removed.has(e.id));
  // Clear dangling bindings referencing removed shapes.
  for (const el of st.scene.elements) {
    if (el.startBinding && removed.has(el.startBinding.elementId)) el.startBinding = null;
    if (el.endBinding && removed.has(el.endBinding.elementId)) el.endBinding = null;
  }
  st.selection = new Set();
  markBufferDirty(buf);
  redrawBuffer(buf);
}

function copySelection(buf) {
  const st = buf.draw;
  const picked = st.scene.elements.filter((e) => st.selection.has(e.id));
  if (!picked.length) return;
  drawClipboard = cloneData(picked);
  pasteOffsetCount = 0;
  message('Copied %d element%s', picked.length, picked.length === 1 ? '' : 's');
}

function cloneElementsWithOffset(source, offset) {
  const idMap = new Map();
  const copies = source.map((el) => {
    const c = cloneData(el);
    const nextId = generateId();
    idMap.set(el.id, nextId);
    c.id = nextId;
    c.seed = randomSeed();
    c.x += offset;
    c.y += offset;
    return c;
  });
  // Remap internal bindings between copied elements; clear bindings to uncopied elements.
  for (const c of copies) {
    if (c.startBinding) {
      c.startBinding = idMap.has(c.startBinding.elementId)
        ? { ...c.startBinding, elementId: idMap.get(c.startBinding.elementId) }
        : null;
    }
    if (c.endBinding) {
      c.endBinding = idMap.has(c.endBinding.elementId)
        ? { ...c.endBinding, elementId: idMap.get(c.endBinding.elementId) }
        : null;
    }
  }
  return copies;
}

function pasteClipboard(buf) {
  if (!drawClipboard.length) { message('Draw clipboard is empty'); return; }
  const st = buf.draw;
  st.history.record(st.scene.elements, st.selection);
  pasteOffsetCount++;
  const copies = cloneElementsWithOffset(drawClipboard, 20 * pasteOffsetCount);
  st.scene.elements.push(...copies);
  st.selection = new Set(copies.map((c) => c.id));
  st.tool = 'select';
  markBufferDirty(buf);
  redrawBuffer(buf);
}

function duplicateSelection(buf) {
  const st = buf.draw;
  const picked = st.scene.elements.filter((e) => st.selection.has(e.id));
  if (!picked.length) return;
  st.history.record(st.scene.elements, st.selection);
  const copies = cloneElementsWithOffset(picked, 20);
  st.scene.elements.push(...copies);
  st.selection = new Set(copies.map((c) => c.id));
  markBufferDirty(buf);
  redrawBuffer(buf);
}

function reorderSelection(buf, direction) {
  // direction: 1 (forward), -1 (backward), 2 (front), -2 (back)
  const st = buf.draw;
  if (!st.selection.size) return;
  const els = st.scene.elements;
  const sel = st.selection;
  let next;

  if (direction === 2) {
    next = [...els.filter((e) => !sel.has(e.id)), ...els.filter((e) => sel.has(e.id))];
  } else if (direction === -2) {
    next = [...els.filter((e) => sel.has(e.id)), ...els.filter((e) => !sel.has(e.id))];
  } else if (direction === 1) {
    next = [...els];
    for (let i = next.length - 2; i >= 0; i--) {
      if (sel.has(next[i].id) && !sel.has(next[i + 1].id)) {
        [next[i], next[i + 1]] = [next[i + 1], next[i]];
      }
    }
  } else {
    next = [...els];
    for (let i = 1; i < next.length; i++) {
      if (sel.has(next[i].id) && !sel.has(next[i - 1].id)) {
        [next[i], next[i - 1]] = [next[i - 1], next[i]];
      }
    }
  }

  const changed = next.some((e, idx) => e !== els[idx]);
  if (!changed) return;
  st.history.record(els, sel);
  st.scene.elements = next;
  markBufferDirty(buf);
  redrawBuffer(buf);
}

function nudgeOrPan(buf, dx, dy) {
  const st = buf.draw;
  const selectedEls = st.scene.elements.filter((e) => st.selection.has(e.id));
  if (!selectedEls.length) {
    st.scene.view.x -= dx * 20;
    st.scene.view.y -= dy * 20;
    redrawBuffer(buf);
    return;
  }
  st.history.record(st.scene.elements, st.selection, { coalesceKey: 'nudge' });
  const movedShapes = new Set();
  for (const el of selectedEls) {
    el.x += dx;
    el.y += dy;
    if (SHAPE_TYPES.has(el.type)) movedShapes.add(el.id);
  }
  if (movedShapes.size) updateBoundConnectors(st.scene.elements, movedShapes);
  markBufferDirty(buf);
  redrawBuffer(buf);
}

function viewportCenter(buf, win = null) {
  const w = win ?? windowList().find((x) => x.buffer === buf) ?? selectedWindow();
  const el = w?.customEl;
  return {
    w: el?.clientWidth || 800,
    h: el?.clientHeight || 600,
  };
}

function zoomBy(buf, steps) {
  const st = buf.draw;
  const step = getVarOr('draw-zoom-step', 1.2, buf);
  const { w, h } = viewportCenter(buf);
  st.scene.view = zoomAtScreenPoint(st.scene.view, w / 2, h / 2, st.scene.view.zoom * step ** steps);
  redrawBuffer(buf);
  message('Zoom %d%%', Math.round(st.scene.view.zoom * 100));
}

function resetZoom(buf) {
  const st = buf.draw;
  const { w, h } = viewportCenter(buf);
  st.scene.view = zoomAtScreenPoint(st.scene.view, w / 2, h / 2, 1);
  redrawBuffer(buf);
  message('Zoom 100%%');
}

function fitView(buf, win = null) {
  const st = buf.draw;
  const { w, h } = viewportCenter(buf, win);
  const fitted = fitViewToElements(st.scene.elements, w, h);
  st.scene.view.x = fitted.x;
  st.scene.view.y = fitted.y;
  st.scene.view.zoom = fitted.zoom;
  redrawBuffer(buf);
  message('Fit (%d%%)', Math.round(st.scene.view.zoom * 100));
}

function defaultExportPath(buf, ext) {
  if (buf.file) {
    const dir = dirname(buf.file);
    const stem = basename(buf.file).replace(/\.pdraw$/i, '');
    return `${dir}${stem}.${ext}`;
  }
  const dir = getVarOr('default-directory', '/', buf);
  const clean = buf.name.replace(/^\*draw:?\s*/i, '').replace(/\*$/, '').trim() || 'diagram';
  const safe = clean.replace(/[^\w.-]+/g, '-');
  return `${dir.endsWith('/') ? dir : `${dir}/`}${safe}.${ext}`;
}

function drawPaletteFor(buf) {
  return buf.draw?.palette ?? readThemePalette(typeof document !== 'undefined' ? document.documentElement : null);
}

async function exportSvgTo(buf, outputPath) {
  const path = expandFileName(outputPath);
  const svg = sceneToSvg(buf.draw.scene, { palette: drawPaletteFor(buf), background: true, padding: 24 });
  await writeTextFile(path, svg, false);
  message('Exported SVG to %s', abbreviateFileName(path));
  return path;
}

async function exportPngTo(buf, outputPath) {
  const path = expandFileName(outputPath);
  const png = await renderSceneToPng(buf.draw.scene, { palette: drawPaletteFor(buf), background: true, padding: 24, scale: 2 });
  await writeBinaryFile(path, png.pngBytes);
  message('Exported PNG (%dx%d) to %s', png.width, png.height, abbreviateFileName(path));
  return path;
}

async function exportSvgInteractive(buf) {
  const path = await readFileName('Export SVG to: ', { initial: defaultExportPath(buf, 'svg') });
  if (path) return exportSvgTo(buf, path);
}

async function exportPngInteractive(buf) {
  const path = await readFileName('Export PNG to: ', { initial: defaultExportPath(buf, 'png') });
  if (path) return exportPngTo(buf, path);
}

async function copySvgToClipboard(buf) {
  const svg = sceneToSvg(buf.draw.scene, { palette: drawPaletteFor(buf), background: true, padding: 24 });
  await writeClipboardText(svg);
  message('Copied SVG (%d bytes) to clipboard', svg.length);
}

async function copyPngToClipboard(buf) {
  const png = await renderSceneToPng(buf.draw.scene, { palette: drawPaletteFor(buf), background: true, padding: 24, scale: 2 });
  await writeClipboardImage(png);
  message('Copied PNG (%dx%d) to clipboard', png.width, png.height);
}

// ---------------------------------------------------------------------------
// Interactive commands & keymaps

defcommand('draw-new', { doc: 'Open a new empty diagram buffer in draw-mode.' }, () => {
  const b = getBufferCreate(generateNewBufferName('*draw*'));
  setMajorMode(b, 'draw-mode');
  setWindowBuffer(selectedWindow(), b);
  return b;
});

defcommand('draw-toggle-source', { doc: 'Toggle between draw-mode canvas and its raw .pdraw JSON source.' }, () => {
  const b = currentBuffer();
  if (b.mode === 'draw-mode') {
    const targetMode = majorModeInfo('json-mode') ? 'json-mode' : 'fundamental-mode';
    setMajorMode(b, targetMode);
    message('Editing .pdraw JSON source (run M-x draw-mode or M-x draw-toggle-source to return)');
    return;
  }
  if (b.wasDrawBuffer || (b.file && isDrawFile(b.file))) {
    // Validate JSON before switching back so a typo doesn't wipe the scene.
    parseScene(b.getText());
    setMajorMode(b, 'draw-mode');
    message('Returned to draw-mode');
    return;
  }
  throw userError('Current buffer is not a draw buffer or .pdraw file');
});

for (const [cmd, tool, doc] of [
  ['draw-tool-select', 'select', 'Select / move / resize tool.'],
  ['draw-tool-hand', 'hand', 'Hand (pan canvas) tool.'],
  ['draw-tool-rect', 'rect', 'Rectangle tool.'],
  ['draw-tool-diamond', 'diamond', 'Diamond tool.'],
  ['draw-tool-ellipse', 'ellipse', 'Ellipse tool.'],
  ['draw-tool-arrow', 'arrow', 'Arrow connector tool.'],
  ['draw-tool-line', 'line', 'Line tool.'],
  ['draw-tool-freedraw', 'freedraw', 'Freehand drawing tool.'],
  ['draw-tool-text', 'text', 'Text tool.'],
]) {
  defcommand(cmd, { doc }, () => setTool(requireDraw(), tool));
}

defcommand('draw-undo', { doc: 'Undo last diagram edit.' }, () => drawUndo(requireDraw()));
defcommand('draw-redo', { doc: 'Redo last undone diagram edit.' }, () => drawRedo(requireDraw()));
defcommand('draw-delete', { doc: 'Delete selected diagram elements.' }, () => deleteSelection(requireDraw()));
defcommand('draw-copy', { doc: 'Copy selected diagram elements.' }, () => copySelection(requireDraw()));
defcommand('draw-paste', { doc: 'Paste copied diagram elements.' }, () => pasteClipboard(requireDraw()));
defcommand('draw-duplicate', { doc: 'Duplicate selected diagram elements.' }, () => duplicateSelection(requireDraw()));
defcommand('draw-select-all', { doc: 'Select all elements in the diagram.' }, () => {
  const b = requireDraw();
  b.draw.selection = new Set(b.draw.scene.elements.map((e) => e.id));
  b.draw.tool = 'select';
  redrawBuffer(b);
});
defcommand('draw-clear-selection', { doc: 'Clear selection and return to Select tool.' }, () => {
  const b = requireDraw();
  const win = selectedWindow();
  if (b.draw.editingId && win?.drawCtl) { win.drawCtl.closeTextEditor(true); return; }
  b.draw.selection = new Set();
  b.draw.tool = 'select';
  redrawBuffer(b);
});
defcommand('draw-edit-label', { doc: 'Edit the text or label of the selected element.' }, () => {
  const b = requireDraw();
  const win = selectedWindow();
  if (!win?.drawCtl || !b.draw.selection.size) return;
  const id = b.draw.selection.values().next().value;
  const target = b.draw.scene.elements.find((e) => e.id === id);
  if (target && (target.type === 'text' || SHAPE_TYPES.has(target.type) || LINEAR_TYPES.has(target.type))) {
    win.drawCtl.openTextEditor(target, { isNew: false });
  }
});

defcommand('draw-bring-forward', { doc: 'Move selected elements one step forward.' }, () => reorderSelection(requireDraw(), 1));
defcommand('draw-send-backward', { doc: 'Move selected elements one step backward.' }, () => reorderSelection(requireDraw(), -1));
defcommand('draw-bring-to-front', { doc: 'Bring selected elements to the front.' }, () => reorderSelection(requireDraw(), 2));
defcommand('draw-send-to-back', { doc: 'Send selected elements to the back.' }, () => reorderSelection(requireDraw(), -2));

defcommand('draw-zoom-in', { doc: 'Zoom in on the diagram.' }, () => zoomBy(requireDraw(), 1));
defcommand('draw-zoom-out', { doc: 'Zoom out on the diagram.' }, () => zoomBy(requireDraw(), -1));
defcommand('draw-zoom-fit', { doc: 'Fit the diagram in the window.' }, () => fitView(requireDraw()));
defcommand('draw-zoom-reset', { doc: 'Reset diagram zoom to 100%.' }, () => resetZoom(requireDraw()));
defcommand('draw-toggle-grid', { doc: 'Toggle the background grid.' }, () => toggleGrid(requireDraw()));
defcommand('draw-toggle-snap', { doc: 'Toggle snap-to-grid.' }, () => toggleSnap(requireDraw()));
defcommand('draw-toggle-tool-lock', { doc: 'Keep active drawing tool selected after creating a shape.' }, () => toggleToolLock(requireDraw()));

defcommand('draw-export-svg', {
  doc: 'Export the current diagram as a standalone SVG file.',
  interactive: async () => [await readFileName('Export SVG to: ', { initial: defaultExportPath(requireDraw(), 'svg') })],
}, async (path) => {
  const b = requireDraw();
  if (!path) return;
  return exportSvgTo(b, path);
});

defcommand('draw-export-png', {
  doc: 'Export the current diagram as a 2x PNG image file.',
  interactive: async () => [await readFileName('Export PNG to: ', { initial: defaultExportPath(requireDraw(), 'png') })],
}, async (path) => {
  const b = requireDraw();
  if (!path) return;
  return exportPngTo(b, path);
});

defcommand('draw-copy-svg', { doc: 'Copy the current diagram as SVG markup to the system clipboard.' }, () => copySvgToClipboard(requireDraw()));
defcommand('draw-copy-png', { doc: 'Copy the current diagram as a 2x PNG image to the system clipboard.' }, () => copyPngToClipboard(requireDraw()));

defcommand('draw-nudge-left', { doc: 'Nudge selection left (or pan canvas).' }, () => nudgeOrPan(requireDraw(), -1, 0));
defcommand('draw-nudge-right', { doc: 'Nudge selection right (or pan canvas).' }, () => nudgeOrPan(requireDraw(), 1, 0));
defcommand('draw-nudge-up', { doc: 'Nudge selection up (or pan canvas).' }, () => nudgeOrPan(requireDraw(), 0, -1));
defcommand('draw-nudge-down', { doc: 'Nudge selection down (or pan canvas).' }, () => nudgeOrPan(requireDraw(), 0, 1));
defcommand('draw-nudge-left-big', { doc: 'Nudge selection left by 10px (or grid step).' }, () => {
  const b = requireDraw();
  const step = b.draw.scene.view.snap ? b.draw.scene.view.gridSize : 10;
  nudgeOrPan(b, -step, 0);
});
defcommand('draw-nudge-right-big', { doc: 'Nudge selection right by 10px (or grid step).' }, () => {
  const b = requireDraw();
  const step = b.draw.scene.view.snap ? b.draw.scene.view.gridSize : 10;
  nudgeOrPan(b, step, 0);
});
defcommand('draw-nudge-up-big', { doc: 'Nudge selection up by 10px (or grid step).' }, () => {
  const b = requireDraw();
  const step = b.draw.scene.view.snap ? b.draw.scene.view.gridSize : 10;
  nudgeOrPan(b, 0, -step);
});
defcommand('draw-nudge-down-big', { doc: 'Nudge selection down by 10px (or grid step).' }, () => {
  const b = requireDraw();
  const step = b.draw.scene.view.snap ? b.draw.scene.view.gridSize : 10;
  nudgeOrPan(b, 0, step);
});

defineKey({ keymaps: 'draw-mode-map', states: ['normal', 'visual'] }, {
  '1': 'draw-tool-select',
  'v': 'draw-tool-select',
  'h': 'draw-tool-hand',
  '2': 'draw-tool-rect',
  'r': 'draw-tool-rect',
  '3': 'draw-tool-diamond',
  'd': 'draw-tool-diamond',
  '4': 'draw-tool-ellipse',
  'o': 'draw-tool-ellipse',
  '5': 'draw-tool-arrow',
  'a': 'draw-tool-arrow',
  '6': 'draw-tool-line',
  'l': 'draw-tool-line',
  '7': 'draw-tool-freedraw',
  'p': 'draw-tool-freedraw',
  '8': 'draw-tool-text',
  't': 'draw-tool-text',

  'u': 'draw-undo',
  'C-z': 'draw-undo',
  's-z': 'draw-undo',
  'U': 'draw-redo',
  'C-r': 'draw-redo',
  'C-S-z': 'draw-redo',
  's-S-z': 'draw-redo',

  'x': 'draw-delete',
  'Delete': 'draw-delete',
  'Backspace': 'draw-delete',
  'y': 'draw-copy',
  'C-c': 'draw-copy',
  's-c': 'draw-copy',
  'P': 'draw-paste',
  'C-v': 'draw-paste',
  's-v': 'draw-paste',
  'C-d': 'draw-duplicate',
  's-d': 'draw-duplicate',
  'C-a': 'draw-select-all',
  's-a': 'draw-select-all',

  ']': 'draw-bring-forward',
  '[': 'draw-send-backward',
  '}': 'draw-bring-to-front',
  '{': 'draw-send-to-back',

  'RET': 'draw-edit-label',
  'i': 'draw-edit-label',
  'ESC': 'draw-clear-selection',

  '+': 'draw-zoom-in',
  '=': 'draw-zoom-in',
  '-': 'draw-zoom-out',
  '0': 'draw-zoom-fit',
  ')': 'draw-zoom-reset',
  'g': 'draw-toggle-grid',
  'S': 'draw-toggle-snap',
  'K': 'draw-toggle-tool-lock',
  'e': 'draw-toggle-source',
  'E': 'draw-export-svg',
  'C-S-e': 'draw-export-png',
  'Y': 'draw-copy-svg',

  'ArrowLeft': 'draw-nudge-left',
  'ArrowRight': 'draw-nudge-right',
  'ArrowUp': 'draw-nudge-up',
  'ArrowDown': 'draw-nudge-down',
  'S-ArrowLeft': 'draw-nudge-left-big',
  'S-ArrowRight': 'draw-nudge-right-big',
  'S-ArrowUp': 'draw-nudge-up-big',
  'S-ArrowDown': 'draw-nudge-down-big',
});

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'o d': 'draw-new',
});

registerDrawMcpTools({
  markDirty: markBufferDirty,
  redraw: redrawBuffer,
  fitView: (b) => fitView(b),
});
