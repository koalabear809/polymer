// Notes commands: capture a thought or a TODO from anywhere, make and find notes.
//
//   SPC n n  notes-capture         a line into inbox.md, under today's heading
//   SPC n t  notes-capture-todo    the same as a "- [ ]" task
//   SPC n c  notes-capture-buffer  a multi-line note in a buffer (C-c C-c saves, C-c C-k cancels)
//   SPC n N  notes-new             a new note from a title
//   SPC n f  notes-find            a note by title or path
//   SPC n j  notes-daily           today's daily note
//   SPC n i  notes-inbox           inbox.md
//   (SPC n d / SPC n D, the dashboard, are in dashboard.js)

import { defcommand, defvar, getVarOr, call } from '../core/registry.js';
import { defineMajorMode, setMajorMode } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, currentBuffer, killBufferInternal } from '../core/buffer.js';
import { displayBuffer, replaceBufferInWindows } from '../core/window.js';
import { readString, completingRead } from '../core/helm/helm.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { basename, abbreviateFileName, pathInfo, writeTextFile, makeDirectory, dirname } from '../core/files.js';
import { dateString, timeString } from './parse.js';
import {
  appendToNote, createNote, scanNotes, inboxPath, dailyPath, ensureNotesDirectory,
} from './store.js';

defvar('notes-capture-include-location', false, { doc: 'When true, quick captures end with a link to the file and line you were at.' });

const userError = (msg) => new PolymerError('user-error', msg);

async function openFile(path, opts) {
  const files = await import('../commands/files.js');
  return files.openFile(path, opts);
}

/** "[file.js:12](/path/to/file.js)" for where the cursor is, or '' (no file, or the option is off). */
function locationLink(b) {
  if (!getVarOr('notes-capture-include-location', false, null) || !b?.file || b.sidebar) return '';
  const line = b.lineAt() + 1;
  const target = /[\s()<>]/.test(b.file) ? `<${b.file}>` : b.file;
  return ` [${basename(b.file)}:${line}](${target})`;
}

/** Add `entry` to inbox.md under today's heading. */
export async function captureToInbox(entry) {
  const path = inboxPath();
  await appendToNote(path, entry, { underHeading: `## ${dateString()}`, initial: '# Inbox\n' });
  return path;
}

async function quickCapture({ todo }) {
  const from = currentBuffer();
  const text = (await readString(todo ? 'TODO: ' : 'Note: ', { history: 'notes-capture-history' })).trim();
  if (!text) throw userError('Nothing to capture');
  const entry = todo ? `- [ ] ${text}` : `- ${timeString()} ${text}`;
  await captureToInbox(entry + locationLink(from));
  message('%s → %s', todo ? 'TODO captured' : 'Captured', abbreviateFileName(inboxPath()));
}

defcommand('notes-capture', { doc: 'Capture a line into the notes inbox, under today\'s heading (SPC n n).' }, () => quickCapture({ todo: false }));
defcommand('notes-capture-todo', { doc: 'Capture a TODO ("- [ ] ...") into the notes inbox (SPC n t).' }, () => quickCapture({ todo: true }));

// ---------------------------------------------------------------------------
// The capture buffer: a multi-line note, saved as a new file.

defineMajorMode('notes-capture-mode', {
  parent: 'markdown-mode',
  lighter: 'Capture',
  doc: 'Write a note. The first line is its title. C-c C-c (or ZZ) saves it as a new note; C-c C-k (or ZQ) cancels.',
});

defcommand('notes-capture-buffer', { doc: 'Write a multi-line note in a buffer; C-c C-c saves it as a new note (SPC n c).' }, async () => {
  const from = currentBuffer();
  const b = getBufferCreate('*Note capture*');
  if (b.mode !== 'notes-capture-mode' || !b.length) {
    setMajorMode(b, 'notes-capture-mode');
    // (The first line, left empty, is the title; the link goes below it.)
    b.setText(locationLink(from).trim() ? `\n\n${locationLink(from).trim()}\n` : '');
    b.modified = false;
  }
  b.notesCapture = true;
  displayBuffer(b, { otherWindow: true });
  b.point.set(0);
  await call('vim-insert');
});

