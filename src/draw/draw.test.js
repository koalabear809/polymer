// node --test src/draw/draw.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../vim/test-dom.js';

import {
  PDRAW_FORMAT, PDRAW_VERSION, ELEMENT_TYPES,
  createEmptyScene, createElement, parseScene, serializeScene, resolveColor,
} from './schema.js';
import {
  elementBounds, selectionBounds, hitTestElement, hitTestElements, elementsInMarquee,
  applyResize, resizeElement, snapAngle, shapeAnchorPoint, updateBoundConnectors,
  screenToWorld, worldToScreen, zoomAtScreenPoint, fitViewToElements,
} from './geometry.js';
import {
  sketchLine, sketchRect, sketchDiamond, sketchEllipse, sketchArrowhead,
  hachurePolygon, hachureEllipse, simplifyPoints, opsToSvgPath,
} from './sketch.js';
import { DrawHistory } from './history.js';
import { getBufferCreate, generateNewBufferName } from '../core/buffer.js';
import { setMajorMode } from '../core/modes.js';
import { getVarOr, runHooksAsync } from '../core/registry.js';
import '../commands/language-modes.js';
import './index.js';

// ---------------------------------------------------------------------------
// Schema & .pdraw round-trip

test('schema: parseScene handles empty input and round-trips all element types + unknown fields', () => {
  const empty = parseScene('   ');
  assert.equal(empty.format, PDRAW_FORMAT);
  assert.equal(empty.version, PDRAW_VERSION);
  assert.deepEqual(empty.elements, []);

  const scene = createEmptyScene();
  scene.customMeta = { generatedBy: 'mcp-agent' };
  for (const type of ELEMENT_TYPES) {
    scene.elements.push(createElement(type, {
      x: 10,
      y: 20,
      w: 120,
      h: 60,
      points: [[0, 0], [80, 40]],
      text: 'Hello',
      label: 'Box',
      customTag: `tag-${type}`,
    }));
  }

  const json = serializeScene(scene);
  assert.ok(json.endsWith('\n'));
  const parsed = parseScene(json);
  assert.equal(parsed.elements.length, ELEMENT_TYPES.length);
  assert.deepEqual(parsed.customMeta, { generatedBy: 'mcp-agent' });
  assert.equal(parsed.elements[0].customTag, 'tag-rect');
  assert.equal(parsed.elements.find((e) => e.type === 'arrow').endArrow, 'arrow');
  assert.equal(parsed.elements.find((e) => e.type === 'line').endArrow, 'none');
});

test('schema: resolveColor maps semantic theme tokens and passes raw CSS colors through', () => {
  const palette = { fg: '#ffffff', accent: '#00aaff', transparent: 'transparent' };
  assert.equal(resolveColor('fg', palette), '#ffffff');
  assert.equal(resolveColor('accent', palette), '#00aaff');
  assert.equal(resolveColor('transparent', palette), 'transparent');
  assert.equal(resolveColor('#e03131', palette), '#e03131');
});

// ---------------------------------------------------------------------------
// Geometry: hit-testing, marquee, resizing, snapping, arrow bindings

test('geometry: hitTestElement distinguishes hollow vs filled shapes and z-order', () => {
  const hollow = createElement('rect', { x: 0, y: 0, w: 100, h: 100, fill: 'transparent', label: '' });
  assert.equal(hitTestElement(hollow, 50, 50, 6), false); // center of hollow unlabeled rect misses
  assert.equal(hitTestElement(hollow, 0, 50, 6), true); // edge hits

  const filled = createElement('rect', { x: 0, y: 0, w: 100, h: 100, fill: 'accent', fillStyle: 'solid' });
  assert.equal(hitTestElement(filled, 50, 50, 6), true);

  const diamond = createElement('diamond', { x: 0, y: 0, w: 100, h: 100, fill: 'green', fillStyle: 'hachure' });
  assert.equal(hitTestElement(diamond, 50, 50, 6), true);
  assert.equal(hitTestElement(diamond, 5, 5, 4), false); // outside diamond corner

  const ellipse = createElement('ellipse', { x: 0, y: 0, w: 100, h: 100, fill: 'transparent' });
  assert.equal(hitTestElement(ellipse, 50, 50, 6), false);
  assert.equal(hitTestElement(ellipse, 100, 50, 6), true);

  const arrow = createElement('arrow', { x: 0, y: 0, points: [[0, 0], [100, 0]], label: 'HTTP' });
  assert.equal(hitTestElement(arrow, 50, 2, 6), true);
  assert.equal(hitTestElement(arrow, 50, 40, 6), false);

  // Top-most element wins in hitTestElements
  const top = createElement('rect', { id: 'top', x: 10, y: 10, w: 80, h: 80, fill: 'accent', fillStyle: 'solid' });
  assert.equal(hitTestElements([filled, top], 50, 50, 6)?.id, 'top');
});

