// Sidebar API: manage persistent sidebars that display buffers.
//
// A sidebar is a dedicated window split off the left or right edge of the frame. It only
// ever shows its own buffer: anything else asked to display there goes to a normal window
// (see setWindowBuffer). The window is found by its sidebarId rather than held on to, so
// a sidebar survives perspective switches, which rebuild every window.

import { defvar, getVarOr } from './registry.js';
import { splitWindow, deleteWindow, selectedWindow, selectWindow, setWindowBuffer, windowList, setWindowWidth, switchToPrevBuffer } from './window.js';
import { scheduleRedisplay } from './redisplay.js';

defvar('sidebar-width', 300, { doc: 'Width of a newly shown sidebar, in pixels.' });

const sidebars = new Map(); // id -> { id, side, buffer, window (getter) }

const windowOf = (id) => windowList().find((w) => w.dedicated && w.sidebarId === id) ?? null;

/**
 * Create or get a sidebar that displays a buffer.
 *
 * @param {string} id - Unique identifier for this sidebar
 * @param {Buffer} buffer - The buffer to display in the sidebar
 * @param {Object} options
 * @param {'left'|'right'} options.side - Which side to show the sidebar (default: 'left')
 * @returns {Object} Sidebar object
 */
export function createSidebar(id, buffer, options = {}) {
  const existing = sidebars.get(id);
  if (existing) {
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
  const sidebar = {
    id,
    side: options.side ?? 'left',
    buffer,
    get window() { return windowOf(id); },
  };
  sidebars.set(id, sidebar);
  return sidebar;
}

/** Show a sidebar (and select it). */
export function showSidebar(id) {
  const sidebar = sidebars.get(id);
  if (!sidebar) {
    console.error(`Sidebar not found: ${id}`);
    return;
  }
  const existing = windowOf(id);
  if (existing) {
    selectWindow(existing);
    return;
  }

  // Split the leftmost/rightmost window. splitWindow only splits to the right, so for a
  // left sidebar the original window becomes the sidebar and the new one takes its buffer.
  const windows = windowList();
  const target = windows[sidebar.side === 'left' ? 0 : windows.length - 1];
  const pairPx = target.el?.getBoundingClientRect().width ?? 0;
  const newWin = splitWindow(target, 'right');
  let sidebarWin;
  if (sidebar.side === 'left') {
    sidebarWin = target; // newWin already shows target's buffer, point and history
    if (target === selectedWindow()) selectWindow(newWin); // so it becomes the "last normal" window
  } else {
    sidebarWin = newWin;
  }
  setWindowBuffer(sidebarWin, sidebar.buffer);
  sidebarWin.prevBuffers = [];
  sidebarWin.quitRestore = null;
  sidebarWin.dedicated = true;
  sidebarWin.sidebarId = id;
  setWindowWidth(sidebarWin, getVarOr('sidebar-width', 300), pairPx);
  selectWindow(sidebarWin);
  scheduleRedisplay();
}

/** Hide a sidebar (delete its window). */
export function hideSidebar(id) {
  const w = windowOf(id);
  if (!w) return;
  if (windowList().length > 1) {
    deleteWindow(w);
  } else {
    // The sidebar is the only window left: turn it back into a normal window.
    w.dedicated = false;
    w.sidebarId = null;
    switchToPrevBuffer(w, { bury: true });
  }
  scheduleRedisplay();
}

/** Toggle a sidebar's visibility. */
export function toggleSidebar(id) {
  if (!sidebars.has(id)) {
    console.error(`Sidebar not found: ${id}`);
    return;
  }
  if (windowOf(id)) hideSidebar(id);
  else showSidebar(id);
}

/** Update sidebar (triggers redisplay). */
export function updateSidebar(id) {
  if (sidebars.has(id)) scheduleRedisplay();
}

/** Whether a sidebar is visible. */
export function isSidebarVisible(id) {
  return !!windowOf(id);
}

/** A sidebar by id, or null. */
export function getSidebar(id) {
  return sidebars.get(id) || null;
}

/** Remove a sidebar completely. */
export function destroySidebar(id) {
  if (!sidebars.has(id)) return;
  hideSidebar(id);
  sidebars.delete(id);
}

/** Focus a sidebar (selects its window). */
export function focusSidebar(id) {
  const w = windowOf(id);
  if (w) selectWindow(w);
}

/** A visible sidebar on the given side, or null. */
export function sidebarInDirection(direction) {
  for (const [id, sidebar] of sidebars) {
    if (sidebar.side === direction && windowOf(id)) return sidebar;
  }
  return null;
}

/** The sidebar whose window is selected, or null. */
export function getFocusedSidebar() {
  const sel = selectedWindow();
  if (!sel?.dedicated || !sel.sidebarId) return null;
  return sidebars.get(sel.sidebarId) ?? null;
}
