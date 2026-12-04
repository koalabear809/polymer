// Commenting: the gc operator (gcc for lines) and comment-line-or-region (Cmd-/).

import { defcommand, defvar, getVarOr } from '../core/registry.js';
import { modeChain } from '../core/modes.js';
import { PolymerError } from '../core/errors.js';
import {
  cur, prefix, defoperator, lineRange, firstNonBlank, visualRange, exitVisual, markRepeatable,
  clampNormal,
} from './core.js';
import { modeCommentSyntax, toggleCommentLines } from './comment-lines.js';

defvar('comment-start', null, { doc: 'String that starts a comment. When null, the major mode decides.' });
defvar('comment-end', '', { doc: 'String that ends a comment, used when comment-start is set.' });

function commentSyntax(b) {
  const start = getVarOr('comment-start', null, b);
  if (start) return { start, end: getVarOr('comment-end', '', b) };
  for (const m of modeChain(b.mode)) {
    const syntax = modeCommentSyntax(m.name);
    if (syntax) return syntax;
  }
  throw new PolymerError('user-error', `No comment syntax for ${b.mode}`);
}

/** Toggle comments on every line a range touches. */
function toggleRange(b, range) {
  const syntax = commentSyntax(b);
  let s = range.startLine;
  let e = range.endLine;
  if (range.type === 'char') {
    s = b.lineAt(range.from);
    e = b.lineAt(Math.max(range.from, range.to - 1));
  }
  const lines = [];
  for (let l = s; l <= e; l++) lines.push(b.lineText(l));
  const out = toggleCommentLines(lines, syntax);
  // Bottom up, and only the changed lines, so markers elsewhere stay put.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (out[i] !== lines[i]) b.replaceText(b.lineStart(s + i), b.lineEnd(s + i), out[i]);
  }
  return s;
}

// gcc: `c` while gc is pending means "this line".
defoperator('vim-comment', { doc: 'Comment or uncomment lines (gc).', lineCommand: 'vim-change' }, (range, { buf }) => {
  const s = toggleRange(buf, range);
  buf.goto(firstNonBlank(buf, s));
});

defcommand('comment-line-or-region', { doc: 'Comment or uncomment the selected lines, or [count] lines from point.' }, () => {
  const b = cur();
  if (b.state === 'visual') {
    const range = visualRange(b);
    exitVisual(b);
    b.goto(firstNonBlank(b, toggleRange(b, range)));
  } else {
    const line = b.lineAt();
    const { col } = b.posAt(b.point.pos);
    const before = b.lineText(line);
    toggleRange(b, lineRange(b, line, Math.min(b.lineCount - 1, line + (prefix.count ?? 1) - 1)));
    // Keep point on the same character of the line.
    const after = b.lineText(line);
    const shift = col >= /^[ \t]*/.exec(before)[0].length ? after.length - before.length : 0;
    const { end } = commentSyntax(b);
    const delta = end ? Math.sign(shift) * (Math.abs(shift) - end.length - 1) : shift;
    b.goto(b.lineStart(line) + Math.max(0, Math.min(after.length, col + delta)));
    if (b.state === 'normal') clampNormal(b);
  }
});
markRepeatable('comment-line-or-region');
