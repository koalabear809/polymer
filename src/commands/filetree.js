// File tree: a foldable directory tree in a left sidebar (a defineSidebar sidebar, see
// src/core/sidebar.js).
//
// Toggle with SPC f t. The tree runs the full height of the frame; files opened from it go
// to the main window, and q closes it.
//
// Keys: TAB / z a toggles the directory at point open or closed, z o opens, z c closes
// (on a file: the directory containing it), z M closes everything. RET on a directory
// makes it the root of the tree; RET (or a double-click) on a file opens it. - or DEL
// moves the root up a directory. g r refreshes, g h toggles hidden files. Vim motions
// work as usual.

import { defcommand, getVarOr, setLocal, addHook } from '../core/registry.js';
import { defineMajorMode } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { currentBuffer } from '../core/buffer.js';
import {
  defineSidebar, toggleSidebar, hideSidebar, refreshSidebar, sidebarItemAtPoint, sidebarBuffer, isSidebarVisible, getSidebar,
} from '../core/sidebar.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import {
  listDirectory, abbreviateFileName, asDirectory, stripSlash, dirname, expandFileName, pathInfo,
} from '../core/files.js';

const SIDEBAR_ID = 'filetree';
const INDENT = 2;

defineMajorMode('filetree-mode', {
  parent: 'sidebar-mode',
  lighter: 'Tree',
  doc: 'A foldable directory tree. TAB or z a folds/unfolds a directory, z o / z c open/close, z M closes all. RET on a directory makes it the root; RET on a file opens it. - or DEL go up, g r refresh, g h hidden files, q closes the sidebar.',
});

// ---------------------------------------------------------------------------
// The tree: what's shown, and the directory listings it came from.

const tree = {
  root: null,             // directory shown at the top ("/path/")
  expanded: new Set(),    // unfolded directories
  cache: new Map(),       // directory -> entries
};

async function children(dir, b) {
  if (!tree.cache.has(dir)) {
    let entries;
    try {
      entries = await listDirectory(dir); // directories first, then by name
    } catch {
      entries = [];
    }
    tree.cache.set(dir, entries);
  }
  let entries = tree.cache.get(dir);
  if (!getVarOr('dired-show-hidden', true, b)) entries = entries.filter((e) => !e.name.startsWith('.'));
  return entries;
}

/**
 * `path` shortened to `cols` characters from the left, keeping whole directory names at
 * the end where possible: "~/Documents/Programs/polymer/src-tauri/" -> "…/polymer/src-tauri/".
 */
export function fitPath(path, cols) {
  if (!cols || path.length <= cols) return path;
  const parts = path.replace(/\/$/, '').split('/');
  const slash = path.endsWith('/') ? '/' : '';
  let best = null;
  for (let i = parts.length - 1; i > 0; i--) {
    const candidate = `…/${parts.slice(i).join('/')}${slash}`;
    if (candidate.length > cols) break;
    best = candidate;
  }
  // Not even the last name fits: its end.
  return best ?? (cols <= 1 ? '…' : `…${path.slice(-(cols - 1))}`);
}

/** The sidebar's items: the root, then the visible entries (rows) in order. */
async function render(sidebar, b) {
  ensureRoot(); // shown through the sidebar API before SPC f t, say
  if (b.locals.get('default-directory') !== tree.root) setLocal('default-directory', tree.root, b);
  // The root, fitted to the sidebar's width (it's rendered again when that changes).
  const header = fitPath(abbreviateFileName(tree.root), sidebar.columns);
  const items = [{ text: header, face: 'dired-header', key: ':root' }];
  const walk = async (dir, depth) => {
    for (const e of await children(dir, b)) {
      const path = e.isDir ? asDirectory(dir + e.name) : dir + e.name;
      const row = { path, name: e.name, isDir: e.isDir, isSymlink: e.isSymlink, depth };
      const indent = ' '.repeat(depth * INDENT);
      const icon = e.isDir ? (tree.expanded.has(path) ? '▾ ' : '▸ ') : '  ';
      const name = `${e.name}${e.isDir ? '/' : ''}${e.isSymlink ? ' @' : ''}`;
      const start = indent.length + icon.length;
      const face = e.isDir ? 'dired-directory' : e.name.startsWith('.') ? 'dired-hidden' : 'dired-file';
      items.push({
        text: indent + icon + name,
        faces: [{ from: indent.length, to: start, face: 'dired-dim' }, { from: start, to: start + name.length, face }],
        key: path,
        col: start,
        data: row,
        action: () => (row.isDir ? setRoot(row.path) : openInMainWindow(row.path)),
      });
      if (e.isDir && tree.expanded.has(path)) await walk(path, depth + 1);
    }
  };
  await walk(tree.root, 0);
  if (items.length === 1) items.push({ text: '  (empty)', face: 'dired-dim' });
  return items;
}

defineSidebar(SIDEBAR_ID, {
  side: 'left',
  buffer: '*filetree*',
  mode: 'filetree-mode',
  render,
  // (Also when the buffer is made again after being killed: the tree keeps its root.)
  setup: (b) => { if (tree.root) setLocal('default-directory', tree.root, b); },
});

