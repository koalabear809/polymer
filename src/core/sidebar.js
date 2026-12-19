// Sidebars: windows along the left or right edge of the frame, as tall as the frame.
//
// A sidebar only ever shows its own buffer: anything else asked to display there goes to
// a normal window (see setWindowBuffer). Its window is found by its sidebarId rather than
// held on to, so a sidebar survives perspective switches, which rebuild every window.
// delete-other-windows keeps sidebars.
//
// Most sidebars (the file tree, dashboards, ...) are lists of lines to act on. Define one
// with a render function and Polymer manages the buffer, the cursor and the keys:
//
//   defineSidebar('projects', {
//     side: 'left',                 // or 'right'
//     width: 280,                   // px (default: sidebar-width)
//     title: 'Projects',            // buffer name *Projects*, and the mode line
//     render: async (sidebar) => [  // the lines, top to bottom (may return a promise)
//       { text: 'Projects', face: 'sidebar-heading' },
//       ...projects.map((p) => ({
//         text: `  ${p.name}`,
//         key: p.name,              // keeps the cursor on this item across refreshes
//         col: 2,                   // where the cursor goes on the line
//         faces: [{ from: 2, to: 2 + p.name.length, face: 'sidebar-item' }],
//         action: () => openProject(p),  // RET (and double-click)
//         data: p,                  // anything; sidebarItemAtPoint() returns the item
//       })),
//     ],
//     mode: 'projects-mode',        // optional major mode, derived from sidebar-mode
//     setup: (buffer, sidebar) => {},   // once, when its buffer is made
//   })
//   toggleSidebar('projects')       // or showSidebar / hideSidebar
//   refreshSidebar('projects')      // after its data changes
//
// render can read sidebar.columns (characters per line) to fit long text; a sidebar whose
// render reads it is rendered again when its width changes.
//
// Items are strings or { text, face, faces, key, col, action, data }. In sidebar-mode, RET
// runs the item's action, g r refreshes and q hides the sidebar.
//
// createSidebar(id, buffer, { side, width }) is the lower level: a sidebar for a buffer
// you fill and manage yourself.

import { defvar, getVarOr, setLocal, defcommand, addHook } from './registry.js';
import { defineMajorMode, setMajorMode } from './modes.js';
import { defineKey } from './keymap.js';
import { getBufferCreate, currentBuffer } from './buffer.js';
import {
  splitFrame, deleteWindow, selectedWindow, selectWindow, setWindowBuffer, windowList, switchToPrevBuffer,
} from './window.js';
import { scheduleRedisplay } from './redisplay.js';
import { viewMetrics } from './view.js';
import { PolymerError } from './errors.js';
import { reportError } from './command-loop.js';

defvar('sidebar-width', 300, { doc: 'Width of a newly shown sidebar, in pixels (a sidebar can set its own).' });

const sidebars = new Map(); // id -> sidebar

const windowOf = (id) => windowList().find((w) => w.dedicated && w.sidebarId === id) ?? null;

function makeSidebar(id, buffer, options) {
  return {
    id,
    side: options.side === 'right' ? 'right' : 'left',
    width: options.width ?? null, // px; remembered when the sidebar is hidden
    exclusive: !!options.exclusive, // mutually exclusive with other sidebars on the same edge
    buffer,
    def: null,                    // defineSidebar's definition, for rendered sidebars
    get window() { return windowOf(id); },
    get visible() { return !!windowOf(id); },
    /**
     * Characters that fit on a line of the sidebar, or null while it isn't laid out. A
     * render function that reads this is rendered again when the sidebar's width changes.
     */
    get columns() {
      const cols = columnsOf(windowOf(id));
      const state = this.buffer?.sidebar;
      if (state) { state.usesColumns = true; state.readColumns = cols; }
      return cols;
    },
  };
}

const FRINGE_PX = 8; // the space before a line's text (view.js)

function columnsOf(win) {
  const px = win?.bodyEl?.clientWidth;
  if (!px) return null;
  return Math.max(1, Math.floor((px - FRINGE_PX) / viewMetrics(win.buffer).cw) - 1);
}

