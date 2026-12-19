// Windows: a tree of splits whose leaves show buffers.
//
// Splits are n-ary: splitting a window in the same direction as its parent adds a
// sibling instead of nesting. Each leaf renders its buffer plus a mode line.

import { onRedisplay, scheduleRedisplay } from './redisplay.js';
import { setBuffer, bumpBuffer, getBuffer, bufferList, currentBuffer } from './buffer.js';
import { majorModeInfo, minorModeInfo } from './modes.js';
import { runHooks, getVarOr, setq, defvar, addHook, addVariableWatcher } from './registry.js';
import { PolymerError } from './errors.js';
import { Marker } from './marker.js';
import { createView, renderView, measureView, viewScrollInfo, offsetFromEvent, viewMetrics, visibleLineCount, eventInSignColumn, textScale } from './view.js';
import { focusInput, setSelectingText } from './focus.js';

defvar('mode-line-format', null, {
  doc: 'Function (window, buffer) => string for the mode line, or null for the default.',
});
defvar('mode-line-segments', [], {
  doc: 'Functions (window, buffer) => string shown at the start of the default mode line (empty strings are skipped).',
});
defvar('mode-line-style', null, {
  doc: [
    'Mode line styling overrides applied on top of the active theme (set in init.js):',
    '  bg fg rightFg inactiveBg inactiveFg inactiveRightFg',
    '  borderTop borderBottom activeBorderTop activeBorderBottom',
    '  height padLeft padRight fontWeight fontSize letterSpacing textTransform',
    '  stateFg stateFontWeight statePad stateNormalBg stateNormalFg stateInsertBg stateInsertFg',
    '  stateVisualBg stateVisualFg stateMotionBg stateMotionFg stateEmacsBg stateEmacsFg',
    '  stateReplaceBg stateReplaceFg inactiveStateBg inactiveStateFg',
    'Raw CSS variable keys (e.g. "--ml-bg") are also accepted.',
    'Example: setq(\'mode-line-style\', { bg: \'#aaaaaa\', fg: \'#000000\', rightFg: \'#000000\', borderTop: \'1px solid #ffffff\' })',
  ].join('\n'),
});

/** Convert a `mode-line-style` object into `--ml-*` CSS custom properties. */
export function modeLineStyleVars(cfg = null) {
  const vars = {};
  if (!cfg || typeof cfg !== 'object') return vars;
  const kebab = (k) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/(\D)(\d)$/, '$1-$2');
  for (const [k, v] of Object.entries(cfg)) {
    if (v === undefined || v === null || v === '') continue;
    vars[k.startsWith('--') ? k : `--ml-${kebab(k)}`] = String(v);
  }
  return vars;
}

let appliedModeLineVars = [];

function applyModeLineStyle(cfg = getVarOr('mode-line-style', null, null)) {
  if (typeof document === 'undefined' || !document.documentElement?.style) return;
  const root = document.documentElement.style;
  const vars = modeLineStyleVars(cfg);
  for (const k of appliedModeLineVars) if (!(k in vars)) root.removeProperty(k);
  for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
  appliedModeLineVars = Object.keys(vars);
}

/** Merge mode line style overrides into `mode-line-style` and apply immediately (for init.js). */
export function setModeLineStyle(overrides = {}) {
  const prev = getVarOr('mode-line-style', null, null);
  const next = { ...(prev && typeof prev === 'object' ? prev : {}), ...overrides };
  for (const [k, v] of Object.entries(next)) if (v === null || v === undefined) delete next[k];
  return setq('mode-line-style', Object.keys(next).length ? next : null, null);
}

addVariableWatcher('mode-line-style', (_name, value) => applyModeLineStyle(value));
addHook('after-load-theme-hook', function windowApplyModeLineStyle() { applyModeLineStyle(); });
applyModeLineStyle();

let nextId = 1;
let root = null;     // { type: 'leaf', window } | { type: 'split', dir: 'row'|'column', children, weights }
let selected = null; // Window
let lastNormal = null; // most recently selected window that isn't dedicated
let container = null;
let layoutDirty = true;