/** The first time the tree is shown, it starts at the current file's directory. */
function ensureRoot() {
  if (tree.root) return;
  const cur = currentBuffer();
  tree.root = asDirectory(cur?.file && !cur.sidebar ? dirname(cur.file) : getVarOr('default-directory', '/', cur));
}

async function openInMainWindow(path) {
  // The sidebar window is dedicated, so the file lands in the main window.
  const { openFile } = await import('./files.js');
  return openFile(path);
}

async function setRoot(dir, { focus = null } = {}) {
  dir = asDirectory(expandFileName(dir));
  const info = await pathInfo(dir);
  if (!info.isDir) throw new PolymerError('user-error', `Not a directory: ${abbreviateFileName(dir)}`);
  tree.root = dir;
  await refreshSidebar(SIDEBAR_ID, { focus });
}

const rowAtPoint = () => sidebarItemAtPoint()?.data ?? null;

function requireTree() {
  const b = currentBuffer();
  // (Without making the tree's buffer, as sidebarBuffer would.)
  if (!b?.sidebar || b !== getSidebar(SIDEBAR_ID)?.buffer) throw new PolymerError('user-error', 'Not the file tree');
  return b;
}

// ---------------------------------------------------------------------------
// Commands

defcommand('toggle-filetree', { doc: 'Show or hide the file tree sidebar (SPC f t).' }, async () => {
  ensureRoot(); // from the buffer this is run in
  await toggleSidebar(SIDEBAR_ID);
});

defcommand('filetree-quit', { doc: 'Close the file tree sidebar (q).' }, () => {
  if (isSidebarVisible(SIDEBAR_ID)) hideSidebar(SIDEBAR_ID);
});

/** The directory a fold command acts on: the one at point, or the one containing the file at point. */
function foldTarget() {
  const r = rowAtPoint();
  if (!r) return null;
  if (r.isDir) return r.path;
  const parent = asDirectory(dirname(stripSlash(r.path)));
  return parent === tree.root ? null : parent;
}

async function fold(how) {
  requireTree();
  const dir = foldTarget();
  if (!dir) return;
  const open = how === 'toggle' ? !tree.expanded.has(dir) : how === 'open';
  if (open) {
    tree.cache.delete(dir); // re-read on unfold so the listing is current
    tree.expanded.add(dir);
  } else {
    tree.expanded.delete(dir);
  }
  await refreshSidebar(SIDEBAR_ID, { focus: dir });
}

defcommand('filetree-toggle', { doc: 'Fold or unfold the directory at point (TAB, z a).' }, () => fold('toggle'));
defcommand('filetree-open', { doc: 'Unfold the directory at point (z o).' }, () => fold('open'));
defcommand('filetree-close', { doc: 'Fold the directory at point, or the one containing the file at point (z c).' }, () => fold('close'));

defcommand('filetree-close-all', { doc: 'Fold every directory (z M).' }, async () => {
  requireTree();
  const r = rowAtPoint();
  tree.expanded.clear();
  // Land on the top-level entry that contained point.
  const top = r && r.path.slice(tree.root.length).split('/')[0];
  const focus = top ? tree.root + top + (r.depth > 0 || r.isDir ? '/' : '') : null;
  await refreshSidebar(SIDEBAR_ID, { focus });
});

defcommand('filetree-find-file', { doc: 'On a directory, make it the root of the tree; on a file, open it in the main window (RET).' }, async () => {
  requireTree();
  const item = sidebarItemAtPoint();
  if (item?.action) await item.action(item);
});

defcommand('filetree-up-directory', { doc: 'Make the parent directory the root of the tree (- or DEL).' }, async () => {
  requireTree();
  const here = tree.root;
  const parent = dirname(stripSlash(here));
  if (!parent || asDirectory(parent) === here) return message('At the root');
  tree.expanded.add(here); // keep where we came from open
  return setRoot(parent, { focus: here });
});

defcommand('filetree-refresh', { doc: 'Re-read every directory in the tree (g r).' }, () => {
  requireTree();
  tree.cache.clear();
  return refreshSidebar(SIDEBAR_ID);
});

defcommand('filetree-toggle-hidden', { doc: 'Show or hide dotfiles (g h).' }, () => {
  const b = requireTree();
  setLocal('dired-show-hidden', !getVarOr('dired-show-hidden', true, b), b);
  return refreshSidebar(SIDEBAR_ID);
});

// Keep the tree current when files are saved into a directory it shows.
addHook('after-save-hook', function filetreeRefreshAfterSave(buf) {
  if (!buf.file || !tree.root) return;
  const dir = asDirectory(dirname(buf.file));
  if (!tree.cache.has(dir)) return;
  tree.cache.delete(dir);
  refreshSidebar(SIDEBAR_ID).catch(() => {});
});

// ---------------------------------------------------------------------------
// Keys (RET and q come from sidebar-mode)

defineKey({ keymaps: 'filetree-mode-map', states: 'normal' }, {
  'TAB': 'filetree-toggle',
  'z a': 'filetree-toggle',
  'z o': 'filetree-open',
  'z c': 'filetree-close',
  'z M': 'filetree-close-all',
  '-': 'filetree-up-directory',
  'DEL': 'filetree-up-directory',
  'g r': 'filetree-refresh',
  'g h': 'filetree-toggle-hidden',
});