/**
 * A sidebar showing `buffer` (which you manage). Defining it again with another buffer
 * switches the buffer it shows.
 */
export function createSidebar(id, buffer, options = {}) {
  const existing = sidebars.get(id);
  if (existing) {
    if (options.side) existing.side = options.side === 'right' ? 'right' : 'left';
    if (options.width) existing.width = options.width;
    if (options.exclusive !== undefined) existing.exclusive = !!options.exclusive;
    if (existing.buffer !== buffer) {
      existing.buffer = buffer;
      const w = windowOf(id);
      if (w) {
        w.dedicated = false; // let the new buffer in
        setWindowBuffer(w, buffer);
        w.dedicated = true;
      }
    }
    return existing;
  }
  const sidebar = makeSidebar(id, buffer, options);
  sidebars.set(id, sidebar);
  return sidebar;
}

function requireSidebar(id) {
  const s = sidebars.get(id);
  if (!s) throw new PolymerError('error', `No sidebar named ${id}`);
  return s;
}

/** Show a sidebar along its edge of the frame. Options: { select = true }. */
export function showSidebar(id, options = {}) {
  const s = requireSidebar(id);
  // Showing already (its first render can take a while): the same window.
  s.showing ??= showInternal(s, options).finally(() => { s.showing = null; });
  return s.showing;
}

async function showInternal(s, { select = true }) {
  const id = s.id;
  if (s.def) await ensureRendered(s);
  const existing = windowOf(id);
  if (existing) {
    if (existing.sidebarSide === s.side) {
      if (select) selectWindow(existing);
      return existing;
    }
    hideSidebar(id);
  }
  // Mutually exclusive sidebars: close any other visible sidebar on the same edge when
  // either this sidebar or the visible one is marked exclusive.
  for (const [otherId, other] of sidebars) {
    if (otherId !== id && other.side === s.side && windowOf(otherId) && (s.exclusive || other.exclusive)) {
      hideSidebar(otherId);
    }
  }
  const win = splitFrame(s.side, s.buffer, s.width ?? s.def?.width ?? getVarOr('sidebar-width', 300));
  win.dedicated = true;
  win.sidebarId = id;
  win.sidebarSide = s.side;
  win.prevBuffers = [];
  win.quitRestore = null;
  win.point.set(s.buffer.point.pos);
  if (select) selectWindow(win);
  scheduleRedisplay();
  return win;
}

/** Hide a sidebar (its buffer stays, for next time). */
export function hideSidebar(id) {
  const w = windowOf(id);
  if (!w) return;
  const s = sidebars.get(id);
  const px = w.el?.getBoundingClientRect().width;
  if (s && px > 0) s.width = Math.round(px); // shown again at the width it was left at
  if (windowList().length > 1) {
    deleteWindow(w);
  } else {
    // The sidebar is the only window left: turn it back into a normal window.
    w.dedicated = false;
    w.sidebarId = null;
    w.sidebarSide = null;
    switchToPrevBuffer(w, { bury: true });
  }
  scheduleRedisplay();
}

/** Show the sidebar if it's hidden, else hide it. */
export async function toggleSidebar(id) {
  const s = requireSidebar(id);
  // Toggled again while it's still being shown: hide it once it is.
  if (s.showing) {
    await s.showing;
    hideSidebar(id);
    return;
  }
  if (windowOf(id)) hideSidebar(id);
  else await showSidebar(id);
}

/** Select a visible sidebar's window. */
export function focusSidebar(id) {
  const w = windowOf(id);
  if (w) selectWindow(w);
}

export const isSidebarVisible = (id) => !!windowOf(id);
export const getSidebar = (id) => sidebars.get(id) ?? null;
export const sidebarList = () => [...sidebars.values()];

/** Hide a sidebar and forget it. */
export function destroySidebar(id) {
  if (!sidebars.has(id)) return;
  hideSidebar(id);
  sidebars.delete(id);
}

/** A visible sidebar on the given side, or null. */
export function sidebarInDirection(side) {
  for (const [id, s] of sidebars) if (s.side === side && windowOf(id)) return s;
  return null;
}

