// Window view: renders a buffer into a window body.
//
// Only visible lines are in the DOM. Layout assumes a monospace grid (char width cw,
// line height lh); lines that aren't plain ASCII are measured with DOM ranges, so
// wide characters and fallback fonts still put the cursor in the right place.
//
// Each rendered line:  <div class="line"><span class="gutter">12</span><span class="lt">…</span></div>
// The gutter is position: sticky, so it stays put when scrolling horizontally.

import { defvar, getVarOr } from './registry.js';
import { scheduleRedisplay } from './redisplay.js';
import { overlaysIn } from './marker.js';
import { isPlainLine, visualColumn, columnForVisual, cellWidthAt } from './width.js';

defvar('display-line-numbers', 'relative', { doc: 'Show line numbers: "relative" (default; the cursor line shows its absolute number), true for absolute, or false.' });
defvar('scroll-margin', 3, { doc: 'Lines of context kept above and below the cursor when scrolling.' });
defvar('view-bottom-padding', 0, { doc: 'Blank lines of space shown below the last line of the buffer (agent buffers use 1, so the input doesn\'t sit against the mode line).' });
defvar('global-hl-line-mode', true, { doc: 'Highlight the cursor line in the selected window.' });
defvar('tab-width', 4, { doc: 'Display width of a tab character, in columns.' });
defvar('auto-hscroll-mode', true, { doc: 'When true, windows scroll sideways to keep the cursor visible. Terminals turn it off: they always fit the window.' });
defvar('cursor-in-non-selected-windows', true, { doc: 'Show a hollow cursor in windows that are not selected.' });
defvar('truncate-lines', true, { doc: 'When false, long lines wrap at the window edge. When true (default), lines extend horizontally and require scrolling.' });
defvar('visual-fill-column-mode', false, { local: true, doc: 'When true, wrapped text wraps at visual-fill-column-width instead of the window edge (easier to read in wide windows). Buffer-local; toggle with M-x visual-fill-column-mode, or turn it on everywhere with setDefault(\'visual-fill-column-mode\', true).' });
defvar('visual-fill-column-width', 100, { doc: 'Column that wrapped text wraps at when visual-fill-column-mode is on.' });
defvar('sign-column', false, { doc: 'Show a column for signs at the left of the gutter (breakpoints, the debugger\'s current line). Usually set buffer-locally by what puts signs there; decorators return { sign, signFace } to show one on a line.' });

/** Columns soft-wrapped text in `buf` is limited to (0: the window width). */
export function fillColumnLimit(buf) {
  if (getVarOr('truncate-lines', true, buf) || !getVarOr('visual-fill-column-mode', false, buf)) return 0;
  return Math.max(10, Number(getVarOr('visual-fill-column-width', 100, buf)) || 100);
}

defvar('text-scale-mode-amount', 0, { local: true, doc: 'Zoom level of a buffer\'s text, in steps (positive: larger, negative: smaller). Buffer-local; see text-scale-increase. setDefault(\'text-scale-mode-amount\', 2) zooms every buffer you haven\'t zoomed yourself.' });
defvar('text-scale-mode-step', 1.1, { doc: 'Factor each zoom step scales the text by.' });

export const TEXT_SCALE_MIN = -6;
export const TEXT_SCALE_MAX = 12;

/** The zoom level of `buf`, in steps. */
export function textScaleAmount(buf) {
  const n = Math.round(Number(getVarOr('text-scale-mode-amount', 0, buf)) || 0);
  return Math.max(TEXT_SCALE_MIN, Math.min(TEXT_SCALE_MAX, n));
}

/** Factor `buf`'s text is drawn at (1: the normal size). Buffers that draw themselves zoom their own way. */
export function textScale(buf) {
  if (!buf || buf.customRenderer) return 1;
  const step = Number(getVarOr('text-scale-mode-step', 1.1, buf)) || 1.1;
  return Math.round(step ** textScaleAmount(buf) * 10000) / 10000;
}

const metrics = new Map();     // text scale -> { cw, lh }
let epoch = 0;                 // bumped to make all windows recompute their lines (unchanged ones are kept)
const globalDecorators = [];   // like buffer.decorators, but applied to every buffer

/** Add a decorator for every buffer: (buf, line, lineStart, lineText) => [{ from, to, face, priority }]. */
export function addGlobalDecorator(fn) { if (!globalDecorators.includes(fn)) globalDecorators.push(fn); }
export function removeGlobalDecorator(fn) { const i = globalDecorators.indexOf(fn); if (i >= 0) globalDecorators.splice(i, 1); }

/**
 * Recompute every window's lines on the next redisplay (after a global decoration change).
 * Only lines whose content changed are rebuilt.
 */
export function invalidateAllViews() { epoch++; }

/** { cw, lh }: character width and line height in px, at `buf`'s zoom (without one: unzoomed). */
export function viewMetrics(buf) {
  const scale = textScale(buf ?? null);
  return metrics.get(scale) ?? measure(scale);
}

function measure(scale) {
  const zoom = document.createElement('div');
  zoom.className = 'text-zoom';
  zoom.style.setProperty('--text-scale', String(scale));
  const probe = document.createElement('div');
  probe.className = 'line';
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  const span = document.createElement('span');
  span.textContent = 'M'.repeat(200);
  probe.appendChild(span);
  zoom.appendChild(probe);
  document.body.appendChild(zoom);
  const r = span.getBoundingClientRect();
  const lh = probe.getBoundingClientRect().height;
  zoom.remove();
  const m = { cw: r.width / 200 || 8 * scale, lh: lh || 20 * scale };
  metrics.set(scale, m);
  return m;
}

/** Forget cached metrics (after font changes). */
export function invalidateMetrics() { metrics.clear(); }

// ---------------------------------------------------------------------------
// DOM construction

export function createView(win, onScroll) {
  const body = document.createElement('div');
  body.className = 'window-body text-zoom';
  const spacer = document.createElement('div');
  spacer.className = 'view-spacer';
  const lines = document.createElement('div');
  lines.className = 'view-lines';
  const cursor = document.createElement('div');
  cursor.className = 'cursor';
  body.append(spacer, lines, cursor);
  // Only scrolls the user makes (wheel, scrollbar) count as user scrolls, which let the
  // cursor follow the view. The browser also scrolls by itself, e.g. to keep the text in
  // view still when lines above it are laid out (content-visibility) or the text shrinks.
  let pointerDown = false;
  let userInputAt = -Infinity;
  body.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) userInputAt = performance.now(); // those zoom, not scroll
  }, { passive: true });
  body.addEventListener('pointerdown', () => {
    pointerDown = true;
    const up = () => {
      pointerDown = false;
      userInputAt = performance.now();
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
    };
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  });
  body.addEventListener('scroll', () => {
    win.scrollTop = body.scrollTop;
    win.scrollLeft = body.scrollLeft;
    const byUser = pointerDown || performance.now() - userInputAt < 500; // smooth scrolling runs on
    const matchedTop = win.programmaticScrollTop !== undefined && Math.abs(body.scrollTop - win.programmaticScrollTop) < 1.5;
    const matchedLeft = win.programmaticScrollLeft !== undefined && Math.abs(body.scrollLeft - win.programmaticScrollLeft) < 1.5;
    const isProgrammatic = matchedTop || matchedLeft;
    if (!isProgrammatic && byUser) win.userScrolled = true;
    win.programmaticScrollTop = undefined;
    win.programmaticScrollLeft = undefined;
    onScroll();
  });
  if (typeof ResizeObserver !== 'undefined') {
    // Redisplay on any size change: wrapped text reflows with the width, and redisplay
    // measures windows once at the start of a frame, so a scrollbar appearing (which
    // changes the height) needs another pass, which also brings the cursor back into view.
    let lastW = 0;
    let lastH = 0;
    new ResizeObserver(() => {
      const w = body.clientWidth;
      const h = body.clientHeight;
      if (w && (w !== lastW || h !== lastH)) {
        lastW = w;
        lastH = h;
        win.sizeChanged = true;
        scheduleRedisplay();
      }
    }).observe(body);
    // Wrapped lines off screen are laid out lazily (content-visibility), so the text's
    // height changes as they come into view; redisplay then to keep the cursor placed.
    new ResizeObserver(() => {
      if (lines.classList.contains('wrapped-mode') && lines.offsetHeight !== win.lastContentH) scheduleRedisplay();
    }).observe(lines);
  }
  Object.assign(win, { bodyEl: body, spacerEl: spacer, linesEl: lines, cursorEl: cursor });
  win.lineEls = new Map(); // line number -> element (visible lines only)
  win.renderKey = null;
  return body;
}

const FRINGE = 8; // px of space before the text, like Emacs's fringe

const SIGN_CHARS = 2;

/** Characters for line numbers (0 when they're off). */
function numberWidthChars(buf) {
  if (!getVarOr('display-line-numbers', 'relative', buf)) return 0;
  return Math.max(3, String(buf.lineCount).length) + 1;
}

const signWidthChars = (buf) => (getVarOr('sign-column', false, buf) ? SIGN_CHARS : 0);

function gutterWidthChars(buf) {
  return numberWidthChars(buf) + signWidthChars(buf);
}

