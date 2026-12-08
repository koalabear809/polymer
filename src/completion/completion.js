// In-buffer completion, in the style of Emacs's company-mode.
//
// Backends find completions; the frontend shows them in a popup under the cursor while
// you type in insert state. Backends are tried in the order of `completion-backends`
// (buffer-local, so a mode can choose its own); the first one that claims the text
// before point and has candidates wins.
//
//   defineCompletionBackend('my-words', {
//     // Text being completed: null (not here), the prefix string, or { start, text }.
//     prefix: (buf, pos, ctx) => ...,
//     // Candidates for it: an array or promise of strings or objects
//     //   { label, insertText?, filterText?, annotation?, kind?, doc?, ... }
//     // or { items, incomplete }. With incomplete (or `cache: false`) candidates are
//     // fetched again as the prefix changes; otherwise they're filtered here.
//     candidates: ({ buffer, prefix, start, pos, signal, manual }) => [...],
//     minPrefix: 2,           // shortest prefix that completes automatically (default: completion-minimum-prefix-length);
//                             // may be a function (buf, { start, text }) => number | undefined
//     match: 'fuzzy',         // 'fuzzy', 'prefix', or false (show candidates as given)
//     doc: (cand, ctx) => '', // documentation for the selected candidate (may be async)
//     insert: (cand, ctx) => {},     // custom insertion (default: replace the prefix with insertText)
//     postInsert: (cand, ctx) => {}, // after insertion (e.g. add a space, expand a snippet)
//   })
//
// An entry of `completion-backends` may also be an array of backend names: a group
// whose candidates are merged (each member that claims the same prefix contributes).

import { defcommand, defvar, getVarOr, addHook, runHooks } from '../core/registry.js';
import { defineKey } from '../core/keymap.js';
import { currentBuffer } from '../core/buffer.js';
import { selectedWindow } from '../core/window.js';
import { addEmulationKeymaps } from '../core/modes.js';
import { onRedisplay, scheduleRedisplay } from '../core/redisplay.js';
import { viewMetrics, cursorClientRect } from '../core/view.js';
import { helmActive } from '../core/helm/helm.js';
import { matchLabel } from '../core/helm/match.js';
import { reportError, replayingKeys } from '../core/command-loop.js';
import { PolymerError } from '../core/errors.js';
import { Marker } from '../core/marker.js';
import { message } from '../core/echo.js';

defvar('completion-backends', ['completion-dabbrev'], { doc: 'Completion backends to try, in order (see defineCompletionBackend). An entry may be an array of names whose candidates are merged. Modes set it buffer-locally.' });
defvar('global-completion-mode', true, { doc: 'When true, completion pops up automatically while typing (in buffers where completion-mode isn\'t turned off). C-n in insert state completes on demand either way.' });
defvar('completion-idle-delay', 100, { doc: 'Milliseconds after typing before completions pop up automatically. null turns automatic completion off (C-n still completes).' });
defvar('completion-minimum-prefix-length', 2, { doc: 'Characters to type before completions pop up automatically. A backend can set its own (minPrefix).' });
defvar('completion-tooltip-limit', 10, { doc: 'Candidates shown at once in the completion popup.' });
defvar('completion-match-style', 'fuzzy', { doc: 'How typed text filters candidates: "fuzzy" (letters in order, the first at a word start) or "prefix". A backend can set its own (match).' });
defvar('completion-show-doc', true, { doc: 'Show the selected candidate\'s documentation beside the completion popup, when its backend has some.' });
defvar('completion-doc-delay', 150, { doc: 'Milliseconds the selection rests on a candidate before its documentation is shown.' });
defvar('completion-wrap-around', true, { doc: 'Moving past the last candidate selects the first, and back.' });

const backends = new Map(); // name -> backend

/** Define (or redefine) a completion backend. See the top of this file. */
export function defineCompletionBackend(name, def) {
  backends.set(name, { name, ...def });
  return name;
}

export const completionBackend = (name) => backends.get(name) ?? null;
export const completionBackendNames = () => [...backends.keys()];

