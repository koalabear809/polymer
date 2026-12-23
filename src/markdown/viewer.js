// Markdown viewer: a Markdown buffer rendered as a document (proportional text, real
// heading sizes, tables, images, highlighted code) for reading rather than editing.
//
//   SPC m v   markdown-view      show the rendered document in this window (again: back to
//                                the source, at the same place)
//   SPC m p   markdown-preview   show it beside the source; it follows edits and the cursor
//
// In the viewer: j / k scroll, C-d / C-u half a page, C-f / C-b a page, g g / G top /
// bottom, ] ] / [ [ next / previous heading, o jump to a heading, TAB / S-TAB select a
// link and RET follows it (or click it), e edit the source here, + / - / 0 text size,
// g r re-render, q quit. Drag over text to select it; y (or Cmd-C) copies it.
//
// The viewer is a buffer of its own (*view: README.md*) tied to the source buffer: it
// re-renders when the source changes, including unsaved edits, and goes away with it.
//
// Rendering uses marked (src/vendor/marked); raw HTML in the document goes through an
// allowlist (no scripts, styles, frames, forms or event handlers), links never navigate
// the app (web links open in the system browser, relative ones in Polymer), and images
// load from local files only (the app's content security policy blocks remote ones).

import { Marked } from '../vendor/marked/marked.esm.js';
import { defcommand, defvar, getVarOr, addHook } from '../core/registry.js';
import { defineMajorMode, setMajorMode, derivedModeP } from '../core/modes.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, generateNewBufferName, currentBuffer } from '../core/buffer.js';
import { selectedWindow, setWindowBuffer, selectWindow, windowList, splitWindow, deleteWindow, switchToPrevBuffer, displayBuffer } from '../core/window.js';
import { completingRead } from '../core/helm/helm.js';
import { message } from '../core/echo.js';
import { writeClipboardText, isMac } from '../core/clipboard.js';
import { PolymerError } from '../core/errors.js';
import { invoke, isTauri } from '../core/host.js';
import { openExternal } from '../core/open-external.js';
import { scheduleRedisplay } from '../core/redisplay.js';
import { dirname, expandFileName, asDirectory, findFileNoselect } from '../core/files.js';
import { highlightSnippet } from '../syntax/treesit.js';
import { imageMimeType } from '../commands/image.js';

defvar('markdown-view-font-size', 15, { doc: 'Base text size of the Markdown viewer, in pixels (+ / - / 0 scale it per buffer).' });
defvar('markdown-view-font-family', null, { doc: 'CSS font-family for the Markdown viewer\'s text, or null for the system UI font. Code always uses the editor font.' });
defvar('markdown-view-max-width', 'none', { doc: 'Widest the Markdown viewer\'s text column gets: any CSS length (e.g. "46em"), or "none" (default) to fill the window.' });
defvar('markdown-preview-follow', true, { doc: 'When true, a Markdown preview beside its source scrolls to keep the block at the source\'s cursor in view.' });
defvar('markdown-view-render-delay', 150, { doc: 'Milliseconds to wait after an edit to the source before re-rendering its viewer.' });

defineMajorMode('markdown-view-mode', {
  parent: 'special-mode',
  lighter: 'MD View',
  doc: 'A rendered Markdown document. j / k scroll, ] ] / [ [ headings, o outline, TAB / RET links, e edit the source, + / - / 0 text size, g r re-render, q quit.',
});

const userError = (msg) => new PolymerError('user-error', msg);
const isMarkdownBuffer = (b) => !!b && derivedModeP(b.mode, 'markdown-mode');

// ---------------------------------------------------------------------------
// Markdown -> sanitized DOM

/** GitHub-style heading anchors: "Hello, World!" -> "hello-world" (then -1, -2 for repeats). */
function slugify(text, seen) {
  const base = text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
  let slug = base;
  for (let n = 1; seen.has(slug); n++) slug = `${base}-${n}`;
  seen.add(slug);
  return slug;
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const stripTags = (html) => html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);