/** Whether a mouse event is in the sign column of `win`'s gutter. */
export function eventInSignColumn(win, e) {
  if (!signWidthChars(win.buffer) || !e.target?.closest?.('.gutter')) return false;
  const x = e.clientX - win.bodyEl.getBoundingClientRect().left;
  return x >= 0 && x < SIGN_CHARS * viewMetrics(win.buffer).cw + 2;
}

/** Width of the gutter (line numbers + fringe) in px. */
export function gutterPixels(buf) {
  return gutterWidthChars(buf) * viewMetrics(buf).cw + FRINGE;
}

/** Widest line in cells, accounting for tabs (the text keeps this up to date across edits). */
function maxColumns(buf, tabWidth) {
  return buf.text.maxWidth((l) => (l.includes('\t') ? visualColumn(l, l.length, tabWidth) : l.length), tabWidth);
}

// ---------------------------------------------------------------------------
// Line rendering

/** Decorations for one line: [{ from, to, face, priority }] in line-relative columns. */
function lineDecorations(buf, line, start, text) {
  const end = start + text.length;
  const decos = [];
  const virtual = [];  // { at, text, face, before }
  const lineFaces = [];
  const images = [];    // { src, alt }: pictures shown below the line
  const media = [];     // { src, kind: 'video'|'audio', mime, label }: playable media shown below the line
  const embeds = [];    // { key, build, update }: live DOM widgets shown below the line (e.g. HTML apps)
  let sign = null;      // { text, face, priority }: shown in the sign column
  const graphics = [];  // { svg, at }: drawings over the line's text (see renderLineText)
  let tableRow = null;  // { cols, gridTemplate, maxWidth }: structured table row rendered as CSS grid
  if (buf.overlays.size) {
    for (const ov of overlaysIn(buf, start, end)) {
      const p = ov.props;
      if (p.lineFace) lineFaces.push(p.lineFace);
      if (p.face && ov.end > start && ov.start < end + 1) {
        const from = Math.max(0, ov.start - start);
        const to = Math.min(text.length, ov.end - start);
        if (to > from) decos.push({ from, to, face: p.face, priority: p.priority ?? 0 });
      }
      if (p.beforeString && ov.start >= start && ov.start <= end) {
        virtual.push({ at: ov.start - start, text: p.beforeString, face: p.beforeFace ?? '', before: true, priority: p.priority ?? 0 });
      }
      if (p.afterString && ov.end >= start && ov.end <= end) {
        virtual.push({ at: ov.end - start, text: p.afterString, face: p.afterFace ?? '', before: false, priority: p.priority ?? 0 });
      }
    }
  }
  const applyDecos = (items) => {
    if (!items) return;
    for (const x of items) {
      // { lineFace } styles the whole line (full width), like an overlay's lineFace.
      if (x.sign !== undefined || x.lineFace) {
        // { sign: '●', signFace, priority }: a mark in the gutter's sign column (the one
        // with the highest priority wins). It can come with a lineFace.
        if (x.sign !== undefined && (!sign || (x.priority ?? 0) >= sign.priority)) sign = { text: String(x.sign), face: x.signFace ?? '', priority: x.priority ?? 0 };
        if (x.lineFace) lineFaces.push(x.lineFace);
      } else if (x.image) images.push(x.image);
      else if (x.media) media.push(x.media);
      else if (x.embed) embeds.push(x.embed);
      // { tableRow: { cols, gridTemplate, maxWidth } }: render this line's cells as a CSS grid row.
      else if (x.tableRow) tableRow = x.tableRow;
      // { svg: '<svg ...>', at }: a drawing laid over the text from column `at` (default 0),
      // e.g. a commit graph over blank columns. It takes no space and can't hold the cursor.
      else if (x.svg !== undefined) graphics.push({ svg: x.svg, at: x.at ?? 0 });
      // { before: 'text', at, face }: display-only text before column `at` (default 0).
      else if (x.before !== undefined) virtual.push({ at: x.at ?? 0, text: x.before, face: x.face ?? '', before: true, priority: x.priority ?? 0 });
      else decos.push({ priority: 0, ...x });
    }
  };
  for (const d of buf.decorators) {
    try { applyDecos(d(buf, line, start, text)); } catch (e) { console.error('decorator failed:', e); }
  }
  for (const d of globalDecorators) {
    try { applyDecos(d(buf, line, start, text)); } catch (e) { console.error('decorator failed:', e); }
  }
  return { decos, virtual, lineFaces, images, media, embeds, graphics, sign, tableRow };
}

function virtualSpan(v) {
  const s = document.createElement('span');
  s.className = `virtual ${v.face}`.trim();
  s.dataset.virtual = '1';
  s.textContent = v.text;
  return s;
}

function graphicSpan(g) {
  const s = document.createElement('span');
  s.className = 'line-graphic';
  s.dataset.virtual = '1';
  s.style.left = `${g.at}ch`;
  s.innerHTML = g.svg;
  return s;
}

function appendLineSegments(container, text, decos, virtual) {
  if (!decos.length && !virtual.length) {
    if (text) container.append(text);
    return;
  }
  const cuts = new Set([0, text.length]);
  for (const d of decos) { cuts.add(d.from); cuts.add(d.to); }
  for (const v of virtual) cuts.add(v.at);
  const points = [...cuts].filter((c) => c >= 0 && c <= text.length).sort((a, b) => a - b);
  virtual.sort((a, b) => a.at - b.at || (a.before === b.before ? a.priority - b.priority : a.before ? 1 : -1));
  let vi = 0;
  const emitVirtual = (at) => {
    while (vi < virtual.length && virtual[vi].at === at) container.appendChild(virtualSpan(virtual[vi++]));
  };
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    emitVirtual(a);
    const b = points[i + 1];
    if (b === undefined || b <= a) continue;
    const seg = text.slice(a, b);
    const faces = decos.filter((d) => d.from <= a && d.to >= b).sort((x, y) => x.priority - y.priority);
    if (!faces.length) {
      container.append(seg);
    } else {
      const span = document.createElement('span');
      span.className = faces.map((f) => f.face ?? '').join(' ').trim();
      // Decorations may also carry inline CSS (e.g. terminal 256-color/truecolor output).
      const style = faces.map((f) => f.style).filter(Boolean).join(';');
      if (style) span.style.cssText = style;
      span.textContent = seg;
      container.appendChild(span);
    }
  }
  emitVirtual(text.length);
}

function renderLineText(text, decos, virtual, graphics = [], tableRow = null) {
  const lt = document.createElement('span');
  lt.className = 'lt';
  if (tableRow?.cols?.length) {
    lt.classList.add('agent-table-grid');
    if (tableRow.gridTemplate) lt.style.gridTemplateColumns = tableRow.gridTemplate;
    if (tableRow.maxWidth) lt.style.maxWidth = `min(100%, ${tableRow.maxWidth})`;
    const cols = tableRow.cols;
    for (let k = 0; k < cols.length; k++) {
      const c = cols[k];
      const cell = document.createElement('span');
      cell.className = `agent-table-cell align-${c.align ?? 'left'}`;
      cell.dataset.col = String(k);
      const from = c.innerFrom ?? 0;
      const to = c.innerTo ?? from;
      const slice = text.slice(from, to);
      const cellDecos = [];
      for (const d of decos) {
        const df = Math.max(d.from, from);
        const dt = Math.min(d.to, to);
        if (dt > df) cellDecos.push({ ...d, from: df - from, to: dt - from });
      }
      const cellVirtual = [];
      for (const v of virtual) {
        if (v.at >= from && v.at <= to) cellVirtual.push({ ...v, at: v.at - from });
      }
      appendLineSegments(cell, slice, cellDecos, cellVirtual);
      if (k < cols.length - 1) {
        const nextFrom = cols[k + 1].innerFrom ?? to;
        if (nextFrom > to) {
          const sep = document.createElement('span');
          sep.className = 'agent-table-sep';
          sep.textContent = text.slice(to, nextFrom);
          cell.appendChild(sep);
        }
      }
      lt.appendChild(cell);
    }
    return lt;
  }
  if (graphics.length) {
    lt.classList.add('has-graphics');
    for (const g of graphics) lt.appendChild(graphicSpan(g));
  }
  if (!decos.length && !virtual.length) {
    if (graphics.length) { lt.append(text); return lt; }
    lt.textContent = text;
    return lt;
  }
  appendLineSegments(lt, text, decos, virtual);
  return lt;
}

/** Everything a rendered line shows (text, decorations, gutter), without building it. */
function lineData(buf, line, opts, start = buf.lineStart(line)) {
  const text = buf.lineText(line);
  const { decos, virtual, lineFaces, images, media, embeds, graphics, sign, tableRow } = lineDecorations(buf, line, start, text);
  return { line, text, decos, virtual, lineFaces, images, media, embeds, graphics, sign: opts.signChars ? sign : null, tableRow, ...lineChrome(line, opts) };
}