// ---------------------------------------------------------------------------
// Minor mode: completion-mode turns automatic completion on or off per buffer.

/** Whether completions pop up automatically in `b`. */
function autoEnabled(b) {
  if (b.completionMode !== undefined) return b.completionMode;
  return !!getVarOr('global-completion-mode', true, b);
}

defcommand('completion-mode', {
  doc: 'Toggle automatic completion in this buffer (global-completion-mode sets the default). With an argument, turn it on if true, off if false.',
}, (arg) => {
  const b = currentBuffer();
  b.completionMode = arg === undefined ? !autoEnabled(b) : !!arg;
  if (!b.completionMode) cancel();
  message('Completion mode %s in this buffer', b.completionMode ? 'enabled' : 'disabled');
});

// ---------------------------------------------------------------------------
// Sessions

let session = null;
let generation = 0;
let idleTimer = null;
let commandCount = 0; // commands run so far: an answer that arrives after another one is stale

export const completionActive = () => session !== null;
export const completionSession = () => session;

function backendEntries(b) {
  const list = getVarOr('completion-backends', [], b) ?? [];
  return (Array.isArray(list) ? list : [list]).map((e) => [].concat(e));
}

/** A backend's prefix at `pos`, normalized to { start, text }, or null. */
function prefixOf(backend, b, pos, ctx) {
  let p;
  try { p = backend.prefix?.(b, pos, ctx); } catch (e) { reportError(e); return null; }
  if (p === null || p === undefined || p === false) return null;
  if (typeof p === 'string') return { start: pos - p.length, text: p };
  const start = p.start ?? pos - (p.text?.length ?? 0);
  if (start > pos || start < 0) return null;
  return { start, text: b.getText(start, pos) };
}

/** A backend's minPrefix may be a function (buf, prefix) => number | undefined. */
const minPrefixOf = (backend, b, pre) => (typeof backend.minPrefix === 'function' ? backend.minPrefix(b, pre) : backend.minPrefix)
  ?? getVarOr('completion-minimum-prefix-length', 2, b);

function normalizeCandidate(c, backend) {
  const cand = typeof c === 'string' ? { label: c } : { ...c, label: String(c.label ?? c.insertText ?? '') };
  cand.insertText ??= cand.label;
  cand.filterText ??= cand.label;
  cand.backend = backend;
  return cand;
}

async function fetchCandidates(members, ctx) {
  const lists = await Promise.all(members.map(async (backend) => {
    try {
      let res = await backend.candidates?.({ ...ctx, backend });
      let incomplete = backend.cache === false;
      if (res && !Array.isArray(res)) { incomplete ||= !!res.incomplete; res = res.items; }
      return { items: (res ?? []).map((c) => normalizeCandidate(c, backend)), incomplete };
    } catch (e) {
      if (e?.name !== 'AbortError') reportError(e);
      return { items: [], incomplete: false };
    }
  }));
  return { items: lists.flatMap((l) => l.items), incomplete: lists.some((l) => l.incomplete) };
}

const isWordChar = (ch) => /[\p{L}\p{N}]/u.test(ch);
function atWordStart(s, i) {
  if (i === 0) return true;
  const p = s[i - 1];
  if (!isWordChar(p)) return true;
  return p >= 'a' && p <= 'z' && s[i] >= 'A' && s[i] <= 'Z';
}

