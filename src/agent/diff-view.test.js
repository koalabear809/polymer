// node --test src/agent/diff-view.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { getVarOr } from '../core/registry.js';
import './agent.js';
import { buildSideBySideDiff } from './diff-view.js';

test('agent-diff-style defaults to "side-by-side"', () => {
  assert.equal(getVarOr('agent-diff-style', null, null), 'side-by-side');
});

test('buildSideBySideDiff aligns deletions and additions with surrounding context', () => {
  const oldText = ['line 1', 'line 2', 'line 3', 'old line', 'line 5', 'line 6', 'line 7'].join('\n');
  const newText = ['line 1', 'line 2', 'line 3', 'new line a', 'new line b', 'line 5', 'line 6', 'line 7'].join('\n');
  const diff = buildSideBySideDiff(oldText, newText, { context: 2 });

  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.deepEqual(diff.rows, [
    { kind: 'row', left: { kind: 'same', text: 'line 2' }, right: { kind: 'same', text: 'line 2' } },
    { kind: 'row', left: { kind: 'same', text: 'line 3' }, right: { kind: 'same', text: 'line 3' } },
    { kind: 'row', left: { kind: 'del', text: 'old line' }, right: { kind: 'add', text: 'new line a' } },
    { kind: 'row', left: { kind: 'empty', text: '' }, right: { kind: 'add', text: 'new line b' } },
    { kind: 'row', left: { kind: 'same', text: 'line 5' }, right: { kind: 'same', text: 'line 5' } },
    { kind: 'row', left: { kind: 'same', text: 'line 6' }, right: { kind: 'same', text: 'line 6' } },
  ]);
});

test('buildSideBySideDiff collapses unchanged gaps between separate hunks', () => {
  const base = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  const next = [...base];
  next[1] = 'LINE 2';
  next[10] = 'LINE 11';

  const diff = buildSideBySideDiff(base.join('\n'), next.join('\n'), { context: 1 });
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 2);
  assert.ok(diff.rows.some((r) => r.kind === 'hunk' && r.text.includes('6 unchanged lines')));
});

test('buildSideBySideDiff handles new files, deleted files, and identical text cleanly', () => {
  const created = buildSideBySideDiff(null, 'alpha\nbeta\n');
  assert.equal(created.added, 2);
  assert.equal(created.removed, 0);
  assert.equal(created.rows.length, 2);
  assert.equal(created.rows[0].left.kind, 'empty');
  assert.equal(created.rows[0].right.kind, 'add');

  const deleted = buildSideBySideDiff('alpha\nbeta\n', '');
  assert.equal(deleted.added, 0);
  assert.equal(deleted.removed, 2);
  assert.equal(deleted.rows.length, 2);
  assert.equal(deleted.rows[0].left.kind, 'del');
  assert.equal(deleted.rows[0].right.kind, 'empty');

  const same = buildSideBySideDiff('same\nlines', 'same\nlines');
  assert.deepEqual(same, { rows: [], added: 0, removed: 0 });
});