/** The parts of a line that depend on where the cursor is (see patchLine). */
function lineChrome(line, { numberChars, gutterPx, numbers, pointLine, hl }) {
  let gutter = '';
  if (numberChars) {
    let n = line + 1;
    if (numbers === 'relative' && line !== pointLine) n = Math.abs(line - pointLine);
    gutter = String(n).padStart(numberChars - 1);
  }
  const current = line === pointLine;
  return { gutter, gutterPx, current, hlLine: !!(hl && current) };
}

/**
 * Lines with equal signatures have the same content, so an existing element can be kept
 * (and moved to another line number). The line number and cursor-line highlight aren't
 * part of it: patchLine updates those in place, so moving the cursor rebuilds nothing.
 */
const lineSignature = (d) => {
  if (!d.decos.length && !d.virtual.length && !d.lineFaces.length && !d.images.length && !d.media.length && !d.embeds.length && !d.graphics.length && !d.sign && !d.tableRow) {
    return d.text;
  }
  return JSON.stringify([
    d.text, d.decos, d.virtual, d.lineFaces,
    d.images.length ? d.images.map((im) => im.src) : null,
    d.media.length ? d.media.map((m) => m.src) : null,
    d.embeds.length ? d.embeds.map((em) => em.key) : null,
    d.graphics.length ? d.graphics : null,
    d.sign && [d.sign.text, d.sign.face],
    d.tableRow ?? null,
    d.images.length ? [d.line, d.gutterPx] : ((d.embeds.length || d.media.length) ? [d.gutterPx] : null), // embeds & media don't depend on line number
  ]);
};

const lineShellKey = (d) => (!d.lineFaces.length && !d.images.length && !d.media.length && !d.embeds.length && !d.sign
  ? ''
  : JSON.stringify([
    d.lineFaces,
    d.images.length ? d.images.map((im) => im.src) : null,
    d.media.length ? d.media.map((m) => m.src) : null,
    d.embeds.length ? d.embeds.map((em) => em.key) : null,
    d.sign && [d.sign.text, d.sign.face],
    d.images.length ? [d.line, d.gutterPx] : ((d.embeds.length || d.media.length) ? [d.gutterPx] : null),
  ]));

/**
 * Update an existing wrapped line element in place when its outer shell (line faces, sign,
 * images, media, embeds) hasn't changed. Keeps the element connected so WebKit preserves its
 * content-visibility layout state and avoids scheduling layOutNow() while typing.
 */
function updateWrappedLineInPlace(el, d) {
  if (el.pmShell !== lineShellKey(d) || el.pmHasImages || el.pmHasMedia || el.pmHasEmbeds) return false;
  const lt = el.lastChild;
  if (!lt || !lt.classList?.contains('lt')) return false;
  if (!d.decos.length && !d.graphics.length && !d.tableRow) {
    if (!d.virtual.length) {
      if (lt.childNodes.length === 1 && lt.firstChild.nodeType === 3) {
        lt.firstChild.data = d.text;
        patchLine(el, d);
        return true;
      }
      if (!lt.childNodes.length && d.text) {
        lt.textContent = d.text;
        patchLine(el, d);
        return true;
      }
    } else if (d.virtual.length >= 1 && d.virtual.every((v) => v.at === 0 && v.before)) {
      if (lt.childNodes.length === d.virtual.length + 1 && lt.lastChild.nodeType === 3) {
        let ok = true;
        for (let i = 0; i < d.virtual.length; i++) {
          const v = d.virtual[i];
          const node = lt.childNodes[i];
          const vClass = `virtual ${v.face}`.trim();
          if (node?.dataset?.virtual !== '1' || node.className !== vClass) { ok = false; break; }
        }
        if (ok) {
          for (let i = 0; i < d.virtual.length; i++) {
            const node = lt.childNodes[i];
            if (node.textContent !== d.virtual[i].text) node.textContent = d.virtual[i].text;
          }
          lt.lastChild.data = d.text;
          patchLine(el, d);
          return true;
        }
      }
    }
  }
  const nextLt = renderLineText(d.text, d.decos, d.virtual, d.graphics, d.tableRow);
  el.replaceChild(nextLt, lt);
  patchLine(el, d);
  return true;
}

/** Update the parts of a line element that follow the cursor: line number and highlight. */
function patchLine(el, d) {
  const g = el.firstChild;
  if (el.pmGutter !== d.gutter) {
    // (With a sign, only the number's text node changes.)
    if (el.pmNumber) el.pmNumber.data = d.gutter;
    else g.textContent = d.gutter;
    el.pmGutter = d.gutter;
  }
  if (el.pmGutterPx !== d.gutterPx) { g.style.width = `${d.gutterPx}px`; el.pmGutterPx = d.gutterPx; }
  if (el.pmCurrent !== d.current) { g.classList.toggle('current', d.current); el.pmCurrent = d.current; }
  if (el.pmHl !== d.hlLine) { el.classList.toggle('hl-line', d.hlLine); el.pmHl = d.hlLine; }
}

function buildLine(d, win, wrapped) {
  const el = document.createElement('div');
  el.className = 'line';
  if (wrapped) el.classList.add('wrapped');
  for (const f of d.lineFaces) el.classList.add(...f.split(/\s+/).filter(Boolean));
  const g = document.createElement('span');
  g.className = 'gutter';
  if (d.sign) {
    const s = document.createElement('span');
    s.className = `gutter-sign ${d.sign.face}`.trim();
    s.textContent = d.sign.text;
    el.pmNumber = document.createTextNode('');
    g.append(s, el.pmNumber);
  }
  el.appendChild(g);
  el.appendChild(renderLineText(d.text, d.decos, d.virtual, d.graphics, d.tableRow));
  if (wrapped && d.images.length) {
    el.classList.add('has-images');
    el.pmHasImages = true;
    el.appendChild(imageBlock(win, d.images, d.gutterPx, d.line));
  }
  if (wrapped && d.media.length) {
    el.classList.add('has-media');
    el.pmHasMedia = true;
    el.appendChild(mediaBlock(win, d.media, d.gutterPx));
  }
  if (wrapped && d.embeds.length) {
    el.classList.add('has-embeds');
    el.pmHasEmbeds = true;
    el.appendChild(embedBlock(win, d.embeds, d.gutterPx));
  }
  el.pmShell = wrapped ? lineShellKey(d) : '';
  patchLine(el, d);
  return el;
}

/**
 * Lines [first, last] of a buffer that doesn't wrap. Elements from the last render are
 * reused wherever a line's content is unchanged, even if it moved (lines inserted above,
 * scrolling), so an edit or a scroll only builds the lines that are new.
 */
function renderTruncatedLines(win, buf, opts, first, last) {
  const prev = win.truncRender;
  const pool = new Map(); // signature -> unused elements with that content, in order
  if (prev?.buf === buf) {
    prev.sigs.forEach((sig, i) => {
      const list = pool.get(sig);
      if (list) list.push(prev.els[i]);
      else pool.set(sig, [prev.els[i]]);
    });
  }
  const els = [];
  const sigs = [];
  win.lineEls = new Map();
  for (let i = first; i <= last; i++) {
    const d = lineData(buf, i, opts);
    const sig = lineSignature(d);
    let el = pool.get(sig)?.shift();
    if (el) patchLine(el, d);
    else el = buildLine(d, win, false);
    els.push(el);
    sigs.push(sig);
    win.lineEls.set(i, el);
  }
  for (const list of pool.values()) for (const el of list) el.remove();
  // Put the elements in order, moving as few as possible (anything else left goes).
  const parent = win.linesEl;
  let cur = parent.firstChild;
  for (const el of els) {
    if (el === cur) cur = cur.nextSibling;
    else parent.insertBefore(el, cur);
  }
  while (cur) {
    const next = cur.nextSibling;
    cur.remove();
    cur = next;
  }
  win.truncRender = { buf, sigs, els };
}

/**
 * A line element inserted this frame with content-visibility: auto measures as a single
 * row (its intrinsic size) until the browser's next rendering update decides whether it's
 * on screen, so a line that wraps would report the wrong height and the cursor and scroll
 * would be computed from it (the view jumps while typing a wrapped line). Lay these out
 * for real now, and hand them back to content-visibility once the browser has seen them.
 */
const laidOutNow = new Set();
function layOutNow(els) {
  if (!els.length) return;
  const first = !laidOutNow.size;
  for (const el of els) {
    el.style.contentVisibility = 'visible';
    laidOutNow.add(el);
  }
  if (first) {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      for (const el of laidOutNow) el.style.contentVisibility = '';
      laidOutNow.clear();
    }));
  }
}

/**
 * Combine buffer line edits since `sinceTextVersion` into a single splice
 * `{ start, oldEnd, newEnd }` relative to the previous line array of length `prevLen`,
 * or return null when the history doesn't cover the gap.
 */
