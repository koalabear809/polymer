// Tree-sitter: incremental parsing and syntax highlighting.
//
// Each buffer whose major mode has a language gets `treesit-mode`: a parser and a syntax
// tree kept up to date with every edit (tree.edit + an incremental reparse on the next
// redisplay). Highlighting runs the language's highlights.scm query over the visible
// lines only.
//
// Adding a language (e.g. from a package):
//
//   defineTreesitLanguage('zig', {
//     wasm: __dirname + 'tree-sitter-zig.wasm',      // file path, or 'app:...' for bundled files
//     highlights: __dirname + 'highlights.scm',      // a path, { source: '...' }, or an array of these
//     injections: __dirname + 'injections.scm',      // optional: other languages embedded in this one
//     modes: ['zig-mode'],
//   })
//
// Injections use the usual tree-sitter captures: @injection.content for the embedded text
// and either @injection.language (a node naming the language, e.g. a code fence's info
// string) or (#set! injection.language "name"). Each content node is parsed on its own
// (named children, like Markdown's "> " continuation markers, are left out) and its
// highlights are layered over the host's. Injections go one level deep.

import { Parser, Language, Query } from '../vendor/web-tree-sitter/web-tree-sitter.js';
import { defvar, getVarOr, setq, addHook, defcommand } from '../core/registry.js';
import { defineMinorMode, setMinorMode, modeChain } from '../core/modes.js';
import { currentBuffer, bufferList } from '../core/buffer.js';
import { readTextFile } from '../core/files.js';
import { invoke } from '../core/host.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { scheduleRedisplay } from '../core/redisplay.js';

defvar('treesit-font-lock', true, { doc: 'When true, buffers with a tree-sitter language get syntax highlighting automatically.' });
defvar('treesit-max-buffer-size', 4_000_000, { doc: 'Buffers larger than this many characters are not parsed.' });
defvar('treesit-highlight-chunk', 150, { doc: 'Lines highlighted per query (the visible area is covered in chunks).' });

const appRoot = new URL('../', import.meta.url);
const languages = new Map(); // name -> { name, wasm, highlights, modes, filePattern, loading }
let runtime = null;

function initRuntime() {
  runtime ??= Parser.init({
    locateFile: (file) => new URL(`vendor/web-tree-sitter/${file}`, appRoot).href,
  });
  return runtime;
}

// ---------------------------------------------------------------------------
// Languages

/**
 * Register (or update) a language.
 *   wasm        grammar file: a path, an 'app:<path>' URL for bundled files, or bytes
 *   highlights  query: a path, 'app:<path>', { source }, or an array of these (concatenated)
 *   injections  optional query (same forms as highlights) for embedded languages
 *   modes       major modes (and their derived modes) that use this language; none for a
 *               language that is only ever injected (markdown_inline)
 *   filePattern optional RegExp: prefer this language when the file name matches
 *               (e.g. tsx for *.tsx in typescript-mode)
 *   stackFaces  when true, nested captures add their faces to the enclosing ones instead
 *               of replacing them (bold inside italic is both)
 */
export function defineTreesitLanguage(name, opts) {
  const prev = languages.get(name);
  languages.set(name, {
    name,
    wasm: opts.wasm ?? prev?.wasm,
    highlights: opts.highlights ?? prev?.highlights ?? [],
    injections: opts.injections ?? prev?.injections ?? [],
    modes: opts.modes ?? prev?.modes ?? [],
    filePattern: opts.filePattern ?? prev?.filePattern ?? null,
    stackFaces: opts.stackFaces ?? prev?.stackFaces ?? false,
    loading: null, // reload on next use
  });
  // Injected tools (and highlighted snippets) for this language are rebuilt on next use.
  if (prev?.tools?.parser) prev.tools.parser.delete();
  snippetCache.clear();
  // Re-attach buffers that might now use (or reload) this language.
  for (const b of bufferList({ all: true })) {
    if (b.treesit?.lang === name || !b.treesit) maybeEnable(b);
    else if (b.treesit.injections) b.treesit.injectionReady(); // it may be injected there
  }
  return name;
}