export class Window {
  constructor(buffer) {
    this.id = nextId++;
    this.buffer = buffer;
    // Each window has its own point; the selected window's point is the buffer's point.
    this.point = new Marker(buffer, buffer.point.pos, buffer.point.insertionType);
    this.prevBuffers = [];   // for quit-window / previous-buffer
    // A dedicated window (a sidebar) only ever shows its own buffer: asking it to show
    // another one shows that buffer in a normal window instead.
    this.dedicated = false;
    this.sidebarId = null;
    this.sidebarSide = null; // 'left' | 'right' for a window along the frame's edge (splitFrame)
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.renderedBuffer = null;
    this.el = null;
    this.bodyEl = null;
    this.headerLineEl = null;
    this.modeLineEl = null;
  }
  get live() { return !!findLeaf(root, this); }
  toString() { return `#<window ${this.id} on ${this.buffer?.name}>`; }
}

function leaf(win) { return { type: 'leaf', window: win }; }

function findLeaf(node, win, parent = null) {
  if (!node) return null;
  if (node.type === 'leaf') return node.window === win ? { node, parent } : null;
  for (const c of node.children) {
    const r = findLeaf(c, win, node);
    if (r) return r;
  }
  return null;
}

/** All windows in tree order (left-to-right, top-to-bottom). */
export function windowList() {
  const out = [];
  const visit = (n) => (n.type === 'leaf' ? out.push(n.window) : n.children.forEach(visit));
  if (root) visit(root);
  return out;
}

export const selectedWindow = () => selected;

export function selectWindow(win) {
  if (!findLeaf(root, win)) throw new PolymerError('error', 'Window is not live');
  if (!win.dedicated) lastNormal = win;
  if (selected !== win) {
    if (selected?.buffer?.live) selected.point.set(selected.buffer.point.pos, selected.buffer);
    selected = win;
    win.buffer.point.set(win.point.pos);
    setBuffer(win.buffer);
    bumpBuffer(win.buffer);
    runHooks('window-selection-change-hook', win);
  }
  scheduleRedisplay();
  return win;
}

export function initWindows(el, buffer) {
  container = el;
  const w = new Window(buffer);
  root = leaf(w);
  selected = w;
  lastNormal = w;
  setBuffer(buffer);
  layoutDirty = true;
  scheduleRedisplay();
  window.addEventListener('resize', () => scheduleRedisplay());
}

/**
 * The window to show buffers in instead of the dedicated window `win`: the most recently
 * selected normal window, else any normal window, else a new one split off `win`.
 */
export function normalWindow(win = selected) {
  if (!win?.dedicated) return win;
  if (lastNormal && lastNormal.live && !lastNormal.dedicated) return lastNormal;
  const other = windowList().find((w) => !w.dedicated);
  if (other) return other;
  const nw = splitWindow(win, 'right');
  nw.prevBuffers = [];
  return nw;
}

/**
 * Show `buffer` in `win` (default: selected window). A dedicated window keeps its buffer:
 * the buffer goes to a normal window instead, which is selected if `win` was.
 */
export function setWindowBuffer(win, buffer) {
  const b = getBuffer(buffer);
  if (!b) throw new PolymerError('error', `No such buffer: ${buffer}`);
  if (win.buffer === b) return;
  if (win.dedicated && win.buffer?.live) {
    const target = normalWindow(win);
    setWindowBuffer(target, b);
    if (win === selected) selectWindow(target);
    return;
  }
  if (win.buffer) {
    win.prevBuffers = [win.buffer, ...win.prevBuffers.filter((x) => x !== win.buffer && x !== b)].slice(0, 50);
  }
  win.buffer = b;
  win.point.insertionType = b.point.insertionType;
  win.point.set(b.point.pos, b);
  win.scrollTop = 0;
  win.scrollLeft = 0;
  if (win === selected) {
    setBuffer(b);
    bumpBuffer(b);
  }
  runHooks('window-buffer-change-hook', win);
  scheduleRedisplay();
}

/** Display a buffer: reuse a window already showing it, else the selected window. */
export function displayBuffer(buffer, { select = true, otherWindow = false } = {}) {
  const b = getBuffer(buffer);
  let win = windowList().find((w) => w.buffer === b);
  if (!win) {
    if (otherWindow) {
      const others = windowList().filter((w) => w !== selected && !w.dedicated);
      win = others[0];
      if (!win) {
        win = splitWindow(selected, 'below');
        win.quitRestore = 'delete'; // quit-window deletes a window made just for this
      }
    } else {
      win = selected;
    }
    setWindowBuffer(win, b);
  }
  if (select) selectWindow(win);
  return win;
}

/**
 * Split `win`. side: 'below' | 'right'. Returns the new window, which shows the same buffer.
 */