export function coalesceLineEdits(edits, sinceTextVersion, prevLen, nextLen) {
  if (!edits?.length) return null;
  let s = -1;
  let oe = -1;
  let ne = -1;
  let expected = sinceTextVersion + 1;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    if (e.textVersion < expected) continue;
    if (e.textVersion !== expected) return null;
    expected++;
    if (s < 0) {
      s = e.start;
      oe = e.oldEnd;
      ne = e.newEnd;
    } else {
      const nextS = Math.min(s, e.start);
      const nextOe = e.oldEnd > ne ? oe + (e.oldEnd - ne) : oe;
      const nextNe = e.newEnd + (ne > e.oldEnd ? ne - e.oldEnd : 0);
      s = nextS;
      oe = nextOe;
      ne = nextNe;
    }
  }
  if (s < 0) return null;
  if (s < 0 || oe < s || ne < s || oe >= prevLen || ne >= nextLen) return null;
  if (prevLen + (ne - oe) !== nextLen) return null;
  return { start: s, oldEnd: oe, newEnd: ne };
}

/**
 * Soft-wrapped buffers have every line in the DOM (the browser lays them out, so their
 * heights are unknown). On plain text edits (without non-text invalidations or tree-sitter),
 * only the spliced lines are recomputed and patched in place; otherwise only the changed
 * run of lines is replaced: lines that match the last render at the start and end keep
 * their elements.
 */
function renderWrappedLines(win, buf, opts, baseKey) {
  const n = buf.lineCount;
  const prev = win.wrappedRender;
  const reusable = prev && prev.buf === buf
    && prev.els.length === win.linesEl.children.length && (!prev.els.length || prev.els[0].parentNode === win.linesEl);

  const canIncremental = reusable
    && !buf.treesit
    && prev.contentVersion === buf.contentVersion
    && prev.baseKey === baseKey
    && prev.textVersion < buf.textVersion;
  if (canIncremental) {
    const splice = coalesceLineEdits(buf.lineEdits, prev.textVersion, prev.els.length, n);
    if (splice) {
      const { start: s, oldEnd: oe, newEnd: ne } = splice;
      const oldCount = oe - s + 1;
      const newCount = ne - s + 1;
      const fresh = [];
      let lineStart = buf.lineStart(s);
      for (let i = s; i <= ne; i++) {
        const d = lineData(buf, i, opts, lineStart);
        lineStart += d.text.length + 1;
        const sig = lineSignature(d);
        if (oldCount === 1 && newCount === 1) {
          const existing = prev.els[s];
          if (sig === prev.sigs[s]) {
            patchLine(existing, d);
          } else if (updateWrappedLineInPlace(existing, d)) {
            prev.sigs[s] = sig;
          } else {
            const el = buildLine(d, win, true);
            win.linesEl.replaceChild(el, existing);
            prev.els[s] = el;
            prev.sigs[s] = sig;
            fresh.push(el);
          }
        } else {
          const el = buildLine(d, win, true);
          fresh.push({ el, sig });
        }
      }
      if (!(oldCount === 1 && newCount === 1)) {
        const anchor = prev.els[oe + 1] ?? null;
        for (let i = s; i <= oe; i++) prev.els[i].remove();
        const freshEls = fresh.map((x) => x.el);
        const freshSigs = fresh.map((x) => x.sig);
        if (freshEls.length) {
          const frag = document.createDocumentFragment();
          frag.append(...freshEls);
          win.linesEl.insertBefore(frag, anchor);
        }
        prev.els.splice(s, oldCount, ...freshEls);
        prev.sigs.splice(s, oldCount, ...freshSigs);
        win.lineEls = new Map(prev.els.map((el, i) => [i, el]));
        layOutNow(freshEls);
      } else if (fresh.length) {
        layOutNow(fresh);
      }
      // Patch chrome only on lines whose number or highlight may have shifted.
      const prevPointLine = prev.pointLine;
      const pointLine = opts.pointLine;
      const lengthChanged = oldCount !== newCount;
      const oldPtShifted = lengthChanged && prevPointLine > oe ? prevPointLine + (newCount - oldCount) : prevPointLine;
      if (opts.numberChars && (lengthChanged || (opts.numbers === 'relative' && pointLine !== prevPointLine))) {
        const from = opts.numbers === 'relative' ? 0 : s;
        for (let i = from; i < n; i++) patchLine(prev.els[i], lineChrome(i, opts));
        if (from > 0 && pointLine !== oldPtShifted) {
          if (oldPtShifted >= 0 && oldPtShifted < from) patchLine(prev.els[oldPtShifted], lineChrome(oldPtShifted, opts));
          if (pointLine >= 0 && pointLine < from) patchLine(prev.els[pointLine], lineChrome(pointLine, opts));
        }
      } else if (opts.hl && (pointLine !== prevPointLine || lengthChanged)) {
        if (oldPtShifted >= 0 && oldPtShifted < n) patchLine(prev.els[oldPtShifted], lineChrome(oldPtShifted, opts));
        if (pointLine >= 0 && pointLine < n) patchLine(prev.els[pointLine], lineChrome(pointLine, opts));
      }
      prev.textVersion = buf.textVersion;
      prev.pointLine = pointLine;
      if (pointLine !== prevPointLine && prev.els[pointLine]) layOutNow([prev.els[pointLine]]);
      return;
    }
  }

  const data = new Array(n);
  const sigs = new Array(n);
  let lineStart = 0;
  for (let i = 0; i < n; i++) {
    const d = lineData(buf, i, opts, lineStart);
    lineStart += d.text.length + 1;
    data[i] = d;
    sigs[i] = lineSignature(d);
  }
  let els;
  if (!reusable) {
    els = data.map((d) => buildLine(d, win, true));
    win.linesEl.replaceChildren(...els);
  } else {
    const old = prev.sigs;
    const max = Math.min(n, old.length);
    let head = 0;
    while (head < max && old[head] === sigs[head]) head++;
    let tail = 0;
    while (tail < max - head && old[old.length - 1 - tail] === sigs[n - 1 - tail]) tail++;
    const fresh = [];
    const sameLen = old.length === n;
    for (let i = head; i < n - tail; i++) {
      if (sameLen && updateWrappedLineInPlace(prev.els[i], data[i])) {
        fresh.push(null);
      } else {
        fresh.push(buildLine(data[i], win, true));
      }
    }
    if (sameLen) {
      els = prev.els.slice();
      const replaced = [];
      for (let i = head; i < n - tail; i++) {
        const el = fresh[i - head];
        if (el !== null) {
          win.linesEl.replaceChild(el, els[i]);
          els[i] = el;
          replaced.push(el);
        }
      }
      if (replaced.length) layOutNow(replaced);
    } else {
      const anchor = prev.els[prev.els.length - tail] ?? null; // first kept element after the change
      for (const el of prev.els.slice(head, prev.els.length - tail)) el.remove();
      if (fresh.length) {
        const frag = document.createDocumentFragment();
        frag.append(...fresh);
        win.linesEl.insertBefore(frag, anchor);
      }
      els = [...prev.els.slice(0, head), ...fresh, ...prev.els.slice(prev.els.length - tail)];
      layOutNow(fresh);
    }
    for (let i = 0; i < head; i++) patchLine(els[i], data[i]);
    for (let i = n - tail; i < n; i++) patchLine(els[i], data[i]);
  }
  const prevPointLine = prev?.buf === buf ? prev.pointLine : -1;
  if (opts.pointLine !== prevPointLine && els[opts.pointLine]) layOutNow([els[opts.pointLine]]);
  win.wrappedRender = { buf, sigs, els, contentVersion: buf.contentVersion, textVersion: buf.textVersion, baseKey, pointLine: opts.pointLine };
  win.lineEls = new Map(els.map((el, i) => [i, el]));
}

// ---------------------------------------------------------------------------
// Images under lines
//
// A decorator can return { image: { src, alt } } to show a picture below that line (only
// in soft-wrapped buffers, whose lines are laid out by the browser and can be any height).
// Each window keeps its <img> elements per src, so re-rendering a line moves the same
// (already loaded) element instead of reloading it, which would flicker and jump.

const imageCaches = new WeakMap(); // window -> Map(key -> wrapper element)
const imageWidths = new Map(); // src -> resized width in px
const IMAGE_CACHE_MAX = 64;

function applyImageWidth(wrap, img, width) {
  if (width) {
    wrap.classList.add('is-resized');
    img.style.width = `${width}px`;
    img.style.maxWidth = '100%';
    img.style.maxHeight = 'none';
    img.style.height = 'auto';
  } else {
    wrap.classList.remove('is-resized');
    img.style.width = '';
    img.style.maxWidth = '';
    img.style.maxHeight = '';
    img.style.height = '';
  }
}

