// Parsing notes: plain Markdown files read for their title, tags, headings and tasks.
//
// Pure (no imports), so it runs under `node --test` as well as in the app.
//
//   parseNote(text, path) -> { title, tags, tasks: [{ line, done, text, due }], headings }
//   toggleTaskLine("- [ ] x") -> "- [x] x"
//   planAppend(text, entry, { underHeading }) -> { at, insert }: where to add a line
//
// A task is a GFM task list item (- [ ] text, - [x] text, 1. [ ] text). "due:2026-12-05"
// in a task gives it a due date. Tags are #words in the text, plus a front-matter line
// "tags: [a, b]". Fenced code blocks are skipped.

// The shapes from src/agent/markdown.js.
const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const BULLET = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;
const DUE = /(?:^|\s)due:(\d{4}-\d{2}-\d{2})(?=\s|$)/;
const TAG = /(?:^|[\s(,])#([\p{L}_][\p{L}\p{N}_/-]*)/gu;
const FRONT_TAGS = /^tags:\s*\[?([^\]]*)\]?\s*$/i;
const CODE_SPAN = /`[^`]*`/g;

/** The file name of `path` without its directory or .md extension. */
export function noteName(path) {
  const name = String(path ?? '').replace(/\/+$/, '').split('/').pop() ?? '';
  return name.replace(/\.(md|markdown)$/i, '');
}

/** Lines of a front-matter block at the top ("---" ... "---"), as [first, end) line indexes, or null. */
function frontMatter(lines) {
  if (lines[0]?.trim() !== '---') return null;
  for (let i = 1; i < lines.length; i++) if (/^(---|\.\.\.)\s*$/.test(lines[i])) return [1, i];
  return null;
}

function addTags(set, s) {
  for (const m of s.replace(CODE_SPAN, '').matchAll(TAG)) set.add(m[1].toLowerCase());
}

/** Read a note's title, tags, headings and tasks. */
export function parseNote(text, path = '') {
  const lines = String(text ?? '').split('\n').map((l) => l.replace(/\r$/, ''));
  const tags = new Set();
  const tasks = [];
  const headings = [];
  let title = null;
  let start = 0;
  const fm = frontMatter(lines);
  if (fm) {
    for (let i = fm[0]; i < fm[1]; i++) {
      const m = FRONT_TAGS.exec(lines[i]);
      if (m) for (const t of m[1].split(',')) {
        const tag = t.trim().replace(/^['"#]+|['"]+$/g, '').toLowerCase();
        if (tag) tags.add(tag);
      }
      const tm = /^title:\s*(.+?)\s*$/i.exec(lines[i]);
      if (tm && !title) title = tm[1].replace(/^(['"])(.*)\1$/, '$2');
    }
    start = fm[1] + 1;
  }
  let fence = null; // the opening fence's marker while inside a code block
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    const f = FENCE.exec(l);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !l.trim().slice(f[1].length).trim()) fence = null;
      continue;
    }
    if (f) { fence = f[1]; continue; }
    const h = HEADING.exec(l);
    if (h) {
      const level = h[1].length;
      headings.push({ line: i, level, text: h[2] });
      if (level === 1 && !title) title = h[2];
      addTags(tags, h[2]);
      continue;
    }
    const b = BULLET.exec(l);
    const t = b && TASK.exec(b[3]);
    if (t) {
      const due = DUE.exec(t[2]);
      tasks.push({
        line: i,
        done: t[1] !== ' ',
        text: (due ? t[2].replace(DUE, ' ') : t[2]).replace(/\s+/g, ' ').trim(),
        due: due ? due[1] : null,
      });
    }
    addTags(tags, l);
  }
  return { title: title || noteName(path), tags: [...tags].sort(), tasks, headings };
}

/** `line` with its task box flipped ([ ] <-> [x]), or null if it isn't a task. */
export function toggleTaskLine(line) {
  const b = BULLET.exec(line);
  if (!b || !TASK.test(b[3])) return null;
  const at = b[1].length + b[2].length;
  const rest = line.slice(at);
  return line.slice(0, at) + rest.replace(/\[([ xX])\]/, (_, c) => (c === ' ' ? '[x]' : '[ ]'));
}

/** "YYYY-MM-DD" for `date` in local time. */
export function dateString(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** "HH:MM" for `date` in local time. */
export function timeString(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** A file name for a title: "My Big Idea!" -> "my-big-idea". */
export function slugify(title) {
  const s = String(title ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || 'note';
}

/**
 * Where to add `entry` (one or more lines, no trailing newline) to `text`: { at, insert },
 * meaning text.slice(0, at) + insert + text.slice(at).
 *
 * With underHeading ("## 2026-12-01"), the entry goes after the last non-blank line of
 * that heading's section, and the heading is added at the end if it isn't there yet.
 * Without, it goes at the end.
 */
export function planAppend(text, entry, { underHeading } = {}) {
  text = String(text ?? '');
  const endsNl = !text.length || text.endsWith('\n');
  const atEnd = (block) => ({ at: text.length, insert: `${endsNl ? '' : '\n'}${block}` });
  if (!underHeading) return atEnd(`${entry}\n`);
  const want = underHeading.trim();
  const level = HEADING.exec(want)?.[1].length ?? 6;
  const lines = text.split('\n');
  const starts = [];
  for (let i = 0, o = 0; i < lines.length; i++) { starts.push(o); o += lines[i].length + 1; }
  let found = -1;
  let end = lines.length;
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const f = FENCE.exec(lines[i]);
    if (fence) { if (f && f[1][0] === fence[0]) fence = null; continue; }
    if (f) { fence = f[1]; continue; }
    const h = HEADING.exec(lines[i]);
    if (!h) continue;
    if (found < 0) {
      if (lines[i].trim() === want) found = i;
    } else if (h[1].length <= level) {
      end = i;
      break;
    }
  }
  if (found < 0) {
    const gap = text.trim() && !text.endsWith('\n\n') ? '\n' : ''; // a blank line before the heading
    return atEnd(`${gap}${want}\n\n${entry}\n`);
  }
  let last = found;
  for (let i = end - 1; i > found; i--) if (lines[i].trim()) { last = i; break; }
  const lineEnd = starts[last] + lines[last].length;
  if (last === found) {
    // An empty section: a blank line between the heading and the entry.
    const hasNl = lineEnd < text.length;
    return { at: lineEnd + (hasNl ? 1 : 0), insert: `${hasNl ? '' : '\n'}\n${entry}\n` };
  }
  if (lineEnd >= text.length) return { at: text.length, insert: `\n${entry}\n` };
  return { at: lineEnd + 1, insert: `${entry}\n` };
}

/** `text` with `entry` added as planAppend says. */
export function appendText(text, entry, opts) {
  const { at, insert } = planAppend(text, entry, opts);
  return text.slice(0, at) + insert + text.slice(at);
}