/** Code as HTML, highlighted with tree-sitter when the language is known (and loaded). */
function codeHtml(code, lang, onReady) {
  const rows = lang ? highlightSnippet(lang, code, onReady) : null;
  return code.split('\n').map((line, row) => {
    const decos = rows?.get(row);
    if (!decos?.length) return escapeHtml(line);
    let out = '';
    let at = 0;
    for (const d of decos) {
      if (d.from > at) out += escapeHtml(line.slice(at, d.from));
      out += `<span class="${d.face}">${escapeHtml(line.slice(d.from, d.to))}</span>`;
      at = d.to;
    }
    return out + escapeHtml(line.slice(at));
  }).join('\n');
}

/** A Marked instance whose renderer adds heading anchors and highlighted code. */
function makeMarked(state) {
  const md = new Marked({ gfm: true });
  md.use({
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        return `<h${depth} data-md-anchor="${escapeHtml(slugify(stripTags(inner), state.slugs))}">${inner}</h${depth}>\n`;
      },
      code({ text, lang }) {
        const name = (lang ?? '').trim().split(/\s+/)[0];
        const label = name ? `<span class="md-code-lang">${escapeHtml(name)}</span>` : '';
        return `<pre class="md-code">${label}<code>${codeHtml(text.replace(/\n$/, ''), name, state.onCodeReady)}</code></pre>\n`;
      },
    },
  });
  return md;
}

const ALLOWED_TAGS = new Set(('a abbr b bdi bdo blockquote br caption center cite code col colgroup dd del details dfn div dl dt em '
  + 'figcaption figure h1 h2 h3 h4 h5 h6 hr i img input ins kbd li mark ol p pre q rp rt ruby s samp section small span strike '
  + 'strong sub summary sup table tbody td tfoot th thead tr tt u ul var wbr').split(' '));
// Removed with everything inside them (other unknown tags are unwrapped: their text stays).
const DROPPED_TAGS = new Set(('script style iframe frame frameset object embed applet form button textarea select option '
  + 'link meta base svg math template noscript audio video canvas title head dialog portal').split(' '));
const ALLOWED_ATTRS = {
  '*': ['title', 'align', 'lang', 'dir'],
  a: ['href'],
  img: ['src', 'alt', 'width', 'height'],
  td: ['colspan', 'rowspan'],
  th: ['colspan', 'rowspan'],
  ol: ['start', 'type', 'reversed'],
  li: ['value'],
  input: ['type', 'checked'],
  details: ['open'],
  col: ['span'],
  colgroup: ['span'],
};
const SAFE_CLASS = /^(hl|md)-[\w-]+$/;

