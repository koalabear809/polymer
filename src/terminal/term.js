// Terminal buffers.
//
// Live (insert state): the buffer shows the terminal screen, keys go to the program, and
// the mouse wheel scrolls the terminal's history. Copy mode (normal state, C-\ C-n): the
// buffer holds the whole scrollback as text, so vim motions, search and yank work, and new
// output keeps coming in; i or a returns to the live terminal.
//
// Sessions run in Rust and survive webview reloads; startup re-attaches to them.

import { defcommand, defvar, getVarOr, setq, setLocal, addHook, addVariableWatcher, runHooks } from '../core/registry.js';
import { defineKey } from '../core/keymap.js';
import { defineMajorMode, setMajorMode, bufferKeymaps } from '../core/modes.js';
import { getBufferCreate, generateNewBufferName, currentBuffer, bufferList } from '../core/buffer.js';
import { selectedWindow, setWindowBuffer, displayBuffer, windowList } from '../core/window.js';
import { viewMetrics, visibleLineCount, scrollViewBy } from '../core/view.js';
import { invoke, createChannel, isTauri } from '../core/host.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { encodeKey, encodePaste, xtermColor } from './encode.js';

defvar('term-shell', null, { doc: 'Program for new terminals (default: $SHELL as a login shell, or COMSPEC on Windows).' });
defvar('term-shell-args', null, { doc: 'Arguments for term-shell (default: none for a custom shell).' });
defvar('term-buffer-name', '*terminal*', { doc: 'Base name for terminal buffers.' });
defvar('term-escape-passthrough-in-fullscreen', true, {
  doc: 'When true, ESC goes to full-screen programs (vim, htop, less) instead of entering copy mode. C-\\ ESC always sends ESC.',
});
defvar('term-colors', { bg: '#000000' }, {
  doc: [
    'Terminal color overrides applied on top of the active theme (set in init.js):',
    '  bg       default terminal background (default: "#000000"; null or "theme" uses the theme\'s --bg)',
    '  fg       default terminal foreground (null uses the theme\'s --fg)',
    '  cursor   cursor color in live terminal buffers (null uses fg)',
    '  palette  ANSI 16-color overrides: an array, or { 0..15: color }',
    'Numeric keys 0..15 at the top level also work as shorthand for palette entries.',
    'Example: setq(\'term-colors\', { bg: \'#0a0a0f\', fg: \'#e5e5e5\', cursor: \'#7aa2f7\', palette: { 1: \'#ff5555\' } })',
  ].join('\n'),
});

/** Convert a `term-colors` configuration object into CSS custom properties. */
export function termColorVars(cfg = {}) {
  const vars = {};
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  if (c.bg === null || c.bg === 'theme') vars['--term-bg'] = 'var(--bg)';
  else if (typeof c.bg === 'string' && c.bg) vars['--term-bg'] = c.bg;
  if (typeof c.fg === 'string' && c.fg) vars['--term-fg'] = c.fg;
  if (typeof c.cursor === 'string' && c.cursor) vars['--term-cursor'] = c.cursor;
  const applyIdx = (k, v) => {
    const idx = Number(k);
    if (Number.isInteger(idx) && idx >= 0 && idx <= 15 && typeof v === 'string' && v) {
      vars[`--term-override-${idx}`] = v;
    }
  };
  if (c.palette && typeof c.palette === 'object') {
    for (const [k, v] of Object.entries(c.palette)) applyIdx(k, v);
  }
  for (const [k, v] of Object.entries(c)) {
    if (/^\d+$/.test(k)) applyIdx(k, v);
  }
  return vars;
}

let appliedTermVars = [];

function applyTermColors(cfg = getVarOr('term-colors', { bg: '#000000' }, null)) {
  if (typeof document === 'undefined' || !document.documentElement?.style) return;
  const root = document.documentElement.style;
  const vars = termColorVars(cfg);
  for (const k of appliedTermVars) if (!(k in vars)) root.removeProperty(k);
  for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
  appliedTermVars = Object.keys(vars);
}