export function splitWindow(win = selected, side = 'below') {
  const dir = side === 'right' ? 'row' : 'column';
  const found = findLeaf(root, win);
  if (!found) throw new PolymerError('error', 'Window is not live');
  const nw = new Window(win.buffer);
  nw.point.set(win === selected ? win.buffer.point.pos : win.point.pos);
  nw.scrollTop = win.scrollTop;
  nw.prevBuffers = [...win.prevBuffers];
  const { node, parent } = found;
  if (parent && parent.dir === dir) {
    const i = parent.children.indexOf(node);
    const w = parent.weights[i] / 2;
    parent.children.splice(i + 1, 0, leaf(nw));
    parent.weights.splice(i, 1, w, w);
  } else {
    const split = { type: 'split', dir, children: [leaf(win), leaf(nw)], weights: [1, 1] };
    if (!parent) root = split;
    else parent.children[parent.children.indexOf(node)] = split;
  }
  layoutDirty = true;
  scheduleRedisplay();
  runHooks('window-configuration-change-hook');
  return nw;
}

/**
 * Split the whole frame: a new window showing `buffer` along its left or right edge, as
 * tall as the frame and `px` pixels wide (sidebars). Returns the new window.
 */
export function splitFrame(side, buffer, px) {
  const nw = new Window(buffer);
  const node = leaf(nw);
  const frameW = container?.getBoundingClientRect().width || 1200;
  const frac = Math.max(0.05, Math.min(0.6, px / frameW)); // of the whole frame
  if (root.type === 'split' && root.dir === 'row') {
    // Already a row: one more column at its edge. Its width comes from the columns that
    // aren't sidebars, in proportion (other sidebars keep theirs); weights become
    // fractions of the frame.
    const total = root.weights.reduce((a, b) => a + b, 0) || 1;
    const isSidebar = (n) => n.type === 'leaf' && !!n.window.sidebarSide;
    const fractions = root.weights.map((w) => w / total);
    const sidebarsFrac = fractions.reduce((s, f, k) => (isSidebar(root.children[k]) ? s + f : s), 0);
    const room = 1 - sidebarsFrac;
    const take = Math.min(frac, room * 0.9);
    root.weights = fractions.map((f, k) => (isSidebar(root.children[k]) || !room ? f : (f * (room - take)) / room));
    if (side === 'left') { root.children.unshift(node); root.weights.unshift(take); }
    else { root.children.push(node); root.weights.push(take); }
  } else {
    const w = frac / (1 - frac);
    root = side === 'left'
      ? { type: 'split', dir: 'row', children: [node, root], weights: [w, 1] }
      : { type: 'split', dir: 'row', children: [root, node], weights: [1, w] };
  }
  layoutDirty = true;
  scheduleRedisplay();
  runHooks('window-configuration-change-hook');
  return nw;
}

export function deleteWindow(win = selected) {
  const found = findLeaf(root, win);
  if (!found) throw new PolymerError('error', 'Window is not live');
  const { node, parent } = found;
  if (!parent) throw new PolymerError('error', 'Attempt to delete minibuffer or sole ordinary window');
  const i = parent.children.indexOf(node);
  const order = windowList();
  parent.children.splice(i, 1);
  const [freed] = parent.weights.splice(i, 1);
  const isSidebar = (n) => n?.type === 'leaf' && !!n.window.sidebarSide;
  if (win.sidebarSide) {
    // A sidebar gives its width back to every other column, in proportion, as splitFrame
    // took it: showing and hiding one leaves the other columns as they were.
    const rest = parent.weights.reduce((sum, w, k) => (isSidebar(parent.children[k]) ? sum : sum + w), 0);
    parent.weights = parent.weights.map((w, k) => (isSidebar(parent.children[k]) || !rest ? w : w + (freed * w) / rest));
  } else {
    // The space goes to a neighbour: the one before, unless that's a sidebar.
    const k = i > 0 && !isSidebar(parent.children[i - 1]) ? i - 1 : Math.min(i, parent.children.length - 1);
    parent.weights[k] += freed;
  }
  if (parent.children.length === 1) {
    // Collapse the split into its remaining child.
    const only = parent.children[0];
    const gp = findParent(root, parent);
    if (!gp) root = only;
    else {
      const j = gp.children.indexOf(parent);
      if (only.type === 'split' && only.dir === gp.dir) {
        gp.children.splice(j, 1, ...only.children);
        const total = only.weights.reduce((a, b) => a + b, 0);
        gp.weights.splice(j, 1, ...only.weights.map((w) => (w / total) * gp.weights[j]));
      } else {
        gp.children[j] = only;
      }
    }
  }
  if (selected === win) {
    // The nearest window before it (else after it) that isn't a sidebar.
    const idx = order.indexOf(win);
    const normal = (w) => w !== win && !w.dedicated;
    const next = order.slice(0, idx).reverse().find(normal) ?? order.slice(idx + 1).find(normal) ?? windowList()[0];
    selectWindow(next);
  }
  layoutDirty = true;
  scheduleRedisplay();
  runHooks('window-configuration-change-hook');
}

