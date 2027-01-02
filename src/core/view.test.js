// node --test src/core/view.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';
import { Buffer } from './buffer.js';
import { coalesceLineEdits, renderView } from './view.js';

function makeFakeElement(tag) {
  const classes = new Set();
  const children = [];
  const styleMap = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    parentNode: null,
    dataset: {},
    style: {
      setProperty(k, v) { styleMap.set(k, v); el.style[k] = v; },
      getPropertyValue(k) { return styleMap.get(k) ?? ''; },
    },
    get childNodes() { return children; },
    get children() { return children.filter((c) => c.nodeType === 1); },
    get firstChild() { return children[0] ?? null; },
    get lastChild() { return children[children.length - 1] ?? null; },
    get nextSibling() {
      if (!el.parentNode) return null;
      const i = el.parentNode.childNodes.indexOf(el);
      return i >= 0 ? el.parentNode.childNodes[i + 1] ?? null : null;
    },
    get isConnected() { return true; },
    get offsetHeight() { return children.length * 20; },
    get offsetTop() { return 0; },
    get clientWidth() { return 600; },
    get clientHeight() { return 400; },
    scrollTop: 0,
    scrollLeft: 0,
    hidden: false,
    classList: {
      add(...cs) { for (const c of cs) if (c) classes.add(c); },
      remove(...cs) { for (const c of cs) classes.delete(c); },
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains(c) { return classes.has(c); },
    },
    get className() { return [...classes].join(' '); },
    set className(v) {
      classes.clear();
      for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
    },
    get textContent() {
      return children.map((c) => (c.nodeType === 3 ? c.data : c.textContent)).join('');
    },
    set textContent(v) {
      for (const c of children) c.parentNode = null;
      children.length = 0;
      const s = String(v);
      if (s) el.appendChild(makeTextNode(s));
    },
    getAttribute() { return ''; },
    addEventListener() {},
    closest(sel) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (sel === '[data-virtual]' && cur.dataset?.virtual) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 20, width: 200, height: 20 }; },
    querySelector(sel) {
      if (sel === '.lt') return children.find((c) => c.nodeType === 1 && c.classList.contains('lt')) ?? null;
      if (sel === 'video' || sel === 'audio') {
        return children.find((c) => c.nodeType === 1 && c.tagName === sel.toUpperCase()) ?? null;
      }
      return null;
    },
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) el.appendChild(c);
        return child;
      }
      child.remove?.();
      child.parentNode = el;
      children.push(child);
      return child;
    },
    append(...items) {
      for (const item of items) {
        el.appendChild(typeof item === 'string' ? makeTextNode(item) : item);
      }
    },
    insertBefore(node, ref) {
      const nodes = node.nodeType === 11 ? [...node.childNodes] : [node];
      const idx = ref ? children.indexOf(ref) : children.length;
      let at = idx < 0 ? children.length : idx;
      for (const n of nodes) {
        n.remove?.();
        n.parentNode = el;
        children.splice(at++, 0, n);
      }
      return node;
    },
    replaceChild(next, prev) {
      const i = children.indexOf(prev);
      assert.ok(i >= 0, 'replaceChild target must exist');
      next.remove?.();
      prev.parentNode = null;
      next.parentNode = el;
      children[i] = next;
      return prev;
    },
    replaceChildren(...items) {
      for (const c of children) c.parentNode = null;
      children.length = 0;
      el.append(...items);
    },
    remove() {
      if (!el.parentNode) return;
      const i = el.parentNode.childNodes.indexOf(el);
      if (i >= 0) el.parentNode.childNodes.splice(i, 1);
      el.parentNode = null;
    },
  };
  return el;
}

function makeTextNode(data) {
  const n = {
    nodeType: 3,
    data: String(data),
    parentNode: null,
    get length() { return n.data.length; },
    get parentElement() { return n.parentNode; },
    remove() {
      if (!n.parentNode) return;
      const i = n.parentNode.childNodes.indexOf(n);
      if (i >= 0) n.parentNode.childNodes.splice(i, 1);
      n.parentNode = null;
    },
  };
  return n;
}

