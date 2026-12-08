// The built-in web browser: web pages and app previews in editor windows.
//
//   SPC o w   browse             open a URL (or search) in a browser buffer
//   SPC o p   browser-preview    open your app (a local development server) beside the code
//
// In a browser buffer: o go to a URL, O in a new browser buffer, r reload, H / L back /
// forward, j / k scroll, C-d / C-u half a page, g g / G top / bottom, i give the page the
// whole keyboard, ESC come back (twice quickly if the page uses ESC), y copy the URL, x
// open it in the system browser, + / - / 0 zoom, q quit.
//
// Clicking a page doesn't take the keyboard from the editor (macOS: browser_keys.rs):
// bindings keep working unless a text field in the page has the focus, and even then
// Control and Command chords come back.
//
// A page is a native webview (src-tauri/src/browser.rs) laid over the window's body, so
// it sits above everything the editor draws: it is moved to follow the window, and hidden
// while a popup needs the space. One buffer has one page; if two windows show it, the
// selected one gets it. macOS and Windows only: elsewhere URLs open in the system browser.

import { defcommand, defvar, getVarOr, addHook } from '../core/registry.js';
import { defineMajorMode, setMajorMode } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, generateNewBufferName, currentBuffer, renameBuffer, bufferList } from '../core/buffer.js';
import { selectedWindow, selectWindow, windowList, splitWindow, setWindowBuffer } from '../core/window.js';
import { readString } from '../core/helm/helm.js';
import { message } from '../core/echo.js';
import { writeClipboardText } from '../core/clipboard.js';
import { openExternal } from '../core/open-external.js';
import { PolymerError } from '../core/errors.js';
import { invoke, isTauri, createChannel } from '../core/host.js';
import { onRedisplay, scheduleRedisplay } from '../core/redisplay.js';
import { focusInput } from '../core/focus.js';
import { reportError } from '../core/command-loop.js';
import { normalizeUrl } from './url.js';

defvar('browser-search-url', 'https://duckduckgo.com/?q=%s', { doc: 'Where the URL prompt sends text that isn\'t an address; %s is the query.' });
defvar('browser-preview-url', 'http://localhost:3000', { doc: 'The address browser-preview offers: your app\'s development server. Set it per project as needed.' });
defvar('browser-scroll-step', 60, { doc: 'Pixels j / k scroll a page.' });

const userError = (msg) => new PolymerError('user-error', msg);

defineMajorMode('browser-mode', {
  parent: 'special-mode',
  lighter: 'Browser',
  doc: 'A web page. o URL, r reload, H / L back / forward, j / k scroll, i give the page the whole keyboard (ESC comes back), y copy the URL, x system browser, + / - / 0 zoom, q quit.',
});

let supported = null;
async function isSupported() {
  supported ??= isTauri && await invoke('browser_supported');
  return supported;
}

let nextId = 1;
const browserBuffers = () => bufferList().filter((b) => b.browser);

/** Run calls for one page in order (it must exist before it can be moved). */
function queue(st, fn) {
  const done = st.queue.then(fn);
  st.queue = done.catch(() => {});
  return done;
}

const call = (st, cmd, args) => queue(st, async () => {
  if (st.created) await invoke(cmd, { id: st.id, ...args });
});

// ---------------------------------------------------------------------------
// What the page tells us

function setTitle(b, title) {
  b.browser.title = title;
  const name = `*browser: ${title.length > 40 ? `${title.slice(0, 39)}…` : title}*`;
  if (!b.userNamed && b.name !== name) renameBuffer(b, generateNewBufferName(name));
}

function setUrl(b, url) {
  b.browser.url = url;
  b.headerLine = url;
  b.touch();
}

/** Ask the page where it is: apps that route in the page don't report their moves. */
async function refreshUrl(b) {
  const st = b.browser;
  await queue(st, async () => {
    if (st.created) setUrl(b, await invoke('browser_url', { id: st.id }));
  });
  return st.url;
}

/** Select the window showing the page the user is working with. */
function selectShowing(b) {
  const win = selectedWindow()?.buffer === b ? selectedWindow() : windowList().find((w) => w.buffer === b);
  if (win) selectWindow(win);
}