function imageElement(win, { src, alt }, key) {
  let imageCache = imageCaches.get(win);
  if (!imageCache) imageCaches.set(win, (imageCache = new Map()));
  let wrap = imageCache.get(key);
  if (!wrap || wrap.dataset.src !== src) {
    wrap = document.createElement('span');
    wrap.className = 'line-image-wrap';
    wrap.dataset.src = src;

    const img = document.createElement('img');
    img.decoding = 'async';
    img.alt = alt ?? '';
    img.draggable = false;
    // Its height is unknown until it loads; redisplay then so the cursor lands right.
    img.addEventListener('load', () => scheduleRedisplay(), { once: true });
    img.addEventListener('error', () => {
      img.classList.add('broken');
      wrap.classList.add('broken');
    }, { once: true });
    img.src = src;

    const handle = document.createElement('span');
    handle.className = 'line-image-resize';
    handle.title = 'Drag to resize (double-click to reset)';
    let drag = null;
    handle.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = img.getBoundingClientRect();
      const containerW = wrap.parentElement?.clientWidth || rect.width;
      const ratio = rect.height > 0 ? rect.width / rect.height : 1;
      drag = {
        sx: e.clientX,
        sy: e.clientY,
        sw: rect.width,
        sh: rect.height,
        ratio,
        maxW: Math.max(48, containerW),
      };
      wrap.classList.add('is-resizing');
      handle.setPointerCapture?.(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (!drag) return;
      e.preventDefault();
      e.stopPropagation();
      const dx = e.clientX - drag.sx;
      const dy = (e.clientY - drag.sy) * drag.ratio;
      const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
      const nextW = Math.round(Math.max(48, Math.min(drag.maxW, drag.sw + delta)));
      imageWidths.set(src, nextW);
      applyImageWidth(wrap, img, nextW);
    });
    const endDrag = (e) => {
      if (!drag) return;
      e.preventDefault();
      e.stopPropagation();
      drag = null;
      wrap.classList.remove('is-resizing');
      scheduleRedisplay();
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      imageWidths.delete(src);
      applyImageWidth(wrap, img, null);
      scheduleRedisplay();
    });

    if (imageWidths.has(src)) applyImageWidth(wrap, img, imageWidths.get(src));
    wrap.append(img, handle);
    imageCache.set(key, wrap);
    if (imageCache.size > IMAGE_CACHE_MAX) imageCache.delete(imageCache.keys().next().value);
  } else {
    imageCache.delete(key); // most recently used goes last
    imageCache.set(key, wrap);
    const img = wrap.querySelector('img');
    if (img) applyImageWidth(wrap, img, imageWidths.get(src) ?? null);
  }
  return wrap;
}

function imageBlock(win, images, gutterPx, line) {
  const box = document.createElement('div');
  box.className = 'line-images';
  box.style.paddingLeft = `${gutterPx}px`;
  box.dataset.virtual = '1';
  images.forEach((im, k) => box.appendChild(imageElement(win, im, `${line}:${k}:${im.src}`)));
  return box;
}

// ---------------------------------------------------------------------------
// Video & audio players under lines
//
// Cached per window by src (not line number) so redraws or streaming text above
// never reset playback position.

const mediaCaches = new WeakMap(); // window -> Map(src -> wrapper element)
const mediaWidths = new Map();     // src -> resized width in px
const MEDIA_CACHE_MAX = 32;

function applyVideoWidth(wrap, video, width) {
  if (width) {
    wrap.classList.add('is-resized');
    video.style.width = `${width}px`;
    video.style.maxWidth = '100%';
    video.style.maxHeight = 'none';
    video.style.height = 'auto';
  } else {
    wrap.classList.remove('is-resized');
    video.style.width = '';
    video.style.maxWidth = '';
    video.style.maxHeight = '';
    video.style.height = '';
  }
}

function mediaElement(win, { src, kind, label }) {
  let cache = mediaCaches.get(win);
  if (!cache) mediaCaches.set(win, (cache = new Map()));
  let wrap = cache.get(src);
  if (!wrap) {
    const isVideo = kind === 'video';
    wrap = document.createElement('div');
    wrap.className = `line-media-wrap ${isVideo ? 'line-video-wrap' : 'line-audio-wrap'}`;
    wrap.dataset.src = src;

    if (!isVideo && label) {
      const cap = document.createElement('div');
      cap.className = 'line-media-label';
      cap.textContent = label;
      wrap.appendChild(cap);
    }

    const el = document.createElement(isVideo ? 'video' : 'audio');
    el.controls = true;
    el.preload = 'metadata';
    if (isVideo) el.playsInline = true;
    el.addEventListener('loadedmetadata', () => scheduleRedisplay(), { once: true });
    el.addEventListener('error', () => {
      wrap.classList.add('broken');
      el.hidden = true;
      if (!wrap.querySelector('.line-media-error')) {
        const err = document.createElement('span');
        err.className = 'line-media-error';
        err.textContent = `Could not play ${isVideo ? 'video' : 'audio'}${label ? `: ${label}` : ''}`;
        wrap.appendChild(err);
      }
      scheduleRedisplay();
    }, { once: true });
    el.src = src;
    wrap.appendChild(el);

    if (isVideo) {
      const handle = document.createElement('span');
      handle.className = 'line-media-resize';
      handle.title = 'Drag to resize (double-click to reset)';
      let drag = null;
      handle.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = el.getBoundingClientRect();
        const containerW = wrap.parentElement?.clientWidth || rect.width;
        const ratio = rect.height > 0 ? rect.width / rect.height : 16 / 9;
        drag = {
          sx: e.clientX,
          sy: e.clientY,
          sw: rect.width,
          sh: rect.height,
          ratio,
          maxW: Math.max(160, containerW),
        };
        wrap.classList.add('is-resizing');
        handle.setPointerCapture?.(e.pointerId);
      });
      handle.addEventListener('pointermove', (e) => {
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        const dx = e.clientX - drag.sx;
        const dy = -(e.clientY - drag.sy) * drag.ratio;
        const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
        const nextW = Math.round(Math.max(160, Math.min(drag.maxW, drag.sw + delta)));
        mediaWidths.set(src, nextW);
        applyVideoWidth(wrap, el, nextW);
      });
      const endDrag = (e) => {
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        drag = null;
        wrap.classList.remove('is-resizing');
        scheduleRedisplay();
      };
      handle.addEventListener('pointerup', endDrag);
      handle.addEventListener('pointercancel', endDrag);
      handle.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mediaWidths.delete(src);
        applyVideoWidth(wrap, el, null);
        scheduleRedisplay();
      });
      if (mediaWidths.has(src)) applyVideoWidth(wrap, el, mediaWidths.get(src));
      wrap.appendChild(handle);
    }

    cache.set(src, wrap);
    if (cache.size > MEDIA_CACHE_MAX) cache.delete(cache.keys().next().value);
  } else {
    cache.delete(src);
    cache.set(src, wrap);
    if (kind === 'video') {
      const video = wrap.querySelector('video');
      if (video) applyVideoWidth(wrap, video, mediaWidths.get(src) ?? null);
    }
  }
  return wrap;
}

function mediaBlock(win, items, gutterPx) {
  const box = document.createElement('div');
  box.className = 'line-media';
  box.style.paddingLeft = `${gutterPx}px`;
  box.dataset.virtual = '1';
  for (const item of items) box.appendChild(mediaElement(win, item));
  return box;
}

// Live embedded widgets (interactive HTML apps, ...) below a line in soft-wrapped buffers.
// Elements are cached per window by key so redraws keep iframes mounted without reloading.
const embedCaches = new WeakMap(); // window -> Map(key -> { el, destroy? })

function embedBlock(win, embeds, gutterPx) {
  let cache = embedCaches.get(win);
  if (!cache) embedCaches.set(win, (cache = new Map()));
  const box = document.createElement('div');
  box.className = 'line-embeds';
  box.style.paddingLeft = `${gutterPx}px`;
  box.dataset.virtual = '1';
  for (const em of embeds) {
    let entry = cache.get(em.key);
    if (!entry) {
      const el = em.build(win);
      entry = { el, destroy: em.destroy ?? null };
      cache.set(em.key, entry);
    } else {
      em.update?.(entry.el, win);
    }
    box.appendChild(entry.el);
  }
  return box;
}

