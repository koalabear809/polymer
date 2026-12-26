// Side-by-side diff computation and inline embed card for expanded edit tool calls.

import { abbreviateFileName } from '../core/files.js';
import { focusInput } from '../core/focus.js';

const MAX_LCS_CELLS = 200_000;

function splitDiffLines(text) {
  if (text === null || text === undefined || text === '') return [];
  return String(text).split('\n');
}

function lcsOps(a, b) {
  const m = a.length;
  const n = b.length;
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[row + j] = dp[nextRow + j + 1] + 1;
      else dp[row + j] = Math.max(dp[nextRow + j], dp[row + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ kind: 'del', text: a[i] });
      i++;
    } else {
      ops.push({ kind: 'add', text: b[j] });
      j++;
    }
  }
  while (i < m) ops.push({ kind: 'del', text: a[i++] });
  while (j < n) ops.push({ kind: 'add', text: b[j++] });
  return ops;
}

function pairOps(ops) {
  const rows = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].kind === 'same') {
      const text = ops[i].text;
      rows.push({ kind: 'row', left: { kind: 'same', text }, right: { kind: 'same', text } });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < ops.length && ops[i].kind === 'del') dels.push(ops[i++].text);
    while (i < ops.length && ops[i].kind === 'add') adds.push(ops[i++].text);
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      rows.push({
        kind: 'row',
        left: k < dels.length ? { kind: 'del', text: dels[k] } : { kind: 'empty', text: '' },
        right: k < adds.length ? { kind: 'add', text: adds[k] } : { kind: 'empty', text: '' },
      });
    }
  }
  return rows;
}

function collapseUnchanged(ops, context) {
  const out = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].kind !== 'same') {
      out.push(ops[i++]);
      continue;
    }
    let j = i;
    while (j < ops.length && ops[j].kind === 'same') j++;
    const run = j - i;
    if (run > context * 2) {
      for (let k = 0; k < context; k++) out.push(ops[i + k]);
      out.push({ kind: 'hunk', count: run - context * 2 });
      for (let k = j - context; k < j; k++) out.push(ops[k]);
    } else {
      for (let k = i; k < j; k++) out.push(ops[k]);
    }
    i = j;
  }
  return out;
}

/**
 * Compute aligned side-by-side diff rows for oldText -> newText.
 * Returns `{ rows, added, removed }` where each row is either:
 *   { kind: 'hunk', text }
 *   { kind: 'row', left: { kind: 'same'|'del'|'empty', text }, right: { kind: 'same'|'add'|'empty', text } }
 */
export function buildSideBySideDiff(oldText, newText, { context = 2 } = {}) {
  let a = splitDiffLines(oldText);
  let b = splitDiffLines(newText);

  // Drop the trailing empty element created by a final newline on brand-new or deleted files.
  if (!a.length && b.length && b.at(-1) === '') b = b.slice(0, -1);
  if (!b.length && a.length && a.at(-1) === '') a = a.slice(0, -1);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  if (!aMid.length && !bMid.length) {
    return { rows: [], added: 0, removed: 0 };
  }

  let midOps;
  if (aMid.length * bMid.length <= MAX_LCS_CELLS) {
    midOps = lcsOps(aMid, bMid);
  } else {
    midOps = [
      ...aMid.map((text) => ({ kind: 'del', text })),
      ...bMid.map((text) => ({ kind: 'add', text })),
    ];
  }

  let added = 0;
  let removed = 0;
  for (const op of midOps) {
    if (op.kind === 'add') added++;
    else if (op.kind === 'del') removed++;
  }

  const lead = prefix > 0 && context > 0 ? a.slice(Math.max(0, prefix - context), prefix).map((text) => ({ kind: 'same', text })) : [];
  const tail = suffix > 0 && context > 0 ? a.slice(a.length - suffix, a.length - suffix + context).map((text) => ({ kind: 'same', text })) : [];
  const collapsed = collapseUnchanged(midOps, context);

  const rows = [];
  let pending = [];
  const flush = () => {
    if (!pending.length) return;
    rows.push(...pairOps(pending));
    pending = [];
  };

  for (const op of [...lead, ...collapsed, ...tail]) {
    if (op.kind === 'hunk') {
      flush();
      rows.push({ kind: 'hunk', text: `… ${op.count} unchanged ${op.count === 1 ? 'line' : 'lines'} …` });
    } else {
      pending.push(op);
    }
  }
  flush();

  return { rows, added, removed };
}

