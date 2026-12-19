// Markdown -> display lines for agent buffers.
//
// renderMarkdown(text, opts) returns [{ text, decos, lineFace? }]: the text with the markup
// removed (**bold** -> bold, "## H" -> H, "- x" -> "• x", tables drawn with box characters,
// ...) and decorations ({ from, to, face, url? }) that style what the markup meant. The
// source stays Markdown (transcripts save it as is); this only shapes what is displayed.
//
// It re-parses the whole message each time, so streaming needs no special care: markup
// whose closing half hasn't arrived yet is simply shown as typed until it does.

import { charWidth } from '../core/width.js';

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const BULLET = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})([.)])\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const BULLETS = ['•', '◦', '▪'];

// ---------------------------------------------------------------------------
// Inline: `code`, **bold**, *italic*, ~~strike~~, [links](url), <autolinks>, \escapes

const isSpace = (c) => c === undefined || /\s/.test(c);
const isWord = (c) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);

/** Index just past the code span opening at i (a run of backticks), or -1 if unclosed. */
function codeSpanEnd(s, i) {
  let n = 0;
  while (s[i + n] === '`') n++;
  const tick = '`'.repeat(n);
  for (let j = s.indexOf(tick, i + n); j >= 0; j = s.indexOf(tick, j + 1)) {
    let m = 0;
    while (s[j + m] === '`') m++;
    if (m === n) return j + n;
    j += m - 1;
  }
  return -1;
}

/** Index of the delimiter closing one opened at i (delim is *, _, **, __ or ~~), or -1. */
function findCloser(s, i, delim) {
  const d = delim.length;
  const c = delim[0];
  for (let j = i + d + 1; j <= s.length - d; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (s[j] === '`') { const e = codeSpanEnd(s, j); if (e > 0) { j = e - 1; continue; } }
    if (!s.startsWith(delim, j) || isSpace(s[j - 1])) continue;
    if (d === 1) {
      // A single * or _ must not be half of a ** / __ pair.
      if (s[j + 1] === c || s[j - 1] === c) { while (s[j + 1] === c) j++; continue; }
    } else if (s[j + d] === c && s[j + d + 1] !== c) {
      continue; // "***": let the outer single delimiter take the last one
    }
    if (c === '_' && isWord(s[j + d])) continue; // snake_case is not emphasis
    return j;
  }
  return -1;
}

