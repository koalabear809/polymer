// The notes dashboard: inbox, open TODOs, recent notes and tags, as a keyboard-driven text
// list. One set of items (buildDashboardItems) is shown by two hosts:
//
//   - a sidebar (SPC n d, notes-toggle-sidebar), on the right by default, and
//   - the buffer *Notes Dashboard* (SPC n D, notes-dashboard) in the current window.
//
// Keys, in both: RET open, x toggle the task at point, a / t capture a note / TODO,
// n new note, / find a note, g r refresh, q quit.
//
// There's no file watcher: the dashboards refresh when notes change through Polymer
// (notes-changed-hook), when a note is saved, when shown, and on g r.

import { defvar, defcommand, getVarOr, setq, setLocal, addHook } from '../core/registry.js';
import { defineMajorMode, setMajorMode } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, getBuffer, currentBuffer } from '../core/buffer.js';
import { displayBuffer } from '../core/window.js';
import {
  defineSidebar, toggleSidebar, refreshSidebar, sidebarItemAt, renderItemsInto, getSidebar, isSidebarVisible,
} from '../core/sidebar.js';
import { completingRead } from '../core/helm/helm.js';
import { message } from '../core/echo.js';
import { reportError } from '../core/command-loop.js';
import { PolymerError } from '../core/errors.js';
import { defineBufferSerializer } from '../persp/persp.js';
import { dateString } from './parse.js';
import { scanNotes, toggleTask, noteText, inboxPath, isNotePath } from './store.js';

defvar('notes-sidebar-side', 'right', { doc: 'Which edge the notes sidebar (SPC n d) is on: "right" or "left".' });
defvar('notes-sidebar-width', null, { doc: 'Width of the notes sidebar in pixels (null: sidebar-width).' });
defvar('notes-dashboard-recent-count', 10, { doc: 'How many inbox entries and recent notes the dashboard lists.' });

const SIDEBAR_ID = 'notes';
const DASHBOARD_BUFFER = '*Notes Dashboard*';
const ENTRY = /^\s*[-*+]\s+(?!\[[ xX]\]\s)(.*\S)\s*$/; // a bullet that isn't a task

defineMajorMode('notes-sidebar-mode', {
  parent: 'sidebar-mode',
  lighter: 'Notes',
  doc: 'The notes dashboard in a sidebar. RET opens, x toggles the task at point, a / t capture a note / TODO, n new note, / find, g r refresh, q hide.',
});

defineMajorMode('notes-dashboard-mode', {
  parent: 'special-mode',
  lighter: 'Notes',
  doc: 'The notes dashboard. RET opens, x toggles the task at point, a / t capture a note / TODO, n new note, / find, g r refresh, q quit.',
});

// ---------------------------------------------------------------------------
// Items

const fit = (s, cols) => (cols && s.length > cols ? `${s.slice(0, Math.max(1, cols - 1))}…` : s);

/** Open `path` at 0-based `line` in the main window. */
async function openAt(path, line = 0) {
  const { openFile } = await import('../commands/files.js');
  const b = await openFile(path);
  if (line) b.point.set(b.offsetAt(Math.min(line, b.lineCount - 1), 0));
  return b;
}

/** The latest bullets of the inbox that aren't tasks: [{ line, text }], oldest first. */
async function inboxEntries() {
  let text = null;
  try { text = await noteText(inboxPath()); } catch { /* no inbox yet */ }
  const out = [];
  let fence = false;
  (text ?? '').split('\n').forEach((l, line) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const m = !fence && ENTRY.exec(l);
    if (m) out.push({ line, text: m[1] });
  });
  return out;
}

/**
 * The dashboard's items: { text, face, faces, key, col, action, data }. `index` is
 * scanNotes()'s result, `inbox` inboxEntries()'s. Options: { columns } to fit text to a
 * width, { today } ("YYYY-MM-DD"), { recent } how many inbox entries and notes to list.
 */
