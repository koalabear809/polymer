// Pointer and wheel state machine for draw-mode.
// Handles pan (hand tool, middle-drag, wheel), zoom (Ctrl/Cmd-wheel), select/move/marquee,
// 8-handle resize (Shift aspect lock, Alt center), line/arrow endpoint dragging + binding,
// shape/linear/freedraw creation, and double-click text/label editing.

import {
  createElement, cloneData, SHAPE_TYPES, LINEAR_TYPES,
} from './schema.js';
import {
  elementBounds, selectionBounds, hitTestElements, hitTestBindableShape,
  elementsInMarquee, hitTestHandle, hitTestEndpoint, RESIZE_HANDLE_CURSORS,
  applyResize, resizeElement, snapValue, snapAngle, normalizeLinearOrigin,
  shapeAnchorPoint, updateBoundConnectors, screenToWorld, zoomAtScreenPoint,
  MIN_SIZE,
} from './geometry.js';
import { simplifyPoints } from './sketch.js';
import { measureTextBox } from './canvas.js';

export const TOOLS = [
  { id: 'select', key: '1', altKey: 'v', label: 'Select' },
  { id: 'hand', key: 'h', altKey: '', label: 'Hand (Pan)' },
  { id: 'rect', key: '2', altKey: 'r', label: 'Rectangle' },
  { id: 'diamond', key: '3', altKey: 'd', label: 'Diamond' },
  { id: 'ellipse', key: '4', altKey: 'o', label: 'Ellipse' },
  { id: 'arrow', key: '5', altKey: 'a', label: 'Arrow' },
  { id: 'line', key: '6', altKey: 'l', label: 'Line' },
  { id: 'freedraw', key: '7', altKey: 'p', label: 'Freedraw' },
  { id: 'text', key: '8', altKey: 't', label: 'Text' },
];

/**
 * Attach pointer & double-click handlers to `canvas` for a draw controller `ctl`.
 * `ctl` provides: `{ state, markDirty, render, openTextEditor, closeTextEditor, setTool, selectWindow }`.
 */
