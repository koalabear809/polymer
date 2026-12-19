// node --test src/agent/table.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { getBufferCreate } from '../core/buffer.js';
import { renderMarkdown } from './markdown.js';
import {
  tableCellAt, tableCellRange, tableCellText, moveTableCell, moveTableRow,
} from './agent.js';
import { enterVisual, visualRange, rangeText, exitVisual, vimState } from '../vim/core.js';

function makeTableBuffer(md, columns = 40) {
  const b = getBufferCreate(`*table-test-${Math.random().toString(36).slice(2)}*`);
  const item = { type: 'assistant', text: md };
  const lines = renderMarkdown(md, { columns });
  b.replaceText(0, b.length, lines.map((l) => l.text).join('\n'), { undo: false });
  b.agent = {
    meta: lines.map((l) => ({
      item,
      decos: l.decos,
      ...(l.lineFace ? { lineFace: l.lineFace } : {}),
      ...(l.table ? { table: l.table } : {}),
    })),
  };
  return { b, lines };
}

test('renderMarkdown attaches accurate table metadata for rows, borders, alignment, and wrapped cells', () => {
  const md = [
    '| Name | Count | Notes |',
    '|:-----|------:|:------|',
    '| Foo  | 42    | a very long wrapped cell value here |',
    '| Bar  | 7     | short |',
  ].join('\n');
  const { b, lines } = makeTableBuffer(md, 40);

  // Top border line
  assert.equal(lines[0].table.kind, 'border');
  // Header row (single line)
  assert.equal(lines[1].table.kind, 'row');
  assert.equal(lines[1].table.header, true);
  assert.equal(lines[1].table.rowHeight, 1);

  // First body row wraps Notes onto multiple lines
  const row1Start = lines.findIndex((l) => l.table?.kind === 'row' && l.table.row === 1);
  assert.ok(row1Start >= 0);
  const t1 = lines[row1Start].table;
  assert.ok(t1.rowHeight > 1, 'expected wrapped Notes cell to span multiple lines');
  assert.equal(t1.rowStartOffset, 0);
  assert.equal(t1.rowEndOffset, t1.rowHeight - 1);

  // Right-aligned number cell trimmed text is exact "42"
  const cCount = t1.cols[1];
  assert.equal(lines[row1Start].text.slice(cCount.textFrom, cCount.textTo), '42');
  // Inner range is padded slot between │ borders
  assert.equal(lines[row1Start].text[cCount.innerFrom - 1], '│');
  assert.equal(lines[row1Start].text[cCount.innerTo], '│');

  // Unwrapped cell text across wrapped lines joins cleanly with spaces
  const notesPos = b.offsetAt(row1Start, t1.cols[2].textFrom);
  assert.equal(tableCellText(b, notesPos), 'a very long wrapped cell value here');
});

test('tableCellRange handles single-line char ranges, multi-line block ranges, and outer cell slots', () => {
  const md = [
    '| Key | Description |',
    '|-----|-------------|',
    '| Foo | one two three four five six seven eight |',
    '| Bar | tiny |',
  ].join('\n');
  const { b, lines } = makeTableBuffer(md, 30);
  const row1 = lines.findIndex((l) => l.table?.kind === 'row' && l.table.row === 1);
  const fooPos = b.offsetAt(row1, lines[row1].table.cols[0].textFrom);
  const descPos = b.offsetAt(row1, lines[row1].table.cols[1].textFrom);

  // Single-line cell inside a multi-line row stays a clean char range ("Foo", no blank continuation line)
  const fooInner = tableCellRange(b, fooPos, true);
  assert.equal(fooInner.type, 'char');
  assert.equal(b.getText(fooInner.from, fooInner.to), 'Foo');

  // Outer cell spans full height of the logical row between borders
  const fooOuter = tableCellRange(b, fooPos, false);
  assert.equal(fooOuter.type, 'block');
  assert.equal(fooOuter.startLine, row1);
  assert.equal(fooOuter.endLine, row1 + lines[row1].table.rowHeight - 1);

  // Wrapped cell returns a block range matching visualRange(b) cleanly (no │ borders)
  const descInner = tableCellRange(b, descPos, true);
  assert.equal(descInner.type, 'block');
  enterVisual(b, 'block', descInner.anchor);
  vimState(b).visual.toEol = false;
  b.goto(descInner.point);
  const vr = visualRange(b);
  const yanked = rangeText(b, vr);
  exitVisual(b);
  assert.ok(!yanked.includes('│'), `expected no borders in block selection, got: ${JSON.stringify(yanked)}`);
  assert.equal(yanked.split('\n').map((s) => s.trim()).join(' '), 'one two three four five six seven eight');
});