/** Merge terminal color overrides into `term-colors` and apply immediately (for init.js). */
export function setTermColors(overrides = {}) {
  const prev = getVarOr('term-colors', {}, null);
  const base = prev && typeof prev === 'object' ? prev : {};
  const next = { ...base, ...overrides };
  if (overrides.palette !== undefined || base.palette !== undefined) {
    if (overrides.palette === null) {
      delete next.palette;
    } else if (Array.isArray(overrides.palette)) {
      next.palette = [...overrides.palette];
    } else {
      const prevPal = Array.isArray(base.palette)
        ? Object.fromEntries(base.palette.map((c, i) => [i, c]))
        : (base.palette ?? {});
      next.palette = { ...prevPal, ...(overrides.palette ?? {}) };
    }
  }
  return setq('term-colors', next, null);
}

addVariableWatcher('term-colors', (_name, value) => applyTermColors(value));
addHook('after-load-theme-hook', () => applyTermColors());
applyTermColors();

defineMajorMode('term-mode', {
  parent: 'special-mode',
  doc: 'Terminal emulator. Insert state sends keys to the program; ESC (or C-\\ C-n) enters copy mode (normal state) over the scrollback; i or a returns to the prompt.',
  lighter: 'Term',
});

const sessions = new Map(); // id -> buffer

// ---------------------------------------------------------------------------
// Rendering frames into the buffer

const FLAG_CLASSES = [[1, 'term-bold'], [2, 'term-italic'], [4, 'term-underline'], [8, 'term-dim'], [16, 'term-strike']];

function colorStyle(token, prop) {
  if (!token) return { cls: '', css: '' };
  if (token === 'fg' || token === 'bg') return { cls: `t${prop}-${token}`, css: '' };
  if (token.startsWith('#')) return { cls: '', css: `${prop === 'fg' ? 'color' : 'background'}:${token}` };
  const i = Number(token);
  if (i < 16) return { cls: `t${prop}-${i}`, css: '' };
  return { cls: '', css: `${prop === 'fg' ? 'color' : 'background'}:${xtermColor(i)}` };
}

/** Convert Rust's style runs into decorations. */
function runsToDecos(runs) {
  return runs.map((r) => {
    const fg = colorStyle(r.fg, 'fg');
    const bg = colorStyle(r.bg, 'bg');
    const classes = [fg.cls, bg.cls, ...FLAG_CLASSES.filter(([bit]) => r.f & bit).map(([, c]) => c)].filter(Boolean).join(' ');
    return { from: r.s, to: r.e, face: classes, style: [fg.css, bg.css].filter(Boolean).join(';'), priority: 2 };
  });
}

function renderLive(b) {
  const t = b.term;
  const lines = t.lines.slice(0, t.rows);
  while (lines.length < t.rows) lines.push('');
  // Pad the cursor's line so the cursor can sit past the last character.
  if (t.cursorRow !== null && t.cursorRow < lines.length && lines[t.cursorRow].length < t.cursorCol) {
    lines[t.cursorRow] = lines[t.cursorRow].padEnd(t.cursorCol, ' ');
  }
  b.setText(lines.join('\n'));
  if (t.cursorRow !== null) b.point.set(b.offsetAt(t.cursorRow, t.cursorCol));
  else b.point.set(b.length);
  b.cursorHidden = !t.cursorVisible || t.cursorRow === null || t.exited;
}

function onFrame(b, f) {
  const t = b.term;
  t.rows = f.rows;
  t.cols = f.cols;
  if (t.lines.length !== f.rows) {
    t.lines.length = f.rows;
    t.decos.length = f.rows;
    for (let i = 0; i < f.rows; i++) { t.lines[i] ??= ''; t.decos[i] ??= []; }
  }
  for (const row of f.lines) {
    t.lines[row.i] = row.text;
    t.decos[row.i] = runsToDecos(row.runs);
  }
  t.cursorRow = f.cursorRow;
  t.cursorCol = f.cursorCol;
  t.cursorVisible = f.cursorVisible;
  t.appCursor = f.appCursor;
  t.bracketedPaste = f.bracketedPaste;
  t.altScreen = f.altScreen;
  t.displayOffset = f.displayOffset;
  if (f.title !== null && f.title !== undefined) t.title = f.title;
  if (t.copyMode) copyModeOutdated(b);
  else renderLive(b);
  if (f.bell) runHooks('term-bell-hook', b);
}