function findParent(node, target) {
  if (node.type !== 'split') return null;
  for (const c of node.children) {
    if (c === target) return node;
    const r = findParent(c, target);
    if (r) return r;
  }
  return null;
}

/**
 * A snapshot of the window layout: splits with their sizes, and for each window its
 * buffer, point, scroll position and whether it is selected. Buffers are live objects;
 * use this in memory (perspectives serialize it themselves).
 */
export function windowConfiguration() {
  const snap = (node) => {
    if (node.type === 'leaf') {
      const w = node.window;
      return {
        type: 'leaf',
        buffer: w.buffer,
        point: w === selected ? w.buffer.point.pos : w.point.pos,
        scrollTop: w.scrollTop ?? 0,
        selected: w === selected,
        prevBuffers: [...w.prevBuffers],
        dedicated: w.dedicated,
        sidebarId: w.sidebarId,
        sidebarSide: w.sidebarSide,
      };
    }
    return { type: 'split', dir: node.dir, weights: [...node.weights], children: node.children.map(snap) };
  };
  return root ? snap(root) : null;
}

/**
 * Replace the window layout with a configuration from windowConfiguration(). Windows
 * whose buffer is gone show `fallback` instead.
 */
export function setWindowConfiguration(config, fallback) {
  if (!config) return;
  for (const w of windowList()) w.point.detach();
  let sel = null;
  const build = (n) => {
    if (n.type === 'leaf') {
      const live = n.buffer?.live;
      const buf = live ? n.buffer : fallback;
      const w = new Window(buf);
      w.point.set(live ? n.point : buf.point.pos);
      w.scrollTop = live ? n.scrollTop ?? 0 : 0;
      w.prevBuffers = (n.prevBuffers ?? []).filter((b) => b.live && b !== buf);
      if (live && n.dedicated) { w.dedicated = true; w.sidebarId = n.sidebarId ?? null; w.sidebarSide = n.sidebarSide ?? null; }
      if (n.selected) sel = w;
      return leaf(w);
    }
    const children = n.children.map(build);
    return { type: 'split', dir: n.dir, weights: [...(n.weights ?? children.map(() => 1))], children };
  };
  root = build(config);
  const target = sel ?? windowList()[0];
  selected = target;
  lastNormal = target.dedicated ? windowList().find((w) => !w.dedicated) ?? null : target;
  target.buffer.point.set(target.point.pos);
  setBuffer(target.buffer);
  bumpBuffer(target.buffer);
  layoutDirty = true;
  scheduleRedisplay();
  runHooks('window-configuration-change-hook');
}

/** Make `win` the only window, except for sidebars (frame-edge windows), which stay. */
export function deleteOtherWindows(win = selected) {
  const sides = win.sidebarSide ? [] : windowList().filter((w) => w !== win && w.sidebarSide);
  if (!sides.length) {
    root = leaf(win);
  } else {
    // Sidebars keep their widths; the rest of the frame is `win`'s.
    const width = (w) => w.el?.getBoundingClientRect().width || 300;
    const frameW = container?.getBoundingClientRect().width || 1200;
    const left = sides.filter((w) => w.sidebarSide === 'left');
    const right = sides.filter((w) => w.sidebarSide === 'right');
    const order = [...left, win, ...right];
    const used = sides.reduce((a, w) => a + width(w), 0);
    root = {
      type: 'split',
      dir: 'row',
      children: order.map(leaf),
      weights: order.map((w) => (w === win ? Math.max(100, frameW - used) : width(w))),
    };
  }
  selectWindow(win);
  layoutDirty = true;
  scheduleRedisplay();
  runHooks('window-configuration-change-hook');
}

export function balanceWindows() {
  const visit = (n) => {
    if (n.type !== 'split') return;
    n.weights = n.children.map(() => 1);
    n.children.forEach(visit);
  };
  if (root) visit(root);
  layoutDirty = true;
  scheduleRedisplay();
}

/** Select the window `n` steps away in tree order. */
export function otherWindow(n = 1) {
  const ws = windowList();
  const i = ws.indexOf(selected);
  return selectWindow(ws[(((i + n) % ws.length) + ws.length) % ws.length]);
}