/** Candidates that match `query`, best first: [{ cand, positions }]. */
function filter(items, query, style) {
  if (!style || !query) return items.map((cand) => ({ cand, positions: [] }));
  const caseSensitive = query !== query.toLowerCase();
  const q = caseSensitive ? query : query.toLowerCase();
  const out = [];
  if (style === 'prefix') {
    for (const cand of items) {
      const f = caseSensitive ? cand.filterText : cand.filterText.toLowerCase();
      if (f.startsWith(q)) out.push({ cand, score: -f.length * 0.01, positions: [...q].map((_, i) => i) });
    }
  } else {
    const compiled = { empty: false, terms: [{ text: q, neg: false, caseSensitive }] };
    for (const cand of items) {
      const label = cand.filterText;
      const f = caseSensitive ? label : label.toLowerCase();
      if (f.startsWith(q)) {
        // Prefix matches come first, in the backend's order (e.g. nearest first).
        out.push({ cand, score: Infinity, positions: [...q].map((_, i) => i) });
        continue;
      }
      // Otherwise the first letter must be at a word start: the best such match wins.
      let best = null;
      for (let i = f.indexOf(q[0]); i >= 0; i = f.indexOf(q[0], i + 1)) {
        if (!atWordStart(label, i)) continue;
        const m = matchLabel(compiled, label.slice(i));
        if (m && m.positions[0] === 0 && (!best || m.score > best.score)) best = { score: m.score, positions: m.positions.map((p) => p + i) };
      }
      if (best) out.push({ cand, ...best });
    }
  }
  out.sort((a, b) => (a.score === b.score ? 0 : b.score - a.score)); // stable: ties keep the backend's order
  // Highlights are in filterText columns; they only make sense on the label if it's the same.
  for (const r of out) if (r.cand.filterText !== r.cand.label) r.positions = [];
  return out;
}

/**
 * Start completing at point. `manual`: asked for (C-n), so short prefixes count.
 * Resolves true if a popup is shown.
 */
export async function completionBegin({ manual = false } = {}) {
  cancel();
  const b = currentBuffer();
  if (!b?.live || b.state !== 'insert' || helmActive()) return false;
  const gen = ++generation;
  const pos = b.point.pos;
  const ticket = commandCount;
  for (const names of backendEntries(b)) {
    const group = names.map((n) => backends.get(n)).filter(Boolean);
    let pre = null;
    for (const backend of group) if ((pre = prefixOf(backend, b, pos, { manual }))) break;
    if (!pre) continue;
    const members = group.filter((backend) => prefixOf(backend, b, pos, { manual })?.start === pre.start);
    const lead = members[0];
    // A backend that claims the text decides: too short a prefix means no completion.
    if (!manual && pre.text.length < minPrefixOf(lead, b, pre)) return false;
    const controller = new AbortController();
    const ctx = { buffer: b, prefix: pre.text, start: pre.start, pos, manual, signal: controller.signal };
    const { items, incomplete } = await fetchCandidates(members, ctx);
    const stale = () => { controller.abort(); return false; };
    if (gen !== generation || ticket !== commandCount || b !== currentBuffer()) return stale();
    // Text can arrive above point meanwhile (an agent's transcript): the prefix must be the same.
    const now = prefixOf(lead, b, b.point.pos, { manual });
    if (!now || now.text !== pre.text) return stale();
    if (!items.length) continue; // like company: the next backend gets a chance
    session = {
      buffer: b, members, lead, marker: new Marker(b, now.start), query: pre.text, manual,
      get start() { return this.marker.pos; },
      items, incomplete, fetchedQuery: pre.text, controller,
      shown: [], selected: 0, scroll: 0, doc: null,
    };
    if (!refilter()) return false;
    ensurePopup();
    runHooks('completion-started-hook', session);
    scheduleRedisplay();
    return true;
  }
  if (manual) message('No completions here');
  return false;
}

/**
 * Filter the session's candidates for its query. False (and the session ends) if none are
 * left, unless `pending`: an answer is on its way, so the popup just empties meanwhile.
 */
function refilter({ pending = false } = {}) {
  const s = session;
  const style = s.lead.match ?? getVarOr('completion-match-style', 'fuzzy', s.buffer);
  const keep = s.shown[s.selected]?.cand;
  s.shown = filter(s.items, s.query, style);
  // Nothing left, or the only candidate is already typed out: nothing to offer.
  if (!s.shown.length || (s.shown.length === 1 && s.shown[0].cand.insertText === s.query && !s.manual)) {
    if (pending) { s.shown = []; s.selected = 0; scheduleRedisplay(); return true; }
    cancel();
    return false;
  }
  const i = keep ? s.shown.findIndex((r) => r.cand === keep) : -1;
  s.selected = i >= 0 ? i : 0;
  s.scroll = Math.min(s.scroll, s.selected);
  scheduleDoc();
  return true;
}