export function attachCanvasInteractions(canvas, ctl) {
  let drag = null; // active drag session state

  const screenPos = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const snapPt = (wx, wy, state) => {
    const v = state.scene.view;
    if (!v.snap) return { x: wx, y: wy };
    return { x: snapValue(wx, v.gridSize), y: snapValue(wy, v.gridSize) };
  };

  function updateCursor(e) {
    const state = ctl.state;
    if (drag) {
      if (drag.kind === 'pan') canvas.style.cursor = 'grabbing';
      else if (drag.kind === 'resize') canvas.style.cursor = RESIZE_HANDLE_CURSORS[drag.handleId] || 'default';
      else if (drag.kind === 'move') canvas.style.cursor = 'move';
      else canvas.style.cursor = 'crosshair';
      return;
    }
    if (state.tool === 'hand') { canvas.style.cursor = 'grab'; return; }
    if (state.tool !== 'select') { canvas.style.cursor = 'crosshair'; return; }

    const s = screenPos(e);
    const w = screenToWorld(s.x, s.y, state.scene.view);
    const invZ = 1 / state.scene.view.zoom;
    const selectedEls = state.scene.elements.filter((el) => state.selection.has(el.id));

    if (selectedEls.length === 1 && LINEAR_TYPES.has(selectedEls[0].type)) {
      if (hitTestEndpoint(selectedEls[0], w.x, w.y, 9 * invZ) !== null) {
        canvas.style.cursor = 'grab';
        return;
      }
    } else if (selectedEls.length) {
      const b = selectionBounds(selectedEls);
      const hid = hitTestHandle(b, w.x, w.y, 8 * invZ, 5 * invZ);
      if (hid) { canvas.style.cursor = RESIZE_HANDLE_CURSORS[hid]; return; }
    }

    const hit = hitTestElements(state.scene.elements, w.x, w.y, 8 * invZ);
    canvas.style.cursor = hit ? 'move' : 'default';
  }

  function onPointerDown(e) {
    const state = ctl.state;
    ctl.selectWindow?.();
    if (state.editingId) ctl.closeTextEditor(true);

    // Middle button always pans; left button acts on the active tool.
    if (e.button === 1 || (e.button === 0 && state.tool === 'hand')) {
      e.preventDefault();
      const s = screenPos(e);
      drag = {
        kind: 'pan',
        pointerId: e.pointerId,
        startScreenX: s.x,
        startScreenY: s.y,
        origViewX: state.scene.view.x,
        origViewY: state.scene.view.y,
      };
      canvas.setPointerCapture?.(e.pointerId);
      updateCursor(e);
      return;
    }

    if (e.button !== 0) return;
    e.preventDefault();

    const s = screenPos(e);
    const w = screenToWorld(s.x, s.y, state.scene.view);
    const invZ = 1 / state.scene.view.zoom;
    const elements = state.scene.elements;

    if (state.tool === 'select') {
      const selectedEls = elements.filter((el) => state.selection.has(el.id));

      // 1. Check endpoint drag for single selected line/arrow
      if (selectedEls.length === 1 && LINEAR_TYPES.has(selectedEls[0].type)) {
        const epIdx = hitTestEndpoint(selectedEls[0], w.x, w.y, 9 * invZ);
        if (epIdx !== null) {
          state.history.beginBatch(elements, state.selection);
          drag = {
            kind: 'endpoint',
            pointerId: e.pointerId,
            el: selectedEls[0],
            origEl: cloneData(selectedEls[0]),
            epIdx,
            moved: false,
          };
          canvas.setPointerCapture?.(e.pointerId);
          updateCursor(e);
          return;
        }
      }

      // 2. Check 8-handle resize on current selection
      if (selectedEls.length) {
        const b = selectionBounds(selectedEls);
        const hid = hitTestHandle(b, w.x, w.y, 8 * invZ, 5 * invZ);
        if (hid) {
          state.history.beginBatch(elements, state.selection);
          drag = {
            kind: 'resize',
            pointerId: e.pointerId,
            handleId: hid,
            startWorld: w,
            origBounds: b,
            items: selectedEls.map((el) => ({ el, orig: cloneData(el) })),
            moved: false,
          };
          canvas.setPointerCapture?.(e.pointerId);
          updateCursor(e);
          return;
        }
      }

      // 3. Hit-test elements top-down
      const hit = hitTestElements(elements, w.x, w.y, 8 * invZ);
      if (hit) {
        if (e.shiftKey) {
          if (state.selection.has(hit.id)) state.selection.delete(hit.id);
          else state.selection.add(hit.id);
          ctl.render(true);
          return;
        }
        if (!state.selection.has(hit.id)) {
          state.selection = new Set([hit.id]);
        }
        const moving = elements.filter((el) => state.selection.has(el.id));
        state.history.beginBatch(elements, state.selection);
        drag = {
          kind: 'move',
          pointerId: e.pointerId,
          startWorld: w,
          items: moving.map((el) => ({ el, origX: el.x, origY: el.y })),
          movedIds: new Set(moving.map((el) => el.id)),
          moved: false,
        };
        canvas.setPointerCapture?.(e.pointerId);
        ctl.render(true);
        updateCursor(e);
        return;
      }

      // 4. Empty space -> marquee selection
      if (!e.shiftKey) state.selection = new Set();
      drag = {
        kind: 'marquee',
        pointerId: e.pointerId,
        startWorld: w,
        baseSelection: new Set(state.selection),
      };
      state.marquee = { x: w.x, y: w.y, w: 0, h: 0 };
      canvas.setPointerCapture?.(e.pointerId);
      ctl.render(true);
      updateCursor(e);
      return;
    }

    // Text tool: place a new text element and immediately open the inline editor.
    if (state.tool === 'text') {
      const sp = snapPt(w.x, w.y, state);
      state.history.record(elements, state.selection);
      const dims = measureTextBox('', state.style.fontSize, state.style.fontFamily, state.palette);
      const el = createElement('text', {
        ...state.style,
        x: sp.x,
        y: sp.y - dims.h / 2,
        w: dims.w,
        h: dims.h,
        text: '',
        textAlign: 'left',
      });
      elements.push(el);
      state.selection = new Set([el.id]);
      ctl.markDirty();
      ctl.render(true);
      ctl.openTextEditor(el, { isNew: true });
      if (!state.toolLocked) ctl.setTool('select', true);
      return;
    }

    // Shape creation (rect / diamond / ellipse)
    if (SHAPE_TYPES.has(state.tool)) {
      const sp = snapPt(w.x, w.y, state);
      state.history.beginBatch(elements, state.selection);
      const el = createElement(state.tool, {
        ...state.style,
        x: sp.x,
        y: sp.y,
        w: 0,
        h: 0,
      });
      elements.push(el);
      state.selection = new Set([el.id]);
      drag = {
        kind: 'create-shape',
        pointerId: e.pointerId,
        el,
        startWorld: sp,
        moved: false,
      };
      canvas.setPointerCapture?.(e.pointerId);
      ctl.render(true);
      updateCursor(e);
      return;
    }

    // Line / Arrow creation (with automatic start/end binding unless Alt is held)
    if (LINEAR_TYPES.has(state.tool)) {
      const sp = snapPt(w.x, w.y, state);
      state.history.beginBatch(elements, state.selection);
      const startTarget = !e.altKey ? hitTestBindableShape(elements, w.x, w.y, 12 * invZ) : null;
      const el = createElement(state.tool, {
        ...state.style,
        x: sp.x,
        y: sp.y,
        points: [[0, 0], [0, 0]],
        startArrow: state.tool === 'arrow' ? state.style.startArrow : 'none',
        endArrow: state.tool === 'arrow' ? (state.style.endArrow === 'none' ? 'arrow' : state.style.endArrow) : 'none',
        startBinding: startTarget ? { elementId: startTarget.id, anchor: 'auto', gap: 4 } : null,
        endBinding: null,
      });
      elements.push(el);
      state.selection = new Set([el.id]);
      state.bindTargetId = startTarget?.id ?? null;
      drag = {
        kind: 'create-linear',
        pointerId: e.pointerId,
        el,
        startWorld: sp,
        startTarget,
        moved: false,
      };
      canvas.setPointerCapture?.(e.pointerId);
      ctl.render(true);
      updateCursor(e);
      return;
    }

    // Freedraw
    if (state.tool === 'freedraw') {
      state.history.beginBatch(elements, state.selection);
      const el = createElement('freedraw', {
        ...state.style,
        x: w.x,
        y: w.y,
        points: [[0, 0]],
      });
      elements.push(el);
      state.selection = new Set([el.id]);
      drag = {
        kind: 'freedraw',
        pointerId: e.pointerId,
        el,
        rawPoints: [[0, 0]],
      };
      canvas.setPointerCapture?.(e.pointerId);
      ctl.render(false);
      updateCursor(e);
    }
  }

  function onPointerMove(e) {
    const state = ctl.state;
    if (!drag) {
      updateCursor(e);
      return;
    }

    const s = screenPos(e);
    const w = screenToWorld(s.x, s.y, state.scene.view);
    const invZ = 1 / state.scene.view.zoom;
    const elements = state.scene.elements;

    if (drag.kind === 'pan') {
      state.scene.view.x = drag.origViewX + (s.x - drag.startScreenX);
      state.scene.view.y = drag.origViewY + (s.y - drag.startScreenY);
      ctl.render(false);
      return;
    }

    if (drag.kind === 'move') {
      let dx = w.x - drag.startWorld.x;
      let dy = w.y - drag.startWorld.y;
      if (state.scene.view.snap) {
        const g = state.scene.view.gridSize;
        const lead = drag.items[0];
        dx = snapValue(lead.origX + dx, g) - lead.origX;
        dy = snapValue(lead.origY + dy, g) - lead.origY;
      }
      if (!drag.moved && Math.hypot(dx, dy) < 1.5 * invZ) return;
      drag.moved = true;
      for (const item of drag.items) {
        item.el.x = item.origX + dx;
        item.el.y = item.origY + dy;
      }
      // Keep bound connectors attached when their shapes move (unless the connector itself is being moved).
      const unboundMovedShapes = new Set(
        drag.items.filter((i) => SHAPE_TYPES.has(i.el.type)).map((i) => i.el.id),
      );
      if (unboundMovedShapes.size) {
        updateBoundConnectors(elements, unboundMovedShapes);
      }
      ctl.render(false);
      return;
    }

    if (drag.kind === 'resize') {
      const dx = w.x - drag.startWorld.x;
      const dy = w.y - drag.startWorld.y;
      if (!drag.moved && Math.hypot(dx, dy) < 1 * invZ) return;
      drag.moved = true;
      const nextBounds = applyResize(drag.origBounds, drag.handleId, dx, dy, {
        preserveAspect: e.shiftKey,
        fromCenter: e.altKey,
        snapGrid: state.scene.view.snap ? state.scene.view.gridSize : 0,
      });
      const movedShapes = new Set();
      for (const item of drag.items) {
        resizeElement(item.el, item.orig, drag.origBounds, nextBounds);
        if (SHAPE_TYPES.has(item.el.type)) movedShapes.add(item.el.id);
      }
      if (movedShapes.size) updateBoundConnectors(elements, movedShapes);
      ctl.render(false);
      return;
    }

    if (drag.kind === 'endpoint') {
      drag.moved = true;
      const el = drag.el;
      const lastIdx = el.points.length - 1;
      const otherIdx = drag.epIdx === 0 ? lastIdx : 0;
      const ox = el.x + el.points[otherIdx][0];
      const oy = el.y + el.points[otherIdx][1];

      let tx = w.x;
      let ty = w.y;
      if (e.shiftKey) [tx, ty] = snapAngle(ox, oy, tx, ty);
      else if (state.scene.view.snap) {
        tx = snapValue(tx, state.scene.view.gridSize);
        ty = snapValue(ty, state.scene.view.gridSize);
      }

      const target = !e.altKey ? hitTestBindableShape(elements, w.x, w.y, 12 * invZ) : null;
      state.bindTargetId = target?.id ?? null;

      if (target) {
        const anchorPt = shapeAnchorPoint(target, ox, oy, 4);
        tx = anchorPt.x;
        ty = anchorPt.y;
      }

      if (drag.epIdx === 0) {
        el.startBinding = target ? { elementId: target.id, anchor: 'auto', gap: 4 } : null;
      } else {
        el.endBinding = target ? { elementId: target.id, anchor: 'auto', gap: 4 } : null;
      }

      el.points[drag.epIdx] = [tx - el.x, ty - el.y];
      normalizeLinearOrigin(el);
      // If the opposite end is bound, re-aim it smoothly toward the new endpoint.
      if ((drag.epIdx === 0 && el.endBinding) || (drag.epIdx !== 0 && el.startBinding)) {
        updateBoundConnectors(elements, null);
      }
      ctl.render(false);
      return;
    }

    if (drag.kind === 'marquee') {
      state.marquee = {
        x: drag.startWorld.x,
        y: drag.startWorld.y,
        w: w.x - drag.startWorld.x,
        h: w.y - drag.startWorld.y,
      };
      const hits = elementsInMarquee(elements, state.marquee);
      const next = new Set(drag.baseSelection);
      for (const h of hits) next.add(h.id);
      state.selection = next;
      ctl.render(false);
      return;
    }

    if (drag.kind === 'create-shape') {
      drag.moved = true;
      const cur = snapPt(w.x, w.y, state);
      let dx = cur.x - drag.startWorld.x;
      let dy = cur.y - drag.startWorld.y;
      if (e.shiftKey) {
        const side = Math.max(Math.abs(dx), Math.abs(dy));
        dx = Math.sign(dx || 1) * side;
        dy = Math.sign(dy || 1) * side;
      }
      if (e.altKey) {
        drag.el.x = drag.startWorld.x - Math.abs(dx);
        drag.el.y = drag.startWorld.y - Math.abs(dy);
        drag.el.w = Math.abs(dx) * 2;
        drag.el.h = Math.abs(dy) * 2;
      } else {
        drag.el.x = dx < 0 ? drag.startWorld.x + dx : drag.startWorld.x;
        drag.el.y = dy < 0 ? drag.startWorld.y + dy : drag.startWorld.y;
        drag.el.w = Math.abs(dx);
        drag.el.h = Math.abs(dy);
      }
      ctl.render(false);
      return;
    }

    if (drag.kind === 'create-linear') {
      drag.moved = true;
      const el = drag.el;
      let ex = w.x;
      let ey = w.y;
      if (e.shiftKey) [ex, ey] = snapAngle(drag.startWorld.x, drag.startWorld.y, ex, ey);
      else if (state.scene.view.snap) {
        ex = snapValue(ex, state.scene.view.gridSize);
        ey = snapValue(ey, state.scene.view.gridSize);
      }

      const endTarget = !e.altKey ? hitTestBindableShape(elements, w.x, w.y, 12 * invZ) : null;
      const validEndTarget = endTarget && endTarget.id !== drag.startTarget?.id ? endTarget : null;
      state.bindTargetId = validEndTarget?.id ?? null;

      let sx = drag.startWorld.x;
      let sy = drag.startWorld.y;
      if (drag.startTarget) {
        const aim = validEndTarget
          ? (() => { const b = elementBounds(validEndTarget); return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; })()
          : { x: ex, y: ey };
        const p = shapeAnchorPoint(drag.startTarget, aim.x, aim.y, 4);
        sx = p.x;
        sy = p.y;
      }
      if (validEndTarget) {
        const aim = drag.startTarget
          ? (() => { const b = elementBounds(drag.startTarget); return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; })()
          : { x: sx, y: sy };
        const p = shapeAnchorPoint(validEndTarget, aim.x, aim.y, 4);
        ex = p.x;
        ey = p.y;
        el.endBinding = { elementId: validEndTarget.id, anchor: 'auto', gap: 4 };
      } else {
        el.endBinding = null;
      }

      el.x = sx;
      el.y = sy;
      el.points = [[0, 0], [ex - sx, ey - sy]];
      ctl.render(false);
      return;
    }

    if (drag.kind === 'freedraw') {
      const rx = w.x - drag.el.x;
      const ry = w.y - drag.el.y;
      const prev = drag.rawPoints[drag.rawPoints.length - 1];
      if (Math.hypot(rx - prev[0], ry - prev[1]) >= 2 * invZ) {
        drag.rawPoints.push([rx, ry]);
        drag.el.points = drag.rawPoints;
        ctl.render(false);
      }
    }
  }

  function onPointerUp(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    const state = ctl.state;
    const elements = state.scene.elements;
    state.bindTargetId = null;

    if (canvas.hasPointerCapture?.(d.pointerId)) {
      canvas.releasePointerCapture(d.pointerId);
    }

    if (d.kind === 'pan') {
      updateCursor(e);
      return;
    }

    if (d.kind === 'marquee') {
      state.marquee = null;
      ctl.render(true);
      updateCursor(e);
      return;
    }

    if (d.kind === 'move' || d.kind === 'resize' || d.kind === 'endpoint') {
      state.history.commitBatch(d.moved);
      if (d.moved) ctl.markDirty();
      ctl.render(true);
      updateCursor(e);
      return;
    }

    if (d.kind === 'create-shape') {
      // Discard accidental micro-clicks without dragging.
      if (!d.moved || (d.el.w < MIN_SIZE && d.el.h < MIN_SIZE)) {
        const idx = elements.indexOf(d.el);
        if (idx >= 0) elements.splice(idx, 1);
        state.selection = new Set();
        state.history.cancelBatch();
      } else {
        d.el.w = Math.max(MIN_SIZE, d.el.w);
        d.el.h = Math.max(MIN_SIZE, d.el.h);
        state.history.commitBatch(true);
        ctl.markDirty();
        if (!state.toolLocked) ctl.setTool('select', true);
      }
      ctl.render(true);
      updateCursor(e);
      return;
    }

    if (d.kind === 'create-linear') {
      const p1 = d.el.points[d.el.points.length - 1];
      if (!d.moved || Math.hypot(p1[0], p1[1]) < 6) {
        const idx = elements.indexOf(d.el);
        if (idx >= 0) elements.splice(idx, 1);
        state.selection = new Set();
        state.history.cancelBatch();
      } else {
        state.history.commitBatch(true);
        ctl.markDirty();
        if (!state.toolLocked) ctl.setTool('select', true);
      }
      ctl.render(true);
      updateCursor(e);
      return;
    }

    if (d.kind === 'freedraw') {
      if (d.rawPoints.length < 2) {
        const idx = elements.indexOf(d.el);
        if (idx >= 0) elements.splice(idx, 1);
        state.selection = new Set();
        state.history.cancelBatch();
      } else {
        d.el.points = simplifyPoints(d.rawPoints, 1.4 / Math.max(0.5, state.scene.view.zoom));
        state.history.commitBatch(true);
        ctl.markDirty();
      }
      ctl.render(true);
      updateCursor(e);
    }
  }

  function onDoubleClick(e) {
    if (e.button !== 0) return;
    const state = ctl.state;
    const s = screenPos(e);
    const w = screenToWorld(s.x, s.y, state.scene.view);
    const invZ = 1 / state.scene.view.zoom;
    const hit = hitTestElements(state.scene.elements, w.x, w.y, 10 * invZ);

    if (hit && (hit.type === 'text' || SHAPE_TYPES.has(hit.type) || LINEAR_TYPES.has(hit.type))) {
      e.preventDefault();
      state.selection = new Set([hit.id]);
      ctl.render(true);
      ctl.openTextEditor(hit, { isNew: false });
      return;
    }

    // Double-click empty canvas in select tool -> quick-create text right there.
    if (!hit && state.tool === 'select') {
      e.preventDefault();
      const sp = snapPt(w.x, w.y, state);
      state.history.record(state.scene.elements, state.selection);
      const dims = measureTextBox('', state.style.fontSize, state.style.fontFamily, state.palette);
      const el = createElement('text', {
        ...state.style,
        x: sp.x,
        y: sp.y - dims.h / 2,
        w: dims.w,
        h: dims.h,
        text: '',
        textAlign: 'left',
      });
      state.scene.elements.push(el);
      state.selection = new Set([el.id]);
      ctl.markDirty();
      ctl.render(true);
      ctl.openTextEditor(el, { isNew: true });
    }
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('dblclick', onDoubleClick);

  return {
    handleWheel(e) {
      const state = ctl.state;
      const r = canvas.getBoundingClientRect();
      const sx = e.clientX - r.left;
      const sy = e.clientY - r.top;
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * 0.0025);
        state.scene.view = zoomAtScreenPoint(state.scene.view, sx, sy, state.scene.view.zoom * factor);
      } else {
        const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
        state.scene.view.x -= dx;
        state.scene.view.y -= dy;
      }
      ctl.render(false);
      ctl.syncUi();
      return true;
    },
    destroy() {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('dblclick', onDoubleClick);
    },
  };
}