/** The sidebar whose window is selected, or null. */
export function getFocusedSidebar() {
  const sel = selectedWindow();
  return sel?.dedicated && sel.sidebarId ? sidebars.get(sel.sidebarId) ?? null : null;
}

/** Redraw a sidebar: a defined one renders its items again; any other just redisplays. */
export async function updateSidebar(id) {
  const s = sidebars.get(id);
  if (s?.def) await refreshSidebar(id);
  else scheduleRedisplay();
}

// ---------------------------------------------------------------------------
// Rendered sidebars

defineMajorMode('sidebar-mode', {
  parent: 'special-mode',
  lighter: 'Sidebar',
  doc: 'A sidebar listing items: RET acts on the item at point, g r refreshes, q hides the sidebar.',
});

/** Define (or redefine) a sidebar whose lines come from `render`. See the top of this file. */
export function defineSidebar(id, def) {
  if (typeof def?.render !== 'function') throw new PolymerError('error', `defineSidebar ${id}: render must be a function`);
  const s = sidebars.get(id) ?? makeSidebar(id, null, def);
  s.def = { ...def };
  if (def.side) s.side = def.side === 'right' ? 'right' : 'left';
  if (def.exclusive !== undefined) s.exclusive = !!def.exclusive;
  sidebars.set(id, s);
  // Already showing: pick up the new definition.
  if (s.buffer?.live && s.buffer.sidebar) refreshSidebar(id).catch(() => {});
  return s;
}

function sidebarBufferFor(s) {
  if (s.buffer?.live && s.buffer.sidebar) return s.buffer;
  const d = s.def;
  const b = getBufferCreate(d.buffer ?? `*${d.title ?? s.id}*`);
  setMajorMode(b, d.mode ?? 'sidebar-mode');
  b.undoEnabled = false;
  setLocal('display-line-numbers', false, b);
  b.sidebar = { id: s.id, items: [], decos: [], generation: 0 };
  b.decorators.push((buf, line) => buf.sidebar?.decos[line] ?? null);
  createSidebar(s.id, b, {});
  d.setup?.(b, s);
  return b;
}

async function ensureRendered(s) {
  const b = sidebarBufferFor(s);
  if (!b.sidebar.rendered) await refreshSidebar(s.id, { focus: null });
  return b;
}

/** The buffer of a defined sidebar (made on first use). */
export function sidebarBuffer(id) {
  const s = requireSidebar(id);
  return s.def ? sidebarBufferFor(s) : s.buffer;
}

const normalizeItem = (item) => (typeof item === 'string' ? { text: item } : { ...item, text: String(item?.text ?? '') });

/**
 * Put `items` into `buffer` as its text, one line each, with their faces. The buffer keeps
 * them for sidebarItemAt (a sidebar's buffer in its sidebar state, any other buffer in
 * buffer.listing). refreshSidebar uses this, and so can a buffer that shows the same kind
 * of list outside a sidebar (a dashboard). Returns the normalized items.
 */
export function renderItemsInto(buffer, items) {
  items = items.map(normalizeItem);
  const lines = [];
  const decos = [];
  for (const item of items) {
    // One line per item.
    const text = item.text.replace(/\r?\n.*$/s, '');
    lines.push(text);
    const d = [];
    if (item.face && text.length) d.push({ from: 0, to: text.length, face: item.face });
    for (const f of item.faces ?? []) if (f.to > f.from) d.push({ from: f.from, to: Math.min(f.to, text.length), face: f.face });
    decos.push(d);
  }
  let state = buffer.sidebar;
  if (!state) {
    if (!buffer.listing) {
      buffer.listing = { items: [], decos: [] };
      buffer.decorators.push((buf, line) => buf.listing?.decos[line] ?? null);
    }
    state = buffer.listing;
  }
  state.items = items;
  state.decos = decos;
  buffer.setText(lines.join('\n'));
  return items;
}

/**
 * Render a defined sidebar's items again. The cursor stays on the item with the same key
 * (else the same line); `focus` puts it on the item with that key instead (null: the first
 * item with an action).
 */