/** Re-check the session after a command: follow the typed prefix, or end it. */
async function update() {
  const s = session;
  const b = s.buffer;
  if (b !== currentBuffer() || !b.live || b.state !== 'insert' || helmActive()) return cancel();
  const pos = b.point.pos;
  const pre = pos >= s.start ? prefixOf(s.lead, b, pos, { manual: s.manual }) : null;
  if (!pre || pre.start !== s.start) return cancel();
  if (pre.text === s.query) return;
  s.query = pre.text;
  if (s.incomplete || !pre.text.startsWith(s.fetchedQuery)) {
    // The backend has to be asked again. Keep showing what we have meanwhile.
    s.controller.abort();
    s.controller = new AbortController();
    const gen = ++generation;
    const ticket = commandCount;
    const ctx = { buffer: b, prefix: pre.text, start: s.start, pos, manual: s.manual, signal: s.controller.signal };
    refilter({ pending: true });
    const { items, incomplete } = await fetchCandidates(s.members, ctx);
    if (gen !== generation || session !== s || ticket !== commandCount) return;
    s.items = items;
    s.incomplete = incomplete;
    s.fetchedQuery = pre.text;
  }
  refilter();
  scheduleRedisplay();
}

/** End the completion session (if any) and hide the popup. */
export function cancel() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (!session) return;
  const s = session;
  session = null;
  generation++;
  s.controller?.abort();
  s.marker.detach();
  clearTimeout(docTimer);
  hidePopup();
  runHooks('completion-finished-hook', s);
}

// ---------------------------------------------------------------------------
// Inserting

/** Replace the prefix with `cand` (or the selected candidate). */
async function insertCandidate(cand) {
  const s = session;
  const b = s.buffer;
  const ctx = { buffer: b, start: s.start, pos: b.point.pos, prefix: s.query };
  cancel();
  if (cand.backend.insert) {
    await cand.backend.insert(cand, ctx);
  } else {
    b.replaceText(ctx.start, ctx.pos, cand.insertText);
    b.point.set(ctx.start + cand.insertText.length);
  }
  await cand.backend.postInsert?.(cand, { ...ctx, pos: b.point.pos });
  const text = b.point.pos >= ctx.start ? b.getText(ctx.start, b.point.pos) : cand.insertText;
  runHooks('completion-after-insert-hook', { buffer: b, deleted: ctx.prefix.length, text, candidate: cand });
}

/** Longest common prefix of the shown candidates' insertion texts, if they all extend the query. */
function commonPrefix() {
  const s = session;
  const texts = s.shown.map((r) => r.cand.insertText);
  if (!texts.every((t) => t.startsWith(s.query))) return null;
  let p = texts[0];
  for (const t of texts) while (!t.startsWith(p)) p = p.slice(0, -1);
  return p.length > s.query.length ? p : null;
}

function requireSession() {
  if (!session) throw new PolymerError('user-error', 'No completion in progress');
  return session;
}

function select(i) {
  const s = requireSession();
  const n = s.shown.length;
  if (!n) return;
  if (getVarOr('completion-wrap-around', true, s.buffer)) i = ((i % n) + n) % n;
  else i = Math.max(0, Math.min(n - 1, i));
  s.selected = i;
  scheduleDoc();
  scheduleRedisplay();
}

defcommand('completion-complete', {
  doc: 'Complete the text before point (C-n in insert state). In the popup, select the next candidate.',
}, async () => {
  if (session) return select(session.selected + 1);
  await completionBegin({ manual: true });
});

defcommand('completion-select-next', { doc: 'Select the next completion candidate.' }, (n = 1) => select(requireSession().selected + n));
defcommand('completion-select-previous', { doc: 'Select the previous completion candidate.' }, (n = 1) => select(requireSession().selected - n));
defcommand('completion-select-next-page', { doc: 'Select the candidate a page down.' }, () => {
  const s = requireSession();
  select(Math.min(s.shown.length - 1, s.selected + limit(s)));
});
defcommand('completion-select-previous-page', { doc: 'Select the candidate a page up.' }, () => {
  const s = requireSession();
  select(Math.max(0, s.selected - limit(s)));
});

