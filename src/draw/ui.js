// Floating toolbar, compact contextual style panel, and inline <textarea> overlay
// for text elements and shape/connector labels in draw-mode.

import { pushContext, popContext } from '../core/command-loop.js';
import { focusInput } from '../core/focus.js';
import {
  STROKE_PALETTE, FILL_PALETTE, COLOR_TOKENS, SHAPE_TYPES, LINEAR_TYPES, resolveFontFamily,
} from './schema.js';
import { elementBounds, linearMidpoint, worldToScreen } from './geometry.js';
import { measureTextBox } from './canvas.js';
import { TOOLS } from './tools.js';

const TOOL_GLYPHS = {
  select: '↖',
  hand: '✋',
  rect: '▭',
  diamond: '◇',
  ellipse: '◯',
  arrow: '↗',
  line: '╱',
  freedraw: '✎',
  text: 'T',
};

const el = (tag, cls, attrs = {}) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') node.textContent = v;
    else if (k === 'title') node.title = v;
    else node.setAttribute(k, v);
  }
  return node;
};

/**
 * Build the floating toolbar + contextual style strip inside `rootEl`, returning `{ sync, openTextEditor, closeTextEditor, destroy }`.
 */
export function createDrawUI(rootEl, ctl) {
  // ---- Top floating toolbar ----
  const toolbar = el('div', 'draw-toolbar');
  const toolBtns = new Map();

  for (const t of TOOLS) {
    const btn = el('button', 'draw-btn draw-tool-btn', {
      type: 'button',
      title: `${t.label} (${t.altKey ? `${t.altKey} / ${t.key}` : t.key})`,
    });
    const glyph = el('span', 'draw-glyph', { text: TOOL_GLYPHS[t.id] ?? '?' });
    const kbd = el('span', 'draw-kbd', { text: t.key });
    btn.append(glyph, kbd);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      ctl.setTool(t.id);
      focusInput();
    });
    toolBtns.set(t.id, btn);
    toolbar.appendChild(btn);
  }

  toolbar.appendChild(el('span', 'draw-sep'));

  const makeActionBtn = (text, title, onClick) => {
    const b = el('button', 'draw-btn draw-action-btn', { type: 'button', text, title });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
      focusInput();
    });
    return b;
  };

  const lockBtn = makeActionBtn('🔒', 'Lock active tool (K)', () => ctl.toggleToolLock());
  const gridBtn = makeActionBtn('#', 'Toggle grid (g)', () => ctl.toggleGrid());
  const snapBtn = makeActionBtn('⊞', 'Snap to grid (S)', () => ctl.toggleSnap());
  const undoBtn = makeActionBtn('↶', 'Undo (u)', () => ctl.undo());
  const redoBtn = makeActionBtn('↷', 'Redo (C-r)', () => ctl.redo());
  const zoomBtn = makeActionBtn('100%', 'Reset zoom to 100%', () => ctl.resetZoom());
  zoomBtn.classList.add('draw-zoom-btn');
  const fitBtn = makeActionBtn('Fit', 'Fit diagram to window (0)', () => ctl.fitView());
  const svgBtn = el('button', 'draw-btn draw-action-btn', {
    type: 'button', text: 'SVG', title: 'Export SVG file (E) · Shift-click to copy SVG',
  });
  svgBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.shiftKey) { ctl.copySvg(); focusInput(); }
    else ctl.exportSvg();
  });
  const pngBtn = el('button', 'draw-btn draw-action-btn', {
    type: 'button', text: 'PNG', title: 'Export PNG file (C-S-e) · Shift-click to copy PNG',
  });
  pngBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.shiftKey) { ctl.copyPng(); focusInput(); }
    else ctl.exportPng();
  });

  toolbar.append(
    lockBtn, gridBtn, snapBtn,
    el('span', 'draw-sep'),
    undoBtn, redoBtn,
    el('span', 'draw-sep'),
    zoomBtn, fitBtn,
    el('span', 'draw-sep'),
    svgBtn, pngBtn,
  );

  // ---- Contextual style strip (left side) ----
  const panel = el('div', 'draw-panel');

  const section = (title) => {
    const wrap = el('div', 'draw-sec');
    wrap.appendChild(el('div', 'draw-sec-title', { text: title }));
    const row = el('div', 'draw-sec-row');
    wrap.appendChild(row);
    panel.appendChild(wrap);
    return { wrap, row };
  };

  // Stroke swatches
  const strokeSec = section('Stroke');
  const strokeSwatches = new Map();
  for (const tok of STROKE_PALETTE) {
    const sw = el('button', 'draw-swatch', { type: 'button', title: COLOR_TOKENS[tok]?.label ?? tok });
    sw.dataset.token = tok;
    sw.style.background = COLOR_TOKENS[tok]?.cssVar ? `var(${COLOR_TOKENS[tok].cssVar})` : COLOR_TOKENS[tok]?.fallback;
    sw.addEventListener('click', (e) => { e.stopPropagation(); ctl.applyStyle({ stroke: tok }); focusInput(); });
    strokeSwatches.set(tok, sw);
    strokeSec.row.appendChild(sw);
  }

  // Fill swatches
  const fillSec = section('Fill');
  const fillSwatches = new Map();
  for (const tok of FILL_PALETTE) {
    const sw = el('button', `draw-swatch${tok === 'transparent' ? ' is-none' : ''}`, {
      type: 'button',
      title: COLOR_TOKENS[tok]?.label ?? tok,
    });
    sw.dataset.token = tok;
    if (tok !== 'transparent') {
      sw.style.background = COLOR_TOKENS[tok]?.cssVar ? `var(${COLOR_TOKENS[tok].cssVar})` : COLOR_TOKENS[tok]?.fallback;
    }
    sw.addEventListener('click', (e) => {
      e.stopPropagation();
      const patch = { fill: tok };
      if (tok !== 'transparent' && ctl.activeStyle().fillStyle === 'none') patch.fillStyle = 'hachure';
      ctl.applyStyle(patch);
      focusInput();
    });
    fillSwatches.set(tok, sw);
    fillSec.row.appendChild(sw);
  }

  // Helper for pill-button groups
  const pillGroup = (title, items, prop) => {
    const sec = section(title);
    const btns = new Map();
    for (const [val, label, tip] of items) {
      const b = el('button', 'draw-pill', { type: 'button', text: label, title: tip ?? label });
      b.addEventListener('click', (e) => { e.stopPropagation(); ctl.applyStyle({ [prop]: val }); focusInput(); });
      btns.set(val, b);
      sec.row.appendChild(b);
    }
    return { ...sec, btns };
  };

  const fillStyleGrp = pillGroup('Fill Style', [
    ['hachure', 'Hatch', 'Hand-drawn hachure fill'],
    ['solid', 'Solid', 'Solid fill'],
    ['none', 'Off', 'No fill'],
  ], 'fillStyle');

  const widthGrp = pillGroup('Width', [
    [1, 'S', 'Thin (1px)'],
    [2, 'M', 'Medium (2px)'],
    [4, 'L', 'Bold (4px)'],
  ], 'strokeWidth');

  const dashGrp = pillGroup('Stroke Style', [
    ['solid', '—', 'Solid'],
    ['dashed', '┄', 'Dashed'],
    ['dotted', '···', 'Dotted'],
  ], 'strokeStyle');

  const roughGrp = pillGroup('Roughness', [
    [0, 'Clean', 'Geometric clean lines'],
    [1, 'Sketch', 'Subtle hand-drawn wobble'],
    [2, 'Rough', 'Expressive sketchy strokes'],
  ], 'roughness');

  const arrowGrp = pillGroup('Arrowhead', [
    ['arrow', '→', 'Open arrow'],
    ['triangle', '▶', 'Filled triangle'],
    ['dot', '●', 'Dot'],
    ['bar', '⊣', 'Bar'],
    ['none', '—', 'No arrowhead'],
  ], 'endArrow');

  const fontSizeGrp = pillGroup('Text Size', [
    [14, 'S', 'Small (14px)'],
    [18, 'M', 'Medium (18px)'],
    [24, 'L', 'Large (24px)'],
    [32, 'XL', 'Extra Large (32px)'],
  ], 'fontSize');

  const fontFamilyGrp = pillGroup('Font', [
    ['hand', 'Hand', 'Hand-drawn style'],
    ['sans', 'Sans', 'Proportional sans'],
    ['mono', 'Mono', 'Monospace'],
  ], 'fontFamily');

  // Selection-only actions
  const actionsSec = section('Selection');
  const dupBtn = makeActionBtn('Dup', 'Duplicate (C-d)', () => ctl.duplicateSelection());
  const backBtn = makeActionBtn('↓', 'Send backward ([)', () => ctl.sendBackward());
  const fwdBtn = makeActionBtn('↑', 'Bring forward (])', () => ctl.bringForward());
  const delBtn = makeActionBtn('✕', 'Delete (x)', () => ctl.deleteSelection());
  delBtn.classList.add('is-danger');
  actionsSec.row.append(dupBtn, backBtn, fwdBtn, delBtn);

  // Prevent pointer clicks on toolbar/panel from reaching the canvas.
  for (const overlay of [toolbar, panel]) {
    overlay.addEventListener('pointerdown', (e) => e.stopPropagation());
    overlay.addEventListener('mousedown', (e) => e.stopPropagation());
    overlay.addEventListener('dblclick', (e) => e.stopPropagation());
  }

  rootEl.append(toolbar, panel);

  // ---- Inline <textarea> editor for text elements & shape/linear labels ----
  let activeEditor = null; // { ta, el, ctx, isNew, beforeText, commit }

  function closeTextEditor(commitChanges = true) {
    if (!activeEditor) return;
    const ed = activeEditor;
    activeEditor = null;
    popContext(ed.ctx);
    const val = ed.ta.value;
    ed.ta.remove();
    const state = ctl.state;
    state.editingId = null;

    if (commitChanges) {
      if (ed.el.type === 'text') {
        if (!val.trim()) {
          // Delete empty text elements automatically.
          const idx = state.scene.elements.indexOf(ed.el);
          if (idx >= 0) state.scene.elements.splice(idx, 1);
          state.selection.delete(ed.el.id);
        } else {
          if (!ed.isNew && val !== ed.beforeText) {
            state.history.record(state.scene.elements, state.selection);
          }
          ed.el.text = val;
          const dims = measureTextBox(val, ed.el.fontSize, ed.el.fontFamily, state.palette);
          ed.el.w = dims.w;
          ed.el.h = dims.h;
          ctl.markDirty();
        }
      } else {
        // Shape or linear label
        if (val !== ed.beforeText) {
          state.history.record(state.scene.elements, state.selection);
          ed.el.label = val;
          ctl.markDirty();
        }
      }
    } else if (ed.isNew && ed.el.type === 'text' && !ed.el.text) {
      const idx = state.scene.elements.indexOf(ed.el);
      if (idx >= 0) state.scene.elements.splice(idx, 1);
      state.selection.delete(ed.el.id);
    }

    ctl.render(true);
    focusInput();
  }

  function openTextEditor(targetEl, { isNew = false } = {}) {
    closeTextEditor(true);
    const state = ctl.state;
    const view = state.scene.view;
    state.editingId = targetEl.id;

    const isText = targetEl.type === 'text';
    const isLinear = LINEAR_TYPES.has(targetEl.type);
    const beforeText = isText ? (targetEl.text ?? '') : (targetEl.label ?? '');
    const fontSize = targetEl.fontSize ?? (isLinear ? 14 : 18);
    const fontPx = Math.max(10, fontSize * view.zoom);

    const ta = el('textarea', 'draw-text-editor');
    ta.value = beforeText;
    ta.spellcheck = false;
    ta.style.fontSize = `${fontPx}px`;
    ta.style.fontFamily = resolveFontFamily(targetEl.fontFamily ?? 'hand', state.palette);
    ta.style.lineHeight = '1.3';

    if (isText) {
      const p = worldToScreen(targetEl.x, targetEl.y, view);
      ta.style.left = `${p.x}px`;
      ta.style.top = `${p.y}px`;
      ta.style.textAlign = targetEl.textAlign ?? 'left';
      ta.style.minWidth = `${Math.max(80, (targetEl.w ?? 80) * view.zoom)}px`;
    } else if (isLinear) {
      const mid = linearMidpoint(targetEl);
      const p = worldToScreen(mid.x, mid.y, view);
      ta.style.left = `${p.x}px`;
      ta.style.top = `${p.y}px`;
      ta.style.transform = 'translate(-50%, -50%)';
      ta.style.textAlign = 'center';
      ta.style.minWidth = '100px';
    } else {
      // Shape label centered in the shape
      const b = elementBounds(targetEl);
      const p = worldToScreen(b.x + b.w / 2, b.y + b.h / 2, view);
      ta.style.left = `${p.x}px`;
      ta.style.top = `${p.y}px`;
      ta.style.transform = 'translate(-50%, -50%)';
      ta.style.textAlign = targetEl.textAlign ?? 'center';
      ta.style.width = `${Math.max(80, (b.w - 16) * view.zoom)}px`;
    }

    const autosize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(Math.ceil(fontPx * 1.4), ta.scrollHeight)}px`;
      if (isText || isLinear) {
        const longest = Math.max(4, ...ta.value.split('\n').map((l) => l.length));
        ta.style.width = `${Math.max(90, longest * fontPx * 0.65 + 24)}px`;
      }
    };

    ta.addEventListener('input', autosize);
    ta.addEventListener('pointerdown', (e) => e.stopPropagation());
    ta.addEventListener('mousedown', (e) => e.stopPropagation());
    ta.addEventListener('dblclick', (e) => e.stopPropagation());
    ta.addEventListener('blur', () => {
      // Defer slightly so clicking a toolbar button doesn't double-close unexpectedly.
      setTimeout(() => closeTextEditor(true), 0);
    });

    // Isolate keyboard input from Polymer's global command loop while editing text.
    const ctx = {
      state: 'insert',
      keymaps: [],
      unbound(key, e) {
        if (key === 'ESC') {
          e.preventDefault();
          e.stopPropagation();
          closeTextEditor(true);
          return;
        }
        if ((key === 'C-RET' || key === 's-RET') && e) {
          e.preventDefault();
          e.stopPropagation();
          closeTextEditor(true);
          return;
        }
        // Let all other keys flow directly into the <textarea>.
      },
    };
    pushContext(ctx);
    activeEditor = { ta, el: targetEl, ctx, isNew, beforeText };
    rootEl.appendChild(ta);
    autosize();
    ta.focus();
    if (!isNew) ta.select();
    ctl.render(false);
  }

  function sync() {
    const state = ctl.state;
    const view = state.scene.view;

    for (const [id, btn] of toolBtns) {
      btn.classList.toggle('is-active', state.tool === id);
    }
    lockBtn.classList.toggle('is-active', !!state.toolLocked);
    gridBtn.classList.toggle('is-active', !!view.grid);
    snapBtn.classList.toggle('is-active', !!view.snap);
    undoBtn.disabled = !state.history.canUndo;
    redoBtn.disabled = !state.history.canRedo;
    zoomBtn.textContent = `${Math.round(view.zoom * 100)}%`;

    const selectedEls = state.scene.elements.filter((item) => state.selection.has(item.id));
    const hasSelection = selectedEls.length > 0;
    const showPanel = hasSelection || (state.tool !== 'select' && state.tool !== 'hand');
    panel.style.display = showPanel ? '' : 'none';
    if (!showPanel) return;

    const curStyle = ctl.activeStyle();
    const types = hasSelection ? new Set(selectedEls.map((x) => x.type)) : new Set([state.tool]);
    const hasShapes = [...types].some((t) => SHAPE_TYPES.has(t));
    const hasLinear = [...types].some((t) => LINEAR_TYPES.has(t));
    const hasTextual = hasShapes || hasLinear || types.has('text');
    const isArrowOnly = types.has('arrow') || (hasSelection && selectedEls.some((x) => x.type === 'arrow'));

    fillSec.wrap.style.display = hasShapes ? '' : 'none';
    fillStyleGrp.wrap.style.display = hasShapes ? '' : 'none';
    widthGrp.wrap.style.display = types.size === 1 && types.has('text') ? 'none' : '';
    dashGrp.wrap.style.display = types.size === 1 && types.has('text') ? 'none' : '';
    roughGrp.wrap.style.display = (hasShapes || hasLinear) ? '' : 'none';
    arrowGrp.wrap.style.display = isArrowOnly ? '' : 'none';
    fontSizeGrp.wrap.style.display = hasTextual ? '' : 'none';
    fontFamilyGrp.wrap.style.display = hasTextual ? '' : 'none';
    actionsSec.wrap.style.display = hasSelection ? '' : 'none';

    for (const [tok, sw] of strokeSwatches) sw.classList.toggle('is-active', curStyle.stroke === tok);
    for (const [tok, sw] of fillSwatches) sw.classList.toggle('is-active', curStyle.fill === tok);
    for (const [v, b] of fillStyleGrp.btns) b.classList.toggle('is-active', curStyle.fillStyle === v);
    for (const [v, b] of widthGrp.btns) b.classList.toggle('is-active', curStyle.strokeWidth === v);
    for (const [v, b] of dashGrp.btns) b.classList.toggle('is-active', curStyle.strokeStyle === v);
    for (const [v, b] of roughGrp.btns) b.classList.toggle('is-active', curStyle.roughness === v);
    for (const [v, b] of arrowGrp.btns) b.classList.toggle('is-active', curStyle.endArrow === v);
    for (const [v, b] of fontSizeGrp.btns) b.classList.toggle('is-active', curStyle.fontSize === v);
    for (const [v, b] of fontFamilyGrp.btns) b.classList.toggle('is-active', curStyle.fontFamily === v);
  }

  return {
    sync,
    openTextEditor,
    closeTextEditor,
    destroy() {
      closeTextEditor(false);
      toolbar.remove();
      panel.remove();
    },
  };
}
