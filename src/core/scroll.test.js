// node --test src/core/scroll.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { resolveScrollAnchor } from './view.js';

test('resolveScrollAnchor follows bottom when user stays at bottom', () => {
  const target = resolveScrollAnchor(
    { atBottom: true, capturedScrollTop: 1000 },
    { scrollTop: 1000, maxTop: 1040, elOffsetTop: null, userScrolled: false },
  );
  assert.equal(target, 1040);
});

test('resolveScrollAnchor does not yank back to bottom if user scrolled up between frames', () => {
  const target = resolveScrollAnchor(
    { atBottom: true, capturedScrollTop: 1000 },
    { scrollTop: 940, maxTop: 1040, elOffsetTop: null, userScrolled: true },
  );
  assert.equal(target, null);

  // Even without userScrolled flag (e.g. momentum/race), moving up cancels bottom follow.
  const target2 = resolveScrollAnchor(
    { atBottom: true, capturedScrollTop: 1000 },
    { scrollTop: 995, maxTop: 1040, elOffsetTop: null, userScrolled: false },
  );
  assert.equal(target2, null);
});

test('resolveScrollAnchor keeps anchored position stable on tail appends while scrolling', () => {
  // User scrolled up from 600 to 520 between capture and render; anchored line did not move.
  const target = resolveScrollAnchor(
    { atBottom: false, line: 40, pixelOffset: -5, capturedElTop: 595, capturedScrollTop: 600 },
    { scrollTop: 520, maxTop: 2000, elOffsetTop: 595, userScrolled: true },
  );
  assert.equal(target, null);
});

test('resolveScrollAnchor applies reflow delta on top of user scroll when lines above expand', () => {
  // User scrolled up by 80px (600 -> 520) AND a block above grew by 120px (595 -> 715).
  const target = resolveScrollAnchor(
    { atBottom: false, line: 40, pixelOffset: -5, capturedElTop: 595, capturedScrollTop: 600 },
    { scrollTop: 520, maxTop: 2000, elOffsetTop: 715, userScrolled: true },
  );
  assert.equal(target, 640);
});

test('resolveScrollAnchor clamps reflow delta to [0, maxTop] and handles shrinking content at bottom', () => {
  // Content shrank below capturedScrollTop; user is still at the new bottom.
  const target = resolveScrollAnchor(
    { atBottom: true, capturedScrollTop: 1000 },
    { scrollTop: 900, maxTop: 900, elOffsetTop: null, userScrolled: false },
  );
  assert.equal(target, 900);

  // Reflow above shifts anchored line up past 0.
  const clamped = resolveScrollAnchor(
    { atBottom: false, line: 5, pixelOffset: 0, capturedElTop: 200, capturedScrollTop: 50 },
    { scrollTop: 50, maxTop: 500, elOffsetTop: 20, userScrolled: false },
  );
  assert.equal(clamped, 0);
});