defcommand('completion-complete-selection', { doc: 'Insert the selected completion candidate.' }, async () => {
  const s = requireSession();
  const r = s.shown[s.selected];
  if (r) await insertCandidate(r.cand);
});

defcommand('completion-complete-common-or-cycle', {
  doc: 'Insert the part all candidates share; if there is none, insert the only candidate, or select the next one.',
}, async () => {
  const s = requireSession();
  if (!s.shown.length) return;
  const common = commonPrefix();
  if (common) {
    const b = s.buffer;
    b.replaceText(s.start, b.point.pos, common);
    b.point.set(s.start + common.length);
    runHooks('completion-after-insert-hook', { buffer: b, deleted: s.query.length, text: common, candidate: null });
    return update();
  }
  if (s.shown.length === 1) return insertCandidate(s.shown[0].cand);
  select(s.selected + 1);
});

defcommand('completion-abort', { doc: 'Close the completion popup.' }, () => cancel());

for (let i = 1; i <= 9; i++) {
  defcommand(`completion-complete-number-${i}`, { doc: `Insert completion candidate ${i} of those shown.` }, async () => {
    const s = requireSession();
    const r = s.shown[s.scroll + i - 1];
    if (r) await insertCandidate(r.cand);
  });
}

// ---------------------------------------------------------------------------
// When to complete

// The popup's keys apply only while it shows candidates.
addEmulationKeymaps((b) => (session?.buffer === b && session.shown.length ? ['completion-active-map'] : null));

defineKey({ keymaps: 'completion-active-map', states: 'insert' }, {
  'C-n': 'completion-select-next',
  'C-p': 'completion-select-previous',
  '<down>': 'completion-select-next',
  '<up>': 'completion-select-previous',
  '<next>': 'completion-select-next-page',
  '<prior>': 'completion-select-previous-page',
  'TAB': 'completion-complete-common-or-cycle',
  'S-TAB': 'completion-select-previous',
  'RET': 'completion-complete-selection',
  'C-g': 'completion-abort',
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`M-${i + 1}`, `completion-complete-number-${i + 1}`])),
});
defineKey({ keymaps: 'global', states: 'insert' }, { 'C-n': 'completion-complete' });

addHook('post-command-hook', function completionPostCommand(name) {
  commandCount++;
  if (typeof name === 'string' && name.startsWith('completion-')) return;
  if (session) {
    update().catch(reportError);
    if (session || name !== 'self-insert-command') return;
  }
  if (name !== 'self-insert-command' || replayingKeys()) return;
  const b = currentBuffer();
  if (!b || !autoEnabled(b)) return;
  const delay = getVarOr('completion-idle-delay', 100, b);
  if (delay === null || delay === false) return;
  clearTimeout(idleTimer);
  const ticket = commandCount;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    // Only if nothing happened since: another key restarts the wait.
    if (session || currentBuffer() !== b || ticket !== commandCount) return;
    completionBegin().catch(reportError);
  }, Math.max(0, Number(delay) || 0));
});

// Leaving the buffer or window ends completion.
addHook('window-selection-change-hook', function completionWindowChange() { cancel(); });
addHook('mouse-set-point-hook', function completionClick() { cancel(); });
addHook('kill-buffer-hook', function completionKill(b) { if (session?.buffer === b) cancel(); });

// ---------------------------------------------------------------------------
// Documentation for the selected candidate

let docTimer = null;