function onEvent(b, e) {
  if (!b.live) return;
  const st = b.browser;
  switch (e.type) {
    case 'load':
      st.loading = e.loading;
      setUrl(b, e.url);
      break;
    case 'title':
      if (e.title) setTitle(b, e.title);
      refreshUrl(b).catch(reportError);
      break;
    case 'newWindow':
      visit(b, e.url).catch(reportError);
      break;
    case 'blocked':
      st.loading = false;
      message('Not opening %s', e.url);
      b.touch();
      break;
    case 'download':
      message('Downloads aren\'t supported here: x opens the page in the system browser (%s)', e.url);
      break;
    case 'pointer':
      selectShowing(b);
      refreshUrl(b).catch(reportError);
      break;
    case 'returned':
      // A key (perhaps already on its way) or ESC brought the keyboard back.
      selectShowing(b);
      focusInput();
      refreshUrl(b).catch(reportError);
      break;
  }
  scheduleRedisplay();
}

// ---------------------------------------------------------------------------
// Placing pages over their windows

// Things the editor draws over windows; a page they would cover is hidden meanwhile.
const OVERLAYS = '#which-key, .completion-popup, .completion-doc';

const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

function covered(rect) {
  return [...document.querySelectorAll(OVERLAYS)].some((el) => !el.hidden && intersects(rect, el.getBoundingClientRect()));
}

/** The window whose body the buffer's page should cover, and where; null to hide it. */
function placement(b) {
  const sel = selectedWindow();
  const win = sel?.buffer === b ? sel : windowList().find((w) => w.buffer === b);
  const el = win?.bodyEl;
  if (!el?.isConnected) return { win: null, bounds: null };
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || covered(r)) return { win, bounds: null };
  return { win, bounds: { x: r.left, y: r.top, width: r.width, height: r.height } };
}

/** Move a page to st.bounds. While one move is in flight, later ones merge into the next. */
function place(st) {
  if (st.placing) return;
  st.placing = true;
  queue(st, async () => {
    st.placing = false;
    if (st.created) await invoke('browser_place', { id: st.id, bounds: st.bounds });
  }).catch(reportError);
}

function sync(b) {
  const st = b.browser;
  const { win, bounds } = placement(b);
  if (st.window !== win) { st.window = win; scheduleRedisplay(); } // placeholders change
  const key = JSON.stringify(bounds);
  if (!st.created) {
    if (!bounds || st.error) return;
    st.created = true;
    st.placed = key;
    const channel = createChannel((e) => onEvent(b, e));
    const url = st.url;
    queue(st, () => invoke('browser_open', { id: st.id, url, bounds, channel })).catch((e) => {
      st.created = false;
      st.error = String(e?.message ?? e);
      b.touch();
      scheduleRedisplay();
    });
  } else if (st.placed !== key) {
    st.placed = key;
    st.bounds = bounds;
    place(st);
  }
}

let syncScheduled = false;
function scheduleSync() {
  if (syncScheduled || !supported) return;
  syncScheduled = true;
  requestAnimationFrame(() => {
    syncScheduled = false;
    for (const b of browserBuffers()) sync(b);
  });
}

// Entering or leaving fullscreen, the title bar comes and goes after the editor has been
// resized: place everything again once the animation is over.
let settling = null;
function settle() {
  clearTimeout(settling);
  settling = setTimeout(() => {
    for (const b of browserBuffers()) b.browser.placed = null;
    scheduleSync();
  }, 1000);
}

let watching = false;
/** Layout changes that don't go through redisplay (popups, drags) also move pages. */
function watchLayout() {
  if (watching) return;
  watching = true;
  new MutationObserver(() => { if (browserBuffers().length) scheduleSync(); })
    .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'style', 'class'] });
  window.addEventListener('resize', () => { scheduleSync(); settle(); });
  onRedisplay(scheduleSync);
}

