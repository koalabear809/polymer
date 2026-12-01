// Files dragged in from the OS file manager. Tauri takes over native drag and drop (the
// webview gets no paths), so it reports drops as tauri://drag-* events carrying the paths
// and the pointer position (physical pixels). The window under the pointer gets the files:
// its buffer's onDropFiles(paths, win) if it has one (agent prompts), otherwise each file
// is visited in that window (a directory opens in dired).

import { windowList, selectWindow } from '../core/window.js';
import { normalizePath } from '../core/files.js';
import { reportError } from '../core/command-loop.js';
import { message } from '../core/echo.js';
import { openFile } from './files.js';

const T = globalThis.__TAURI__;

/** The editor window under a drop position (physical pixels from Tauri), or null. */
function windowAt(position) {
  if (!position) return null;
  const dpr = window.devicePixelRatio || 1;
  const el = document.elementFromPoint(position.x / dpr, position.y / dpr);
  return el ? windowList().find((w) => w.el?.contains(el)) ?? null : null;
}

let highlighted = null;
function highlight(win) {
  if (highlighted === win) return;
  highlighted?.el?.classList.remove('drop-target');
  highlighted = win;
  win?.el?.classList.add('drop-target');
}

async function dropFiles(win, paths) {
  selectWindow(win);
  if (win.buffer?.onDropFiles) return win.buffer.onDropFiles(paths, win);
  // Visit each in turn (the last one ends up shown); one that fails doesn't stop the rest.
  let opened = 0;
  for (const path of paths) {
    try { await openFile(path); opened++; } catch (e) { reportError(e); }
  }
  if (opened > 1) message(`Opened ${opened} files`);
}

if (T?.event) {
  const { listen } = T.event;
  listen('tauri://drag-enter', (e) => highlight(windowAt(e.payload?.position)));
  listen('tauri://drag-over', (e) => highlight(windowAt(e.payload?.position)));
  listen('tauri://drag-leave', () => highlight(null));
  listen('tauri://drag-drop', (e) => {
    highlight(null);
    const paths = (e.payload?.paths ?? []).map(normalizePath);
    const win = windowAt(e.payload?.position);
    if (!paths.length) return;
    if (!win) { message('Drop files on a window'); return; }
    dropFiles(win, paths).catch(reportError);
  });
}