test('geometry: marquee selection, 8-handle resize with aspect/center/snap, and polyline scaling', () => {
  const r1 = createElement('rect', { id: 'r1', x: 0, y: 0, w: 50, h: 50 });
  const r2 = createElement('rect', { id: 'r2', x: 200, y: 200, w: 50, h: 50 });
  assert.deepEqual(elementsInMarquee([r1, r2], { x: -10, y: -10, w: 40, h: 40 }).map((e) => e.id), ['r1']);

  // Normal resize from SE
  const orig = { x: 10, y: 20, w: 100, h: 50 };
  const resized = applyResize(orig, 'se', 40, 30);
  assert.deepEqual(resized, { x: 10, y: 20, w: 140, h: 80 });

  // Shift aspect-locked resize (2:1 aspect preserved)
  const locked = applyResize(orig, 'se', 100, 10, { preserveAspect: true });
  assert.ok(Math.abs(locked.w / locked.h - 2) < 1e-6);

  // Alt resize from center
  const centered = applyResize(orig, 'se', 20, 10, { fromCenter: true });
  assert.deepEqual(centered, { x: -10, y: 10, w: 140, h: 70 });

  // Grid snapping
  const snapped = applyResize({ x: 0, y: 0, w: 40, h: 40 }, 'se', 17, 23, { snapGrid: 20 });
  assert.deepEqual(snapped, { x: 0, y: 0, w: 60, h: 60 });

  // Resize polyline proportionally
  const line = createElement('line', { x: 0, y: 0, points: [[0, 0], [50, 25]] });
  const origLine = structuredClone(line);
  const lb = elementBounds(line);
  resizeElement(line, origLine, lb, { x: 10, y: 20, w: 100, h: 50 });
  assert.deepEqual(elementBounds(line), { x: 10, y: 20, w: 100, h: 50 });
});

test('geometry: snapAngle snaps to 15-degree increments and arrow bindings follow moved shapes', () => {
  const [sx, sy] = snapAngle(0, 0, 100, 5);
  assert.ok(Math.abs(sy) < 1e-6 && Math.abs(sx - Math.hypot(100, 5)) < 1e-6);

  const a = createElement('rect', { id: 'a', x: 0, y: 0, w: 100, h: 60 });
  const b = createElement('rect', { id: 'b', x: 300, y: 0, w: 100, h: 60 });
  const arrow = createElement('arrow', {
    id: 'arr',
    x: 100,
    y: 30,
    points: [[0, 0], [200, 0]],
    startBinding: { elementId: 'a', anchor: 'auto', gap: 4 },
    endBinding: { elementId: 'b', anchor: 'auto', gap: 4 },
  });

  // Anchor points land on right edge of A (+4px) and left edge of B (-4px)
  const pA = shapeAnchorPoint(a, 350, 30, 4);
  assert.ok(Math.abs(pA.x - 104) < 1e-6 && Math.abs(pA.y - 30) < 1e-6);

  // Move shape B down and verify bound arrow updates cleanly
  b.y = 200;
  const updated = updateBoundConnectors([a, b, arrow], new Set(['b']));
  assert.equal(updated, true);
  const endWorldX = arrow.x + arrow.points[1][0];
  const endWorldY = arrow.y + arrow.points[1][1];
  // Ray from B center (350, 230) to A center (50, 30) exits B's top edge at (305, 200), +4px outward
  assert.ok(endWorldX > 300 && endWorldX < 306);
  assert.ok(endWorldY < 200 && endWorldY > 195);
});

test('geometry: screen/world transforms, zoomAtScreenPoint, and fitViewToElements', () => {
  const view = { x: 50, y: -20, zoom: 2 };
  const w = screenToWorld(150, 80, view);
  assert.deepEqual(w, { x: 50, y: 50 });
  assert.deepEqual(worldToScreen(w.x, w.y, view), { x: 150, y: 80 });

  // Zooming at a screen point keeps the same world point under that screen pixel
  const zoomed = zoomAtScreenPoint(view, 200, 140, 3);
  const wBefore = screenToWorld(200, 140, view);
  const wAfter = screenToWorld(200, 140, zoomed);
  assert.ok(Math.abs(wBefore.x - wAfter.x) < 1e-6 && Math.abs(wBefore.y - wAfter.y) < 1e-6);

  const box = createElement('rect', { x: 100, y: 100, w: 200, h: 100 });
  const fit = fitViewToElements([box], 800, 600);
  const centerScreen = worldToScreen(200, 150, fit);
  assert.ok(Math.abs(centerScreen.x - 400) < 1e-6 && Math.abs(centerScreen.y - 300) < 1e-6);
});

// ---------------------------------------------------------------------------
// Sketch engine