function scheduleDoc() {
  const s = session;
  clearTimeout(docTimer);
  if (!s) return;
  const cand = s.shown[s.selected]?.cand;
  if (s.doc?.cand === cand) return;
  s.doc = null;
  if (!cand || !getVarOr('completion-show-doc', true, s.buffer)) return;
  if (!cand.backend.doc && cand.doc === undefined) return;
  docTimer = setTimeout(async () => {
    if (session !== s || s.shown[s.selected]?.cand !== cand) return;
    let text = cand.doc;
    try {
      if (cand.backend.doc) text = await cand.backend.doc(cand, { buffer: s.buffer });
    } catch (e) { reportError(e); }
    if (session !== s || s.shown[s.selected]?.cand !== cand) return;
    s.doc = { cand, text: text ? String(text) : '' };
    scheduleRedisplay();
  }, getVarOr('completion-doc-delay', 150, s.buffer));
}

// ---------------------------------------------------------------------------
// The popup

let popup = null;
let docEl = null;

const limit = (s) => Math.max(1, getVarOr('completion-tooltip-limit', 10, s.buffer));

function ensurePopup() {
  if (popup) return;
  const frame = document.getElementById('frame') ?? document.body;
  popup = document.createElement('div');
  popup.className = 'completion-popup';
  popup.hidden = true;
  docEl = document.createElement('div');
  docEl.className = 'completion-doc';
  docEl.hidden = true;
  frame.append(popup, docEl);
  // Clicking a candidate inserts it; the editor keeps focus.
  popup.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const row = e.target.closest('.completion-row');
    if (!row || !session) return;
    const r = session.shown[Number(row.dataset.index)];
    if (r) insertCandidate(r.cand).catch(reportError).finally(scheduleRedisplay);
  });
  popup.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!session) return;
    const s = session;
    s.scroll = Math.max(0, Math.min(s.shown.length - limit(s), s.scroll + Math.sign(e.deltaY)));
    s.selected = Math.max(s.scroll, Math.min(s.scroll + limit(s) - 1, s.selected));
    scheduleDoc();
    scheduleRedisplay();
  }, { passive: false });
  onRedisplay(renderPopup);
  window.addEventListener('resize', () => { popup.renderKey = null; });
}

function hidePopup() {
  if (popup) popup.hidden = true;
  if (docEl) docEl.hidden = true;
  scheduleRedisplay();
}

function labelNode(label, positions) {
  const span = document.createElement('span');
  span.className = 'completion-label';
  if (!positions.length) { span.textContent = label; return span; }
  const set = new Set(positions);
  let run = '';
  let inMatch = false;
  const flush = () => {
    if (!run) return;
    if (inMatch) { const m = document.createElement('span'); m.className = 'completion-match'; m.textContent = run; span.append(m); }
    else span.append(run);
    run = '';
  };
  for (let i = 0; i < label.length; i++) {
    const m = set.has(i);
    if (m !== inMatch) { flush(); inMatch = m; }
    run += label[i];
  }
  flush();
  return span;
}

const KIND_LETTERS = {
  text: 't', method: 'm', function: 'f', constructor: 'c', field: 'f', variable: 'v', class: 'C',
  interface: 'I', module: 'M', property: 'p', unit: 'u', value: 'v', enum: 'E', keyword: 'k',
  snippet: 's', color: '#', file: 'F', reference: 'r', folder: 'D', enummember: 'e',
  constant: 'K', struct: 'S', event: 'e', operator: 'o', typeparameter: 'T', command: '/',
};

