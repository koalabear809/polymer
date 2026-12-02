// Breakpoints: per file, independent of debug sessions (they're sent to every session, and
// kept between Polymer sessions in dap-saved-breakpoints).
//
// In a buffer visiting the file a breakpoint holds a marker, so it moves with edits above
// it; otherwise it's a line number. Lines here are 0-based (DAP's are 1-based).

import { defvar, getVarOr, setq, addHook } from '../core/registry.js';
import { bufferList } from '../core/buffer.js';
import { Marker } from '../core/marker.js';
import { invalidateAllViews } from '../core/view.js';
import { scheduleRedisplay } from '../core/redisplay.js';

defvar('dap-saved-breakpoints', [], { doc: 'Breakpoints kept between sessions ([{ path, line, condition, hitCondition, logMessage, enabled }]; line is 0-based). Written by Polymer.' });

const files = new Map(); // path -> [breakpoint]
let nextId = 1;
let version = 0;
const listeners = new Set();

/** Call fn(path) whenever the breakpoints of a file change (path null: of several files). */
export function onBreakpointsChanged(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed(path) {
  version++;
  save();
  invalidateAllViews();
  scheduleRedisplay();
  for (const fn of listeners) {
    try { fn(path); } catch (e) { console.error('breakpoint listener:', e); }
  }
}

export const breakpointsVersion = () => version;

const liveBuffer = (path) => bufferList({ all: true }).find((b) => b.live && b.file === path) ?? null;

/** The (0-based) line a breakpoint is on now. */
export function breakpointLine(bp) {
  const b = bp.marker?.buffer;
  return b?.live ? b.lineAt(bp.marker.pos) : bp.line;
}

function attach(bp, b) {
  if (!b?.live || bp.marker?.buffer === b) return;
  bp.marker?.detach();
  const line = Math.min(bp.line, Math.max(0, b.lineCount - 1));
  bp.marker = new Marker(b, b.lineStart(line));
}

/**
 * Breakpoints of `path`, in line order, one per line (two that edits brought onto the
 * same line count as one: the first).
 */
export function breakpointsIn(path) {
  const list = files.get(path);
  if (!list?.length) return [];
  const seen = new Set();
  const out = [];
  for (const bp of [...list].sort((x, y) => breakpointLine(x) - breakpointLine(y))) {
    const line = breakpointLine(bp);
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(bp);
  }
  return out;
}

export const allBreakpoints = () => [...files.keys()].flatMap((p) => breakpointsIn(p));
export const breakpointFiles = () => [...files.keys()].filter((p) => files.get(p).length);

export function breakpointAt(path, line) {
  return breakpointsIn(path).find((bp) => breakpointLine(bp) === line) ?? null;
}

/**
 * Add a breakpoint at `line` of `path` (or change the one there). props: condition,
 * hitCondition, logMessage, enabled, temporary (removed at the next stop).
 */
export function setBreakpoint(path, line, props = {}) {
  let bp = breakpointAt(path, line);
  if (!bp) {
    bp = { id: nextId++, path, line, marker: null, condition: null, hitCondition: null, logMessage: null, enabled: true, temporary: false };
    if (!files.has(path)) files.set(path, []);
    files.get(path).push(bp);
    attach(bp, liveBuffer(path));
  }
  for (const k of ['condition', 'hitCondition', 'logMessage']) if (k in props) bp[k] = props[k] || null;
  if ('enabled' in props) bp.enabled = !!props.enabled;
  if ('temporary' in props) bp.temporary = !!props.temporary;
  changed(path);
  return bp;
}

export function removeBreakpoint(bp) {
  const list = files.get(bp.path);
  if (!list) return;
  const i = list.indexOf(bp);
  if (i < 0) return;
  list.splice(i, 1);
  bp.marker?.detach();
  if (!list.length) files.delete(bp.path);
  changed(bp.path);
}

/** Remove a breakpoint at `line` of `path` if there is one, else add one. Returns the new one or null. */
export function toggleBreakpoint(path, line) {
  const bp = breakpointAt(path, line);
  if (bp) {
    removeBreakpoint(bp);
    return null;
  }
  return setBreakpoint(path, line);
}

export function clearBreakpoints(path = null) {
  const paths = path ? [path] : [...files.keys()];
  for (const p of paths) {
    for (const bp of files.get(p) ?? []) bp.marker?.detach();
    files.delete(p);
  }
  changed(path);
}

/** Remove temporary breakpoints (run to cursor). Returns the files that had one. */
export function clearTemporaryBreakpoints() {
  const touched = [];
  for (const [p, list] of files) {
    const keep = list.filter((bp) => !bp.temporary);
    if (keep.length === list.length) continue;
    for (const bp of list) if (bp.temporary) bp.marker?.detach();
    if (keep.length) files.set(p, keep);
    else files.delete(p);
    touched.push(p);
  }
  for (const p of touched) changed(p);
  return touched;
}

/** What to send for `path`: its enabled breakpoints with 1-based lines. */
export function breakpointsForAdapter(path) {
  return breakpointsIn(path).filter((bp) => bp.enabled).map((bp) => ({
    line: breakpointLine(bp) + 1,
    condition: bp.condition,
    hitCondition: bp.hitCondition,
    logMessage: bp.logMessage,
  }));
}

/** Every file with breakpoints (enabled or not, so sessions also hear about removals). */
export const breakpointsByFile = () => breakpointFiles().map((path) => ({ path, breakpoints: breakpointsForAdapter(path) }));

// ---------------------------------------------------------------------------
// Following buffers

addHook('find-file-hook', function dapAttachBreakpoints(b) {
  if (!b.file) return;
  for (const bp of files.get(b.file) ?? []) attach(bp, b);
});

addHook('kill-buffer-hook', function dapDetachBreakpoints(b) {
  for (const bp of files.get(b.file) ?? []) {
    if (bp.marker?.buffer !== b) continue;
    bp.line = breakpointLine(bp);
    bp.marker.detach();
    bp.marker = null;
  }
});

// The whole text replaced (revert): markers can't follow, so put them back on their lines.
const replacing = new Map(); // buffer -> [[bp, line]]
addHook('before-change-functions', function dapBeforeReplace(b, from, to) {
  if (from !== 0 || to !== b.length || !b.length || !b.file) return;
  const list = (files.get(b.file) ?? []).filter((bp) => bp.marker?.buffer === b);
  if (list.length) replacing.set(b, list.map((bp) => [bp, breakpointLine(bp)]));
});
addHook('after-change-functions', function dapAfterReplace(b) {
  const list = replacing.get(b);
  if (!list) return;
  replacing.delete(b);
  for (const [bp, line] of list) {
    bp.line = Math.min(line, Math.max(0, b.lineCount - 1));
    bp.marker.set(b.lineStart(bp.line));
  }
});

// Saving: edits may have moved breakpoints.
addHook('after-save-hook', function dapBreakpointsSaved(b) {
  if (b.file && files.get(b.file)?.length) {
    for (const bp of files.get(b.file)) bp.line = breakpointLine(bp);
    changed(b.file);
  }
});

// ---------------------------------------------------------------------------
// Saving between sessions

let loading = false;

function save() {
  if (loading) return;
  const out = [];
  for (const bp of allBreakpoints()) {
    if (bp.temporary) continue;
    const e = { path: bp.path, line: breakpointLine(bp) };
    for (const k of ['condition', 'hitCondition', 'logMessage']) if (bp[k]) e[k] = bp[k];
    if (!bp.enabled) e.enabled = false;
    out.push(e);
  }
  setq('dap-saved-breakpoints', out, null);
}

/** Load dap-saved-breakpoints (after the saved state is restored). */
export function loadSavedBreakpoints() {
  const saved = getVarOr('dap-saved-breakpoints', [], null);
  if (!Array.isArray(saved) || !saved.length) return;
  loading = true;
  try {
    for (const e of saved) {
      if (typeof e?.path !== 'string' || !Number.isInteger(e.line)) continue;
      setBreakpoint(e.path, e.line, { condition: e.condition, hitCondition: e.hitCondition, logMessage: e.logMessage, enabled: e.enabled !== false });
    }
  } finally {
    loading = false;
  }
}