function withFakeDom(fn) {
  const prevDoc = globalThis.document;
  const prevFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
  globalThis.document = {
    body: makeFakeElement('body'),
    createElement: makeFakeElement,
    createTextNode: makeTextNode,
    createDocumentFragment() {
      const children = [];
      return {
        nodeType: 11,
        childNodes: children,
        append(...items) {
          for (const item of items) children.push(typeof item === 'string' ? makeTextNode(item) : item);
        },
      };
    },
    createRange() {
      return {
        setStart() {},
        setEnd() {},
        collapse() {},
        getBoundingClientRect() { return { left: 10, top: 0, right: 18, bottom: 20, width: 8, height: 20 }; },
        getClientRects() { return [{ left: 10, top: 0, right: 18, bottom: 20, width: 8, height: 20 }]; },
      };
    },
    createTreeWalker(root, _what, filter) {
      const nodes = [];
      const walk = (n) => {
        for (const c of n.childNodes ?? []) {
          if (c.nodeType === 3) {
            if (!filter || filter.acceptNode(c) === 1) nodes.push(c);
          } else {
            walk(c);
          }
        }
      };
      walk(root);
      let idx = 0;
      return { nextNode: () => nodes[idx++] ?? null };
    },
  };
  try {
    return fn();
  } finally {
    globalThis.document = prevDoc;
    globalThis.NodeFilter = prevFilter;
  }
}

test('coalesceLineEdits merges single, multi-line, disjoint, and overlapping edits', () => {
  // Single-line edit.
  assert.deepEqual(
    coalesceLineEdits([{ textVersion: 2, start: 5, oldEnd: 5, newEnd: 5 }], 1, 10, 10),
    { start: 5, oldEnd: 5, newEnd: 5 },
  );

  // Split line 1 into 2 lines, then edit line 2 (inside new region).
  assert.deepEqual(
    coalesceLineEdits([
      { textVersion: 2, start: 1, oldEnd: 1, newEnd: 2 },
      { textVersion: 3, start: 2, oldEnd: 2, newEnd: 3 },
    ], 1, 5, 7),
    { start: 1, oldEnd: 1, newEnd: 3 },
  );

  // Delete lines [1,2] -> [1], then split old line 4 (now index 3) into 2 lines.
  assert.deepEqual(
    coalesceLineEdits([
      { textVersion: 2, start: 1, oldEnd: 2, newEnd: 1 },
      { textVersion: 3, start: 3, oldEnd: 3, newEnd: 4 },
    ], 1, 5, 5),
    { start: 1, oldEnd: 4, newEnd: 4 },
  );

  // Edit overlapping left and right across shifted region.
  assert.deepEqual(
    coalesceLineEdits([
      { textVersion: 2, start: 1, oldEnd: 1, newEnd: 2 },
      { textVersion: 3, start: 0, oldEnd: 4, newEnd: 0 },
    ], 1, 5, 2),
    { start: 0, oldEnd: 3, newEnd: 0 },
  );

  // Edit before previous splice.
  assert.deepEqual(
    coalesceLineEdits([
      { textVersion: 2, start: 1, oldEnd: 1, newEnd: 2 },
      { textVersion: 3, start: 0, oldEnd: 0, newEnd: 1 },
    ], 1, 5, 7),
    { start: 0, oldEnd: 1, newEnd: 3 },
  );

  // Version gap returns null so renderer falls back safely.
  assert.equal(
    coalesceLineEdits([{ textVersion: 4, start: 0, oldEnd: 0, newEnd: 0 }], 1, 5, 5),
    null,
  );
});

test('Buffer tracks lineEdits for insert/delete and clears on touch/setText', () => {
  const b = new Buffer('*test-line-edits*');
  b.setText('a\nb\nc');
  assert.equal(b.lineEdits.length, 0);
  const cv0 = b.contentVersion;

  b.insertText(2, 'X');
  assert.equal(b.contentVersion, cv0);
  assert.equal(b.lineEdits.length, 1);
  assert.deepEqual(b.lineEdits[0], { textVersion: b.textVersion, start: 1, oldEnd: 1, newEnd: 1 });

  b.insertText(3, '\nY');
  assert.equal(b.contentVersion, cv0);
  assert.deepEqual(b.lineEdits.at(-1), { textVersion: b.textVersion, start: 1, oldEnd: 1, newEnd: 2 });

  b.deleteText(2, 5); // deletes "X\nY"
  assert.equal(b.contentVersion, cv0);
  assert.deepEqual(b.lineEdits.at(-1), { textVersion: b.textVersion, start: 1, oldEnd: 2, newEnd: 1 });

  b.touch();
  assert.equal(b.contentVersion, cv0 + 1);
  assert.equal(b.lineEdits.length, 0);
});