/** The window adjacent to `win` in direction 'left' | 'right' | 'up' | 'down', or null. */
export function windowInDirection(dir, win = selected) {
  const r = win.el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  let best = null;
  let bestDist = Infinity;
  for (const w of windowList()) {
    if (w === win) continue;
    const o = w.el.getBoundingClientRect();
    const eps = 2;
    let ok = false;
    if (dir === 'left') ok = o.right <= r.left + eps && o.bottom > r.top && o.top < r.bottom;
    if (dir === 'right') ok = o.left >= r.right - eps && o.bottom > r.top && o.top < r.bottom;
    if (dir === 'up') ok = o.bottom <= r.top + eps && o.right > r.left && o.left < r.right;
    if (dir === 'down') ok = o.top >= r.bottom - eps && o.right > r.left && o.left < r.right;
    if (!ok) continue;
    const d = Math.hypot(o.left + o.width / 2 - cx, o.top + o.height / 2 - cy);
    if (d < bestDist) { bestDist = d; best = w; }
  }
  return best;
}

/** Return to the previous buffer shown in `win`. */
export function switchToPrevBuffer(win = selected, { bury = false } = {}) {
  if (win.dedicated) return null;
  const cur = win.buffer;
  const prev = win.prevBuffers.find((b) => b.live && b !== cur)
    ?? bufferList().find((b) => b !== cur && !windowList().some((w) => w.buffer === b));
  if (!prev) return null;
  setWindowBuffer(win, prev);
  if (bury) win.prevBuffers = win.prevBuffers.filter((b) => b !== cur);
  return prev;
}

/** Replace a killed buffer in every window showing it. */
export function replaceBufferInWindows(buf) {
  for (const w of windowList()) {
    if (w.buffer !== buf) continue;
    if (w.dedicated) {
      if (windowList().length > 1) { deleteWindow(w); continue; }
      w.dedicated = false; // the sole window: let it show something else
      w.sidebarId = null;
      w.sidebarSide = null;
    }
    w.prevBuffers = w.prevBuffers.filter((b) => b !== buf && b.live);
    const next = w.prevBuffers[0] ?? bufferList().find((b) => b !== buf);
    if (next) setWindowBuffer(w, next);
  }
}

// ---------------------------------------------------------------------------
// Rendering