/** A link target worth keeping: web and mail links, anchors, and paths (no other schemes). */
function safeHref(href) {
  // Browsers drop tabs and newlines inside URLs ("java\tscript:"): check without them.
  const h = href.replace(/[\x00-\x20\x7f]/g, '');
  if (/^(https?:|mailto:|#)/i.test(h)) return h;
  if (/^[a-z]:[\\/]/i.test(h)) return h; // C:/path
  return /^[a-z][\w+.-]*:/i.test(h) ? null : h;
}

/**
 * Clean a parsed tree in place: only allowlisted tags and attributes survive. The tree
 * comes from DOMParser, so nothing in it has run or loaded while it is being cleaned.
 * <!--md:N--> markers put data-line="N" (the source line) on the element after them.
 */
function sanitize(root) {
  for (const node of [...root.childNodes]) {
    if (node.nodeType === Node.COMMENT_NODE) { node.remove(); continue; }
    if (node.nodeType === Node.TEXT_NODE) continue;
    if (node.nodeType !== Node.ELEMENT_NODE) { node.remove(); continue; }
    const tag = node.localName;
    if (DROPPED_TAGS.has(tag)) { node.remove(); continue; }
    if (!ALLOWED_TAGS.has(tag)) {
      // Unwrap: clean its children, then put them where it was.
      sanitize(node);
      node.replaceWith(...node.childNodes);
      continue;
    }
    const allowed = new Set([...ALLOWED_ATTRS['*'], ...(ALLOWED_ATTRS[tag] ?? [])]);
    for (const { name, value } of [...node.attributes]) {
      if (name === 'data-md-line' || name === 'data-md-anchor') continue; // set by renderDocument
      if (name === 'class') {
        const keep = value.split(/\s+/).filter((c) => SAFE_CLASS.test(c));
        if (keep.length) node.setAttribute('class', keep.join(' '));
        else node.removeAttribute('class');
        continue;
      }
      // id / name become anchors that only the viewer looks up (ids would land in the app's
      // own document, where they could collide with its elements).
      if ((name === 'id' || name === 'name') && value) {
        node.setAttribute('data-md-anchor', value);
        node.removeAttribute(name);
        continue;
      }
      if (!allowed.has(name)) node.removeAttribute(name);
    }
    if (tag === 'a' && node.hasAttribute('href')) {
      const href = safeHref(node.getAttribute('href'));
      if (href === null) node.removeAttribute('href');
    }
    if (tag === 'img' && node.hasAttribute('src')) {
      // Loaded by the viewer, which knows the document's directory (see loadImages).
      node.setAttribute('data-md-src', node.getAttribute('src'));
      node.removeAttribute('src');
    }
    if (tag === 'input') {
      if (node.getAttribute('type') !== 'checkbox') { node.remove(); continue; }
      node.setAttribute('disabled', '');
    }
    sanitize(node);
  }
}

/** Render Markdown source to a sanitized DocumentFragment with data-line on its blocks. */
export function renderDocument(src, onCodeReady) {
  const state = { slugs: new Set(), onCodeReady };
  const md = makeMarked(state);
  const tokens = md.lexer(src);
  // Render the top-level blocks one at a time so each can be tagged with its first line.
  let line = 0;
  let html = '';
  for (const t of tokens) {
    if (t.type !== 'space' && t.type !== 'def') {
      const one = [t];
      one.links = tokens.links;
      html += `<!--md:${line}-->${md.parser(one)}`;
    }
    line += (t.raw.match(/\n/g) ?? []).length;
  }
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}</body>`, 'text/html');
  // Each block's marker tags the first element it produced with the block's source line
  // (a block that produced none, like an HTML comment, tags nothing). Markers can be
  // inside the document's own HTML (a <details> block), so look for them everywhere.
  for (const n of doc.body.querySelectorAll('[data-md-line]')) n.removeAttribute('data-md-line'); // not ours
  const isMark = (n) => n?.nodeType === Node.COMMENT_NODE && /^md:\d+$/.test(n.data);
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_COMMENT);
  const marks = [];
  while (walker.nextNode()) if (isMark(walker.currentNode)) marks.push(walker.currentNode);
  for (const c of marks) {
    let n = c.nextSibling;
    while (n && n.nodeType !== Node.ELEMENT_NODE && !isMark(n)) n = n.nextSibling;
    if (n?.nodeType === Node.ELEMENT_NODE) n.setAttribute('data-md-line', c.data.slice(3));
  }
  sanitize(doc.body);
  for (const n of doc.body.querySelectorAll('[data-md-line]')) {
    n.setAttribute('data-line', n.getAttribute('data-md-line'));
    n.removeAttribute('data-md-line');
  }
  const frag = document.createDocumentFragment();
  frag.append(...[...doc.body.childNodes].map((n) => document.adoptNode(n)));
  return frag;
}

// ---------------------------------------------------------------------------
// Viewer buffers

/** The source's directory, for relative links and images. */
function baseDirectory(v) {
  const src = v.source;
  return asDirectory(src.file ? dirname(src.file) : (getVarOr('default-directory', null, src) ?? '.'));
}

/** The viewer buffer for a Markdown buffer (created on first use). */
function viewerFor(source, viewerName = null) {
  if (source.mdViewer?.live) return source.mdViewer;
  const label = viewerName ?? `*view: ${source.name.replace(/^\*|\*$/g, '')}*`;
  const b = getBufferCreate(generateNewBufferName(label));
  setMajorMode(b, 'markdown-view-mode');
  b.undoEnabled = false;
  b.mdView = {
    source,
    fragment: null, // the rendered document; each window shows a clone
    dirty: true, // the source changed (or a re-render was asked for) since the last render
    gen: 0, // goes up when the document is re-rendered
    images: new Map(), // path -> blob URL (null while loading, false if it failed)
    scale: 1,
    words: 0,
  };
  b.locals.set('default-directory', baseDirectory(b.mdView));
  b.customRenderer = renderViewer;
  b.selectableText = true; // the mouse selects the rendered text (y copies it)
  b.modeLineInfo = () => {
    const v = b.mdView;
    const minutes = Math.max(1, Math.round(v.words / 230));
    return `${v.words.toLocaleString()} words · ${minutes} min read${v.scale !== 1 ? `  ${Math.round(v.scale * 100)}%` : ''}`;
  };
  b.revertFunction = async () => {
    for (const url of b.mdView.images.values()) if (url) URL.revokeObjectURL(url);
    b.mdView.images.clear(); // reread images too (they may have changed on disk)
    rerender(b);
    message('Re-rendered %s', source.name);
  };
  b.onWheel = (e) => {
    if (!(e.ctrlKey || e.metaKey)) return false;
    zoom(b, e.deltaY < 0 ? 1 : -1);
    return true;
  };
  b.onTextScale = (steps) => zoom(b, steps);
  source.mdViewer = b;
  return b;
}

/** Open (or focus) the rendered Markdown viewer buffer for `source`. */
export function openMarkdownViewer(source, { otherWindow = true, viewerName = null } = {}) {
  const viewer = viewerFor(source, viewerName);
  displayBuffer(viewer, { otherWindow });
  viewer.touch();
  return viewer;
}

function rerender(b) {
  b.mdView.dirty = true;
  b.touch();
}

/** Make sure the viewer's document reflects its source. */
function ensureRendered(b) {
  const v = b.mdView;
  const src = v.source;
  if (!v.dirty && v.fragment) return;
  const text = src.getText(0, src.length);
  v.fragment = renderDocument(text, () => rerender(b));
  v.dirty = false;
  v.gen++;
  v.words = (text.replace(/```[\s\S]*?```/g, '').match(/[\p{L}\p{N}'’-]+/gu) ?? []).length;
}

function renderViewer(win, el) {
  const b = win.buffer;
  const v = b.mdView;
  if (!v.source.live) {
    el.replaceChildren(Object.assign(document.createElement('div'), { className: 'md-gone', textContent: 'The source buffer was killed.' }));
    return;
  }
  ensureRendered(b);
  const fontSize = getVarOr('markdown-view-font-size', 15, b) * v.scale;
  const family = getVarOr('markdown-view-font-family', null, b);
  const maxWidth = getVarOr('markdown-view-max-width', 'none', b);
  const key = `${v.gen}|${fontSize}|${family}|${maxWidth}`;
  let article = el.querySelector(':scope > .md-view > article');
  if (win.customState !== key || !article) {
    const top = el.scrollTop;
    const wrap = document.createElement('div');
    wrap.className = 'md-view';
    article = document.createElement('article');
    article.className = 'md-body';
    article.style.fontSize = `${fontSize}px`;
    article.style.maxWidth = maxWidth;
    if (family) article.style.fontFamily = family;
    article.append(v.fragment.cloneNode(true));
    wrap.append(article);
    if (!el.dataset.mdHandlers) {
      el.dataset.mdHandlers = '1';
      el.addEventListener('click', (e) => onClick(win, e));
      el.addEventListener('auxclick', (e) => { if (e.target.closest?.('a')) e.preventDefault(); });
    }
    el.replaceChildren(wrap);
    el.scrollTop = top;
    win.customState = key;
    win.mdLink = null;
    loadImages(b, article);
  }
  // Scrolling asked for by a command (show the block at a source line, an anchor).
  const go = win.mdScroll;
  if (go) {
    win.mdScroll = null;
    if (go.line !== undefined) scrollToLine(el, go.line, go.follow);
    if (go.anchor) scrollToAnchor(el, go.anchor);
  }
}

/** Fill in <img> sources: data: URLs as they are, local files read into blob URLs. */
function loadImages(b, root) {
  const v = b.mdView;
  for (const img of root.querySelectorAll('img[data-md-src]')) {
    const src = img.getAttribute('data-md-src');
    const alt = img.getAttribute('alt') || src;
    if (/^data:image\//i.test(src)) { img.src = src; continue; }
    if (/^https?:/i.test(src)) {
      // The webview may only load images from the app itself (CSP): link to it instead.
      const a = document.createElement('a');
      a.className = 'md-remote-image';
      a.href = src;
      a.textContent = `🖼 ${alt}`;
      a.title = src;
      img.replaceWith(a);
      continue;
    }
    let path = src.replace(/^file:\/\//i, '').split(/[?#]/)[0];
    try { path = decodeURIComponent(path); } catch { /* keep it as written */ }
    if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1); // file:///C:/x -> C:/x
    path = expandFileName(path.replace(/\\/g, '/'), baseDirectory(v));
    const type = imageMimeType(path);
    if (!type || !isTauri) { img.replaceWith(Object.assign(document.createElement('span'), { className: 'md-missing-image', textContent: `[image: ${alt}]` })); continue; }
    img.dataset.mdPath = path;
    const url = v.images.get(path);
    if (url) { img.src = url; continue; }
    if (url === false) { img.classList.add('md-broken'); continue; }
    if (url === null) continue; // loading
    v.images.set(path, null);
    invoke('read_binary_file', { path }).then((bytes) => {
      if (!b.live) return;
      const blobUrl = URL.createObjectURL(new Blob([bytes], { type }));
      v.images.set(path, blobUrl);
      for (const w of windowList()) {
        if (w.buffer !== b || !w.customEl) continue;
        for (const el of w.customEl.querySelectorAll('img[data-md-path]')) if (el.dataset.mdPath === path) el.src = blobUrl;
      }
    }).catch(() => {
      v.images.set(path, false);
      for (const w of windowList()) {
        if (w.buffer !== b || !w.customEl) continue;
        for (const el of w.customEl.querySelectorAll('img[data-md-path]')) if (el.dataset.mdPath === path) el.classList.add('md-broken');
      }
    });
  }
}

addHook('kill-buffer-hook', function markdownViewCleanup(b) {
  if (b.mdView) {
    for (const url of b.mdView.images.values()) if (url) URL.revokeObjectURL(url);
    b.mdView.images.clear();
    if (b.mdView.source.mdViewer === b) b.mdView.source.mdViewer = null;
  }
  // The source goes: so does its viewer.
  if (b.mdViewer?.live) {
    const viewer = b.mdViewer;
    b.mdViewer = null;
    import('../commands/builtins.js').then(({ killBuffer }) => killBuffer(viewer)).catch(() => {});
  }
});

// Re-render a little after the source changes (not on every keystroke).
const renderTimers = new WeakMap();
addHook('after-change-functions', function markdownViewSourceChanged(b) {
  const viewer = b.mdViewer;
  if (!viewer?.live) return;
  clearTimeout(renderTimers.get(viewer));
  if (!windowList().some((w) => w.buffer === viewer)) { viewer.mdView.dirty = true; return; }
  renderTimers.set(viewer, setTimeout(() => rerender(viewer), getVarOr('markdown-view-render-delay', 150, viewer)));
});

// A preview beside its source follows the source's cursor.
const lastLine = new WeakMap();
addHook('post-command-hook', function markdownPreviewFollow() {
  const b = currentBuffer();
  const viewer = b?.mdViewer;
  if (!viewer?.live || !getVarOr('markdown-preview-follow', true, viewer)) return;
  const line = b.lineAt(b.point.pos);
  if (lastLine.get(b) === line) return;
  lastLine.set(b, line);
  for (const w of windowList()) {
    if (w.buffer !== viewer || w === selectedWindow()) continue;
    w.mdScroll = { line, follow: true };
    viewer.touch();
  }
});

// ---------------------------------------------------------------------------
// Scrolling and positions

const offsetIn = (el, node) => node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;

/**
 * Scroll so the block that source line `line` belongs to is at the top (follow: about a
 * third of the way down, and only if it isn't already in view).
 */
function scrollToLine(el, line, follow = false) {
  let target = null;
  for (const node of el.querySelectorAll('[data-line]')) {
    if (Number(node.dataset.line) <= line) target = node;
  }
  if (!target) { if (!follow) el.scrollTop = 0; return; }
  const y = offsetIn(el, target);
  if (follow) {
    const h = target.getBoundingClientRect().height;
    if (y >= el.scrollTop && y + Math.min(h, el.clientHeight / 2) <= el.scrollTop + el.clientHeight) return;
    el.scrollTop = Math.max(0, y - el.clientHeight / 3);
  } else {
    el.scrollTop = Math.max(0, y - 8);
  }
}

function scrollToAnchor(el, anchor) {
  const want = decodeURIComponent(anchor).toLowerCase();
  const node = [...el.querySelectorAll('[data-md-anchor]')].find((n) => n.dataset.mdAnchor.toLowerCase() === want);
  if (!node) { message('No heading #%s', anchor); return false; }
  el.scrollTop = Math.max(0, offsetIn(el, node) - 8);
  return true;
}

/** The source line of the first block at the top of the view. */
function topLine(el) {
  const top = el.getBoundingClientRect().top;
  let line = 0;
  for (const node of el.querySelectorAll('[data-line]')) {
    line = Number(node.dataset.line);
    if (node.getBoundingClientRect().bottom > top + 4) break;
  }
  return line;
}

function requireViewer() {
  const b = currentBuffer();
  if (!b?.mdView) throw userError('Not a Markdown viewer');
  const el = selectedWindow().customEl;
  return { b, v: b.mdView, el };
}

function scrollBy(dy) {
  const { el } = requireViewer();
  if (el) el.scrollTop += dy;
}

const lineStep = () => Math.round(getVarOr('markdown-view-font-size', 15, currentBuffer()) * (currentBuffer().mdView?.scale ?? 1) * 2.4);

defcommand('markdown-view-scroll-down', { doc: 'Scroll the Markdown viewer down (j).' }, () => scrollBy(lineStep()));
defcommand('markdown-view-scroll-up', { doc: 'Scroll the Markdown viewer up (k).' }, () => scrollBy(-lineStep()));
defcommand('markdown-view-half-page-down', { doc: 'Scroll down half a window (C-d).' }, () => scrollBy(requireViewer().el.clientHeight / 2));
defcommand('markdown-view-half-page-up', { doc: 'Scroll up half a window (C-u).' }, () => scrollBy(-requireViewer().el.clientHeight / 2));
defcommand('markdown-view-page-down', { doc: 'Scroll down a window (C-f).' }, () => scrollBy(requireViewer().el.clientHeight * 0.9));
defcommand('markdown-view-page-up', { doc: 'Scroll up a window (C-b).' }, () => scrollBy(-requireViewer().el.clientHeight * 0.9));
defcommand('markdown-view-top', { doc: 'Go to the top of the document (g g).' }, () => { requireViewer().el.scrollTop = 0; });
defcommand('markdown-view-bottom', { doc: 'Go to the end of the document (G).' }, () => { const { el } = requireViewer(); el.scrollTop = el.scrollHeight; });

function headings(el) { return [...el.querySelectorAll('.md-body h1, .md-body h2, .md-body h3, .md-body h4, .md-body h5, .md-body h6')]; }

function jumpHeading(dir) {
  const { el } = requireViewer();
  const at = el.scrollTop + 9;
  const list = headings(el).map((h) => ({ h, y: offsetIn(el, h) }));
  const next = dir > 0 ? list.find((x) => x.y > at + 1) : list.filter((x) => x.y < at - 10).at(-1);
  if (!next) { message(dir > 0 ? 'No more headings' : 'No earlier headings'); return; }
  el.scrollTop = Math.max(0, next.y - 8);
}

defcommand('markdown-view-next-heading', { doc: 'Scroll to the next heading (] ]).' }, () => jumpHeading(1));
defcommand('markdown-view-previous-heading', { doc: 'Scroll to the previous heading ([ [).' }, () => jumpHeading(-1));

defcommand('markdown-view-outline', { doc: 'Jump to a heading, chosen with helm (o).' }, async () => {
  const { el } = requireViewer();
  const list = headings(el);
  if (!list.length) throw userError('No headings');
  const items = list.map((h) => ({ h, label: `${'  '.repeat(Number(h.localName[1]) - 1)}${h.textContent.trim()}` }));
  const choice = await completingRead('Heading: ', items, { display: (x) => x.label });
  if (choice?.h) el.scrollTop = Math.max(0, offsetIn(el, choice.h) - 8);
});

function zoom(b, steps) {
  const v = b.mdView;
  v.scale = steps === 0 ? 1 : Math.max(0.5, Math.min(3, Math.round(v.scale * 1.1 ** steps * 100) / 100));
  b.touch();
}

defcommand('markdown-view-text-larger', { doc: 'Make the viewer\'s text larger (+).' }, () => zoom(requireViewer().b, 1));
defcommand('markdown-view-text-smaller', { doc: 'Make the viewer\'s text smaller (-).' }, () => zoom(requireViewer().b, -1));
defcommand('markdown-view-text-reset', { doc: 'Reset the viewer\'s text size (0).' }, () => zoom(requireViewer().b, 0));

// ---------------------------------------------------------------------------
// Links

/** Follow a link from viewer `b` shown in `win`. */
async function followLink(win, b, href) {
  if (!href) return;
  if (href.startsWith('#')) {
    if (win.customEl) scrollToAnchor(win.customEl, href.slice(1));
    return;
  }
  if (/^(https?|mailto):/i.test(href)) { await openExternal(href); return; }
  // A file, relative to the document (an anchor after # is a heading in it).
  const hash = href.indexOf('#');
  let path = hash >= 0 ? href.slice(0, hash) : href;
  const anchor = hash >= 0 ? href.slice(hash + 1) : '';
  try { path = decodeURIComponent(path); } catch { /* keep it */ }
  path = expandFileName(path.replace(/^file:\/\//i, '').replace(/\\/g, '/'), baseDirectory(b.mdView));
  if (/\.(md|markdown|mdx)$/i.test(path)) {
    const src = await findFileNoselect(path);
    const viewer = viewerFor(src);
    setWindowBuffer(win, viewer);
    selectWindow(win);
    win.mdScroll = anchor ? { anchor } : { line: 0 };
    viewer.touch();
    return;
  }
  const { openFile } = await import('../commands/files.js');
  await openFile(path);
}

function onClick(win, e) {
  const a = e.target.closest?.('a');
  if (!a) return;
  e.preventDefault(); // never navigate the app's own page
  if (document.getSelection()?.isCollapsed === false) return; // a drag that ended on the link
  const b = win.buffer;
  if (!b?.mdView) return;
  followLink(win, b, a.getAttribute('href')).catch((err) => message('%s', err.message ?? err));
}

function cycleLink(dir) {
  const win = selectedWindow();
  const { el } = requireViewer();
  const links = [...el.querySelectorAll('.md-body a[href]')];
  if (!links.length) throw userError('No links');
  const top = el.scrollTop;
  let i = win.mdLink ? links.indexOf(win.mdLink) : -1;
  if (i < 0) {
    // Start from the links in view.
    i = links.findIndex((a) => offsetIn(el, a) >= top);
    if (i < 0) i = 0;
    if (dir < 0) i = (i - 1 + links.length) % links.length;
  } else {
    i = (i + dir + links.length) % links.length;
  }
  win.mdLink?.classList.remove('md-link-active');
  win.mdLink = links[i];
  win.mdLink.classList.add('md-link-active');
  win.mdLink.scrollIntoView({ block: 'nearest' });
  message('%s', win.mdLink.getAttribute('href'));
}

defcommand('markdown-view-next-link', { doc: 'Select the next link (TAB).' }, () => cycleLink(1));
defcommand('markdown-view-previous-link', { doc: 'Select the previous link (S-TAB).' }, () => cycleLink(-1));
defcommand('markdown-view-follow-link', { doc: 'Follow the selected link (RET): web links open in the browser, files in Polymer.' }, async () => {
  const win = selectedWindow();
  const { b } = requireViewer();
  if (!win.mdLink?.isConnected) throw userError('No link selected (TAB selects one)');
  await followLink(win, b, win.mdLink.getAttribute('href'));
});

// ---------------------------------------------------------------------------
// Opening and leaving

/** Show the source buffer in this window, at the block the viewer was showing. */
function showSource(win, viewer) {
  const v = viewer.mdView;
  const src = v.source;
  if (!src.live) throw userError('The source buffer was killed');
  const line = win.customEl ? topLine(win.customEl) : null;
  if (line !== null) src.point.set(src.lineStart(Math.min(line, src.lineCount - 1)));
  setWindowBuffer(win, src);
  selectWindow(win);
}

defcommand('markdown-view', { doc: 'Show the current Markdown buffer rendered, in this window (in the viewer: back to the source).' }, () => {
  const win = selectedWindow();
  const b = currentBuffer();
  if (b.mdView) { showSource(win, b); return; }
  if (!isMarkdownBuffer(b)) throw userError('Not a Markdown buffer');
  const viewer = viewerFor(b);
  win.mdScroll = { line: b.lineAt(b.point.pos) };
  setWindowBuffer(win, viewer);
  selectWindow(win);
  viewer.touch();
});

defcommand('markdown-view-edit-source', { doc: 'Edit the Markdown source in this window, at the part being read (e).' }, () => {
  const { b } = requireViewer();
  showSource(selectedWindow(), b);
});

defcommand('markdown-preview', { doc: 'Show (or hide) a live rendered preview of the current Markdown buffer beside it.' }, () => {
  const b = currentBuffer();
  const source = b.mdView ? b.mdView.source : b;
  if (!isMarkdownBuffer(source)) throw userError('Not a Markdown buffer');
  const viewer = viewerFor(source);
  const here = selectedWindow();
  const shown = windowList().find((w) => w.buffer === viewer && w !== here);
  if (shown) {
    // Toggle off.
    if (shown.quitRestore === 'delete' && windowList().length > 1) deleteWindow(shown);
    else switchToPrevBuffer(shown, { bury: true });
    return;
  }
  if (b.mdView) { showSource(here, b); }
  // A window of its own beside the source (other windows keep what they show); hiding the
  // preview deletes it again.
  const win = splitWindow(here, 'right');
  win.quitRestore = 'delete';
  win.mdScroll = { line: source.lineAt(source.point.pos), follow: true };
  setWindowBuffer(win, viewer);
  selectWindow(here);
  viewer.touch();
});

/** The text selected in the selected window's viewer, or ''. */
function selectedViewerText() {
  const { el } = requireViewer();
  const s = document.getSelection();
  if (!s || s.isCollapsed || !el.contains(s.anchorNode)) return '';
  return s.toString();
}

defcommand('markdown-view-copy', { doc: 'Copy the text selected with the mouse in the Markdown viewer (y; Cmd-C on macOS).' }, async () => {
  const text = selectedViewerText();
  if (!text) throw userError('No text selected (drag over the text to select it)');
  await writeClipboardText(text);
  message('Copied %d character%s', text.length, text.length === 1 ? '' : 's');
});

defcommand('markdown-view-clear-selection', { doc: 'Clear the text selected in the Markdown viewer (Esc).' }, () => {
  if (selectedViewerText()) document.getSelection().removeAllRanges();
});

defineKey({ keymaps: 'markdown-view-mode-map', states: 'normal' }, {
  'y': 'markdown-view-copy',
  'ESC': 'markdown-view-clear-selection',
  ...(isMac ? {} : { 'C-S-c': 'markdown-view-copy' }),
  'j': 'markdown-view-scroll-down',
  'k': 'markdown-view-scroll-up',
  '<down>': 'markdown-view-scroll-down',
  '<up>': 'markdown-view-scroll-up',
  'C-e': 'markdown-view-scroll-down',
  'C-y': 'markdown-view-scroll-up',
  'C-d': 'markdown-view-half-page-down',
  'C-u': 'markdown-view-half-page-up',
  'C-f': 'markdown-view-page-down',
  'C-b': 'markdown-view-page-up',
  '<next>': 'markdown-view-page-down',
  '<prior>': 'markdown-view-page-up',
  'g g': 'markdown-view-top',
  '<home>': 'markdown-view-top',
  'G': 'markdown-view-bottom',
  '<end>': 'markdown-view-bottom',
  '] ]': 'markdown-view-next-heading',
  '[ [': 'markdown-view-previous-heading',
  '}': 'markdown-view-next-heading',
  '{': 'markdown-view-previous-heading',
  'o': 'markdown-view-outline',
  'TAB': 'markdown-view-next-link',
  'S-TAB': 'markdown-view-previous-link',
  'RET': 'markdown-view-follow-link',
  'e': 'markdown-view-edit-source',
  '+': 'markdown-view-text-larger',
  '=': 'markdown-view-text-larger',
  '-': 'markdown-view-text-smaller',
  '0': 'markdown-view-text-reset',
  'g r': 'revert-buffer',
});

for (const keymaps of ['markdown-mode-map', 'markdown-view-mode-map']) {
  defineKey({ keymaps, states: ['normal', 'visual'], prefix: 'SPC' }, {
    'm': { label: 'markdown' },
    'm v': 'markdown-view',
    'm p': 'markdown-preview',
  });
}

export { viewerFor as markdownViewer };
