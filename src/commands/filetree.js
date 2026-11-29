// File tree: a foldable directory tree in a left sidebar.
//
// Toggle with SPC f t. The tree lives in its own *filetree* buffer, shown in a dedicated
// sidebar window: other buffers never replace it there (files opened from it go to the
// main window), and q closes the sidebar.
//
// Keys: TAB / z a toggles the directory at point open or closed, z o opens, z c closes
// (on a file: the directory containing it), z M closes everything. RET on a directory
// makes it the root of the tree; RET on a file opens it. - or DEL moves the root up a
// directory. g r refreshes, g h toggles hidden files. Vim motions work as usual.

import { defcommand, getVarOr, addHook } from '../core/registry.js';
import { defineMajorMode, setMajorMode } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, currentBuffer } from '../core/buffer.js';
import { createSidebar, toggleSidebar, hideSidebar, getSidebar, isSidebarVisible } from '../core/sidebar.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import {
  listDirectory, abbreviateFileName, asDirectory, stripSlash, dirname, basename, expandFileName, pathInfo,
} from '../core/files.js';

const BUFFER_NAME = '*filetree*';
const SIDEBAR_ID = 'filetree';
const INDENT = 2;

defineMajorMode('filetree-mode', {
  parent: 'special-mode',
  lighter: 'Tree',
  doc: 'A foldable directory tree. TAB or z a folds/unfolds a directory, z o / z c open/close, z M closes all. RET on a directory makes it the root; RET on a file opens it. - or DEL go up, g r refresh, g h hidden files, q closes the sidebar.',
});

// ---------------------------------------------------------------------------
// State and rendering
//
// b.filetree = { root, expanded: Set<dir path>, cache: Map<dir path, entries>, rows, lineDecos }
// rows[i] is the entry on line i + 1 (line 0 is the header): { path, name, isDir, isSymlink, depth }.

async function children(t, b, dir) {
  if (!t.cache.has(dir)) {
    let entries;
    try {
      entries = await listDirectory(dir); // directories first, then by name
    } catch {
      entries = [];
    }
    t.cache.set(dir, entries);
  }
  let entries = t.cache.get(dir);
  if (!getVarOr('dired-show-hidden', true, b)) entries = entries.filter((e) => !e.name.startsWith('.'));
  return entries;
}

async function buildRows(b) {
  const t = b.filetree;
  const rows = [];
  const walk = async (dir, depth) => {
    for (const e of await children(t, b, dir)) {
      const path = e.isDir ? asDirectory(dir + e.name) : dir + e.name;
      rows.push({ path, name: e.name, isDir: e.isDir, isSymlink: e.isSymlink, depth });
      if (e.isDir && t.expanded.has(path)) await walk(path, depth + 1);
    }
  };
  await walk(t.root, 0);
  t.rows = rows;
}

function render(b) {
  const t = b.filetree;
  const header = abbreviateFileName(t.root);
  const lines = [header];
  const decos = [[{ from: 0, to: header.length, face: 'dired-header' }]];
  for (const r of t.rows) {
    const indent = ' '.repeat(r.depth * INDENT);
    const icon = r.isDir ? (t.expanded.has(r.path) ? '▾ ' : '▸ ') : '  ';
    const name = `${r.name}${r.isDir ? '/' : ''}${r.isSymlink ? ' @' : ''}`;
    const start = indent.length + icon.length;
    lines.push(indent + icon + name);
    const face = r.isDir ? 'dired-directory' : r.name.startsWith('.') ? 'dired-hidden' : 'dired-file';
    decos.push([
      { from: indent.length, to: start, face: 'dired-dim' },
      { from: start, to: start + name.length, face },
    ]);
  }
  if (!t.rows.length) {
    lines.push('  (empty)');
    decos.push([{ from: 0, to: 9, face: 'dired-dim' }]);
  }
  t.lineDecos = decos;
  b.setText(lines.join('\n'));
}

const nameCol = (r) => r.depth * INDENT + 2;
const rowAtLine = (b, line) => (line >= 1 ? b.filetree?.rows[line - 1] ?? null : null);
const rowAtPoint = (b) => rowAtLine(b, b.lineAt());

/** Put the cursor on the row for `path`, else on line `fallback`. */
function gotoPath(b, path, fallback = 1) {
  const rows = b.filetree.rows;
  const i = path ? rows.findIndex((r) => r.path === path) : -1;
  const line = i >= 0 ? i + 1 : Math.max(Math.min(fallback, b.lineCount - 1), Math.min(1, b.lineCount - 1));
  b.point.set(b.offsetAt(line, i >= 0 ? nameCol(rows[i]) : 0));
}

/** Rebuild and redraw, keeping the cursor on `focus` (default: the row it is on; null: the first). */
async function redraw(b, { focus } = {}) {
  const line = focus === null ? 1 : b.lineAt();
  if (focus === undefined) focus = rowAtPoint(b)?.path;
  await buildRows(b);
  render(b);
  gotoPath(b, focus, line);
}

async function setRoot(b, dir, { focus } = {}) {
  dir = asDirectory(expandFileName(dir));
  const info = await pathInfo(dir);
  if (!info.isDir) throw new PolymerError('user-error', `Not a directory: ${abbreviateFileName(dir)}`);
  b.filetree.root = dir;
  b.locals.set('default-directory', dir);
  await redraw(b, { focus: focus ?? null });
}