function onWindowMouseDown(w, e) {
  if (e.button !== 0) return;
  const body = w.bodyEl;
  const inBody = body.contains(e.target);
  // Ignore clicks on the scrollbars.
  const r = body.getBoundingClientRect();
  const onScrollbar = e.clientX - r.left > body.clientWidth || e.clientY - r.top > body.clientHeight;
  if (selected !== w) selectWindow(w);
  // Views that select their text natively (the Markdown viewer) handle the mouse
  // themselves: no point to move, and the browser's own selection must start.
  if (inBody && !onScrollbar && w.buffer.customRenderer && w.buffer.selectableText) {
    setSelectingText(true);
    const up = () => {
      document.removeEventListener('mouseup', up);
      setSelectingText(false);
      if (document.getSelection()?.isCollapsed !== false) focusInput(); // just a click
    };
    document.addEventListener('mouseup', up);
    return;
  }
  // Custom interactive views (like draw-mode) handle pointer events directly on their own DOM.
  if (inBody && !onScrollbar && w.buffer.customRenderer && w.buffer.customPointer) {
    if (!e.target?.closest?.('input, textarea, select, [contenteditable]') && !body.contains(document.activeElement)) {
      focusInput();
    }
    return;
  }
  // Inline embedded widgets (e.g. interactive HTML apps in agent buffers) handle their own events.
  if (inBody && !onScrollbar && e.target?.closest?.('.line-embeds')) {
    return;
  }
  // A click in the gutter's sign column (toggles a breakpoint, say) doesn't move point.
  if (inBody && !onScrollbar && eventInSignColumn(w, e)) {
    e.preventDefault();
    runHooks('mouse-sign-column-click-hook', w, w.buffer.lineAt(offsetFromEvent(w, e)), e);
    scheduleRedisplay();
    focusInput();
    return;
  }
  if (inBody && !onScrollbar) {
    e.preventDefault();
    const off = offsetFromEvent(w, e);
    w.buffer.point.set(off);
    w.point.set(off);
    runHooks('mouse-set-point-hook', w, off);
    scheduleRedisplay();
    // Dragging selects (the vim layer turns this into visual state).
    let last = off;
    const move = (ev) => {
      const p = offsetFromEvent(w, ev);
      if (p === last) return;
      last = p;
      runHooks('mouse-drag-hook', w, off, p);
      w.point.set(w.buffer.point.pos);
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }
  focusInput();
}

function buildLayout(node) {
  if (node.type === 'leaf') {
    const w = node.window;
    if (!w.el) {
      w.el = document.createElement('div');
      w.el.className = 'window';
      w.headerLineEl = document.createElement('div');
      w.headerLineEl.className = 'header-line';
      w.headerLineEl.style.display = 'none'; // Hidden by default
      const body = createView(w, () => scheduleRedisplay());
      w.modeLineEl = document.createElement('div');
      w.modeLineEl.className = 'mode-line';
      w.el.append(w.headerLineEl, body, w.modeLineEl);
      w.el.addEventListener('mousedown', (e) => onWindowMouseDown(w, e));
      // (window, offset, event): sidebars act on the item, for example.
      w.el.addEventListener('dblclick', (e) => {
        if (e.button !== 0 || !w.bodyEl.contains(e.target)) return;
        if (w.buffer.customRenderer && w.buffer.customPointer) return;
        runHooks('mouse-double-click-hook', w, offsetFromEvent(w, e), e);
      });
      // Buffers can take over the wheel (a terminal scrolls its own history).
      body.addEventListener('wheel', (e) => {
        // C-wheel (Cmd-wheel too) zooms text; buffers that draw themselves handle it below.
        if ((e.ctrlKey || e.metaKey) && !w.buffer?.customRenderer) {
          e.preventDefault();
          runHooks('mouse-wheel-zoom-hook', w, e);
          return;
        }
        if (w.buffer?.onWheel && w.buffer.onWheel(e, w)) e.preventDefault();
      }, { passive: false });
    }
    return w.el;
  }
  const el = document.createElement('div');
  el.className = `split split-${node.dir}`;
  node.el = el;
  node.children.forEach((c, i) => {
    if (i > 0) el.appendChild(makeDivider(node, i - 1));
    const child = buildLayout(c);
    child.style.flex = `${node.weights[i]} 1 0`;
    el.appendChild(child);
  });
  return el;
}

const elementOf = (node) => (node.type === 'leaf' ? node.window.el : node.el);

/** Smallest size (px) a child of a split may shrink to. */
function minSize(horizontal) {
  const { cw, lh } = viewMetrics();
  return horizontal ? 10 * cw : 3 * lh;
}

/**
 * Give a split's children new pixel sizes (in order). Sizes become weights, so they
 * scale with the frame afterwards.
 */
function applySizes(node, sizes) {
  const total = sizes.reduce((a, b) => a + b, 0) || 1;
  const weightSum = node.weights.reduce((a, b) => a + b, 0) || node.children.length;
  node.weights = sizes.map((s) => (s / total) * weightSum);
  node.children.forEach((c, i) => {
    const el = elementOf(c);
    if (el) el.style.flex = `${node.weights[i]} 1 0`;
  });
  scheduleRedisplay();
  runHooks('window-size-change-hook');
}

function childSizes(node) {
  const horizontal = node.dir === 'row';
  return node.children.map((c) => {
    const r = elementOf(c)?.getBoundingClientRect();
    return r ? (horizontal ? r.width : r.height) : 0;
  });
}

/** Move `delta` px from child j to child i of a split (negative shrinks i). */
function transfer(node, i, j, delta) {
  const horizontal = node.dir === 'row';
  const sizes = childSizes(node);
  const min = minSize(horizontal);
  const d = Math.max(min - sizes[i], Math.min(sizes[j] - min, delta));
  sizes[i] += d;
  sizes[j] -= d;
  applySizes(node, sizes);
  return d;
}

function makeDivider(node, i) {
  const div = document.createElement('div');
  div.className = 'divider';
  div.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const horizontal = node.dir === 'row';
    const start = horizontal ? e.clientX : e.clientY;
    const startSizes = childSizes(node);
    const min = minSize(horizontal);
    const pair = startSizes[i] + startSizes[i + 1];
    document.body.classList.add(horizontal ? 'resizing-col' : 'resizing-row');
    const move = (ev) => {
      const delta = (horizontal ? ev.clientX : ev.clientY) - start;
      const a = Math.max(min, Math.min(pair - min, startSizes[i] + delta));
      const sizes = [...startSizes];
      sizes[i] = a;
      sizes[i + 1] = pair - a;
      applySizes(node, sizes);
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('resizing-col', 'resizing-row');
      focusInput();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  // Double-click a divider to even out its two windows.
  div.addEventListener('dblclick', () => {
    const sizes = childSizes(node);
    const half = (sizes[i] + sizes[i + 1]) / 2;
    sizes[i] = half;
    sizes[i + 1] = half;
    applySizes(node, sizes);
  });
  return div;
}

/** The split (and the child of it containing `win`) that sizes `win` in a direction. */
function sizingSplit(win, horizontal) {
  const found = findLeaf(root, win);
  if (!found) throw new PolymerError('error', 'Window is not live');
  let node = found.node;
  let parent = found.parent;
  while (parent && parent.dir !== (horizontal ? 'row' : 'column')) {
    node = parent;
    parent = findParent(root, parent);
  }
  return parent ? { parent, index: parent.children.indexOf(node) } : null;
}

/**
 * Grow `win` by `lines` lines (or columns, if horizontal); negative shrinks. Space comes
 * from the neighbouring window. Returns the change actually made, in lines/columns.
 */
export function resizeWindow(win = selected, lines = 1, horizontal = false) {
  const s = sizingSplit(win, horizontal);
  if (!s) throw new PolymerError('user-error', `No window ${horizontal ? 'beside' : 'above or below'} this one to take space from`);
  const { parent, index } = s;
  const j = index < parent.children.length - 1 ? index + 1 : index - 1;
  const { cw, lh } = viewMetrics();
  const unit = horizontal ? cw : lh;
  return Math.round(transfer(parent, index, j, lines * unit) / unit);
}

/**
 * Size a freshly split window to `px` pixels wide, out of `pairPx`: the width it and its
 * neighbour share. Works before layout, by setting the split's weights.
 */
export function setWindowWidth(win, px, pairPx) {
  const s = sizingSplit(win, true);
  if (!s || !(pairPx > 0)) return;
  const { parent, index } = s;
  const j = index < parent.children.length - 1 ? index + 1 : index - 1;
  const sum = parent.weights[index] + parent.weights[j];
  const frac = Math.max(0.1, Math.min(0.9, px / pairPx));
  parent.weights[index] = sum * frac;
  parent.weights[j] = sum - parent.weights[index];
  layoutDirty = true;
  scheduleRedisplay();
}

/** Make `win` as large as possible in one direction (the others keep their minimum). */
export function maximizeWindow(win = selected, horizontal = false) {
  const s = sizingSplit(win, horizontal);
  if (!s) return;
  const { parent, index } = s;
  const sizes = childSizes(parent);
  const total = sizes.reduce((a, b) => a + b, 0);
  const min = minSize(horizontal);
  const out = sizes.map((_, i) => (i === index ? total - min * (sizes.length - 1) : min));
  applySizes(parent, out);
}

const STATE_TAGS = { normal: 'N', insert: 'I', visual: 'V', 'visual-line': 'VL', 'visual-block': 'VB', motion: 'M', emacs: 'E', replace: 'R', operator: 'O' };

function defaultModeLine(win, buf) {
  const mode = majorModeInfo(buf.mode);
  const minors = [...buf.minorModes].map((m) => minorModeInfo(m)?.lighter).filter(Boolean);
  const point = win === selected ? buf.point.pos : win.point.pos;
  const { line, col } = buf.posAt(point);
  const flag = buf.readOnly ? (buf.modified && buf.file ? '%*' : '%%') : (buf.modified ? '**' : '--');
  // From the window's last render, so building the mode line doesn't measure the page.
  const scroll = viewScrollInfo(win);
  let where = 'All';
  if (scroll && scroll.height > scroll.viewH + 1) {
    if (scroll.top <= 0) where = 'Top';
    else if (scroll.top + scroll.viewH >= scroll.height - 1) where = 'Bot';
    else where = `${Math.round((scroll.top / (scroll.height - scroll.viewH)) * 100)}%`;
  }
  let state = buf.state;
  if (state === 'visual') state = { line: 'visual-line', block: 'visual-block' }[buf.vim?.visual?.type] ?? 'visual';
  const segments = getVarOr('mode-line-segments', [], buf)
    .map((f) => { try { return f(win, buf); } catch { return ''; } })
    .filter(Boolean);
  // Buffers that aren't text describe themselves instead of line:column.
  const position = buf.modeLineInfo ? buf.modeLineInfo(win) : `${line + 1}:${col}  ${where}`;
  const scale = textScale(buf);
  return {
    state,
    left: `${segments.length ? `${segments.join(' ')} ` : ''}${flag} ${buf.name}`,
    right: `${scale === 1 ? '' : `${Math.round(scale * 100)}%  `}${position}  (${[mode?.lighter ?? buf.mode, ...minors].join(' ')})`,
  };
}

function renderModeLine(win) {
  const buf = win.buffer;
  const fmt = getVarOr('mode-line-format', null, buf);
  const el = win.modeLineEl;
  el.classList.toggle('active', win === selected);
  // Rebuilt only when its text changes (redisplay runs after every command and scroll).
  if (typeof fmt === 'function') {
    const text = String(fmt(win, buf));
    if (win.modeLineKey !== `custom\0${text}`) {
      el.textContent = text;
      win.modeLineKey = `custom\0${text}`;
    }
    return;
  }
  const m = defaultModeLine(win, buf);
  const key = `${m.state}\0${m.left}\0${m.right}`;
  if (win.modeLineKey === key) return;
  win.modeLineKey = key;
  const tag = document.createElement('span');
  tag.className = `state-tag state-${m.state.replace(/^visual-.*/, 'visual')}`;
  tag.textContent = ` ${STATE_TAGS[m.state] ?? '?'} `;
  const left = document.createElement('span');
  left.className = 'ml-left';
  left.textContent = m.left;
  const right = document.createElement('span');
  right.className = 'ml-right';
  right.textContent = m.right;
  el.replaceChildren(tag, left, right);
}

function renderWindow(win) {
  const buf = win.buffer;
  const isSel = win === selected;
  // Apply window classes before rendering so buffer-specific typography/CSS variables
  // (e.g. .agent-window, .term-window) are active during layout and cursor measurement.
  win.el.classList.toggle('selected', isSel);
  win.el.classList.toggle('sidebar-window', !!win.sidebarSide);
  win.el.classList.toggle('term-window', !!buf?.term);
  win.el.classList.toggle('agent-window', !!buf?.agent);
  // The selected window shows (and owns) the buffer's point.
  const point = isSel ? buf.point.pos : win.point.pos;
  const newPoint = renderView(win, isSel, point);
  if (isSel) {
    if (newPoint !== point) buf.point.set(newPoint);
    win.point.set(buf.point.pos);
  } else if (newPoint !== point) {
    win.point.set(newPoint);
  }
  renderModeLine(win);
}

/** A buffer that wants a header line sets `buffer.headerLine` (a string); others get none. */
function renderHeaderLine(win) {
  const el = win.headerLineEl;
  if (!el) return;
  const text = win.buffer?.headerLine;
  if (text && el.textContent !== text) el.textContent = text;
  const display = text ? '' : 'none';
  if (el.style.display !== display) el.style.display = display;
}

function redisplayWindows() {
  if (!container || !root) return;
  if (layoutDirty) {
    container.replaceChildren(buildLayout(root));
    for (const w of windowList()) {
      // Re-attaching resets scroll positions; restore them without it counting as a user scroll.
      if (w.bodyEl.scrollTop !== w.scrollTop || w.bodyEl.scrollLeft !== (w.scrollLeft ?? 0)) {
        w.programmaticScroll = true;
        w.bodyEl.scrollTop = w.scrollTop;
        w.bodyEl.scrollLeft = w.scrollLeft ?? 0;
      }
      w.renderKey = null;
    }
    layoutDirty = false;
  }
  const windows = windowList();
  // Measure every window up front (after header lines, which change their heights), so
  // the browser lays the page out once here instead of after each window's changes.
  for (const w of windows) renderHeaderLine(w);
  for (const w of windows) measureView(w);
  // Render the selected window last so it can position the input element.
  for (const w of windows) if (w !== selected) renderWindow(w);
  if (selected) renderWindow(selected);
  runHooks('post-redisplay-hook', selected);
}

onRedisplay(redisplayWindows);

/** Scroll a window by `lines` (negative scrolls up). The cursor follows if it leaves the view. */
export function scrollWindow(lines, win = selected) {
  win.bodyEl.scrollTop += lines * viewMetrics(win.buffer).lh;
  win.scrollTop = win.bodyEl.scrollTop;
  win.userScrolled = true;
  scheduleRedisplay();
}

export function windowBodyLines(win = selected) {
  return visibleLineCount(win);
}

export function scrollToEdge(edge, win = selected) {
  win.bodyEl.scrollTop = edge === 'top' ? 0 : win.bodyEl.scrollHeight;
  win.scrollTop = win.bodyEl.scrollTop;
  win.userScrolled = true;
  scheduleRedisplay();
}

export { currentBuffer };