export async function refreshSidebar(id, { focus } = {}) {
  const s = requireSidebar(id);
  if (!s.def) return scheduleRedisplay();
  const b = sidebarBufferFor(s);
  const state = b.sidebar;
  const gen = ++state.generation;
  state.readColumns = undefined;
  const rendered = (await s.def.render(s, b)) ?? [];
  const renderedFor = state.readColumns; // the width render fitted its text to, if it asked
  if (gen !== state.generation || !b.live) return; // a newer refresh got there first
  // Where the cursor is now: it may have moved while render ran. (An unselected sidebar's
  // cursor is its window's.)
  const win = windowOf(id);
  const line = b.lineAt(win && win !== selectedWindow() ? win.point.pos : b.point.pos);
  const keep = focus !== undefined ? focus : state.items[line]?.key;
  state.rendered = true;
  // What it was rendered for: if the width changed while render ran, the refit hook sees
  // the difference and renders again.
  state.columns = renderedFor !== undefined ? renderedFor : columnsOf(windowOf(id));
  const items = renderItemsInto(b, rendered);
  // Where the cursor goes.
  let target = keep != null ? items.findIndex((it) => it.key === keep) : -1;
  if (target < 0) {
    target = focus === null
      ? Math.max(0, items.findIndex((it) => it.action))
      : Math.min(line, Math.max(0, items.length - 1));
  }
  const pos = b.offsetAt(target, items[target]?.col ?? 0);
  b.point.set(pos);
  if (win && win !== selectedWindow()) win.point.set(pos);
  scheduleRedisplay();
}

/** The item on `line` of a defined sidebar's buffer (default: at point), or null. */
export function sidebarItemAt(b = currentBuffer(), line = b?.lineAt()) {
  return (b?.sidebar ?? b?.listing)?.items[line] ?? null;
}

export const sidebarItemAtPoint = (b = currentBuffer()) => sidebarItemAt(b);

function sidebarOfBuffer(b = currentBuffer()) {
  const id = b?.sidebar?.id ?? [...sidebars.values()].find((s) => s.buffer === b)?.id;
  return id ? sidebars.get(id) : null;
}

defcommand('sidebar-activate', { doc: 'Act on the sidebar item at point (RET): run its action.' }, async () => {
  const b = currentBuffer();
  const item = sidebarItemAt(b);
  if (!item?.action) return;
  await item.action(item, sidebarOfBuffer(b));
});

defcommand('sidebar-refresh', { doc: 'Render this sidebar again (g r).' }, async () => {
  const s = sidebarOfBuffer();
  if (s) await refreshSidebar(s.id);
});

defcommand('sidebar-quit', { doc: 'Hide this sidebar (q).' }, () => {
  const s = sidebarOfBuffer();
  if (s) hideSidebar(s.id);
});

// Sidebars that fit their text to their width are rendered again when it changes (shown
// for the first time, a divider dragged, the frame resized).
addHook('post-redisplay-hook', function sidebarRefitColumns() {
  for (const s of sidebars.values()) {
    const state = s.buffer?.live ? s.buffer.sidebar : null;
    if (!s.def || !state?.usesColumns || state.refitting) continue;
    const cols = columnsOf(windowOf(s.id));
    if (cols === null || cols === state.columns) continue;
    state.refitting = true;
    refreshSidebar(s.id).catch(reportError).finally(() => { state.refitting = false; });
  }
});

// Double-clicking an item acts on it, like RET.
addHook('mouse-double-click-hook', function sidebarDoubleClick(win, offset) {
  const b = win.buffer;
  const item = b?.sidebar?.items[b.lineAt(offset)];
  if (!item?.action) return;
  Promise.resolve(item.action(item, sidebars.get(b.sidebar.id))).catch(reportError);
});

defineKey({ keymaps: 'sidebar-mode-map', states: 'normal' }, {
  'RET': 'sidebar-activate',
  'g r': 'sidebar-refresh',
  'q': 'sidebar-quit',
});