export const treesitLanguages = () => [...languages.values()];

/** Forget a language (buffers using it are detached). */
export function removeTreesitLanguage(name) {
  const def = languages.get(name);
  if (!def) return;
  languages.delete(name);
  if (def.tools?.parser) def.tools.parser.delete();
  snippetCache.clear();
  for (const b of bufferList({ all: true })) if (b.treesit?.lang === name) maybeEnable(b);
}

async function readBytes(src) {
  if (src instanceof Uint8Array) return src;
  if (src instanceof ArrayBuffer) return new Uint8Array(src);
  if (src.startsWith('app:')) {
    const res = await fetch(new URL(src.slice(4), appRoot));
    if (!res.ok) throw new Error(`${src}: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  return new Uint8Array(await invoke('read_binary_file', { path: src }));
}

async function readQuery(src) {
  if (typeof src === 'object' && src.source !== undefined) return src.source;
  if (src.startsWith('app:')) {
    const res = await fetch(new URL(src.slice(4), appRoot));
    if (!res.ok) throw new Error(`${src}: ${res.status}`);
    return res.text();
  }
  return (await readTextFile(src)).text;
}

/**
 * Load a language's grammar and queries (once). Resolves to { language, query, injections }
 * (the queries are null when the language has none).
 */
export function loadTreesitLanguage(name) {
  const def = languages.get(name);
  if (!def) return Promise.reject(new PolymerError('treesit-error', `Unknown tree-sitter language: ${name}`));
  def.loading ??= compileTreesitLanguage(def);
  def.loading.catch(() => { def.loading = null; });
  return def.loading;
}

/**
 * Load a grammar and compile its queries without registering anything ({ wasm,
 * highlights, injections } as for defineTreesitLanguage). Resolves to { language, query,
 * injections }; rejects if the grammar doesn't load or a query doesn't compile.
 */
export async function compileTreesitLanguage({ wasm, highlights = [], injections = [] }) {
  await initRuntime();
  const language = await Language.load(await readBytes(wasm));
  const compile = async (srcs) => {
    const sources = await Promise.all([].concat(srcs).map(readQuery));
    return sources.length ? new Query(language, sources.join('\n')) : null;
  };
  const results = await Promise.allSettled([compile(highlights), compile(injections)]);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) {
    // Free what did compile (it lives in the WebAssembly heap).
    for (const r of results) if (r.status === 'fulfilled') r.value?.delete();
    language.delete?.();
    throw failed.reason;
  }
  return { language, query: results[0].value, injections: results[1].value };
}

const LANGUAGE_ALIASES = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  ts: 'typescript', py: 'python', python3: 'python', rs: 'rust', golang: 'go',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', 'c++': 'cpp', cc: 'cpp', h: 'c',
  yml: 'yaml', jsonc: 'json', md: 'markdown',
  // Grammars that can be installed (src/syntax/grammars.js).
  'c#': 'c_sharp', csharp: 'c_sharp', cs: 'c_sharp', rb: 'ruby', kt: 'kotlin', kts: 'kotlin',
  hs: 'haskell', ex: 'elixir', exs: 'elixir', jl: 'julia', makefile: 'make', mk: 'make', ml: 'ocaml',
};

/** A registered language's name from a name or alias as written ("JS", "py", ...), or null. */
export function resolveLanguageName(name) {
  const n = name?.toLowerCase();
  const resolved = LANGUAGE_ALIASES[n] ?? n;
  return resolved && languages.has(resolved) ? resolved : null;
}

/**
 * A parser and queries for highlighting text that isn't a buffer's own language (injected
 * code, snippets): { parser, query, injections, stack }, or null if the language is
 * unknown, failed, or is still loading (then onReady is called once it has loaded).
 */
function languageTools(name, onReady) {
  const def = languages.get(name);
  if (!def) return null;
  if (!def.tools) {
    def.tools = 'loading';
    def.toolWaiters = new Set();
    loadTreesitLanguage(name).then(({ language, query, injections }) => {
      const parser = new Parser();
      parser.setLanguage(language);
      def.tools = { parser, query, injections, stack: def.stackFaces };
    }).catch(() => { def.tools = { failed: true }; }).finally(() => {
      snippetGen++;
      const waiters = def.toolWaiters;
      def.toolWaiters = null;
      for (const fn of waiters) fn();
    });
  }
  if (def.tools === 'loading') {
    // Everyone who asked while it loads is told, not just the first caller.
    if (onReady) def.toolWaiters.add(onReady);
    return null;
  }
  return def.tools.failed ? null : def.tools;
}

/** The language name for a buffer, from its major mode (and file name), or null. */
export function languageForBuffer(b) {
  const custom = getVarOr('treesit-language-function', null, b);
  if (typeof custom === 'function') {
    const r = custom(b);
    if (r) return r;
  }
  for (const mode of modeChain(b.mode)) {
    const candidates = [...languages.values()].filter((l) => l.modes.includes(mode.name));
    if (!candidates.length) continue;
    const byFile = b.file && candidates.find((l) => l.filePattern?.test(b.file));
    return (byFile ?? candidates.find((l) => !l.filePattern) ?? candidates[0]).name;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Per-buffer state

/**
 * Input callback for the parser: the text from `index` to the end of its line. Always
 * derive the position from the index: when web-tree-sitter reads a node's text (for
 * node.text and #match? predicates) it advances the index but passes the node's start
 * position on every call.
 */
function inputFor(b) {
  const t = b.text;
  return (index) => {
    if (index >= t.length) return null;
    const { line, col } = t.posAt(index);
    const chunk = t.line(line).slice(col);
    return line < t.lineCount - 1 ? `${chunk}\n` : chunk || null;
  };
}

function attach(b) {
  detach(b);
  const lang = languageForBuffer(b);
  if (!lang) return false;
  if (b.length > getVarOr('treesit-max-buffer-size', 4_000_000, b)) {
    message('Buffer too large for tree-sitter (treesit-max-buffer-size)');
    return false;
  }
  const state = {
    lang,
    parser: null,
    query: null,
    tree: null,
    dirty: true,
    version: 0,
    cache: new Map(), // line -> highlights; edits and reparses drop only the lines they affect
    pending: null,
    injections: null, // injections query, if the language has one
    edited: null, // [firstRow, lastRow] edited since the last reparse (for injections)
  };
  state.decorator = (buf, line) => lineHighlights(state, buf, line);
  // An injected language finished loading: highlight again with it.
  state.injectionReady = () => {
    if (b.treesit !== state || !b.live) return;
    state.cache.clear();
    b.touch();
  };
  b.treesit = state;
  b.decorators.push(state.decorator);
  loadTreesitLanguage(lang).then(({ language, query, injections }) => {
    if (b.treesit !== state || !b.live) return;
    state.parser = new Parser();
    state.parser.setLanguage(language);
    state.query = query;
    state.injections = injections;
    state.dirty = true;
    b.touch();
  }).catch((e) => {
    message('tree-sitter: could not load %s: %s', lang, e.message ?? e);
    if (b.treesit === state) detach(b);
  });
  return true;
}

function detach(b) {
  const s = b.treesit;
  if (!s) return;
  b.decorators = b.decorators.filter((d) => d !== s.decorator);
  s.tree?.delete();
  s.parser?.delete();
  b.treesit = null;
  b.touch();
}

/** Make sure the buffer's tree reflects its text. Returns the tree, or null if not ready. */
export function ensureTree(b) {
  const s = b.treesit;
  if (!s?.parser) return null;
  if (s.dirty || !s.tree) {
    const old = s.tree;
    s.tree = s.parser.parse(inputFor(b), old ?? undefined);
    if (!old) s.cache.clear();
    else if (s.tree) {
      // Lines whose syntax changed (e.g. everything after a newly opened string) need new
      // highlights; the edited lines themselves were dropped when the edit happened.
      for (const r of old.getChangedRanges(s.tree)) dropRows(s, r.startPosition.row, r.endPosition.row);
      // An edit inside injected text (a paragraph's inline markup) can change how the rest
      // of it parses, e.g. typing the closing ** of a bold span that started lines above,
      // while the host tree stays the same: drop every row of the injections it touched.
      if (s.injections && s.edited) {
        const [from, to] = s.edited;
        for (const c of s.injections.captures(s.tree.rootNode, { startPosition: { row: from, column: 0 }, endPosition: { row: to + 1, column: 0 } })) {
          if (c.name === 'injection.content') dropRows(s, c.node.startPosition.row, c.node.endPosition.row);
        }
      }
    }
    s.edited = null;
    old?.delete();
    s.dirty = false;
    s.version++;
  }
  return s.tree;
}

export const treesitTree = (b = currentBuffer()) => ensureTree(b);

// Keep trees in sync with edits: record the old range before a change, apply after.
addHook('before-change-functions', function treesitBeforeChange(b, from, to) {
  const s = b.treesit;
  if (!s?.tree) return;
  const a = b.text.posAt(from);
  const z = b.text.posAt(to);
  s.pending = { startIndex: from, oldEndIndex: to, startPosition: { row: a.line, column: a.col }, oldEndPosition: { row: z.line, column: z.col } };
});

addHook('after-change-functions', function treesitAfterChange(b, from, to) {
  const s = b.treesit;
  if (!s) return;
  const z = b.text.posAt(to);
  if (s.tree && s.pending) {
    s.tree.edit({ ...s.pending, newEndIndex: to, newEndPosition: { row: z.line, column: z.col } });
  }
  if (s.pending) {
    const start = s.pending.startPosition.row;
    const oldEnd = s.pending.oldEndPosition.row;
    shiftRows(s, start, oldEnd, z.line);
    // Remember which rows changed (in the new text's numbering) for ensureTree.
    let e = s.edited;
    if (e && e[0] > oldEnd) e = [e[0] + z.line - oldEnd, e[1] + z.line - oldEnd];
    else if (e && e[1] > oldEnd) e = [e[0], e[1] + z.line - oldEnd];
    s.edited = e ? [Math.min(e[0], start), Math.max(e[1], z.line)] : [start, z.line];
  } else s.cache.clear();
  s.pending = null;
  s.dirty = true;
});

/** Forget cached highlights for lines [from, to]. */
function dropRows(s, from, to) {
  if (to - from > s.cache.size) {
    for (const row of s.cache.keys()) if (row >= from && row <= to) s.cache.delete(row);
  } else {
    for (let row = from; row <= to; row++) s.cache.delete(row);
  }
}

/**
 * After lines [start, oldEnd] were replaced by lines [start, newEnd]: drop their cached
 * highlights and renumber the ones below.
 */
function shiftRows(s, start, oldEnd, newEnd) {
  const delta = newEnd - oldEnd;
  if (!delta) { dropRows(s, start, newEnd); return; }
  const next = new Map();
  for (const [row, decos] of s.cache) {
    if (row < start) next.set(row, decos);
    else if (row > oldEnd) next.set(row + delta, decos);
  }
  s.cache = next;
}

// ---------------------------------------------------------------------------
// Highlighting

const faceCache = new Map();
const IGNORED_CAPTURES = /^(_|spell$|nospell$|none$|conceal$)/;

/** CSS classes for a capture name: "function.method" -> "hl-function hl-function-method". */
export function captureFace(name) {
  let f = faceCache.get(name);
  if (f === undefined) {
    const parts = name.split('.');
    f = parts.map((_, i) => `hl-${parts.slice(0, i + 1).join('-')}`).join(' ');
    faceCache.set(name, f);
  }
  return f;
}

function lineHighlights(state, b, line) {
  if (!state.query || !getVarOr('treesit-font-lock', true, b)) return [];
  const tree = ensureTree(b);
  if (!tree) return [];
  if (!state.cache.has(line)) computeChunk(state, b, tree, line);
  return state.cache.get(line) ?? [];
}

const MAX_COLS = 5000; // don't paint absurdly long (minified) lines

/**
 * Highlight lines [start, start + chunk). Overlapping captures: inner (shorter) ranges win,
 * and for identical ranges the later pattern in the query wins, which is how the grammars'
 * queries are written (generic patterns like `(identifier) @variable` first, specific ones
 * after).
 */
function computeChunk(state, b, tree, start) {
  const limit = Math.min(b.lineCount, start + getVarOr('treesit-highlight-chunk', 150, b));
  let end = start + 1;
  while (end < limit && !state.cache.has(end)) end++; // stop at lines that are still highlighted
  const items = highlightItems(state.query, tree, start, end, 0, false);
  if (state.injections) items.push(...injectedItems(state.injections, tree, inputFor(b), start, end, state.injectionReady));
  const rows = paintCaptures(items, start, end, (row) => b.lineText(row).length);
  for (let row = start; row < end; row++) state.cache.set(row, rows.get(row) ?? []);
}

const rowRange = (start, end) => ({ startPosition: { row: start, column: 0 }, endPosition: { row: end, column: 0 } });

/**
 * A highlight query's captures in rows [start, end) (all rows when end is null) as paint
 * items [{ len, sp, ep, face, layer, stack }]. Captures on the same node arrive in pattern
 * order; the last one wins.
 */
function highlightItems(query, tree, start, end, layer, stack) {
  const byRange = new Map();
  for (const c of query.captures(tree.rootNode, end === null ? {} : rowRange(start, end))) {
    if (IGNORED_CAPTURES.test(c.name)) continue;
    const n = c.node;
    const key = `${n.startIndex}:${n.endIndex}`;
    byRange.delete(key); // re-insert so ordering reflects the winner
    byRange.set(key, { len: n.endIndex - n.startIndex, sp: n.startPosition, ep: n.endPosition, face: captureFace(c.name), layer, stack });
  }
  return [...byRange.values()];
}

const cmpPos = (a, b) => a.row - b.row || a.column - b.column;

/** The ranges of an injection's content node, without its named children. */
function contentRanges(node) {
  const out = [];
  let from = { startIndex: node.startIndex, startPosition: node.startPosition };
  const add = (endIndex, endPosition) => { if (endIndex > from.startIndex) out.push({ ...from, endIndex, endPosition }); };
  for (const child of node.namedChildren) {
    add(child.startIndex, child.startPosition);
    from = { startIndex: child.endIndex, startPosition: child.endPosition };
  }
  add(node.endIndex, node.endPosition);
  return out;
}

/**
 * Paint items for the languages injected into `tree` (rows [start, end), or all when end
 * is null): each injection's content is parsed with its language and highlighted on
 * layer 1, over the host's highlights. `input` is the host's text (a string or a parser
 * input callback); onReady is called when an injected language that was still loading
 * has loaded. The result's `pending` is true when one of them is still loading.
 */
function injectedItems(injections, tree, input, start, end, onReady) {
  const out = [];
  out.pending = false;
  for (const m of injections.matches(tree.rootNode, end === null ? {} : rowRange(start, end))) {
    let content = null;
    let lang = m.setProperties?.['injection.language'] ?? null;
    for (const c of m.captures) {
      if (c.name === 'injection.content') content = c.node;
      else if (c.name === 'injection.language') lang = c.node.text;
    }
    const name = content && resolveLanguageName(lang);
    const tools = name && languageTools(name, onReady);
    if (name && languages.get(name).tools === 'loading') out.pending = true;
    if (!tools?.query) continue;
    const ranges = contentRanges(content);
    if (!ranges.length) continue;
    const sub = tools.parser.parse(input, null, { includedRanges: ranges });
    if (!sub) continue;
    // A node can span a gap between ranges (bold across "> " markers): paint only the
    // parts inside them.
    for (const it of highlightItems(tools.query, sub, start, end, 1, tools.stack)) {
      if (ranges.length === 1) { out.push(it); continue; }
      for (const r of ranges) {
        const sp = cmpPos(it.sp, r.startPosition) > 0 ? it.sp : r.startPosition;
        const ep = cmpPos(it.ep, r.endPosition) < 0 ? it.ep : r.endPosition;
        if (cmpPos(sp, ep) < 0) out.push({ ...it, sp, ep });
      }
    }
    sub.delete();
  }
  return out;
}

/**
 * Captures [{ len, sp, ep, face, layer, stack }] -> Map(row -> [{ from, to, face, priority }])
 * for rows [start, end). Lower layers paint first and outer ranges before inner ones; a
 * capture replaces the faces under it, except that it adds to them when it's on a higher
 * layer than they are (injected code keeps its code-block background) or `stack` is set.
 */
function paintCaptures(items, start, end, lineLength) {
  items.sort((x, y) => (x.layer ?? 0) - (y.layer ?? 0) || y.len - x.len);
  const paint = new Map(); // line -> { face, base, layer } arrays, one entry per column
  for (const it of items) {
    const r0 = Math.max(start, it.sp.row);
    const r1 = Math.min(end - 1, it.ep.row);
    const layer = it.layer ?? 0;
    for (let row = r0; row <= r1; row++) {
      const len = Math.min(lineLength(row), MAX_COLS);
      const from = row === it.sp.row ? it.sp.column : 0;
      const to = Math.min(row === it.ep.row ? it.ep.column : len, len);
      if (to <= from) continue;
      let p = paint.get(row);
      if (!p) {
        // base: the faces from lower layers, which this layer's captures add to.
        p = { face: new Array(len).fill(null), base: new Array(len).fill(null), layer: new Array(len).fill(0) };
        paint.set(row, p);
      }
      for (let i = from; i < to; i++) {
        if (p.layer[i] < layer) { p.base[i] = p.face[i]; p.layer[i] = layer; }
        const under = it.stack ? p.face[i] : p.base[i];
        p.face[i] = under ? `${under} ${it.face}` : it.face;
      }
    }
  }
  const rows = new Map();
  for (const [row, { face: arr }] of paint) {
    const out = [];
    let i = 0;
    while (i < arr.length) {
      const f = arr[i];
      let j = i + 1;
      while (j < arr.length && arr[j] === f) j++;
      if (f) out.push({ from: i, to: j, face: f, priority: 1 });
      i = j;
    }
    rows.set(row, out);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Snippets (code that isn't in a buffer, e.g. fenced blocks in agent replies)

const snippetCache = new Map(); // `${lang}\0${code}` -> Map(row -> decos)
let snippetGen = 0;

/**
 * Goes up each time a snippet language finishes loading. Callers that cache highlighted
 * output compare it to know when a snippet that came back null might now be highlighted.
 */
export const snippetGeneration = () => snippetGen;

/**
 * Highlight a piece of code in a named language: Map(row -> [{ from, to, face, priority }]),
 * or null if the language is unknown or still loading (onReady is called once it has loaded,
 * so the caller can try again).
 */
export function highlightSnippet(langName, code, onReady) {
  const name = resolveLanguageName(langName);
  if (!name || !code) return null;
  const key = `${name}\0${code}`;
  if (snippetCache.has(key)) return snippetCache.get(key);
  const tools = languageTools(name, onReady);
  if (!tools?.query) return null;
  const tree = tools.parser.parse(code);
  if (!tree) return null;
  const items = highlightItems(tools.query, tree, 0, null, 0, tools.stack);
  const injected = tools.injections ? injectedItems(tools.injections, tree, code, 0, null, onReady) : [];
  items.push(...injected);
  const lines = code.split('\n');
  const rows = paintCaptures(items, 0, lines.length, (row) => lines[row]?.length ?? 0);
  tree.delete();
  if (snippetCache.size > 300) snippetCache.clear();
  // Not cached while an injected language is loading, so the next call picks it up.
  if (!injected.pending) snippetCache.set(key, rows);
  return rows;
}


// ---------------------------------------------------------------------------
// treesit-mode

defineMinorMode('treesit-mode', {
  doc: 'Parse the buffer with tree-sitter: syntax highlighting and structural text objects.',
  lighter: 'TS',
  setup: (b) => { if (!attach(b)) { b.minorModes.delete('treesit-mode'); message('No tree-sitter language for %s', b.mode); } },
  teardown: (b) => detach(b),
});

function maybeEnable(b) {
  if (!getVarOr('treesit-font-lock', true, b)) return;
  const want = !!languageForBuffer(b);
  const has = b.minorModes.has('treesit-mode');
  if (want && !has) setMinorMode(b, 'treesit-mode', true);
  else if (want && has && b.treesit?.lang !== languageForBuffer(b)) attach(b);
  else if (!want && has) setMinorMode(b, 'treesit-mode', false);
}

addHook('after-change-major-mode-hook', function treesitAutoEnable(b) { maybeEnable(b); });
addHook('kill-buffer-hook', function treesitCleanup(b) { detach(b); });

// ---------------------------------------------------------------------------
// Inspecting

/** Smallest named node at an offset. */
export function nodeAt(b, pos) {
  const tree = ensureTree(b);
  if (!tree) return null;
  let n = tree.rootNode.descendantForIndex(pos, pos);
  while (n && !n.isNamed && n.parent) n = n.parent;
  return n;
}

function requireTree(b) {
  if (!b.treesit) throw new PolymerError('user-error', 'treesit-mode is not enabled in this buffer');
  const t = ensureTree(b);
  if (!t) throw new PolymerError('user-error', 'The tree-sitter grammar is still loading');
  return t;
}

defcommand('treesit-inspect-node', { doc: 'Show the syntax node at point and its ancestors.' }, () => {
  const b = currentBuffer();
  requireTree(b);
  const path = [];
  for (let n = nodeAt(b, b.point.pos); n; n = n.parent) {
    const field = n.parent ? fieldNameOf(n) : null;
    path.push(field ? `${field}:${n.type}` : n.type);
  }
  message('%s', path.join(' < '));
});

function fieldNameOf(node) {
  const p = node.parent;
  for (let i = 0; i < p.childCount; i++) {
    if (p.child(i)?.id === node.id) return p.fieldNameForChild(i);
  }
  return null;
}

defcommand('treesit-explore', { doc: 'Show the syntax tree of the current buffer in *treesit-tree*.' }, async () => {
  const b = currentBuffer();
  const tree = requireTree(b);
  const lines = [];
  const cursor = tree.walk();
  let depth = 0;
  let count = 0;
  const visit = () => {
    do {
      const n = cursor.currentNode;
      if (n.isNamed) {
        const field = cursor.currentFieldName;
        const sp = n.startPosition;
        const ep = n.endPosition;
        lines.push(`${'  '.repeat(depth)}${field ? `${field}: ` : ''}${n.type}  [${sp.row + 1}:${sp.column}-${ep.row + 1}:${ep.column}]`);
        if (++count > 20000) return false;
      }
      if (cursor.gotoFirstChild()) {
        depth++;
        if (visit() === false) return false;
        depth--;
        cursor.gotoParent();
      }
    } while (cursor.gotoNextSibling());
    return true;
  };
  visit();
  cursor.delete();
  if (count > 20000) lines.push('… (truncated)');
  const { showHelp } = await import('../commands/help.js');
  showHelp(lines.join('\n'));
});

defcommand('treesit-toggle-highlighting', { doc: 'Toggle tree-sitter highlighting everywhere.' }, () => {
  const on = !getVarOr('treesit-font-lock', true, null);
  setq('treesit-font-lock', on, null);
  for (const b of bufferList({ all: true })) b.touch();
  scheduleRedisplay();
  message('Tree-sitter highlighting %s', on ? 'on' : 'off');
});
