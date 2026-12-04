// node --test src/vim/comment-lines.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modeCommentSyntax, toggleCommentLines } from './comment-lines.js';

const js = modeCommentSyntax('js-mode');
const css = modeCommentSyntax('css-mode');

test('comments at the smallest indentation, skipping blank lines, and back', () => {
  const src = ['  if (a) {', '', '    b();', '  }'];
  const out = ['  // if (a) {', '', '  //   b();', '  // }'];
  assert.deepEqual(toggleCommentLines(src, js), out);
  assert.deepEqual(toggleCommentLines(out, js), src);
});

test('a partly commented selection gets commented again', () => {
  assert.deepEqual(toggleCommentLines(['// a', 'b'], js), ['// // a', '// b']);
});

test('uncomments without the space after the delimiter', () => {
  assert.deepEqual(toggleCommentLines(['\t//a'], js), ['\ta']);
});

test('delimiter pairs', () => {
  const out = toggleCommentLines(['  color: red;'], css);
  assert.deepEqual(out, ['  /* color: red; */']);
  assert.deepEqual(toggleCommentLines(out, css), ['  color: red;']);
});