test('sketch: deterministic per seed, clean vs rough, hachure fills, simplification, and SVG paths', () => {
  const a1 = sketchRect(0, 0, 120, 80, { roughness: 1, seed: 42, roundness: 8 });
  const a2 = sketchRect(0, 0, 120, 80, { roughness: 1, seed: 42, roundness: 8 });
  const b1 = sketchRect(0, 0, 120, 80, { roughness: 1, seed: 99, roundness: 8 });
  assert.deepEqual(a1, a2);
  assert.notDeepEqual(a1, b1);

  const clean = sketchLine(0, 0, 100, 0, { roughness: 0, seed: 1 });
  assert.deepEqual(clean, [['M', 0, 0], ['L', 100, 0]]);
  assert.equal(opsToSvgPath(clean), 'M0 0 L100 0');

  const rough = sketchDiamond(0, 0, 100, 80, { roughness: 2, seed: 7 });
  assert.ok(rough.length > 8);
  assert.ok(opsToSvgPath(rough).startsWith('M'));

  const ell = sketchEllipse(50, 50, 40, 25, { roughness: 1, seed: 12 });
  assert.ok(ell.length > 10);

  const hatchPoly = hachurePolygon([[0, 0], [100, 0], [100, 60], [0, 60]], { gap: 10, seed: 5 });
  assert.ok(hatchPoly.length > 4);
  const hatchEll = hachureEllipse(50, 50, 40, 30, { gap: 10, seed: 5 });
  assert.ok(hatchEll.length > 4);

  const head = sketchArrowhead(0, 0, 100, 0, 'triangle', { strokeWidth: 2, roughness: 0, seed: 3 });
  assert.ok(head.fill.length > 0 && head.stroke.length > 0);
  assert.deepEqual(sketchArrowhead(0, 0, 100, 0, 'none'), { stroke: [], fill: [] });

  // Collinear freehand points simplify down to 2 endpoints
  const simplified = simplifyPoints([[0, 0], [10, 0.1], [20, -0.1], [30, 0], [40, 0]], 1.0);
  assert.equal(simplified.length, 2);
  assert.deepEqual(simplified[0], [0, 0]);
  assert.deepEqual(simplified[1], [40, 0]);
});

// ---------------------------------------------------------------------------
// History

test('history: undo/redo, batch transactions, and coalescing', () => {
  const h = new DrawHistory(50);
  let els = [];
  let sel = new Set();

  // Discrete record
  h.record(els, sel);
  els = [createElement('rect', { id: 'a', x: 0, y: 0, w: 50, h: 50 })];
  sel = new Set(['a']);
  assert.equal(h.canUndo, true);

  // Batch drag (collapsed into one undo step)
  h.beginBatch(els, sel);
  els[0].x = 20;
  els[0].x = 40;
  h.commitBatch(true);

  const u1 = h.undo(els, sel);
  assert.equal(u1.elements[0].x, 0);
  assert.equal(h.canRedo, true);

  const r1 = h.redo(u1.elements, u1.selection);
  assert.equal(r1.elements[0].x, 40);

  // Coalesced nudges stay one undo step
  h.record(r1.elements, r1.selection, { coalesceKey: 'nudge', coalesceMs: 1000 });
  r1.elements[0].x = 41;
  h.record(r1.elements, r1.selection, { coalesceKey: 'nudge', coalesceMs: 1000 });
  r1.elements[0].x = 42;
  const u2 = h.undo(r1.elements, r1.selection);
  assert.equal(u2.elements[0].x, 40);
});

// ---------------------------------------------------------------------------
// Mode integration (.pdraw auto-mode, before-save serialization, source toggle)

test('draw-mode: auto-mode-alist, before-save-hook serialization, and mode switching', async () => {
  const alist = getVarOr('auto-mode-alist', [], null);
  assert.ok(alist.some(([re, mode]) => mode === 'draw-mode' && re.test('architecture.pdraw')));

  const buf = getBufferCreate(generateNewBufferName('test-diagram.pdraw'));
  setMajorMode(buf, 'draw-mode');
  assert.equal(buf.mode, 'draw-mode');
  assert.equal(buf.customPointer, true);
  assert.equal(typeof buf.customRenderer, 'function');
  assert.equal(buf.readOnly, true);

  // Add an element and verify before-save-hook serializes it into buffer text
  buf.draw.scene.elements.push(createElement('rect', { id: 'node1', x: 10, y: 20, w: 120, h: 60, label: 'DB' }));
  buf.modified = true;
  await runHooksAsync('before-save-hook', buf);
  const parsed = parseScene(buf.getText());
  assert.equal(parsed.elements.length, 1);
  assert.equal(parsed.elements[0].label, 'DB');

  // Switch out to json-mode: readOnly is cleared and customRenderer is removed
  setMajorMode(buf, 'json-mode');
  assert.equal(buf.mode, 'json-mode');
  assert.equal(buf.readOnly, false);
  assert.equal(buf.customRenderer, null);
  assert.equal(buf.customPointer, false);

  // Edit raw JSON and switch back to draw-mode: new label is picked up
  buf.setText(buf.getText().replace('"DB"', '"Postgres"'));
  setMajorMode(buf, 'draw-mode');
  assert.equal(buf.draw.scene.elements[0].label, 'Postgres');
});