/** Parse inline markup: { text, decos }. */
export function renderInline(src) {
  let text = '';
  const decos = [];
  const nest = (inner, face, extra) => {
    const r = renderInline(inner);
    const from = text.length;
    for (const d of r.decos) decos.push({ ...d, from: d.from + from, to: d.to + from });
    text += r.text;
    decos.push({ from, to: text.length, face, ...extra });
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && /[!-/:-@[-`{-~]/.test(src[i + 1] ?? '')) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = codeSpanEnd(src, i);
      if (end > 0) {
        let n = 0;
        while (src[i + n] === '`') n++;
        let code = src.slice(i + n, end - n);
        if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
        decos.push({ from: text.length, to: text.length + code.length, face: 'agent-code' });
        text += code;
        i = end;
        continue;
      }
      while (src[i] === '`') text += src[i++];
      continue;
    }
    if (ch === '[' || (ch === '!' && src[i + 1] === '[')) {
      const m = /^!?\[((?:\\.|[^\]\\])*)\]\(\s*<?([^)\s>]*)>?(?:\s+["'(][^)]*["')])?\s*\)/.exec(src.slice(i));
      if (m) {
        const image = ch === '!';
        // Images keep a text label (the picture itself is shown below the line by the caller).
        nest(image ? `[image: ${m[1] || m[2]}]` : (m[1] || m[2]), 'agent-link', { url: m[2], ...(image ? { picture: true, alt: m[1] } : {}) });
        i += m[0].length;
        continue;
      }
    }
    if (ch === '<') {
      const m = /^<((?:https?|mailto|file):[^\s<>]+)>/.exec(src.slice(i));
      if (m) {
        decos.push({ from: text.length, to: text.length + m[1].length, face: 'agent-link', url: m[1] });
        text += m[1];
        i += m[0].length;
        continue;
      }
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      let run = 0;
      while (src[i + run] === ch) run++;
      const opensOk = !isSpace(src[i + run]) && !(ch === '_' && isWord(src[i - 1]));
      if (opensOk) {
        // Try the longest sensible delimiter first: ** before *, and ~~ only (no single ~).
        const tries = ch === '~' ? (run >= 2 ? ['~~'] : []) : run >= 2 ? [ch + ch, ch] : [ch];
        let done = false;
        for (const delim of tries) {
          const j = findCloser(src, i, delim);
          if (j < 0) continue;
          const face = ch === '~' ? 'agent-strike' : delim.length === 2 ? 'agent-bold' : 'agent-italic';
          nest(src.slice(i + delim.length, j), face);
          i = j + delim.length;
          done = true;
          break;
        }
        if (done) continue;
      }
      text += src.slice(i, i + run);
      i += run;
      continue;
    }
    text += ch;
    i++;
  }
  return { text, decos };
}

// ---------------------------------------------------------------------------
// Tables

/** Split a table row into cell sources (pipes inside code spans or escaped don't split). */
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (s[i] === '`') {
      const e = codeSpanEnd(s, i);
      if (e > 0) { cur += s.slice(i, e); i = e - 1; continue; }
    }
    if (s[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter() : null;

/**
 * The characters of s as the eye sees them: [{ i, len, w }] (offset, UTF-16 length, cells).
 * An emoji sequence (✅, ⚠️, 👍🏽, ...) is one glyph two cells wide.
 */
function glyphs(s) {
  const parts = segmenter ? [...segmenter.segment(s)].map((g) => [g.index, g.segment]) : [];
  if (!segmenter) for (let i = 0; i < s.length;) { const ch = String.fromCodePoint(s.codePointAt(i)); parts.push([i, ch]); i += ch.length; }
  return parts.map(([i, g]) => {
    let w = 0;
    for (const ch of g) w = Math.max(w, charWidth(ch.codePointAt(0)));
    if (/[️‍⃣]|[\u{1F3FB}-\u{1F3FF}]/u.test(g)) w = 2;
    return { i, len: g.length, w };
  });
}

/** Display width of s in cells. */
const displayWidth = (s) => glyphs(s).reduce((n, g) => n + g.w, 0);

/**
 * Break `text` into lines at most `width` cells wide: [[from, to]] ranges. Breaks at spaces
 * (dropped), after / \ and -, and anywhere inside a word too long for a line.
 */
function wrapRanges(text, width) {
  const gs = glyphs(text);
  const at = (g) => (g < gs.length ? gs[g].i : text.length);
  const out = [];
  let g = 0;
  while (g < gs.length) {
    while (g < gs.length && text[at(g)] === ' ') g++;
    if (g >= gs.length) break;
    const start = g;
    let w = 0;
    let brk = -1; // where to end the line if the next glyph doesn't fit
    while (g < gs.length && (w + gs[g].w <= width || g === start)) {
      w += gs[g].w;
      g++;
      if (g < gs.length && (text[at(g)] === ' ' || /[/\-]/.test(text[at(g - 1)]))) brk = g;
    }
    const end = g >= gs.length || text[at(g)] === ' ' || brk <= start ? g : brk;
    out.push([at(start), at(end)]);
    g = end;
  }
  return out.length ? out : [[0, 0]];
}

/**
 * Column widths that fit in `room` cells, or null if 3 cells a column won't. Each column
 * first gets room for its longest word, so short columns aren't broken mid-word (when even
 * that doesn't fit, they start from nothing). What's left goes first to the columns that
 * need least to be whole; the rest share evenly.
 */
function fitWidths(natural, words, room) {
  const sum = (a) => a.reduce((s, w) => s + w, 0);
  if (sum(natural) <= room) return natural;
  if (room < natural.length * 3) return null;
  let widths = natural.map((w, k) => Math.max(Math.min(3, w), Math.min(w, words[k])));
  if (sum(widths) > room) widths = natural.map(() => 0);
  let left = room - sum(widths);
  const need = (k) => natural[k] - widths[k];
  const rest = natural.map((_, k) => k).filter((k) => need(k) > 0).sort((a, b) => need(a) - need(b));
  while (rest.length) {
    const share = Math.floor(left / rest.length);
    if (need(rest[0]) <= share) {
      left -= need(rest[0]);
      widths[rest[0]] = natural[rest[0]];
      rest.shift();
      continue;
    }
    const extra = left - share * rest.length;
    rest.forEach((k, idx) => { widths[k] += share + (idx >= rest.length - extra ? 1 : 0); });
    break;
  }
  return widths;
}

/**
 * Lines for a table, or null if it can't fit in `columns`. Cells too long for their column
 * wrap onto more lines; when any body row wraps, rows get a rule between them. Table lines
 * have the agent-table line face (rows as tall as the border characters, so they join up)
 * and wide glyphs the agent-wide face (exactly two cells, so emoji don't push borders out).
 */
function renderTable(rows, aligns, columns, tableId = 0) {
  const n = Math.max(aligns.length, ...rows.map((r) => r.length));
  const cells = rows.map((r) => Array.from({ length: n }, (_, k) => {
    const c = renderInline(r[k] ?? '');
    return { ...c, glyphs: glyphs(c.text) };
  }));
  const natural = Array.from({ length: n }, (_, k) => Math.max(1, ...cells.map((r) => displayWidth(r[k].text))));
  const words = Array.from({ length: n }, (_, k) => Math.max(1, ...cells.flatMap((r) => r[k].text.split(/\s+|(?<=[/\-])/).map(displayWidth))));
  const widths = columns ? fitWidths(natural, words, columns - (3 * n + 1)) : natural;
  if (!widths) return null;
  const line = (text, decos, table) => ({ text, decos, lineFace: 'agent-table', table });
  const border = (l, m, r) => {
    const text = l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r;
    return line(text, [{ from: 0, to: text.length, face: 'agent-table-border' }], {
      id: tableId, kind: 'border', colCount: n, rowCount: rows.length,
    });
  };
  // A row as display lines: each cell wrapped to its column, padded to the tallest cell.
  const row = (r, header, rowIndex) => {
    const wrapped = r.map((c, k) => wrapRanges(c.text, widths[k]));
    const height = Math.max(...wrapped.map((w) => w.length));
    const lines = [];
    for (let li = 0; li < height; li++) {
      let text = '│';
      const decos = [{ from: 0, to: 1, face: 'agent-table-border' }];
      const cols = [];
      r.forEach((c, k) => {
        const [s, e] = wrapped[k][li] ?? [0, 0];
        const part = c.text.slice(s, e);
        const room = widths[k] - displayWidth(part);
        const left = aligns[k] === 'right' ? room : aligns[k] === 'center' ? Math.floor(room / 2) : 0;
        const innerFrom = text.length;
        const contentFrom = innerFrom + 1;
        const at = contentFrom + left;
        for (const d of c.decos) {
          const from = Math.max(d.from, s);
          const to = Math.min(d.to, e);
          if (to > from) decos.push({ ...d, from: from - s + at, to: to - s + at });
        }
        for (const g of c.glyphs) {
          if (g.w === 2 && g.i >= s && g.i < e) decos.push({ from: g.i - s + at, to: g.i - s + at + g.len, face: 'agent-wide' });
        }
        if (header && part) decos.push({ from: at, to: at + part.length, face: 'agent-bold' });
        text += ` ${' '.repeat(left)}${part}${' '.repeat(room - left)} │`;
        const innerTo = text.length - 1;
        const contentTo = innerTo - 1;
        const textFrom = part ? at : contentFrom;
        const textTo = part ? at + part.length : contentFrom;
        cols.push({ innerFrom, innerTo, contentFrom, contentTo, textFrom, textTo });
        decos.push({ from: innerTo, to: text.length, face: 'agent-table-border' });
      });
      lines.push(line(text, decos, {
        id: tableId,
        kind: 'row',
        header,
        row: rowIndex,
        colCount: n,
        rowCount: rows.length,
        rowLine: li,
        rowHeight: height,
        rowStartOffset: li ? -li : 0,
        rowEndOffset: height - 1 - li,
        cols,
      }));
    }
    return lines;
  };
  const body = cells.slice(1).map((r, idx) => row(r, false, idx + 1));
  const ruled = body.some((r) => r.length > 1);
  return [
    border('┌', '┬', '┐'),
    ...row(cells[0], true, 0),
    border('├', '┼', '┤'),
    ...body.flatMap((r, k) => (ruled && k ? [border('├', '┼', '┤'), ...r] : r)),
    border('└', '┴', '┘'),
  ];
}

/**
 * Lines for a UI table: one buffer line per logical row (cells separated by `\t`), rendered
 * as a CSS grid by view.js so proportional fonts, inline code, links, and wrapping work
 * natively without ASCII box-drawing borders or space padding.
 */
function renderUiTable(rows, aligns, tableId = 0) {
  const n = Math.max(aligns.length, ...rows.map((r) => r.length));
  if (!n) return null;
  const cells = rows.map((r) => Array.from({ length: n }, (_, k) => renderInline(r[k] ?? '')));
  const natural = Array.from({ length: n }, (_, k) => Math.max(3, ...cells.map((r) => displayWidth(r[k].text))));
  const weights = natural.map((w) => Math.round((Math.max(4, Math.min(w, 52)) + 2.5) * 10) / 10);
  const gridTemplate = weights.map((w) => `minmax(0, ${w}fr)`).join(' ');
  const maxEm = Math.round(Math.max(16, natural.reduce((s, w) => s + Math.min(w, 60), 0) * 0.62 + n * 2.4) * 10) / 10;
  const maxWidth = `${maxEm}em`;

  return cells.map((r, rowIndex) => {
    const header = rowIndex === 0;
    let text = '';
    const decos = [];
    const cols = [];
    r.forEach((c, k) => {
      if (k > 0) text += '\t';
      const from = text.length;
      if (c.text.length) {
        for (const d of c.decos) decos.push({ ...d, from: d.from + from, to: d.to + from });
        text += c.text;
        const to = text.length;
        cols.push({
          innerFrom: from,
          innerTo: to,
          contentFrom: from,
          contentTo: to,
          textFrom: from,
          textTo: to,
          align: aligns[k] ?? 'left',
        });
      } else {
        // Keep a single space so every cell has a real buffer character (works cleanly with
        // normal-mode cursor clamping and cell navigation) while textFrom === textTo stays empty.
        text += ' ';
        const to = text.length;
        cols.push({
          innerFrom: from,
          innerTo: to,
          contentFrom: from,
          contentTo: to,
          textFrom: from,
          textTo: from,
          align: aligns[k] ?? 'left',
        });
      }
    });
    const lineFaces = ['agent-table-row'];
    if (header) lineFaces.push('agent-table-header');
    else lineFaces.push(rowIndex % 2 === 0 ? 'agent-table-even' : 'agent-table-odd');
    if (rowIndex === 0) lineFaces.push('agent-table-first');
    if (rowIndex === cells.length - 1) lineFaces.push('agent-table-last');
    return {
      text,
      decos,
      lineFace: lineFaces.join(' '),
      table: {
        id: tableId,
        kind: 'row',
        ui: true,
        header,
        row: rowIndex,
        colCount: n,
        rowCount: cells.length,
        rowLine: 0,
        rowHeight: 1,
        rowStartOffset: 0,
        rowEndOffset: 0,
        cols,
        gridTemplate,
        maxWidth,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Blocks

/**
 * Render a Markdown message.
 *   highlight(lang, code) -> Map(row -> decos) | null   syntax highlighting for fenced code
 *   columns                                              window width (rules, box tables)
 *   raw                                                  keep the markup; only add faces
 *   tableStyle                                           "box" (default) or "ui" (CSS grid rows)
 */
export function renderMarkdown(src, { highlight = () => null, columns = 80, raw = false, tableStyle = 'box' } = {}) {
  const lines = tidy(src);
  const out = [];
  // Blocks of different kinds (a heading and its text, a paragraph and the list or code
  // after it, ...) get a blank line between them even when the source has none, so a reply
  // doesn't read as one clump. A heading stays attached to what follows it.
  let prev = null;
  let blockId = 0;
  const emit = (kind, ...ls) => {
    if (!raw && prev && prev !== 'blank' && prev !== 'heading' && kind !== 'blank' && kind !== prev) out.push({ text: '', decos: [] });
    out.push(...ls);
    prev = kind;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];

    // Fenced code (an unclosed fence runs to the end: the rest is still streaming in).
    const open = FENCE.exec(l);
    if (open) {
      const marker = open[2];
      let j = i + 1;
      while (j < lines.length && !new RegExp(`^\\s*${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`).test(lines[j])) j++;
      const indent = open[1].length;
      const body = lines.slice(i + 1, j).map((x) => x.slice(Math.min(indent, /^\s*/.exec(x)[0].length)));
      const hl = open[3] ? highlight(open[3], body.join('\n')) : null;
      const label = raw ? l : open[3];
      const block = [{ text: label, decos: [{ from: 0, to: label.length, face: 'agent-dim' }], lineFace: 'agent-codeline agent-codeline-start' }];
      body.forEach((x, row) => block.push({ text: x, decos: hl?.get(row) ?? [], lineFace: 'agent-codeline' }));
      if (j < lines.length) {
        const close = raw ? lines[j] : '';
        block.push({ text: close, decos: [{ from: 0, to: close.length, face: 'agent-dim' }], lineFace: 'agent-codeline agent-codeline-end' });
      } else {
        block[block.length - 1].lineFace += ' agent-codeline-end';
      }
      emit(`code${++blockId}`, ...block);
      i = j;
      continue;
    }

    if (raw) {
      emit('raw', { ...rawLine(l), lineFace: 'agent-raw' });
      continue;
    }

    // Tables: a row of cells, then a |---|:--:| line.
    if (l.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('|') && splitRow(l).length === splitRow(lines[i + 1]).length) {
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'));
      const rows = [splitRow(l)];
      let j = i + 2;
      while (j < lines.length && lines[j].includes('|') && lines[j].trim()) rows.push(splitRow(lines[j++]));
      const tableId = blockId + 1;
      const table = tableStyle === 'ui' ? renderUiTable(rows, aligns, tableId) : renderTable(rows, aligns, columns, tableId);
      if (table) {
        emit(`table${++blockId}`, ...table);
        i = j - 1;
        continue;
      }
    }

    // Setext headings: a line underlined with === or ---.
    const next = lines[i + 1];
    if (l.trim() && next !== undefined && /^\s{0,3}(=+|-+)\s*$/.test(next) && !BULLET.test(l) && !QUOTE.test(l) && !HEADING.test(l) && !RULE.test(l) && !l.includes("|")) {
      emit('heading', heading(l.trim(), next.trim()[0] === '=' ? 1 : 2));
      i++;
      continue;
    }

    emit(lineKind(l, prev), blockLine(l, columns));
  }
  return out;
}

/** The kind of block a line outside code and tables belongs to (for spacing). */
function lineKind(l, prev) {
  if (!l.trim()) return 'blank';
  if (QUOTE.test(l)) return 'quote';
  if (HEADING.test(l)) return 'heading';
  if (RULE.test(l)) return 'rule';
  if (BULLET.test(l) || ORDERED.test(l)) return 'list';
  // Indented text under a list item continues it; unindented text after a list is a new
  // paragraph (agents often leave out the blank line before it).
  return prev === 'list' && /^\s+\S/.test(l) ? 'list' : 'text';
}

/** Lines with trailing space dropped and blank runs (outside code) collapsed; ends trimmed. */
function tidy(src) {
  const out = [];
  let fence = null;
  for (const l of src.split('\n')) {
    const f = FENCE.exec(l);
    if (fence ? new RegExp(`^\\s*\\${fence[0]}{${fence.length},}\\s*$`).test(l) : f) fence = fence ? null : f[2];
    if (fence) { out.push(l); continue; }
    if (!l.trim()) { if (out.length && out.at(-1) !== '') out.push(''); } else out.push(l.replace(/\s+$/, ''));
  }
  while (out.at(-1) === '') out.pop();
  while (out[0] === '') out.shift();
  return out;
}

function heading(src, level) {
  const r = renderInline(src);
  return { text: r.text, decos: [...r.decos, { from: 0, to: r.text.length, face: `agent-heading agent-h${level}` }] };
}

/** A line outside code and tables: heading, rule, quote, list item or paragraph text. */
function blockLine(l, columns, quoteDepth = 0) {
  const q = QUOTE.exec(l);
  if (q) return blockLine(q[1], columns, quoteDepth + 1);

  // Quote bars are drawn via CSS borders on the line (never as literal `│ ` text),
  // so quoted lines copy cleanly and stay crisp across wrapped lines in proportional fonts.
  const finish = (r) => {
    if (!quoteDepth) return clamp(r);
    const depth = Math.min(quoteDepth, 4);
    const lineFace = [r.lineFace, 'agent-quote-line', `agent-quote-depth-${depth}`].filter(Boolean).join(' ');
    return clamp({ ...r, lineFace });
  };

  const h = HEADING.exec(l);
  if (h) return finish(heading(h[2], h[1].length));
  if (RULE.test(l)) {
    const text = '─'.repeat(Math.max(3, Math.min(columns ?? 80, 120) - quoteDepth * 2));
    return finish({ text, decos: [{ from: 0, to: text.length, face: 'agent-rule' }] });
  }
  const b = BULLET.exec(l);
  const o = !b && ORDERED.exec(l);
  if (b || o) {
    const indent = (b ?? o)[1].replace(/\t/g, '    ');
    let marker = b ? BULLETS[Math.floor(indent.length / 2) % BULLETS.length] : `${o[2]}${o[3]}`;
    let body = b ? b[3] : o[4];
    let done = false;
    const t = TASK.exec(body);
    if (t) {
      done = t[1] !== ' ';
      marker = `${marker} ${done ? '☑' : '☐'}`;
      body = t[2];
    }
    const lead = `${indent}${marker} `;
    const r = renderInline(body);
    return finish({
      text: lead + r.text,
      decos: [
        { from: indent.length, to: indent.length + marker.length, face: 'agent-bullet' },
        ...(done ? [{ from: lead.length, to: lead.length + r.text.length, face: 'agent-done' }] : []),
        ...r.decos.map((d) => ({ ...d, from: d.from + lead.length, to: d.to + lead.length })),
      ],
    });
  }
  return finish(renderInline(l));
}

/** Decorations that ran "to the end of the line" (Infinity) end at the text's length. */
function clamp(line) {
  for (const d of line.decos) if (d.to === Infinity) d.to = line.text.length;
  return line;
}

/** Raw mode: the line as typed, with faces on headings, `code` and **bold**. */
function rawLine(l) {
  const decos = [];
  if (HEADING.test(l)) decos.push({ from: 0, to: l.length, face: 'agent-heading' });
  else {
    for (const m of l.matchAll(/`[^`]+`/g)) decos.push({ from: m.index, to: m.index + m[0].length, face: 'agent-code' });
    for (const m of l.matchAll(/\*\*[^*]+\*\*/g)) decos.push({ from: m.index, to: m.index + m[0].length, face: 'agent-bold' });
  }
  return { text: l, decos };
}