function onExit(b, code) {
  const t = b.term;
  t.exited = true;
  t.exitCode = code;
  if (!t.copyMode) renderLive(b);
  const note = `[Process exited${code !== null && code !== undefined ? ` with code ${code}` : ''}]`;
  b.append(`${b.length ? '\n' : ''}${note}`);
  b.cursorHidden = true;
  message('%s: %s', b.name, note);
  runHooks('term-exit-hook', b, code);
}

function handleEvent(b, ev) {
  if (!b.live) return;
  if (ev.type === 'frame') onFrame(b, ev);
  else if (ev.type === 'exit') onExit(b, ev.code);
}

// ---------------------------------------------------------------------------
// Input

async function write(b, data) {
  const t = b.term;
  if (!t || t.exited || !data) return;
  if (t.displayOffset) {
    // Typing returns to the bottom, like most terminals.
    t.displayOffset = 0;
    invoke('term_scroll', { id: t.id, delta: 0 }).catch(() => {});
  }
  await invoke('term_write', { id: t.id, data });
}

function setupBuffer(b, id) {
  setMajorMode(b, 'term-mode');
  setLocal('display-line-numbers', false, b);
  setLocal('global-hl-line-mode', false, b);
  setLocal('scroll-margin', 0, b);
  setLocal('auto-hscroll-mode', false, b); // the terminal is sized to the window; never scroll sideways
  b.undoEnabled = false;
  b.term = { id, rows: 0, cols: 0, lines: [], decos: [], cursorRow: 0, cursorCol: 0, cursorVisible: true, appCursor: false, bracketedPaste: false, altScreen: false, displayOffset: 0, title: '', exited: false, copyMode: null, wheel: 0 };
  b.cursorShape = 'block';
  b.state = 'insert';
  b.decorators.push((buf, line) => (buf.term?.copyMode?.decos ? buf.term.copyMode.decos[line] : buf.term?.decos[line]) ?? []);
  // In insert state only term-raw-map is active; every other key goes to the program.
  b.keymapsFor = (state) => (state === 'insert' ? ['term-raw-map'] : bufferKeymaps(b));
  b.onUnboundKey = (key) => {
    if (b.state !== 'insert') return false;
    const data = encodeKey(key, { appCursor: b.term.appCursor });
    if (data === null) return false;
    write(b, data).catch(() => {});
    return true;
  };
  b.onTextInput = (text, { paste } = {}) => {
    if (b.state !== 'insert') return;
    return write(b, paste ? encodePaste(text, b.term.bracketedPaste) : text);
  };
  b.onWheel = (e) => {
    if (b.state !== 'insert' || b.term.exited) return false;
    const { lh } = viewMetrics(b);
    b.term.wheel += e.deltaY / lh;
    const lines = Math.trunc(b.term.wheel);
    if (!lines) return true;
    b.term.wheel -= lines;
    if (b.term.altScreen) {
      // Full-screen programs (less, vim) get arrow keys instead.
      const key = encodeKey(lines < 0 ? '<up>' : '<down>', { appCursor: b.term.appCursor });
      write(b, key.repeat(Math.min(Math.abs(lines), 10))).catch(() => {});
    } else {
      invoke('term_scroll', { id: b.term.id, delta: -lines }).catch(() => {});
    }
    return true;
  };
  sessions.set(id, b);
}

// ---------------------------------------------------------------------------
// Size

function windowGrid(win) {
  const { cw } = viewMetrics(win.buffer);
  // After a redisplay, use the size it measured (reading the DOM then would lay out the page again).
  const rows = Math.max(2, visibleLineCount(win));
  const cols = Math.max(10, Math.floor(((win.geom?.viewW ?? win.bodyEl.clientWidth) - 8) / cw) - 1);
  return { rows, cols };
}