function renderPopup() {
  const s = session;
  if (!s || s.buffer !== currentBuffer() || helmActive()) {
    if (s && helmActive()) cancel();
    if (popup && !popup.hidden) popup.hidden = true;
    if (docEl && !docEl.hidden) docEl.hidden = true;
    return;
  }
  const b = s.buffer;
  // Point can move without a command (a mouse click, an agent redraw): follow or end.
  if (b.point.pos < s.start || prefixOf(s.lead, b, b.point.pos, { manual: s.manual })?.start !== s.start) {
    cancel();
    return;
  }
  const win = selectedWindow();
  const rect = win && win.buffer === b ? cursorClientRect(win) : null;
  if (!rect || !s.shown.length) { popup.hidden = true; docEl.hidden = true; popup.renderKey = null; return; }

  const n = limit(s);
  if (s.selected < s.scroll) s.scroll = s.selected;
  if (s.selected >= s.scroll + n) s.scroll = s.selected - n + 1;
  s.scroll = Math.max(0, Math.min(s.scroll, Math.max(0, s.shown.length - n)));
  const visible = s.shown.slice(s.scroll, s.scroll + n);
  const kinds = s.shown.some((r) => r.cand.kind);
  const doc = s.doc?.cand === s.shown[s.selected]?.cand ? s.doc?.text : '';
  // Redisplay runs every frame while an agent streams: only rebuild when the rows change.
  const key = [s.shown, s.scroll, s.selected, n, doc];
  const same = popup.renderKey && key.every((x, i) => x === popup.renderKey[i]) && !popup.hidden;
  if (!same) buildRows(s, visible, n, kinds, doc);
  popup.renderKey = key;
  placePopup(s, rect, kinds, doc);
}

function buildRows(s, visible, n, kinds, doc) {
  popup.replaceChildren();
  visible.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'completion-row';
    if (s.scroll + i === s.selected) row.classList.add('selected');
    row.dataset.index = String(s.scroll + i);
    if (kinds) {
      const k = document.createElement('span');
      const kind = String(r.cand.kind ?? '').toLowerCase();
      k.className = `completion-kind completion-kind-${kind || 'none'}`;
      k.textContent = KIND_LETTERS[kind] ?? (kind ? kind[0] : ' ');
      k.title = kind;
      row.append(k);
    }
    row.append(labelNode(r.cand.label, r.positions));
    if (r.cand.annotation) {
      const a = document.createElement('span');
      a.className = 'completion-annotation';
      a.textContent = r.cand.annotation;
      row.append(a);
    }
    popup.append(row);
  });
  if (s.shown.length > n) {
    // A scroll bar: where the shown rows are among all candidates.
    const bar = document.createElement('div');
    bar.className = 'completion-scrollbar';
    const thumb = document.createElement('div');
    thumb.className = 'completion-thumb';
    thumb.style.top = `${(s.scroll / s.shown.length) * 100}%`;
    thumb.style.height = `${Math.max(8, (n / s.shown.length) * 100)}%`;
    bar.append(thumb);
    popup.append(bar);
  }
  popup.hidden = false;
  docEl.textContent = doc;
  docEl.hidden = !doc;
  const kindEl = kinds ? popup.querySelector('.completion-kind') : null;
  // Measured once per build (reading sizes forces a layout).
  popup.size = {
    w: popup.offsetWidth, h: popup.offsetHeight, dw: doc ? docEl.offsetWidth : 0,
    lead: (kindEl?.offsetWidth ?? 0) + (parseFloat(getComputedStyle(popup).paddingLeft) || 0) + 1,
    frame: (popup.offsetParent ?? document.body).getBoundingClientRect(),
    echoH: document.getElementById('echo')?.offsetHeight ?? 0,
  };
}

function placePopup(s, rect, kinds, doc) {
  const b = s.buffer;
  // Below the cursor, lined up with the start of the prefix; above it when there's no room.
  const { cw } = viewMetrics(b);
  const { w: pw, h: ph, dw, lead, frame: fr, echoH } = popup.size;
  let left = rect.left - fr.left - (b.point.pos - s.start) * cw - lead;
  left = Math.max(0, Math.min(left, fr.width - pw));
  let top = rect.bottom - fr.top;
  if (top + ph > fr.height - echoH && rect.top - fr.top - ph >= 0) top = rect.top - fr.top - ph;
  popup.style.left = `${left}px`;
  popup.style.top = `${top}px`;

  // Documentation: to the right of the popup, or to the left when it doesn't fit.
  if (!doc) return;
  let dl = left + pw + 2;
  if (dl + dw > fr.width) dl = Math.max(0, left - dw - 2);
  docEl.style.left = `${dl}px`;
  docEl.style.top = `${top}px`;
}

// Public names for init.js and packages.
export { insertCandidate as completionInsert, cancel as completionCancel };