test('moveTableCell wraps across rows and skips borders/continuations; moveTableRow preserves column', () => {
  const md = [
    '| A | B |',
    '|---|---|',
    '| 1 | a long wrapped second column value |',
    '| 2 | end |',
  ].join('\n');
  const { b, lines } = makeTableBuffer(md, 28);
  const headerLine = lines.findIndex((l) => l.table?.kind === 'row' && l.table.row === 0);
  const row1Line = lines.findIndex((l) => l.table?.kind === 'row' && l.table.row === 1);
  const row2Line = lines.findIndex((l) => l.table?.kind === 'row' && l.table.row === 2);

  // Start at header col 0 ("A")
  b.goto(b.offsetAt(headerLine, lines[headerLine].table.cols[0].textFrom));
  // Next cell -> "B"
  b.goto(moveTableCell(b, 1));
  assert.equal(tableCellText(b), 'B');
  // Next cell wraps to row 1 col 0 ("1")
  b.goto(moveTableCell(b, 1));
  assert.equal(tableCellText(b), '1');
  // Next cell -> wrapped col 1
  b.goto(moveTableCell(b, 1));
  assert.equal(tableCellText(b), 'a long wrapped second column value');
  // Next cell skips wrapped continuation lines -> row 2 col 0 ("2")
  b.goto(moveTableCell(b, 1));
  assert.equal(tableCellText(b), '2');
  // Next cell -> "end"
  b.goto(moveTableCell(b, 1));
  assert.equal(tableCellText(b), 'end');
  // Next cell wraps back to header col 0 ("A")
  b.goto(moveTableCell(b, 1));
  assert.equal(tableCellText(b), 'A');
  // Prev cell wraps back to last cell ("end")
  b.goto(moveTableCell(b, -1));
  assert.equal(tableCellText(b), 'end');

  // Row jumps preserve column index and skip borders/continuations
  assert.equal(b.lineAt(), row2Line);
  b.goto(moveTableRow(b, -1));
  assert.equal(b.lineAt(), row1Line);
  assert.equal(tableCellText(b), 'a long wrapped second column value');
  b.goto(moveTableRow(b, -1));
  assert.equal(b.lineAt(), headerLine);
  assert.equal(tableCellText(b), 'B');
  assert.equal(moveTableRow(b, -1), null);

  // Starting on top border jumps forward to first cell of header row
  b.goto(b.offsetAt(0, 2));
  assert.equal(tableCellAt(b).onBorder, true);
  b.goto(moveTableCell(b, 1));
  assert.equal(tableCellText(b), 'A');
});

test('wide emoji cells align visual block selection without including borders', () => {
  const md = [
    '| Status | Task |',
    '|--------|------|',
    '| ✅     | ship it today please |',
  ].join('\n');
  const { b, lines } = makeTableBuffer(md, 24);
  const row1 = lines.findIndex((l) => l.table?.kind === 'row' && l.table.row === 1);
  const statusPos = b.offsetAt(row1, lines[row1].table.cols[0].textFrom);
  const descPos = b.offsetAt(row1, lines[row1].table.cols[1].textFrom);

  assert.equal(tableCellText(b, statusPos), '✅');
  const descInner = tableCellRange(b, descPos, true);
  assert.equal(descInner.type, 'block');
  enterVisual(b, 'block', descInner.anchor);
  vimState(b).visual.toEol = false;
  b.goto(descInner.point);
  const yanked = rangeText(b, visualRange(b));
  exitVisual(b);
  assert.ok(!yanked.includes('│'));
  assert.equal(yanked.split('\n').map((s) => s.trim()).join(' '), 'ship it today please');
});