const resizeTimers = new Map();
addHook('post-redisplay-hook', function termSyncSizes() {
  for (const [id, b] of sessions) {
    if (!b.live || b.term.exited) continue;
    const win = windowList().find((w) => w.buffer === b && w.bodyEl);
    if (!win) continue;
    maybeRefreshCopyMode(b); // shown again, or back in normal state, with output to catch up on
    const { rows, cols } = windowGrid(win);
    if (rows === b.term.rows && cols === b.term.cols) continue;
    if (b.term.pendingSize?.rows === rows && b.term.pendingSize?.cols === cols) continue;
    b.term.pendingSize = { rows, cols };
    clearTimeout(resizeTimers.get(id));
    resizeTimers.set(id, setTimeout(() => {
      invoke('term_resize', { id, rows, cols }).catch(() => {}).finally(() => { if (b.term) b.term.pendingSize = null; });
    }, 40));
  }
});

// ---------------------------------------------------------------------------
// Copy mode

/**
 * Show a snapshot (from term_snapshot) as the buffer's text, and remember it in `cm`. A
 * snapshot can be partial: it keeps lines `shift..shift + start` of the last one (the
 * oldest `shift` lines went), then has lines from `start` on. Returns whether it was.
 */
function showSnapshot(b, cm, snap) {
  const t = b.term;
  const texts = snap.lines.map((l) => l.text);
  const decos = snap.lines.map((l) => runsToDecos(l.runs));
  const note = t.exited ? `\n[Process exited${t.exitCode != null ? ` with code ${t.exitCode}` : ''}]` : '';
  const partial = !!(snap.start || snap.shift) && cm.texts?.length >= snap.shift + snap.start && b.lineCount >= cm.texts.length;
  cm.screenStart = snap.screenStart;
  if (!partial) {
    cm.texts = texts;
    cm.decos = decos;
    b.setText(texts.join('\n') + note);
    return false;
  }
  cm.texts = cm.texts.slice(snap.shift, snap.shift + snap.start).concat(texts);
  cm.decos = cm.decos.slice(snap.shift, snap.shift + snap.start).concat(decos);
  // Only the text that changed, so a big scrollback costs no more than a small one.
  const opts = { inhibitReadOnly: true, undo: false };
  if (snap.shift) b.deleteText(0, b.lineStart(snap.shift), opts);
  const from = snap.start ? b.lineEnd(snap.start - 1) : 0;
  b.replaceText(from, b.length, (snap.start ? '\n' : '') + texts.join('\n') + note, opts);
  return true;
}

const copyModeAt = (b, p) => b.offsetAt(Math.max(0, Math.min(p.line, b.lineCount - 1)), p.col);

/**
 * Copy mode: replace the live screen with the whole scrollback as text. The cursor (and a
 * visual selection's anchor, when entered by dragging the mouse) stays on the same
 * characters it was on in the live view. New output keeps coming in (see refreshCopyMode).
 */
async function enterCopyMode(b) {
  const t = b.term;
  const cm = { decos: null }; // stops live frames from redrawing while we fetch
  t.copyMode = cm;
  let snap;
  try {
    snap = await invoke('term_snapshot', { id: t.id });
  } catch (e) {
    if (t.copyMode === cm) t.copyMode = null;
    throw e;
  }
  if (b.state === 'insert' || t.copyMode !== cm) { if (t.copyMode === cm) t.copyMode = null; return; } // went back already
  // Live row r is scrollback line (screenStart - displayOffset + r).
  const shift = snap.screenStart - (t.displayOffset ?? 0);
  const live = (pos) => {
    const { line, col } = b.posAt(pos);
    return { line: line + shift, col };
  };
  const point = live(b.point.pos);
  const anchor = b.vim?.visual ? live(b.vim.visual.anchor.pos) : null;
  b.cursorHidden = false;
  showSnapshot(b, cm, snap);
  if (anchor && b.vim?.visual) b.vim.visual.anchor.set(copyModeAt(b, anchor));
  b.point.set(copyModeAt(b, point));
  runHooks('term-copy-mode-hook', b, true);
  if (b.state === 'normal') message('Copy mode: vim keys over the scrollback; i or a returns to the prompt');
  maybeRefreshCopyMode(b); // output that came while we fetched
}

