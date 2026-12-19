// node --test src/core/sidebar.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { getBufferCreate } from './buffer.js';
import { initWindows } from './window.js';
import {
  defineSidebar, refreshSidebar, sidebarBuffer, showSidebar, hideSidebar, isSidebarVisible,
} from './sidebar.js';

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

test('exclusive sidebars close each other symmetrically on the same side only', async () => {
  const scratch = getBufferCreate('*test-main*');
  initWindows(null, scratch);

  defineSidebar('left-a', { side: 'left', render: () => ['A'] });
  defineSidebar('left-b', { side: 'left', exclusive: true, render: () => ['B'] });
  defineSidebar('right-c', { side: 'right', render: () => ['C'] });

  await showSidebar('left-a', { select: false });
  await showSidebar('right-c', { select: false });
  assert.equal(isSidebarVisible('left-a'), true);
  assert.equal(isSidebarVisible('right-c'), true);

  // Opening an exclusive left sidebar closes the other left sidebar, keeping the right one.
  await showSidebar('left-b', { select: false });
  assert.equal(isSidebarVisible('left-b'), true);
  assert.equal(isSidebarVisible('left-a'), false);
  assert.equal(isSidebarVisible('right-c'), true);

  // Symmetric: opening left-a again closes the exclusive left-b.
  await showSidebar('left-a', { select: false });
  assert.equal(isSidebarVisible('left-a'), true);
  assert.equal(isSidebarVisible('left-b'), false);
  assert.equal(isSidebarVisible('right-c'), true);

  hideSidebar('left-a');
  hideSidebar('right-c');
});
