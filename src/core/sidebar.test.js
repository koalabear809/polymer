// node --test src/core/sidebar.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { defineSidebar, refreshSidebar, sidebarBuffer } from './sidebar.js';

test('a refresh keeps the cursor where it is when the render finishes, not where it began', async () => {
  let finish;
  let slow = false;
  const items = ['a', 'b', 'c', 'd'].map((k) => ({ text: `  ${k}`, key: k }));
  defineSidebar('test-race', { render: () => (slow ? new Promise((r) => { finish = () => r(items); }) : items) });
  const b = sidebarBuffer('test-race');
  await refreshSidebar('test-race');
  b.goto(b.lineStart(1));

  slow = true;
  const refresh = refreshSidebar('test-race');
  b.goto(b.lineStart(2)); // j, while the render is still running
  finish();
  await refresh;
  assert.equal(b.lineAt(), 2);
});