// Copy mode keeps up with the terminal: new output is fetched (at most every COPY_REFRESH_MS)
// while the buffer is shown and in normal state. Visual and operator-pending states wait,
// so a selection isn't pulled out from under you.
const COPY_REFRESH_MS = 200;

/** The terminal changed while in copy mode. */
function copyModeOutdated(b) {
  b.term.copyMode.stale = true;
  maybeRefreshCopyMode(b);
}

function maybeRefreshCopyMode(b) {
  const cm = b.term?.copyMode;
  if (!cm?.stale || !cm.texts || cm.busy || b.state !== 'normal' || !b.live) return;
  if (!windowList().some((w) => w.buffer === b)) return; // when it's shown again (termSyncSizes)
  cm.busy = true;
  setTimeout(() => {
    refreshCopyMode(b, cm).catch(() => {}).finally(() => {
      cm.busy = false;
      maybeRefreshCopyMode(b);
    });
  }, COPY_REFRESH_MS);
}

/**
 * Show the terminal's new output in copy mode, without scrolling: the cursor and the view
 * stay on the text they're on (new output goes below; when the oldest lines go, both move
 * up with the text), so what you're reading or copying holds still.
 */
async function refreshCopyMode(b, cm) {
  const t = b.term;
  if (t?.copyMode !== cm || b.state !== 'normal') return;
  cm.stale = false;
  const snap = await invoke('term_snapshot', { id: t.id, from: cm.screenStart });
  if (t.copyMode !== cm || b.state !== 'normal') { cm.stale = true; return; }
  // (The selected window owns the buffer's point; others keep their own.)
  const sel = selectedWindow();
  const views = windowList().filter((w) => w.buffer === b).map((w) => ({ w, ...b.posAt(w === sel ? b.point.pos : w.point.pos) }));
  const oldTexts = cm.texts;
  const partial = showSnapshot(b, cm, snap);
  for (const { w, line, col } of views) {
    // A partial snapshot says how far the lines moved; after a whole one, look for the line.
    const moved = partial ? snap.shift : shiftedLines(oldTexts, cm.texts, line);
    const at = copyModeAt(b, { line: line - moved, col });
    if (w === sel) b.point.set(at);
    else w.point.set(at);
    if (moved) scrollViewBy(w, -moved);
  }
}

/**
 * How many lines the scrollback moved up between two snapshots, around `line`. Lines keep
 * their place as history grows, until it's full and the oldest lines go.
 */
function shiftedLines(oldTexts, newTexts, line) {
  const same = (k) => newTexts[line - k] === oldTexts[line] && (line === 0 || newTexts[line - k - 1] === oldTexts[line - 1]);
  if (line >= oldTexts.length || same(0)) return 0;
  for (let k = 1; k <= line; k++) if (same(k)) return k;
  return 0;
}

/** Back to the live terminal: cursor on the prompt, scrolled to the bottom. */
function leaveCopyMode(b) {
  const t = b.term;
  t.copyMode = null;
  if (t.displayOffset) {
    t.displayOffset = 0;
    invoke('term_scroll', { id: t.id, delta: 0 }).catch(() => {});
  }
  if (t.exited) {
    b.state = 'normal';
    return;
  }
  renderLive(b); // puts point on the terminal's cursor
  runHooks('term-copy-mode-hook', b, false);
}

addHook('vim-state-change-hook', function termCopyMode(b, from, to) {
  if (!b.term) return;
  // Leaving the live terminal for normal or visual state (ESC, or a mouse drag).
  if (from === 'insert' && (to === 'normal' || to === 'visual')) enterCopyMode(b).catch((e) => message('%s', e.message ?? e));
  else if (to === 'insert' && from !== 'insert') leaveCopyMode(b);
});

addHook('kill-buffer-hook', function termKillSession(b) {
  if (!b.term) return;
  sessions.delete(b.term.id);
  invoke('term_kill', { id: b.term.id }).catch(() => {});
});

