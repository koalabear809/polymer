// Notes on disk: where they live, reading them all (with a cache), and changing them in a
// way that's safe with open buffers.
//
// The files are the source of truth. A change to a note that's open in a buffer is made in
// the buffer (then saved), so unsaved edits there are kept; otherwise the file is read,
// changed and written atomically. Every change runs notes-changed-hook (with the path).

import { defvar, getVarOr, runHooks } from '../core/registry.js';
import { findBufferVisiting } from '../core/buffer.js';
import {
  readTextFile, writeTextFile, makeDirectory, listDirectory, pathInfo, asDirectory, expandFileName,
  homeDirectory, dirname, saveBuffer,
} from '../core/files.js';
import { configDirectory } from '../core/loader.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { parseNote, planAppend, appendText, toggleTaskLine, dateString, slugify } from './parse.js';

defvar('notes-directory', null, { doc: 'Directory of Markdown notes ("~" works). Default: notes/ in the config directory (~/.polymer/notes/).' });
defvar('notes-inbox-file', 'inbox.md', { doc: 'Quick captures go here, relative to notes-directory, under a "## YYYY-MM-DD" heading per day.' });
defvar('notes-daily-directory', 'daily/', { doc: 'Daily notes (notes-daily) go here, relative to notes-directory, as YYYY-MM-DD.md.' });

const NOTE_FILE = /\.(md|markdown)$/i;
const MAX_DEPTH = 16;

/** The notes directory ("/path/"), from notes-directory or the config directory. */
export function notesDirectory() {
  const custom = getVarOr('notes-directory', null, null);
  if (custom) return asDirectory(expandFileName(String(custom), homeDirectory() ?? undefined));
  const config = configDirectory() ?? (homeDirectory() ? `${asDirectory(homeDirectory())}.polymer/` : null);
  if (!config) throw new PolymerError('error', 'No config directory for notes (set notes-directory)');
  return `${asDirectory(config)}notes/`;
}

let made = null; // the directory already made this session

/** The notes directory, made if it doesn't exist yet. */
export async function ensureNotesDirectory() {
  const dir = notesDirectory();
  if (made !== dir) {
    await makeDirectory(dir);
    made = dir;
  }
  return dir;
}

/** The absolute path of `name` in the notes directory. */
export const notePath = (name) => expandFileName(name, notesDirectory());
export const inboxPath = () => notePath(getVarOr('notes-inbox-file', 'inbox.md', null));
export const dailyPath = (date = new Date()) => notePath(`${asDirectory(getVarOr('notes-daily-directory', 'daily/', null))}${dateString(date)}.md`);

/** Whether `path` is a note: a Markdown file under the notes directory. */
export function isNotePath(path) {
  if (!path || !NOTE_FILE.test(path)) return false;
  try { return path.startsWith(notesDirectory()); } catch { return false; }
}

// ---------------------------------------------------------------------------
// Reading

const cache = new Map(); // path -> { mtimeMs, note }

/**
 * Every note in the notes directory, parsed: { directory, notes: [{ path, rel, mtimeMs,
 * title, tags, tasks, headings }] }. Files that haven't changed since the last scan aren't
 * read again.
 */
export async function scanNotes() {
  const dir = await ensureNotesDirectory();
  const files = [];
  const walk = async (d, depth) => {
    let entries;
    try { entries = await listDirectory(d); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDir) {
        if (depth < MAX_DEPTH && !e.isSymlink) await walk(asDirectory(d + e.name), depth + 1);
      } else if (NOTE_FILE.test(e.name)) {
        files.push({ path: d + e.name, mtimeMs: e.mtimeMs ?? null });
      }
    }
  };
  await walk(dir, 0);
  const notes = await Promise.all(files.map(async ({ path, mtimeMs }) => {
    const hit = cache.get(path);
    if (hit && mtimeMs && hit.mtimeMs === mtimeMs) return hit.note;
    try {
      const { text } = await readTextFile(path);
      const note = { path, rel: path.slice(dir.length), mtimeMs: mtimeMs ?? 0, ...parseNote(text, path) };
      cache.set(path, { mtimeMs, note });
      return note;
    } catch {
      return null; // unreadable (not UTF-8, gone since the listing)
    }
  }));
  const seen = new Set(files.map((f) => f.path));
  for (const p of cache.keys()) if (!seen.has(p)) cache.delete(p);
  return { directory: dir, notes: notes.filter(Boolean) };
}