function render(win, el) {
  const st = win.buffer.browser;
  const text = st.error ? st.error
    : st.window && st.window !== win ? 'This page is shown in another window.'
      : st.loading ? `Loading ${st.url}…` : st.title || st.url;
  let box = el.firstElementChild;
  if (box?.className !== 'browser-placeholder') {
    box = Object.assign(document.createElement('div'), { className: 'browser-placeholder' });
    el.replaceChildren(box);
  }
  box.classList.toggle('error', !!st.error);
  if (box.textContent !== text) box.textContent = text;
}

addHook('kill-buffer-hook', function browserClose(b) {
  const st = b.browser;
  if (!st) return;
  queue(st, () => invoke('browser_close', { id: st.id })).catch(reportError);
});

/** Close pages left over from before a reload (SPC q r): their buffers are gone. */
export async function closeOrphanBrowsers() {
  if (await isSupported()) await invoke('browser_close_all');
}

// ---------------------------------------------------------------------------
// Opening

/** Point an existing browser buffer at `url`. */
async function visit(b, url) {
  const st = b.browser;
  const retry = !!st.error;
  st.error = null;
  st.loading = true;
  setUrl(b, url);
  if (!retry) await call(st, 'browser_navigate', { url });
  scheduleRedisplay();
}

function createBrowserBuffer(url) {
  const b = getBufferCreate(generateNewBufferName('*browser*'));
  setMajorMode(b, 'browser-mode');
  b.undoEnabled = false;
  b.browser = { id: nextId++, url, title: '', loading: true, error: null, zoom: 1, created: false, placed: null, bounds: null, placing: false, window: null, queue: Promise.resolve() };
  b.onTextScale = (steps) => setZoom(steps ? b.browser.zoom * 1.1 ** steps : 1, b);
  b.headerLine = url;
  b.customRenderer = render;
  b.modeLineInfo = () => {
    const st = b.browser;
    if (st.error) return 'cannot display';
    return `${st.loading ? 'loading…' : ''}${st.zoom === 1 ? '' : `  ${Math.round(st.zoom * 100)}%`}`;
  };
  b.revertFunction = () => reload(b);
  return b;
}

/** Show `url` in `win`: its browser buffer if it already shows one, else a new one. */
async function show(url, win = selectedWindow()) {
  if (!await isSupported()) return openExternal(url);
  watchLayout();
  if (win.buffer.browser) return visit(win.buffer, url);
  setWindowBuffer(win, createBrowserBuffer(url));
  selectWindow(win);
}

const readUrl = async (prompt, initial = '') =>
  normalizeUrl(await readString(prompt, { initial, history: 'browser-history' }), getVarOr('browser-search-url', ''));

defcommand('browse', {
  doc: 'Open a web page: a URL, a local port ("3000"), or words to search for.',
  interactive: async () => [await readUrl('URL or search: ')],
}, (url) => show(normalizeUrl(url, getVarOr('browser-search-url', ''))));

defcommand('browser-preview', {
  doc: 'Show your app (a development server, browser-preview-url) in a window beside this one; again to reload it.',
}, async () => {
  const here = selectedWindow();
  const shown = windowList().find((w) => w !== here && w.buffer.browser?.preview);
  if (shown) return reload(shown.buffer);
  const url = await readUrl('Preview URL: ', getVarOr('browser-preview-url', '', currentBuffer()));
  if (!await isSupported()) return openExternal(url);
  let b = browserBuffers().find((x) => x.browser.preview);
  watchLayout();
  if (!b) {
    b = createBrowserBuffer(url);
    b.browser.preview = true;
  } else if (b.browser.url !== url) {
    await visit(b, url);
  }
  if (here.buffer === b) return;
  const win = splitWindow(here, 'right');
  win.quitRestore = 'delete';
  setWindowBuffer(win, b);
  selectWindow(here);
});

// ---------------------------------------------------------------------------
// Commands in a browser buffer

function requireBrowser() {
  const b = currentBuffer();
  if (!b.browser) throw userError('Not a browser buffer');
  return b;
}

async function reload(b) {
  const st = b.browser;
  if (st.error) return visit(b, st.url);
  await call(st, 'browser_reload');
}

const inPage = (script) => call(requireBrowser().browser, 'browser_eval', { script });
const scrollPage = (y) => inPage(`window.scrollBy(0, ${y})`);
const bodyHeight = () => selectedWindow().bodyEl.clientHeight;
const step = () => Number(getVarOr('browser-scroll-step', 60));