function captureBuffer() {
  const b = currentBuffer();
  if (!b?.notesCapture) throw userError('Not a note capture buffer');
  return b;
}

function closeCaptureBuffer(b) {
  replaceBufferInWindows(b);
  killBufferInternal(b);
}

defcommand('notes-capture-finish', { doc: 'Save this capture as a new note, titled by its first line (C-c C-c).' }, async () => {
  const b = captureBuffer();
  if (b.state === 'insert') await call('vim-normal-state');
  const lines = b.getText().replace(/^\s+/, '').split('\n');
  const title = (lines[0] ?? '').replace(/^#+\s*/, '').trim();
  if (!title) throw userError('Empty note');
  const path = await createNote(title, lines.slice(1).join('\n'));
  closeCaptureBuffer(b);
  message('Saved %s', abbreviateFileName(path));
});

defcommand('notes-capture-cancel', { doc: 'Throw this capture away (C-c C-k).' }, () => {
  closeCaptureBuffer(captureBuffer());
  message('Capture cancelled');
});

// ---------------------------------------------------------------------------
// Making, finding and opening notes

defcommand('notes-new', { doc: 'Make a new note from a title and open it (SPC n N).' }, async () => {
  const title = (await readString('New note title: ')).trim();
  if (!title) throw userError('No title');
  const path = await createNote(title);
  const b = await openFile(path);
  b.point.set(b.length);
});

defcommand('notes-find', { doc: 'Open a note, chosen by title or path (SPC n f).' }, async () => {
  const { notes } = await scanNotes();
  if (!notes.length) throw userError('No notes yet (SPC n n captures one)');
  notes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const pad = Math.min(40, Math.max(...notes.map((n) => n.title.length)));
  const candidates = notes.map((n) => ({ label: `${n.title.padEnd(pad)}  ${n.rel}`, value: n.path }));
  const path = await completingRead('Note: ', candidates, { history: 'notes-find-history' });
  if (path) await openFile(path);
});

defcommand('notes-daily', { doc: 'Open today\'s daily note, making it if needed (SPC n j).' }, async () => {
  await ensureNotesDirectory();
  const path = dailyPath();
  if (!(await pathInfo(path)).exists) {
    await makeDirectory(dirname(path));
    const d = new Date();
    const long = d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    await writeTextFile(path, `# ${dateString(d)}\n\n${long}\n\n`, false);
  }
  const b = await openFile(path);
  if (b.point.pos === 0) b.point.set(b.length);
});

defcommand('notes-inbox', { doc: 'Open the notes inbox (SPC n i).' }, async () => {
  await ensureNotesDirectory();
  const path = inboxPath();
  if (!(await pathInfo(path)).exists) await writeTextFile(path, '# Inbox\n', false);
  await openFile(path);
});

// ---------------------------------------------------------------------------
// Keys

defineKey({ keymaps: 'notes-capture-mode-map', states: ['normal', 'insert'] }, {
  'C-c': { label: 'capture' },
  'C-c C-c': 'notes-capture-finish',
  'C-c C-k': 'notes-capture-cancel',
});

defineKey({ keymaps: 'notes-capture-mode-map', states: 'normal' }, {
  'Z Z': 'notes-capture-finish',
  'Z Q': 'notes-capture-cancel',
});

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'n': { label: 'notes' },
  'n n': 'notes-capture',
  'n t': 'notes-capture-todo',
  'n c': 'notes-capture-buffer',
  'n N': 'notes-new',
  'n f': 'notes-find',
  'n j': 'notes-daily',
  'n i': 'notes-inbox',
  'n d': 'notes-toggle-sidebar',
  'n D': 'notes-dashboard',
});