/** A note's current text: its buffer's if it's open, else the file's ('' if there's none). */
async function currentText(path) {
  const b = findBufferVisiting(path);
  if (b) return { buffer: b, text: b.getText() };
  const info = await pathInfo(path);
  if (!info.exists) return { buffer: null, text: null, crlf: false };
  const { text, crlf } = await readTextFile(path);
  return { buffer: null, text, crlf };
}

// ---------------------------------------------------------------------------
// Changing

async function saveNoteBuffer(b) {
  // No confirm: a file changed on disk since it was visited isn't overwritten.
  const saved = await saveBuffer(b);
  if (!saved && b.modified) message('%s changed on disk; the note is in its buffer but not saved', b.name);
}

function changed(path) {
  cache.delete(path);
  runHooks('notes-changed-hook', path);
}

/**
 * Add `entry` (a line or lines, no trailing newline) to the note at `path`: at the end, or
 * after the last line under the heading `underHeading` (added if missing). A new file
 * starts with `initial`. Goes into the note's buffer if it's open.
 */
export async function appendToNote(path, entry, { underHeading, initial = '' } = {}) {
  path = expandFileName(path, notesDirectory());
  const { buffer, text, crlf } = await currentText(path);
  if (buffer) {
    const current = buffer.getText();
    const { at, insert } = planAppend(current.trim() ? current : initial, entry, { underHeading });
    if (!current.trim() && initial) buffer.insertText(0, initial, { inhibitReadOnly: true });
    buffer.insertText(at, insert, { inhibitReadOnly: true });
    await saveNoteBuffer(buffer);
  } else {
    await makeDirectory(dirname(path));
    await writeTextFile(path, appendText(text ?? initial, entry, { underHeading }), crlf);
  }
  changed(path);
  return path;
}

/**
 * Flip the task on `line` of the note at `path`. `text` (the task's text when it was read)
 * finds it again if the line has moved since. Returns whether it's now done.
 */
export async function toggleTask(path, line, { text: expected } = {}) {
  const { buffer, text, crlf } = await currentText(path);
  if (text === null) throw new PolymerError('file-error', `No such note: ${path}`);
  const { tasks } = parseNote(text, path);
  let task = tasks.find((t) => t.line === line && (expected == null || t.text === expected));
  if (!task && expected != null) {
    // The line moved: only follow it if the text identifies one task.
    const same = tasks.filter((t) => t.text === expected);
    if (same.length === 1) [task] = same;
  }
  if (!task) throw new PolymerError('user-error', 'That task has moved or changed; refresh with g r');
  const lines = text.split('\n');
  const flipped = toggleTaskLine(lines[task.line]);
  if (buffer) {
    const from = buffer.lineStart(task.line);
    buffer.replaceText(from, buffer.lineEnd(task.line), flipped, { inhibitReadOnly: true });
    await saveNoteBuffer(buffer);
  } else {
    lines[task.line] = flipped;
    await writeTextFile(path, lines.join('\n'), crlf);
  }
  changed(path);
  return !task.done;
}

/**
 * Make a new note `<slug>.md` (with -2, -3, ... if the name is taken) holding `# title`
 * and `body`. Returns its path.
 */
export async function createNote(title, body = '', { directory } = {}) {
  const dir = directory ? asDirectory(expandFileName(directory, await ensureNotesDirectory())) : await ensureNotesDirectory();
  await makeDirectory(dir);
  const slug = slugify(title);
  let path = `${dir}${slug}.md`;
  for (let n = 2; (await pathInfo(path)).exists || findBufferVisiting(path); n++) path = `${dir}${slug}-${n}.md`;
  const text = `# ${String(title).trim()}\n${body.trim() ? `\n${body.trim()}\n` : ''}`;
  await writeTextFile(path, text, false);
  changed(path);
  return path;
}

/** A note's current text (its buffer's if it's open), or null if there's no such file. */
export async function noteText(path) {
  return (await currentText(path)).text;
}