function makeButton(label, title, onClick, className = 'agent-app-btn') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function makeSideCell(cell, side) {
  const el = document.createElement('div');
  el.className = `agent-diff-cell agent-diff-${side} agent-diff-kind-${cell.kind}`;
  const sign = document.createElement('span');
  sign.className = 'agent-diff-sign';
  sign.textContent = cell.kind === 'del' ? '−' : cell.kind === 'add' ? '+' : ' ';
  const code = document.createElement('span');
  code.className = 'agent-diff-code';
  code.textContent = cell.text;
  el.append(sign, code);
  return el;
}

function renderDiffCard(card, diff, { maxLines, expanded, onOpenFile, onToggleStyle, onExpandAll }) {
  const computed = buildSideBySideDiff(diff.oldText, diff.newText);
  const pathText = diff.path ? abbreviateFileName(diff.path) : '';

  const bar = document.createElement('div');
  bar.className = 'agent-app-toolbar agent-diff-toolbar';

  const left = document.createElement('div');
  left.className = 'agent-app-toolbar-left';
  const badge = document.createElement('span');
  badge.className = 'agent-app-badge agent-diff-badge';
  badge.textContent = 'DIFF';
  left.append(badge);

  if (pathText) {
    if (onOpenFile) {
      const fileBtn = makeButton(pathText, `Open ${pathText}`, () => {
        onOpenFile(diff.path);
      }, 'agent-diff-path');
      left.append(fileBtn);
    } else {
      const fileEl = document.createElement('span');
      fileEl.className = 'agent-diff-path';
      fileEl.textContent = pathText;
      left.append(fileEl);
    }
  }

  if (computed.added || computed.removed) {
    const stats = document.createElement('span');
    stats.className = 'agent-diff-stats';
    if (computed.added) {
      const a = document.createElement('span');
      a.className = 'agent-diff-stat-add';
      a.textContent = `+${computed.added}`;
      stats.append(a);
    }
    if (computed.removed) {
      const r = document.createElement('span');
      r.className = 'agent-diff-stat-del';
      r.textContent = `-${computed.removed}`;
      stats.append(r);
    }
    left.append(stats);
  }

  const right = document.createElement('div');
  right.className = 'agent-app-toolbar-right';
  if (onToggleStyle) {
    right.append(makeButton('≡', 'Switch to unified diff', () => {
      onToggleStyle();
      focusInput();
    }));
  }
  bar.append(left, right);

  const grid = document.createElement('div');
  grid.className = 'agent-diff-sbs';

  if (!computed.rows.length) {
    const empty = document.createElement('div');
    empty.className = 'agent-diff-empty';
    empty.textContent = 'No changes';
    grid.append(empty);
  } else {
    const limit = expanded || !maxLines ? computed.rows.length : maxLines;
    const shown = computed.rows.slice(0, limit);
    for (const row of shown) {
      if (row.kind === 'hunk') {
        const sep = document.createElement('div');
        sep.className = 'agent-diff-hunk';
        sep.textContent = row.text;
        grid.append(sep);
      } else {
        grid.append(makeSideCell(row.left, 'left'), makeSideCell(row.right, 'right'));
      }
    }
    if (computed.rows.length > limit) {
      const remaining = computed.rows.length - limit;
      const more = makeButton(
        `… ${remaining} more ${remaining === 1 ? 'line' : 'lines'} (show all)`,
        'Show all diff lines',
        () => {
          onExpandAll();
          focusInput();
        },
        'agent-diff-more',
      );
      grid.append(more);
    }
  }

  card.replaceChildren(bar, grid);
}

/** Decorator payload `{ key, build, update, destroy }` for an inline side-by-side diff card. */
export function buildDiffEmbed(diff, { key, maxLines = 40, onOpenFile, onToggleStyle } = {}) {
  const sig = () => `${diff.path ?? ''}\0${diff.oldText ?? ''}\0${diff.newText ?? ''}\0${maxLines}`;
  return {
    key,
    build() {
      const card = document.createElement('div');
      card.className = 'agent-app-card agent-diff-card';
      card.pmExpanded = false;
      const redraw = () => renderDiffCard(card, diff, {
        maxLines,
        expanded: card.pmExpanded,
        onOpenFile,
        onToggleStyle,
        onExpandAll: () => {
          card.pmExpanded = true;
          redraw();
        },
      });
      card.pmSig = sig();
      redraw();
      return card;
    },
    update(el) {
      const nextSig = sig();
      if (el.pmSig === nextSig) return;
      el.pmSig = nextSig;
      const redraw = () => renderDiffCard(el, diff, {
        maxLines,
        expanded: !!el.pmExpanded,
        onOpenFile,
        onToggleStyle,
        onExpandAll: () => {
          el.pmExpanded = true;
          redraw();
        },
      });
      redraw();
    },
    destroy() {},
  };
}