// ---------------------------------------------------------------------------
// Commands

/** Start a terminal. Options: { command, args, cwd, env, name, otherWindow, display = true }. Returns the buffer. */
export async function openTerminal(opts = {}) {
  if (!isTauri) throw new PolymerError('user-error', 'Terminals need the app (not a plain browser)');
  const win = selectedWindow();
  const { rows, cols } = win?.bodyEl ? windowGrid(win) : { rows: 24, cols: 80 };
  const command = opts.command ?? getVarOr('term-shell', null) ?? undefined;
  const args = opts.args ?? (command ? getVarOr('term-shell-args', null) ?? [] : undefined);
  const cwd = opts.cwd ?? getVarOr('default-directory', null) ?? undefined;
  const b = getBufferCreate(generateNewBufferName(opts.name ?? getVarOr('term-buffer-name', '*terminal*')));
  let id;
  const channel = createChannel((ev) => handleEvent(b, ev));
  try {
    // (Variables set to null are left out: the terminal can't unset inherited ones.)
    const env = opts.env ? Object.fromEntries(Object.entries(opts.env).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)])) : undefined;
    id = await invoke('term_spawn', { options: { command, args, cwd: cwd?.replace(/\/$/, '') || undefined, env, rows, cols }, channel });
  } catch (e) {
    const { killBuffer } = await import('../commands/builtins.js');
    killBuffer(b);
    throw new PolymerError('term-error', `Could not start terminal: ${e}`);
  }
  setupBuffer(b, id);
  b.term.rows = rows;
  b.term.cols = cols;
  b.term.spawn = { command: opts.command ?? null, args: opts.args ?? null }; // for saving (perspectives)
  if (cwd) setLocal('default-directory', cwd, b);
  if (opts.display === false) { /* restored in the background (perspectives) */ }
  else if (opts.otherWindow) displayBuffer(b, { otherWindow: true });
  else setWindowBuffer(selectedWindow(), b);
  runHooks('term-mode-hook', b);
  return b;
}

// A renamed terminal keeps its name across a reload (sessionStorage lasts as long as the
// shells do: until the app quits).
const nameKey = (id) => `polymer-term-name:${id}`;
addHook('buffer-renamed-hook', function termRememberName(b) {
  if (b.term) sessionStorage.setItem(nameKey(b.term.id), b.name);
});

/** Re-attach to sessions still running in the backend (after a webview reload). */
export async function reattachTerminals() {
  if (!isTauri) return 0;
  const list = (await invoke('term_list')) ?? [];
  for (const info of list) {
    if (sessions.has(info.id)) continue;
    const saved = sessionStorage.getItem(nameKey(info.id));
    const b = getBufferCreate(generateNewBufferName(saved ?? getVarOr('term-buffer-name', '*terminal*')));
    b.userNamed = saved !== null;
    setupBuffer(b, info.id);
    if (info.cwd) setLocal('default-directory', info.cwd, b);
    await invoke('term_attach', { id: info.id, channel: createChannel((ev) => handleEvent(b, ev)) });
  }
  return list.length;
}

defcommand('term', { doc: 'Open a terminal in the selected window (in this buffer\'s directory).' }, () => openTerminal());
defcommand('term-other-window', { doc: 'Open a terminal in another window.' }, () => openTerminal({ otherWindow: true }));

/** A shell script that prints the color palette, the 256-color cube, truecolor and styles. */
const COLOR_TEST = String.raw`
printf '16 colors:
'
for i in 0 1 2 3 4 5 6 7; do printf '[4%sm  %s  ' $i $i; done; printf '[0m
'
for i in 0 1 2 3 4 5 6 7; do printf '[10%sm  %s  ' $i $((i+8)); done; printf '[0m
'
for i in 0 1 2 3 4 5 6 7; do printf '[3%sm color%s ' $i $i; done; printf '[0m

'
printf '256 colors:
'
for i in $(seq 16 51); do printf '[48;5;%sm  ' $i; done; printf '[0m
'
for i in $(seq 232 255); do printf '[48;5;%sm  ' $i; done; printf '[0m

'
printf 'truecolor:
'
for i in $(seq 0 4 255); do printf '[48;2;%s;%s;%sm ' $i $((255-i)) 128; done; printf '[0m

'
printf '[1mbold[0m [3mitalic[0m [4munderline[0m [2mdim[0m [9mstrike[0m [7mreverse[0m
'
`;