/** Remove a cached embed widget from the given windows (called when an app is destroyed). */
export function disposeEmbed(key, windows = []) {
  for (const win of windows) {
    const cache = embedCaches.get(win);
    const entry = cache?.get(key);
    if (!entry) continue;
    try { entry.destroy?.(entry.el, win); } catch { /* ignore */ }
    entry.el.remove();
    cache.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Measurement helpers

/** DOM text position of UTF-16 column `col` inside a rendered .lt element. */
function domPosition(lt, col, preferStart = false) {
  let remaining = col;
  const walker = document.createTreeWalker(lt, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('[data-virtual]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let last = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (remaining < n.length || (!preferStart && remaining === n.length)) return { node: n, offset: remaining };
    remaining -= n.length;
    last = n;
  }
  return last ? { node: last, offset: last.length } : null;
}

/** Pixel x of column `col` in a rendered line, relative to the start of the text. */
function measureX(lt, col) {
  const pos = domPosition(lt, col);
  if (!pos) return 0;
  const range = document.createRange();
  range.setStart(pos.node, pos.offset);
  range.collapse(true);
  let rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height && pos.offset > 0) {
    // Some engines return an empty rect for collapsed ranges; measure the previous char.
    range.setStart(pos.node, pos.offset - 1);
    range.setEnd(pos.node, pos.offset);
    rect = range.getBoundingClientRect();
    return rect.right - lt.getBoundingClientRect().left;
  }
  return rect.left - lt.getBoundingClientRect().left;
}

function measureWidth(lt, col) {
  const a = domPosition(lt, col);
  const b = domPosition(lt, col + 1);
  if (!a || !b || a.node !== b.node) return null;
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  return range.getBoundingClientRect().width || null;
}

/** Pixel position of a buffer column within a line: { x, w }. */
function columnGeometry(win, buf, line, col, tabWidth) {
  const { cw } = viewMetrics(buf);
  const text = buf.lineText(line);
  const lineEl = win.lineEls.get(line);
  if (isPlainLine(text) || !lineEl) {
    const v = visualColumn(text, col, tabWidth);
    return { x: v * cw, w: cellWidthAt(text, col, tabWidth) * cw };
  }
  const lt = lineEl.querySelector('.lt');
  const x = measureX(lt, col);
  let w = col < text.length ? measureWidth(lt, col) : null;
  if (w === null) w = cellWidthAt(text, col, tabWidth) * cw;
  return { x, w };
}

/** Buffer offset for a mouse event inside a window body. */
export function offsetFromEvent(win, e) {
  const buf = win.buffer;
  const { cw, lh } = viewMetrics(buf);
  const rect = win.bodyEl.getBoundingClientRect();
  const wrapped = !getVarOr('truncate-lines', true, buf);
  const tabWidth = getVarOr('tab-width', 4, buf);
  
  // For wrapped lines, use caretRangeFromPoint directly since Y position doesn't map to line number
  if (wrapped && document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(e.clientX, e.clientY);
    if (r) {
      // Find which line element contains this range
      for (const [lineNum, lineEl] of win.lineEls) {
        const lt = lineEl.querySelector('.lt');
        if (lt && lt.contains(r.startContainer)) {
          const text = buf.lineText(lineNum);
          let col = 0;
          const isText = r.startContainer.nodeType === Node.TEXT_NODE;
          const cellEl = !isText ? r.startContainer.closest?.('.agent-table-cell') : null;
          const walker = document.createTreeWalker(lt, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const virtual = n.parentElement?.closest('[data-virtual]');
            if (n === r.startContainer) { if (!virtual) col += r.startOffset; break; } // a click on display text lands next to it
            if (!isText) {
              if (cellEl && n.parentElement?.classList.contains('agent-table-sep') && cellEl.contains(n)) break;
              if (r.comparePoint(n, 0) >= 0) break;
            }
            if (!virtual) col += n.length;
          }
          return buf.lineStart(lineNum) + Math.min(col, text.length);
        }
      }
    }
  }
  
  // Non-wrapped mode: calculate line from Y coordinate
  const y = e.clientY - rect.top + win.bodyEl.scrollTop;
  const line = Math.max(0, Math.min(buf.lineCount - 1, Math.floor(y / lh)));
  const text = buf.lineText(line);
  const x = e.clientX - rect.left + win.bodyEl.scrollLeft - gutterPixels(buf);
  if (x <= 0) return buf.lineStart(line);
  const lineEl = win.lineEls.get(line);
  if (!isPlainLine(text) && lineEl && document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(e.clientX, e.clientY);
    const lt = lineEl.querySelector('.lt');
    if (r && lt.contains(r.startContainer)) {
      let col = 0;
      const walker = document.createTreeWalker(lt, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.parentElement?.closest('[data-virtual]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
      });
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (n === r.startContainer) { col += r.startOffset; break; }
        col += n.length;
      }
      return buf.lineStart(line) + Math.min(col, text.length);
    }
  }
  const col = columnForVisual(text, Math.round(x / cw), tabWidth);
  return buf.lineStart(line) + Math.min(col, text.length);
}


// ---------------------------------------------------------------------------
// Rendering

/**
 * Read a window's size and scroll position. Redisplay calls this for every window before
 * it changes anything, so the browser lays the page out once per frame instead of once
 * for every read that follows a change. Rendering then works from these numbers.
 */
export function measureView(win) {
  const b = win.bodyEl;
  if (!b) return;
  win.geom = {
    viewH: b.clientHeight,
    viewW: b.clientWidth,
    scrollTop: b.scrollTop,
    scrollLeft: b.scrollLeft,
    rect: b.getBoundingClientRect(),
    maxTop: Infinity,
    maxLeft: Infinity,
  };
}

/** Set an inline style only if it changed (writes invalidate the browser's layout). */
function setStyle(el, prop, value) {
  const cache = (el.pmStyle ??= {});
  if (cache[prop] !== value) {
    cache[prop] = value;
    el.style.setProperty(prop, value);
  }
}

/** Forget what setStyle wrote (after styles were changed some other way). */
function forgetStyles(...els) {
  for (const el of els) el.pmStyle = null;
}

/** Scroll without the resulting scroll event counting as a user scroll. */
function setScroll(win, top, left) {
  const body = win.bodyEl;
  const g = win.geom;
  if (top !== undefined) {
    top = Math.max(0, Math.min(top, g.maxTop));
    if (Math.abs(g.scrollTop - top) >= 1) {
      win.programmaticScrollTop = top;
      body.scrollTop = top;
      g.scrollTop = top;
    }
  }
  if (left !== undefined) {
    left = Math.max(0, Math.min(left, g.maxLeft));
    if (Math.abs(g.scrollLeft - left) >= 1) {
      win.programmaticScrollLeft = left;
      body.scrollLeft = left;
      g.scrollLeft = left;
    }
  }
}

/**
 * Buffers that aren't text (images, ...) set `buf.customRenderer(win, el, selected)`:
 * the window hides its text layer and gives the renderer its own element to fill.
 */
function renderCustom(win, selected) {
  const buf = win.buffer;
  const body = win.bodyEl;
  if (!win.customEl || win.customFor !== buf) {
    win.customEl?.remove();
    win.customEl = document.createElement('div');
    win.customEl.className = 'custom-view';
    body.appendChild(win.customEl);
    win.customFor = buf;
    win.customState = null;
  }
  for (const el of [win.spacerEl, win.linesEl, win.cursorEl]) el.style.display = 'none';
  body.style.overflow = 'hidden';
  forgetStyles(body, win.spacerEl, win.linesEl);
  setStyle(body, '--text-scale', '1');
  win.lastLh = null;
  win.cursorBox = null;
  win.scrollInfo = null;
  buf.customRenderer(win, win.customEl, selected);
  win.renderedBuffer = buf;
}

function leaveCustom(win) {
  win.customEl.remove();
  win.customEl = null;
  win.customFor = null;
  for (const el of [win.spacerEl, win.linesEl, win.cursorEl]) el.style.display = '';
  win.bodyEl.style.overflow = '';
  forgetStyles(win.bodyEl, win.spacerEl, win.linesEl);
  win.renderKey = null;
}

/** Compute the new scrollTop for a pending wrapped-mode scroll anchor, or null to leave scrollTop alone. */
export function resolveScrollAnchor(anchor, { scrollTop, maxTop, elOffsetTop, userScrolled }) {
  if (anchor.atBottom) {
    // If the user scrolled up between anchor capture and redisplay, don't yank them back down.
    const movedUp = anchor.capturedScrollTop !== undefined
      ? scrollTop < Math.min(anchor.capturedScrollTop, maxTop) - 1
      : userScrolled;
    return movedUp ? null : Math.max(0, maxTop);
  }
  if (elOffsetTop == null) return null;
  if (anchor.capturedElTop != null) {
    // Shift only by how much the anchored line itself moved (so tail appends and active scrolling never fight).
    const elShift = elOffsetTop - anchor.capturedElTop;
    return Math.abs(elShift) >= 1 ? Math.max(0, Math.min(scrollTop + elShift, maxTop)) : null;
  }
  if (userScrolled) return null;
  return Math.max(0, Math.min(elOffsetTop - anchor.pixelOffset, maxTop));
}

/**
 * Render `win`. `selected`: whether it's the selected window. `point` is the offset to
 * display the cursor at; returns a (possibly adjusted) point if the user scrolled the
 * cursor out of view.
 */
export function renderView(win, selected, point) {
  const buf = win.buffer;
  const body = win.bodyEl;
  if (buf.customRenderer) {
    renderCustom(win, selected);
    return point;
  }
  if (win.customEl) leaveCustom(win);
  if (!win.geom) measureView(win);
  const g = win.geom;
  const { cw, lh } = viewMetrics(buf);
  setStyle(body, '--text-scale', String(textScale(buf)));
  // The zoom changed under this window: keep the same text at the top.
  const rescaled = !!win.lastLh && win.lastLh !== lh && win.renderedBuffer === buf;
  const rescaledTop = rescaled ? (g.scrollTop * lh) / win.lastLh : 0;
  if (rescaled) {
    win.rangeFirst = -1;
    win.wrappedRender = null; // fresh elements: off-screen lines remember their old heights
  }
  win.lastLh = lh;
  const lineCount = buf.lineCount;
  const tabWidth = getVarOr('tab-width', 4, buf);
  const numbers = getVarOr('display-line-numbers', 'relative', buf);
  const gutterChars = gutterWidthChars(buf);
  const numberChars = numberWidthChars(buf);
  const signChars = signWidthChars(buf);
  const gutterPx = gutterPixels(buf);
  const wrapped = !getVarOr('truncate-lines', true, buf);
  const userScrolled = win.userScrolled;
  setStyle(body, '--tab-width', String(tabWidth));

  const hscroll = !wrapped && getVarOr('auto-hscroll-mode', true, buf);
  const contentW = hscroll ? gutterPx + (maxColumns(buf, tabWidth) + 2) * cw : 0;
  setStyle(body, 'overflow-x', hscroll ? '' : 'hidden');
  // Without wrapping, the scroll position is ours (geom.scrollTop): the browser's scroll
  // anchoring would move it again when lines above the view go (and the line elements move).
  setStyle(body, 'overflow-anchor', wrapped ? '' : 'none');
  // Space below the last line: part of the scrollable height, and scrolled into view
  // along with the last line.
  const padPx = Math.max(0, Number(getVarOr('view-bottom-padding', 0, buf)) || 0) * lh;
  setStyle(win.linesEl, 'padding-bottom', wrapped && padPx ? `${padPx}px` : '');
  // Spacer height (hidden when wrapping)
  setStyle(win.spacerEl, 'height', `${lineCount * lh + padPx}px`);
  setStyle(win.spacerEl, 'width', `${contentW}px`);
  // visual-fill-column-mode: cap the text's width (min-width would override max-width).
  const fill = fillColumnLimit(buf);
  setStyle(win.linesEl, 'min-width', hscroll ? `max(${contentW}px, 100%)` : fill ? '0' : '100%');
  setStyle(win.linesEl, 'max-width', fill ? `${gutterPx + fill * cw}px` : '');
  g.maxTop = wrapped ? Infinity : Math.max(0, lineCount * lh + padPx - g.viewH);
  g.maxLeft = hscroll ? Infinity : 0; // wide characters can make lines wider than contentW
  if (g.scrollTop > g.maxTop) g.scrollTop = g.maxTop; // the text got shorter: the browser clamps too
  if (rescaled && !wrapped) {
    g.scrollTop = body.scrollTop;
    setScroll(win, rescaledTop);
  }
  if (win.pendingScrollLines && win.renderedBuffer === buf && !wrapped) setScroll(win, g.scrollTop + win.pendingScrollLines * lh);
  win.pendingScrollLines = 0;
  if (!hscroll && g.scrollLeft) setScroll(win, undefined, 0);

  const viewH = g.viewH;
  const visibleLines = Math.max(1, Math.floor(viewH / lh));
  const margin = Math.max(0, Math.min(getVarOr('scroll-margin', 3), Math.floor((visibleLines - 1) / 2)));

  let pos = buf.posAt(point);
  // (A size change, e.g. a horizontal scrollbar appearing, can also hide the cursor.)
  const sizeChanged = !!win.sizeChanged;
  const cursorMoved = win.lastPoint !== point || win.lastTextVersion !== buf.textVersion || win.renderedBuffer !== buf || rescaled;
  const pointMoved = cursorMoved || sizeChanged;
  win.sizeChanged = false;

  if (win.renderedBuffer !== buf) setScroll(win, win.scrollTop ?? 0, 0);

  // Keep the cursor visible, or (after a user scroll) keep the cursor inside the view.
  let newPoint = point;
  if (pointMoved && !wrapped) {
    // For non-wrapped lines, use line-based scrolling
    const top = (pos.line - margin) * lh;
    const bottom = (pos.line + 1) * lh + Math.max(margin * lh, pos.line === lineCount - 1 ? padPx : 0);
    if (top < g.scrollTop) setScroll(win, Math.max(0, top));
    else if (bottom > g.scrollTop + viewH) setScroll(win, bottom - viewH);
  } else if (userScrolled) {
    const st = g.scrollTop;
    const first = Math.ceil(st / lh) + (st > 0 ? margin : 0);
    const last = Math.floor((st + viewH) / lh) - 1 - (st + viewH < lineCount * lh ? margin : 0);
    let line = pos.line;
    if (line < first) line = first;
    if (line > last) line = last;
    line = Math.max(0, Math.min(lineCount - 1, line));
    if (line !== pos.line) {
      const v = visualColumn(buf.lineText(pos.line), pos.col, tabWidth);
      newPoint = buf.offsetAt(line, columnForVisual(buf.lineText(line), v, tabWidth));
      pos = buf.posAt(newPoint);
    }
  }
  win.userScrolled = false;

  // Lines in the DOM.
  let first, last;
  if (wrapped) {
    // Wrapped lines have unknown heights, so all of them are in the DOM (lines off screen
    // skip layout and paint: content-visibility in style.css).
    first = 0;
    last = lineCount - 1;
  } else {
    // A screen of lines above and below the visible ones, so scrolling within them is
    // just the browser moving the page; past them, the range moves (keeping elements).
    // After a jump nothing can be kept, so only the visible lines are built at once and
    // the rest when the browser is idle.
    const vFirst = Math.max(0, Math.floor(g.scrollTop / lh));
    const vLast = Math.min(lineCount - 1, Math.ceil((g.scrollTop + viewH) / lh));
    const over = visibleLines;
    const had = win.renderedBuffer === buf && (win.rangeFirst ?? -1) >= 0;
    first = had ? win.rangeFirst : -1;
    last = had ? Math.min(win.rangeLast, lineCount - 1) : -1;
    if (!had || vFirst < first || vLast > last) {
      const near = had && vFirst <= last + over && vLast >= first - over;
      const m = near ? over : 2;
      first = Math.max(0, vFirst - m);
      last = Math.min(lineCount - 1, vLast + m);
      if (near) win.growRange = null;
      else scheduleGrowRange(win);
    } else if (win.growRange === 'now') {
      win.growRange = null;
      first = Math.max(0, vFirst - over);
      last = Math.min(lineCount - 1, vLast + over);
    }
    win.rangeFirst = first;
    win.rangeLast = last;
  }

  const hl = selected && getVarOr('global-hl-line-mode', true, buf);

  win.linesEl.classList.toggle('wrapped-mode', wrapped);
  setStyle(win.spacerEl, 'display', wrapped ? 'none' : '');

  // What the lines show, and (separately) what depends on the cursor line: when only the
  // cursor moved to another line, the existing lines are patched and nothing is recomputed.
  const baseKey = `${epoch}|${gutterChars}|${signChars}|${tabWidth}|${wrapped}|${lh}|${cw}`;
  const key = `${baseKey}|${buf.version}|${first}|${last}`;
  const chromeKey = `${hl ? pos.line : -1}|${numbers === 'relative' ? pos.line : ''}|${gutterPx}`;
  const opts = { win, gutterChars, numberChars, signChars, gutterPx, numbers, pointLine: pos.line, hl, wrapped };
  let patch = null; // run after the cursor is measured, which then needs no new layout
  if (key === win.renderKey && win.renderedBuffer === buf) {
    if (chromeKey !== win.chromeKey) {
      patch = () => {
        for (const [line, el] of win.lineEls) patchLine(el, lineChrome(line, opts));
        win.chromeKey = chromeKey;
      };
    }
  } else {
    win.chromeKey = chromeKey;
    if (wrapped) {
      win.truncRender = null;
      renderWrappedLines(win, buf, opts, baseKey);
      setStyle(win.linesEl, 'transform', '');
    } else {
      win.wrappedRender = null;
      renderTruncatedLines(win, buf, opts, first, last);
      setStyle(win.linesEl, 'transform', `translateY(${first * lh}px)`);
    }
    win.renderKey = key;
  }

  // Wrapped text: the browser has to lay it out before anything can be measured.
  let contentH = lineCount * lh + padPx;
  if (wrapped) {
    contentH = win.linesEl.offsetHeight; // not scrollHeight: that includes the cursor where it was
    g.scrollTop = body.scrollTop;
    g.scrollLeft = body.scrollLeft;
    g.maxTop = Math.max(0, contentH - viewH);
  }

  // Cursor: measure first, then scroll, then write, so nothing is laid out twice.
  const cursor = win.cursorEl;
  const showCursor = (selected || getVarOr('cursor-in-non-selected-windows', true, buf)) && !buf.cursorHidden;
  let cursorVisible = false;
  win.cursorBox = null;
  if (cursor.hidden !== !showCursor) cursor.hidden = !showCursor;
  if (showCursor) {
    const lineText = buf.lineText(pos.line);
    const state = selected ? buf.state : 'inactive';
    // A buffer can override the shape (terminals keep a block cursor in insert state).
    const shape = (state !== 'inactive' && buf.cursorShape) || ({ insert: 'bar', replace: 'underline', operator: 'underline', inactive: 'hollow' }[state] ?? 'block');

    const geom = wrapped
      ? wrappedCursorGeometry(win, buf, pos, lineText, tabWidth, gutterPx)
      : (() => { const g0 = columnGeometry(win, buf, pos.line, pos.col, tabWidth); return { cx: gutterPx + g0.x, cy: pos.line * lh, w: g0.w, h: lh, fontEl: null }; })();
    const { cx, cy, w } = geom;
    const chH = geom.h || lh;
    patch?.();
    patch = null;

    // Horizontal scrolling to keep the cursor visible.
    if (pointMoved && hscroll) {
      if (cx - gutterPx < g.scrollLeft) setScroll(win, undefined, Math.max(0, cx - gutterPx - 4 * cw));
      else if (cx + w > g.scrollLeft + g.viewW) setScroll(win, undefined, cx + w - g.viewW + 4 * cw);
    }

    // Vertical scrolling for wrapped lines (use actual cursor Y position). Also when the
    // text reflowed (lines above were laid out) under a cursor that was settled in view.
    if (wrapped) {
      const marginPx = margin * lh;
      // On the last screen row, the bottom padding (view-bottom-padding) comes into view too.
      const onLastRow = padPx && contentH - (cy + chH) <= padPx + 1;
      const want = (pad) => {
        let t = g.scrollTop;
        const bottom = cy + chH + Math.max(marginPx, pad && onLastRow ? padPx : 0);
        if (cy - marginPx < t) t = cy - marginPx;
        else if (bottom > t + viewH) t = bottom - viewH;
        return Math.max(0, Math.min(t, g.maxTop));
      };
      const anchor = win.pendingScrollAnchor;
      if (anchor) {
        win.pendingScrollAnchor = null;
        const el = anchor.atBottom ? null : win.lineEls?.get(anchor.line);
        const target = resolveScrollAnchor(anchor, {
          scrollTop: g.scrollTop,
          maxTop: g.maxTop,
          elOffsetTop: el ? el.offsetTop : null,
          userScrolled,
        });
        if (target !== null) setScroll(win, target, undefined);
      } else {
        const reflowed = !userScrolled && win.cursorWasVisible && contentH !== win.lastContentH;
        const follow = cursorMoved || (win.cursorWasVisible && (sizeChanged || reflowed));
        if (follow) setScroll(win, want(true), undefined);
      }
      cursorVisible = Math.abs(want(false) - g.scrollTop) < 1;
    }

    // Set cursor character - show space for special chars
    const ch = pos.col < lineText.length ? lineText[pos.col] : ' ';
    const text = (ch === '\t' || ch === '\n' || ch === '\r') ? ' ' : ch;
    const className = `cursor cursor-${shape} state-${state}`;
    if (cursor.className !== className) cursor.className = className;
    if (cursor.textContent !== text) cursor.textContent = text;
    if (buf.mixedFonts && geom.fontEl && typeof getComputedStyle === 'function') {
      const lineEl = win.lineEls.get(pos.line);
      const fontKey = `${epoch}|${lh}|${lineEl?.className ?? ''}|${geom.fontEl.tagName}|${geom.fontEl.className ?? ''}|${geom.fontEl.getAttribute?.('style') ?? ''}`;
      let font = win.cursorFontCache?.buf === buf && win.cursorFontCache.key === fontKey ? win.cursorFontCache : null;
      if (!font) {
        const cs = getComputedStyle(geom.fontEl);
        font = { buf, key: fontKey, family: cs.fontFamily, size: cs.fontSize, weight: cs.fontWeight, style: cs.fontStyle };
        win.cursorFontCache = font;
      }
      setStyle(cursor, 'font-family', font.family);
      setStyle(cursor, 'font-size', font.size);
      setStyle(cursor, 'font-weight', font.weight);
      setStyle(cursor, 'font-style', font.style);
    } else {
      win.cursorFontCache = null;
      setStyle(cursor, 'font-family', '');
      setStyle(cursor, 'font-size', '');
      setStyle(cursor, 'font-weight', '');
      setStyle(cursor, 'font-style', '');
    }
    setStyle(cursor, 'width', `${Math.max(w, 2)}px`);
    setStyle(cursor, 'height', `${chH}px`);
    setStyle(cursor, 'line-height', `${chH}px`);
    setStyle(cursor, 'transform', `translate(${cx}px, ${cy}px)`);
    win.cursorBox = { x: cx, y: cy, w: Math.max(w, 2), h: chH };
  }
  patch?.();

  win.cursorWasVisible = cursorVisible;
  win.lastContentH = contentH;
  win.scrollInfo = { top: g.scrollTop, height: contentH, viewH };
  win.lastPoint = newPoint;
  win.lastTextVersion = buf.textVersion;
  win.renderedBuffer = buf;
  return newPoint;
}

/** Build the rest of a window's lines (around the visible ones) once the browser is idle. */
function scheduleGrowRange(win) {
  if (win.growRange) return;
  win.growRange = 'pending';
  const grow = () => {
    if (win.growRange !== 'pending') return;
    win.growRange = 'now';
    scheduleRedisplay();
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(grow, { timeout: 300 });
  else setTimeout(grow, 50);
}

/** Cursor position in a wrapped buffer, measured from the laid-out line: { cx, cy, w, h, fontEl }. */
function wrappedCursorGeometry(win, buf, pos, lineText, tabWidth, gutterPx) {
  const { cw, lh } = viewMetrics(buf);
  const body = win.bodyEl;
  const lineEl = win.lineEls.get(pos.line);
  const fallback = () => {
    const geom = columnGeometry(win, buf, pos.line, pos.col, tabWidth);
    const h = lineEl?.isConnected ? (lineEl.getBoundingClientRect().height || lh) : lh;
    return { cx: gutterPx + geom.x, cy: lineEl?.isConnected ? lineEl.offsetTop : pos.line * lh, w: geom.w, h, fontEl: lineEl ?? null };
  };
  if (!lineEl?.isConnected) return fallback();
  const lt = lineEl.querySelector('.lt');
  if (!lt) return fallback();
  const bodyRect = win.geom?.rect ?? body.getBoundingClientRect();
  const scrollLeft = win.geom?.scrollLeft ?? body.scrollLeft;
  const scrollTop = win.geom?.scrollTop ?? body.scrollTop;
  const at = (rect, w, h, fontEl = null) => ({
    cx: rect.left - bodyRect.left + scrollLeft,
    cy: rect.top - bodyRect.top + scrollTop,
    w,
    h: h || lh,
    fontEl,
  });
  const domPos = domPosition(lt, pos.col, pos.col < lineText.length);
  if (!domPos) {
    // No real text, only display text (e.g. an agent's empty "❯ " input line): after it.
    if (lt.lastElementChild?.dataset.virtual) {
      const r = lt.lastElementChild.getBoundingClientRect();
      return at({ left: r.right, top: r.top }, cw, r.height || lh, lt);
    }
    const r = lt.getBoundingClientRect();
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(lt) : null;
    const inset = cs ? (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0) : 0;
    if (r.height) return at({ left: r.left + inset, top: r.top }, cw, r.height, lt);
    return fallback();
  }
  const fontEl = domPos.node.parentElement ?? lt;
  const range = document.createRange();
  range.setStart(domPos.node, domPos.offset);
  range.setEnd(domPos.node, domPos.offset);
  let insertRect = range.getBoundingClientRect();
  if (!insertRect.height && domPos.offset > 0) {
    range.setStart(domPos.node, domPos.offset - 1);
    range.setEnd(domPos.node, domPos.offset);
    const prev = range.getBoundingClientRect();
    if (prev.height) insertRect = { left: prev.right, top: prev.top, height: prev.height };
    range.setStart(domPos.node, domPos.offset);
  }
  if (pos.col >= lineText.length) return at(insertRect, cw, insertRect.height || lh, fontEl); // end of line: the insertion point
  const next = domPosition(lt, pos.col + 1, false);
  if (!next) return at(insertRect, cw, insertRect.height || lh, fontEl);
  range.setEnd(next.node, next.offset);
  // When a character wraps, getClientRects() can return several rects; the one with a
  // width is where the character actually appears.
  const rects = range.getClientRects();
  if (!rects.length) return at(insertRect, cw, insertRect.height || lh, fontEl);
  let charRect = null;
  for (const r of rects) if (r.width > 0) { charRect = r; break; }
  charRect ??= rects[rects.length - 1];
  return at(charRect, charRect.width || cw, charRect.height || insertRect.height || lh, fontEl);
}

/**
 * Screen rectangle of the cursor in `win`, for positioning the input element. Computed
 * from this frame's measurements, so it doesn't make the browser lay out the page again.
 */
export function cursorClientRect(win) {
  const box = win.cursorBox;
  const g = win.geom;
  if (!box || !g) return win.cursorEl?.getBoundingClientRect() ?? null;
  const left = g.rect.left + box.x - g.scrollLeft;
  const top = g.rect.top + box.y - g.scrollTop;
  return { left, top, width: box.w, height: box.h, right: left + box.w, bottom: top + box.h };
}

/** Where a window is scrolled: { top, height, viewH } (px), from its last redisplay. */
/**
 * Scroll `win` by `lines` (negative: up) at its next redisplay, e.g. to keep showing the
 * same text after lines above it were deleted. Not a user scroll: point isn't moved into view.
 */
export function scrollViewBy(win, lines) {
  win.pendingScrollLines = (win.pendingScrollLines ?? 0) + lines;
}

export function viewScrollInfo(win) {
  return win.scrollInfo ?? null;
}

/** Number of fully visible lines in a window. */
export function visibleLineCount(win) {
  const { lh } = viewMetrics(win.buffer);
  // The last redisplay's measurement, if any (reading the DOM could force a layout).
  return Math.max(1, Math.floor((win.geom?.viewH ?? win.bodyEl?.clientHeight ?? lh) / lh));
}