defcommand('browser-goto', {
  doc: 'Go to another address in this browser buffer (o).',
}, async () => { const b = requireBrowser(); await visit(b, await readUrl('URL or search: ', await refreshUrl(b))); });
defcommand('browser-open-new', { doc: 'Open an address in a new browser buffer (O).' }, async () => {
  requireBrowser();
  const url = await readUrl('URL or search (new buffer): ');
  setWindowBuffer(selectedWindow(), createBrowserBuffer(url));
});
defcommand('browser-reload', { doc: 'Reload the page (r).' }, () => reload(requireBrowser()));
defcommand('browser-back', { doc: 'Go back in the page\'s history (H).' }, () => inPage('history.back()'));
defcommand('browser-forward', { doc: 'Go forward in the page\'s history (L).' }, () => inPage('history.forward()'));
defcommand('browser-scroll-down', { doc: 'Scroll the page down (j).' }, () => scrollPage(step()));
defcommand('browser-scroll-up', { doc: 'Scroll the page up (k).' }, () => scrollPage(-step()));
defcommand('browser-half-page-down', { doc: 'Scroll the page down half a window (C-d).' }, () => scrollPage(bodyHeight() / 2));
defcommand('browser-half-page-up', { doc: 'Scroll the page up half a window (C-u).' }, () => scrollPage(-bodyHeight() / 2));
defcommand('browser-top', { doc: 'Scroll to the top of the page (g g).' }, () => inPage('window.scrollTo(0, 0)'));
defcommand('browser-bottom', { doc: 'Scroll to the bottom of the page (G).' }, () => inPage('window.scrollTo(0, document.documentElement.scrollHeight)'));
defcommand('browser-focus-page', { doc: 'Give the keyboard to the page (i); ESC there comes back.' }, async () => {
  await call(requireBrowser().browser, 'browser_focus');
});
defcommand('browser-copy-url', { doc: 'Copy the page\'s URL (y).' }, async () => {
  const url = await refreshUrl(requireBrowser());
  await writeClipboardText(url);
  message('Copied %s', url);
});
defcommand('browser-open-externally', { doc: 'Open the page in the system browser (x).' }, async () => openExternal(await refreshUrl(requireBrowser())));
defcommand('browser-devtools', { doc: 'Open the web inspector for the page (debug builds of Polymer).' }, () => call(requireBrowser().browser, 'browser_devtools'));

async function setZoom(factor, b = requireBrowser()) {
  b.browser.zoom = Math.max(0.25, Math.min(5, factor));
  b.touch();
  await call(b.browser, 'browser_zoom', { factor: b.browser.zoom });
}
defcommand('browser-zoom-in', { doc: 'Make the page larger (+).' }, () => setZoom(requireBrowser().browser.zoom * 1.1));
defcommand('browser-zoom-out', { doc: 'Make the page smaller (-).' }, () => setZoom(requireBrowser().browser.zoom / 1.1));
defcommand('browser-zoom-reset', { doc: 'Show the page at its normal size (0).' }, () => setZoom(1));

defineKey({ keymaps: 'browser-mode-map', states: 'normal' }, {
  'o': 'browser-goto',
  'O': 'browser-open-new',
  'r': 'browser-reload',
  'g r': 'revert-buffer',
  'H': 'browser-back',
  'L': 'browser-forward',
  'j': 'browser-scroll-down',
  'k': 'browser-scroll-up',
  '<down>': 'browser-scroll-down',
  '<up>': 'browser-scroll-up',
  'C-d': 'browser-half-page-down',
  'C-u': 'browser-half-page-up',
  'g g': 'browser-top',
  'G': 'browser-bottom',
  'i': 'browser-focus-page',
  'RET': 'browser-focus-page',
  'y': 'browser-copy-url',
  'x': 'browser-open-externally',
  '+': 'browser-zoom-in',
  '=': 'browser-zoom-in',
  '-': 'browser-zoom-out',
  '0': 'browser-zoom-reset',
  'q': 'quit-window',
});

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'o w': 'browse',
  'o p': 'browser-preview',
});