export function buildDashboardItems(index, { columns = null, today = dateString(), recent = 10, inbox = [] } = {}) {
  const items = [];
  const heading = (text) => items.push({ text, face: 'sidebar-heading', key: `h:${text}` });
  const gap = () => items.push({ text: '' });
  const inboxFile = inboxPath();

  // Inbox
  heading(`Inbox (${inbox.length})`);
  if (!inbox.length) items.push({ text: '  (nothing captured)', face: 'sidebar-dim' });
  for (const e of inbox.slice(-recent).reverse()) {
    items.push({
      text: fit(`  • ${e.text}`, columns),
      key: `i:${e.line}`,
      col: 4,
      data: { path: inboxFile, line: e.line },
      action: () => openAt(inboxFile, e.line),
    });
  }
  gap();

  // Open TODOs, grouped by file; files and tasks with overdue items first.
  const groups = [];
  for (const n of index.notes) {
    const open = n.tasks.filter((t) => !t.done);
    if (open.length) {
      open.sort((a, b) => (a.due && a.due < today ? 0 : 1) - (b.due && b.due < today ? 0 : 1) || a.line - b.line);
      groups.push({ note: n, open, overdue: open.filter((t) => t.due && t.due < today).length });
    }
  }
  groups.sort((a, b) => (b.overdue > 0) - (a.overdue > 0) || a.note.rel.localeCompare(b.note.rel));
  heading(`Open TODOs (${groups.reduce((n, g) => n + g.open.length, 0)})`);
  if (!groups.length) items.push({ text: '  (all done)', face: 'sidebar-dim' });
  for (const g of groups) {
    items.push({
      text: fit(`  ${g.note.title}`, columns),
      face: 'sidebar-item',
      key: `f:${g.note.path}`,
      data: { path: g.note.path, line: 0 },
      action: () => openAt(g.note.path, 0),
    });
    for (const t of g.open) {
      const overdue = t.due && t.due < today;
      const due = t.due ? `  due ${t.due.slice(5)}` : '';
      const text = fit(`    [ ] ${t.text}${due}`, columns);
      const dueAt = t.due ? text.lastIndexOf('  due ') : -1;
      items.push({
        text,
        faces: [
          { from: 4, to: 7, face: overdue ? 'notes-overdue' : 'notes-todo' },
          ...(dueAt > 0 ? [{ from: dueAt, to: text.length, face: overdue ? 'notes-overdue' : 'sidebar-dim' }] : []),
        ],
        key: `t:${g.note.path}:${t.line}`,
        col: 4,
        data: { path: g.note.path, line: t.line, task: t },
        action: () => openAt(g.note.path, t.line),
      });
    }
  }
  gap();

  // Recent notes
  heading('Recent notes');
  const byTime = [...index.notes].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, recent);
  if (!byTime.length) items.push({ text: '  (no notes yet)', face: 'sidebar-dim' });
  for (const n of byTime) {
    const text = fit(`  ${n.title}`, columns);
    const rel = columns && text.length + n.rel.length + 2 > columns ? '' : `  ${n.rel}`;
    items.push({
      text: text + rel,
      faces: rel ? [{ from: text.length, to: text.length + rel.length, face: 'sidebar-dim' }] : [],
      key: `n:${n.path}`,
      col: 2,
      data: { path: n.path, line: 0 },
      action: () => openAt(n.path, 0),
    });
  }
  gap();

  // Tags
  const counts = new Map();
  for (const n of index.notes) for (const t of n.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  heading(`Tags (${counts.size})`);
  if (!counts.size) items.push({ text: '  (no tags; write #tag in a note)', face: 'sidebar-dim' });
  for (const [tag, n] of [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    const name = `#${tag}`;
    const text = fit(`  ${name}  ${n}`, columns);
    items.push({
      text,
      faces: [{ from: 2, to: 2 + name.length, face: 'notes-tag' }, { from: 2 + name.length, to: text.length, face: 'sidebar-dim' }],
      key: `g:${tag}`,
      col: 2,
      action: () => findByTag(tag),
    });
  }
  return items;
}

async function findByTag(tag) {
  const { notes } = await scanNotes();
  const hits = notes.filter((n) => n.tags.includes(tag));
  const candidates = hits.map((n) => ({ label: `${n.title}  ${n.rel}`, value: n.path }));
  const path = await completingRead(`#${tag}: `, candidates);
  if (path) await openAt(path, 0);
}

async function render(sidebar) {
  const index = await scanNotes();
  const inbox = await inboxEntries();
  return buildDashboardItems(index, { columns: sidebar?.columns ?? null, recent: getVarOr('notes-dashboard-recent-count', 10, null), inbox });
}

// ---------------------------------------------------------------------------
// Host 1: the sidebar

function defineNotesSidebar() {
  const width = getVarOr('notes-sidebar-width', null, null);
  defineSidebar(SIDEBAR_ID, {
    side: getVarOr('notes-sidebar-side', 'right', null),
    ...(width ? { width } : {}),
    title: 'Notes',
    buffer: '*notes*',
    mode: 'notes-sidebar-mode',
    render,
  });
}
defineNotesSidebar();

defcommand('notes-toggle-sidebar', { doc: 'Show or hide the notes dashboard sidebar (SPC n d).' }, async () => {
  if (!isSidebarVisible(SIDEBAR_ID)) defineNotesSidebar(); // pick up changed options
  else await refreshSidebar(SIDEBAR_ID);
  await toggleSidebar(SIDEBAR_ID);
});

// ---------------------------------------------------------------------------
// Host 2: the buffer

const dashboardBuffer = () => getBuffer(DASHBOARD_BUFFER); // (without making it)

async function refreshDashboard(b) {
  const keep = sidebarItemAt(b)?.key;
  const line = b.lineAt();
  const gen = (b.notesGeneration = (b.notesGeneration ?? 0) + 1);
  const items = await render(null);
  if (gen !== b.notesGeneration || !b.live) return;
  const placed = renderItemsInto(b, items);
  let target = keep != null ? placed.findIndex((it) => it.key === keep) : -1;
  if (target < 0) target = Math.min(line, placed.length - 1);
  b.point.set(b.offsetAt(Math.max(0, target), placed[target]?.col ?? 0));
  b.modified = false;
}

/** Make the dashboard buffer (rendering it). Options: { display = true }. */
export async function openDashboard({ display = true } = {}) {
  const b = getBufferCreate(DASHBOARD_BUFFER);
  if (b.mode !== 'notes-dashboard-mode') {
    setMajorMode(b, 'notes-dashboard-mode');
    b.undoEnabled = false;
    setLocal('display-line-numbers', false, b);
    b.notesDashboard = true;
    b.revertFunction = (buf) => refreshDashboard(buf);
  }
  await refreshDashboard(b);
  if (display) displayBuffer(b);
  return b;
}

defcommand('notes-dashboard', { doc: 'Open the notes dashboard in this window (SPC n D).' }, () => openDashboard());

defineBufferSerializer('notes-dashboard', {
  serialize: (b) => (b.notesDashboard ? {} : null),
  restore: () => openDashboard({ display: false }),
});

// Shown in every perspective.
const globals = getVarOr('persp-global-buffers', [], null);
if (!globals.includes(DASHBOARD_BUFFER)) setq('persp-global-buffers', [...globals, DASHBOARD_BUFFER], null);

// ---------------------------------------------------------------------------
// Commands for both

function dashboardItem() {
  const b = currentBuffer();
  if (!b || (b.name !== DASHBOARD_BUFFER && b !== getSidebar(SIDEBAR_ID)?.buffer)) throw new PolymerError('user-error', 'Not the notes dashboard');
  return sidebarItemAt(b);
}

/** Render every dashboard that exists again. */
export async function refreshDashboards() {
  const jobs = [];
  const s = getSidebar(SIDEBAR_ID);
  if (isSidebarVisible(SIDEBAR_ID) && s?.buffer?.live && s.buffer.sidebar) jobs.push(refreshSidebar(SIDEBAR_ID));
  const b = dashboardBuffer();
  if (b?.notesDashboard) jobs.push(refreshDashboard(b));
  await Promise.all(jobs);
}

defcommand('notes-refresh', { doc: 'Render the notes dashboard again (g r).' }, async () => {
  dashboardItem();
  await refreshDashboards();
});

defcommand('notes-toggle-task', { doc: 'Check or uncheck the task at point on the notes dashboard (x).' }, async () => {
  const item = dashboardItem();
  const d = item?.data;
  if (!d?.task) throw new PolymerError('user-error', 'No task on this line');
  const done = await toggleTask(d.path, d.line, { text: d.task.text });
  message(done ? 'Done: %s' : 'Reopened: %s', d.task.text);
});

// Keep the dashboards current.
let pending = null;
const refreshSoon = () => {
  // Several changes in a row (a toggle then a save) refresh once.
  pending ??= Promise.resolve().then(() => { pending = null; return refreshDashboards(); }).catch(reportError);
};
addHook('notes-changed-hook', function notesDashboardRefresh() { refreshSoon(); });
addHook('after-save-hook', function notesDashboardRefreshAfterSave(buf) {
  if (buf.file && isNotePath(buf.file)) refreshSoon();
});

// ---------------------------------------------------------------------------
// Keys

for (const keymaps of ['notes-sidebar-mode-map', 'notes-dashboard-mode-map']) {
  defineKey({ keymaps, states: 'normal' }, {
    'RET': 'sidebar-activate',
    'x': 'notes-toggle-task',
    'a': 'notes-capture',
    't': 'notes-capture-todo',
    'n': 'notes-new',
    '/': 'notes-find',
    'g r': 'notes-refresh',
  });
}