async function ensureBuffer() {
  let b = getSidebar(SIDEBAR_ID)?.buffer;
  if (b?.live && b.filetree) return b;
  b = getBufferCreate(BUFFER_NAME);
  setMajorMode(b, 'filetree-mode');
  b.undoEnabled = false;
  b.locals.set('display-line-numbers', false);
  b.filetree = { root: null, expanded: new Set(), cache: new Map(), rows: [], lineDecos: [] };
  b.decorators.push((buf, line) => buf.filetree?.lineDecos?.[line] ?? []);
  const cur = currentBuffer();
  const start = cur?.file ? dirname(cur.file) : getVarOr('default-directory', '/');
  await setRoot(b, start);
  createSidebar(SIDEBAR_ID, b, { side: 'left' });
  return b;
}

function requireTree() {
  const b = currentBuffer();
  if (!b.filetree) throw new PolymerError('user-error', 'Not a file tree buffer');
  return b;
}

// ---------------------------------------------------------------------------
// Commands

defcommand('toggle-filetree', { doc: 'Show or hide the file tree sidebar (SPC f t).' }, async () => {
  await ensureBuffer();
  toggleSidebar(SIDEBAR_ID);
});

defcommand('filetree-quit', { doc: 'Close the file tree sidebar (q).' }, () => {
  if (isSidebarVisible(SIDEBAR_ID)) hideSidebar(SIDEBAR_ID);
});

/** The directory a fold command acts on: the one at point, or the one containing the file at point. */
function foldTarget(b) {
  const r = rowAtPoint(b);
  if (!r) return null;
  if (r.isDir) return r.path;
  const parent = asDirectory(dirname(stripSlash(r.path)));
  return parent === b.filetree.root ? null : parent;
}

async function fold(how) {
  const b = requireTree();
  const dir = foldTarget(b);
  if (!dir) return;
  const t = b.filetree;
  const open = how === 'toggle' ? !t.expanded.has(dir) : how === 'open';
  if (open) {
    t.cache.delete(dir); // re-read on unfold so the listing is current
    t.expanded.add(dir);
  } else {
    t.expanded.delete(dir);
  }
  await redraw(b, { focus: dir });
}

defcommand('filetree-toggle', { doc: 'Fold or unfold the directory at point (TAB, z a).' }, () => fold('toggle'));
defcommand('filetree-open', { doc: 'Unfold the directory at point (z o).' }, () => fold('open'));
defcommand('filetree-close', { doc: 'Fold the directory at point, or the one containing the file at point (z c).' }, () => fold('close'));

defcommand('filetree-close-all', { doc: 'Fold every directory (z M).' }, async () => {
  const b = requireTree();
  const r = rowAtPoint(b);
  b.filetree.expanded.clear();
  // Land on the top-level entry that contained point.
  const top = r && r.path.slice(b.filetree.root.length).split('/')[0];
  const focus = top ? b.filetree.root + top + (r.depth > 0 || r.isDir ? '/' : '') : null;
  await redraw(b, { focus });
});

defcommand('filetree-find-file', { doc: 'On a directory, make it the root of the tree; on a file, open it in the main window (RET).' }, async () => {
  const b = requireTree();
  const r = rowAtPoint(b);
  if (!r) return;
  if (r.isDir) return setRoot(b, r.path);
  // The sidebar window is dedicated, so the file lands in the main window.
  const { openFile } = await import('./files.js');
  return openFile(r.path);
});

defcommand('filetree-up-directory', { doc: 'Make the parent directory the root of the tree (- or DEL).' }, async () => {
  const b = requireTree();
  const here = b.filetree.root;
  const parent = dirname(stripSlash(here));
  if (!parent || asDirectory(parent) === here) return message('At the root');
  b.filetree.expanded.add(here); // keep where we came from open
  return setRoot(b, parent, { focus: here });
});

defcommand('filetree-refresh', { doc: 'Re-read every directory in the tree (g r).' }, () => {
  const b = requireTree();
  b.filetree.cache.clear();
  return redraw(b);
});

defcommand('filetree-toggle-hidden', { doc: 'Show or hide dotfiles (g h).' }, () => {
  const b = requireTree();
  b.locals.set('dired-show-hidden', !getVarOr('dired-show-hidden', true, b));
  return redraw(b);
});

// Keep the tree current when files are saved into a directory it shows.
addHook('after-save-hook', function filetreeRefreshAfterSave(buf) {
  const b = getSidebar(SIDEBAR_ID)?.buffer;
  if (!buf.file || !b?.live || !b.filetree) return;
  const dir = asDirectory(dirname(buf.file));
  if (!b.filetree.cache.has(dir)) return;
  b.filetree.cache.delete(dir);
  redraw(b).catch(() => {});
});

// ---------------------------------------------------------------------------
// Keys

defineKey({ keymaps: 'filetree-mode-map', states: 'normal' }, {
  'RET': 'filetree-find-file',
  'TAB': 'filetree-toggle',
  'z a': 'filetree-toggle',
  'z o': 'filetree-open',
  'z c': 'filetree-close',
  'z M': 'filetree-close-all',
  '-': 'filetree-up-directory',
  'DEL': 'filetree-up-directory',
  'g r': 'filetree-refresh',
  'g h': 'filetree-toggle-hidden',
  'q': 'filetree-quit',
});