defcommand('term-color-test', { doc: 'Open a terminal that prints the colors and text styles it can show.' }, () => {
  if (navigator.platform?.startsWith('Win')) throw new PolymerError('user-error', 'term-color-test needs a POSIX shell');
  return openTerminal({ name: '*terminal colors*', command: '/bin/sh', args: ['-c', COLOR_TEST] });
});

defcommand('term-send-raw', {
  doc: 'Send text to the current terminal as typed.',
}, (text) => {
  const b = currentBuffer();
  if (!b.term) throw new PolymerError('user-error', 'Not a terminal buffer');
  return write(b, text);
});

defcommand('term-paste', { doc: 'In copy mode: paste a register into the terminal and return to it.' }, async () => {
  const b = currentBuffer();
  if (!b.term) return;
  const { getRegister } = await import('../vim/registers.js');
  const { prefix } = await import('../vim/core.js');
  const r = await getRegister(prefix.register ?? '"');
  const { callInteractively } = await import('../core/command-loop.js');
  await callInteractively('vim-insert');
  if (r?.text) await write(b, encodePaste(r.text, b.term.bracketedPaste));
});

defcommand('term-escape', { doc: 'ESC in a terminal: enter copy mode, or send ESC to a full-screen program (see term-escape-passthrough-in-fullscreen).' }, () => {
  const b = currentBuffer();
  if (!b.term) return;
  if (b.term.altScreen && getVarOr('term-escape-passthrough-in-fullscreen', true, b)) return write(b, '\x1b');
  return callNormalState();
});

defcommand('term-send-escape', { doc: 'Send ESC to the program (C-\\ ESC).' }, () => {
  const b = currentBuffer();
  if (b.term) return write(b, '\x1b');
});

async function callNormalState() {
  const { callInteractively } = await import('../core/command-loop.js');
  return callInteractively('vim-normal-state');
}

defcommand('term-interrupt', { doc: 'Send C-c to the terminal (works from copy mode too).' }, () => {
  const b = currentBuffer();
  if (b.term) return write(b, '\x03');
});

defcommand('term-list', { doc: 'Switch to a terminal buffer.' }, async () => {
  const terms = bufferList().filter((b) => b.term);
  if (!terms.length) return openTerminal();
  const { helm } = await import('../core/helm/helm.js');
  return helm({
    prompt: 'Terminal: ',
    sources: [
      { name: 'Terminals', candidates: terms.map((b) => ({ label: b.name, value: b, annotation: [b.term.title, b.term.exited ? 'exited' : ''].filter(Boolean).join('  ') })), actions: { Switch: (b) => setWindowBuffer(selectedWindow(), b) } },
      { name: 'New', candidates: [{ label: 'New terminal', value: null }], actions: { Open: () => openTerminal() } },
    ],
  });
});

// ---------------------------------------------------------------------------
// Keys

// Insert state: everything goes to the program except these.
defineKey({ keymaps: 'term-raw-map', states: 'insert' }, {
  'ESC': 'term-escape',
  'C-\\': { label: 'term' },
  'C-\\ C-n': 'vim-normal-state',
  'C-\\ ESC': 'term-send-escape',
});

// Copy mode (normal state).
defineKey({ keymaps: 'term-mode-map', states: 'normal' }, {
  'i': 'vim-insert',
  'a': 'vim-insert',
  'I': 'vim-insert',
  'A': 'vim-insert',
  'o': 'vim-insert',
  'O': 'vim-insert',
  'p': 'term-paste',
  'P': 'term-paste',
  'C-c': 'term-interrupt',
  'q': 'vim-insert',
});

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'o': { label: 'open' },
  'o t': 'term',
  'o T': 'term-other-window',
  'b t': 'term-list',
});