test('renderView wrapped incremental path only decorates edited line and updates input text in place', () => {
  withFakeDom(() => {
    const b = new Buffer('*test-wrapped-inc*');
    b.locals.set('truncate-lines', false);
    b.locals.set('display-line-numbers', false);
    b.setText('line0\nline1\nline2\nhello');

    let calls = [];
    b.decorators.push((_buf, line) => {
      calls.push(line);
      if (line === 3) {
        return [
          { lineFace: 'agent-input' },
          { before: '⠋', face: 'agent-spinner', priority: 0 },
          { before: '❯ ', face: 'agent-prompt', priority: 1 },
        ];
      }
      return [];
    });

    const win = {
      buffer: b,
      bodyEl: makeFakeElement('div'),
      spacerEl: makeFakeElement('div'),
      linesEl: makeFakeElement('div'),
      cursorEl: makeFakeElement('div'),
      lineEls: new Map(),
      geom: { viewH: 400, viewW: 600, scrollTop: 0, scrollLeft: 0, rect: { left: 0, top: 0, right: 600, bottom: 400 }, maxTop: Infinity, maxLeft: Infinity },
    };

    b.point.set(b.length);
    renderView(win, true, b.point.pos);
    const inputEl = win.lineEls.get(3);
    const line0El = win.lineEls.get(0);
    assert.equal(calls.length, 4);

    // Type one character on the last (input) line: only line 3 should be decorated,
    // and the existing DOM element should be reused in place.
    calls = [];
    b.insert( '!');
    renderView(win, true, b.point.pos);
    assert.deepEqual(calls, [3]);
    assert.equal(win.lineEls.get(3), inputEl);
    assert.equal(win.lineEls.get(0), line0El);
    assert.equal(inputEl.lastChild.lastChild.data, 'hello!');

    // Insert a newline in the middle of the buffer: only line 1 and 2 are decorated.
    calls = [];
    b.insertText(7, '\nnew');
    renderView(win, true, b.point.pos);
    assert.deepEqual(calls, [1, 2]);
    assert.equal(win.linesEl.children.length, 5);
    assert.equal(win.lineEls.get(0), line0El);
    assert.equal(win.lineEls.get(4), inputEl);
  });
});

test('renderView renders inline video and audio players and reuses elements across line shifts', () => {
  withFakeDom(() => {
    const b = new Buffer('*test-media*');
    b.locals.set('truncate-lines', false);
    b.locals.set('display-line-numbers', false);
    b.setText('see clip\nlisten');

    const mediaByLine = new Map([
      [0, [{ src: 'polymer-media://localhost/vid1', kind: 'video', mime: 'video/mp4', label: 'demo.mp4' }]],
      [1, [{ src: 'polymer-media://localhost/aud1', kind: 'audio', mime: 'audio/wav', label: 'voice.wav' }]],
    ]);
    b.decorators.push((_buf, line) => (mediaByLine.get(line) ?? []).map((media) => ({ media })));

    const win = {
      buffer: b,
      bodyEl: makeFakeElement('div'),
      spacerEl: makeFakeElement('div'),
      linesEl: makeFakeElement('div'),
      cursorEl: makeFakeElement('div'),
      lineEls: new Map(),
      geom: { viewH: 400, viewW: 600, scrollTop: 0, scrollLeft: 0, rect: { left: 0, top: 0, right: 600, bottom: 400 }, maxTop: Infinity, maxLeft: Infinity },
    };

    renderView(win, true, 0);
    const vidLine = win.lineEls.get(0);
    const audLine = win.lineEls.get(1);
    assert.ok(vidLine.classList.contains('has-media'));
    assert.ok(audLine.classList.contains('has-media'));

    const vidWrap = vidLine.lastChild.firstChild;
    const audWrap = audLine.lastChild.firstChild;
    assert.equal(vidWrap.firstChild.tagName, 'VIDEO');
    assert.equal(vidWrap.firstChild.src, 'polymer-media://localhost/vid1');
    assert.equal(vidWrap.firstChild.controls, true);
    assert.equal(audWrap.querySelector('audio').src, 'polymer-media://localhost/aud1');
    assert.equal(audWrap.firstChild.textContent, 'voice.wav');

    // Shift both media lines down by 1 (simulating streaming text above).
    mediaByLine.clear();
    mediaByLine.set(1, [{ src: 'polymer-media://localhost/vid1', kind: 'video', mime: 'video/mp4', label: 'demo.mp4' }]);
    mediaByLine.set(2, [{ src: 'polymer-media://localhost/aud1', kind: 'audio', mime: 'audio/wav', label: 'voice.wav' }]);
    b.setText('prepended\nsee clip\nlisten');
    renderView(win, true, 0);

    // Elements are cached by src so playback state is preserved across redraws/shifts.
    assert.equal(win.lineEls.get(1).lastChild.firstChild, vidWrap);
    assert.equal(win.lineEls.get(2).lastChild.firstChild, audWrap);
  });
});
