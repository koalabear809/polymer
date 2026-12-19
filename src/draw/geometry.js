// Pure geometry for draw-mode: bounds, hit-testing, marquee selection, 8-handle resizing,
// endpoint dragging, angle/grid snapping, arrow bindings, and world <-> screen transforms.

import { SHAPE_TYPES, LINEAR_TYPES } from './schema.js';

export const MIN_SIZE = 8;

/** Normalize a rectangle with possibly negative width/height into { x, y, w, h } with w, h >= 0. */
export function normalizeRect(x, y, w, h) {
  return {
    x: w < 0 ? x + w : x,
    y: h < 0 ? y + h : y,
    w: Math.abs(w),
    h: Math.abs(h),
  };
}

/** Axis-aligned bounding box of a single element in world coordinates. */
export function elementBounds(el) {
  if (el.type === 'line' || el.type === 'arrow' || el.type === 'freedraw') {
    const pts = el.points?.length ? el.points : [[0, 0]];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of pts) {
      const wx = el.x + px;
      const wy = el.y + py;
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
    }
    return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
  }
  return normalizeRect(el.x, el.y, el.w ?? 0, el.h ?? 0);
}

/** Combined bounding box of an array of elements, or null if empty. */
export function selectionBounds(elements) {
  if (!elements?.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const el of elements) {
    const b = elementBounds(el);
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Distance from point (px, py) to line segment (x1, y1)-(x2, y2). */
export function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** True if two axis-aligned rects intersect (touching counts). */
export function rectsIntersect(a, b) {
  return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
}

function hasVisibleFill(el) {
  return el.fill && el.fill !== 'transparent' && el.fill !== 'none' && el.fillStyle !== 'none';
}

/** Hit-test a single element at world point (wx, wy) with `tolerance` (in world px). */
export function hitTestElement(el, wx, wy, tolerance = 8) {
  const tol = Math.max(tolerance, (el.strokeWidth ?? 2) * 0.5 + 4);
  if (el.type === 'rect') {
    const b = elementBounds(el);
    if (wx < b.x - tol || wx > b.x + b.w + tol || wy < b.y - tol || wy > b.y + b.h + tol) return false;
    if (hasVisibleFill(el) || el.label) return true;
    // Hollow rect without label: hit near any of the 4 edges.
    const inner = wx > b.x + tol && wx < b.x + b.w - tol && wy > b.y + tol && wy < b.y + b.h - tol;
    return !inner;
  }

  if (el.type === 'diamond') {
    const b = elementBounds(el);
    if (b.w < 1 || b.h < 1) return Math.hypot(wx - b.x, wy - b.y) <= tol;
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const top = [cx, b.y];
    const right = [b.x + b.w, cy];
    const bottom = [cx, b.y + b.h];
    const left = [b.x, cy];
    const norm = Math.abs(wx - cx) / (b.w / 2) + Math.abs(wy - cy) / (b.h / 2);
    if (hasVisibleFill(el) || el.label) {
      if (norm <= 1) return true;
    }
    const edges = [[top, right], [right, bottom], [bottom, left], [left, top]];
    for (const [p1, p2] of edges) {
      if (pointToSegmentDist(wx, wy, p1[0], p1[1], p2[0], p2[1]) <= tol) return true;
    }
    return false;
  }

  if (el.type === 'ellipse') {
    const b = elementBounds(el);
    const rx = b.w / 2;
    const ry = b.h / 2;
    if (rx < 1 || ry < 1) return Math.hypot(wx - b.x, wy - b.y) <= tol;
    const cx = b.x + rx;
    const cy = b.y + ry;
    const dx = wx - cx;
    const dy = wy - cy;
    const outer = (dx * dx) / ((rx + tol) ** 2) + (dy * dy) / ((ry + tol) ** 2);
    if (outer > 1) return false;
    if (hasVisibleFill(el) || el.label) return true;
    if (rx <= tol || ry <= tol) return true;
    const inner = (dx * dx) / ((rx - tol) ** 2) + (dy * dy) / ((ry - tol) ** 2);
    return inner >= 1;
  }

  if (el.type === 'line' || el.type === 'arrow' || el.type === 'freedraw') {
    const pts = el.points ?? [];
    if (pts.length === 1) {
      return Math.hypot(wx - (el.x + pts[0][0]), wy - (el.y + pts[0][1])) <= tol;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const x1 = el.x + pts[i][0];
      const y1 = el.y + pts[i][1];
      const x2 = el.x + pts[i + 1][0];
      const y2 = el.y + pts[i + 1][1];
      if (pointToSegmentDist(wx, wy, x1, y1, x2, y2) <= tol) return true;
    }
    if (el.label) {
      const mid = linearMidpoint(el);
      const halfW = Math.max(24, el.label.length * (el.fontSize ?? 14) * 0.35 + 8);
      const halfH = (el.fontSize ?? 14) * 0.8 + 6;
      if (Math.abs(wx - mid.x) <= halfW && Math.abs(wy - mid.y) <= halfH) return true;
    }
    return false;
  }

  if (el.type === 'text') {
    const b = elementBounds(el);
    return wx >= b.x - 4 && wx <= b.x + b.w + 4 && wy >= b.y - 4 && wy <= b.y + b.h + 4;
  }

  return false;
}

/** Return the top-most element hit at (wx, wy), or null. */
export function hitTestElements(elements, wx, wy, tolerance = 8) {
  for (let i = elements.length - 1; i >= 0; i--) {
    if (hitTestElement(elements[i], wx, wy, tolerance)) return elements[i];
  }
  return null;
}

/** Find the top-most bindable shape (rect/diamond/ellipse) containing or near (wx, wy). */
export function hitTestBindableShape(elements, wx, wy, pad = 12, excludeIds = null) {
  for (let i = elements.length - 1; i >= 0; i--) {
    const el = elements[i];
    if (!SHAPE_TYPES.has(el.type)) continue;
    if (excludeIds?.has(el.id)) continue;
    const b = elementBounds(el);
    if (wx >= b.x - pad && wx <= b.x + b.w + pad && wy >= b.y - pad && wy <= b.y + b.h + pad) {
      return el;
    }
  }
  return null;
}

/** Return elements whose bounding boxes intersect `marqueeRect` ({ x, y, w, h }). */
export function elementsInMarquee(elements, marqueeRect) {
  const m = normalizeRect(marqueeRect.x, marqueeRect.y, marqueeRect.w, marqueeRect.h);
  return elements.filter((el) => rectsIntersect(elementBounds(el), m));
}

// ---------------------------------------------------------------------------
// 8-handle resize & linear endpoint handles

export const RESIZE_HANDLE_CURSORS = {
  nw: 'nwse-resize',
  n: 'ns-resize',
  ne: 'nesw-resize',
  e: 'ew-resize',
  se: 'nwse-resize',
  s: 'ns-resize',
  sw: 'nesw-resize',
  w: 'ew-resize',
};

/** Compute the 8 resize handle positions around `bounds` (with optional outward `pad`). */
export function resizeHandles(bounds, pad = 0) {
  const x1 = bounds.x - pad;
  const y1 = bounds.y - pad;
  const x2 = bounds.x + bounds.w + pad;
  const y2 = bounds.y + bounds.h + pad;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  return [
    { id: 'nw', x: x1, y: y1, cursor: RESIZE_HANDLE_CURSORS.nw },
    { id: 'n', x: mx, y: y1, cursor: RESIZE_HANDLE_CURSORS.n },
    { id: 'ne', x: x2, y: y1, cursor: RESIZE_HANDLE_CURSORS.ne },
    { id: 'e', x: x2, y: my, cursor: RESIZE_HANDLE_CURSORS.e },
    { id: 'se', x: x2, y: y2, cursor: RESIZE_HANDLE_CURSORS.se },
    { id: 's', x: mx, y: y2, cursor: RESIZE_HANDLE_CURSORS.s },
    { id: 'sw', x: x1, y: y2, cursor: RESIZE_HANDLE_CURSORS.sw },
    { id: 'w', x: x1, y: my, cursor: RESIZE_HANDLE_CURSORS.w },
  ];
}

/** Return the resize handle id hit at (wx, wy), or null. */
export function hitTestHandle(bounds, wx, wy, radius = 8, pad = 0) {
  for (const h of resizeHandles(bounds, pad)) {
    if (Math.abs(wx - h.x) <= radius && Math.abs(wy - h.y) <= radius) return h.id;
  }
  return null;
}

/** Endpoint handles for a single selected line or arrow: index 0 (start) and last (end). */
export function endpointHandles(el) {
  if (!LINEAR_TYPES.has(el.type) || !el.points?.length) return [];
  const last = el.points.length - 1;
  return [
    { index: 0, x: el.x + el.points[0][0], y: el.y + el.points[0][1] },
    { index: last, x: el.x + el.points[last][0], y: el.y + el.points[last][1] },
  ];
}

/** Return endpoint index (0 or last) hit at (wx, wy), or null. */
export function hitTestEndpoint(el, wx, wy, radius = 9) {
  for (const h of endpointHandles(el)) {
    if (Math.hypot(wx - h.x, wy - h.y) <= radius) return h.index;
  }
  return null;
}

/**
 * Compute resized bounds from `orig` when dragging `handleId` by (dx, dy).
 * Supports Shift aspect lock, Alt resize-from-center, and grid snapping.
 */
export function applyResize(orig, handleId, dx, dy, { preserveAspect = false, fromCenter = false, snapGrid = 0 } = {}) {
  let x1 = orig.x;
  let y1 = orig.y;
  let x2 = orig.x + orig.w;
  let y2 = orig.y + orig.h;

  const hasW = handleId.includes('w');
  const hasE = handleId.includes('e');
  const hasN = handleId.includes('n');
  const hasS = handleId.includes('s');

  if (hasW) x1 += dx;
  if (hasE) x2 += dx;
  if (hasN) y1 += dy;
  if (hasS) y2 += dy;

  if (fromCenter) {
    if (hasW) x2 = orig.x + orig.w - dx;
    if (hasE) x1 = orig.x - dx;
    if (hasN) y2 = orig.y + orig.h - dy;
    if (hasS) y1 = orig.y - dy;
  }

  if (snapGrid > 0) {
    if (hasW) x1 = snapValue(x1, snapGrid);
    if (hasE) x2 = snapValue(x2, snapGrid);
    if (hasN) y1 = snapValue(y1, snapGrid);
    if (hasS) y2 = snapValue(y2, snapGrid);
  }

  // Enforce minimum dimensions while keeping the opposite anchor fixed.
  if (x2 - x1 < MIN_SIZE) {
    if (hasW && !hasE) x1 = x2 - MIN_SIZE;
    else x2 = x1 + MIN_SIZE;
  }
  if (y2 - y1 < MIN_SIZE) {
    if (hasN && !hasS) y1 = y2 - MIN_SIZE;
    else y2 = y1 + MIN_SIZE;
  }

  if (preserveAspect && orig.w > 0 && orig.h > 0 && (hasW || hasE) && (hasN || hasS)) {
    const aspect = orig.w / orig.h;
    const nw = x2 - x1;
    const nh = y2 - y1;
    let tw = nw;
    let th = nh;
    if (nw / nh > aspect) th = nw / aspect;
    else tw = nh * aspect;
    if (fromCenter) {
      const cx = orig.x + orig.w / 2;
      const cy = orig.y + orig.h / 2;
      x1 = cx - tw / 2;
      x2 = cx + tw / 2;
      y1 = cy - th / 2;
      y2 = cy + th / 2;
    } else {
      if (hasW) x1 = x2 - tw; else x2 = x1 + tw;
      if (hasN) y1 = y2 - th; else y2 = y1 + th;
    }
  }

  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** Proportionally map `origEl` from `origBounds` into `newBounds`, returning a mutated copy. */
export function resizeElement(el, origEl, origBounds, newBounds) {
  const sx = origBounds.w > 1e-6 ? newBounds.w / origBounds.w : 1;
  const sy = origBounds.h > 1e-6 ? newBounds.h / origBounds.h : 1;
  if (el.type === 'line' || el.type === 'arrow' || el.type === 'freedraw') {
    const pts = origEl.points.map(([px, py]) => {
      const wx = newBounds.x + (origEl.x + px - origBounds.x) * sx;
      const wy = newBounds.y + (origEl.y + py - origBounds.y) * sy;
      return [wx, wy];
    });
    el.x = pts[0][0];
    el.y = pts[0][1];
    el.points = pts.map(([wx, wy]) => [wx - el.x, wy - el.y]);
  } else {
    el.x = newBounds.x + (origEl.x - origBounds.x) * sx;
    el.y = newBounds.y + (origEl.y - origBounds.y) * sy;
    el.w = Math.max(MIN_SIZE, (origEl.w ?? MIN_SIZE) * sx);
    el.h = Math.max(MIN_SIZE, (origEl.h ?? MIN_SIZE) * sy);
  }
  return el;
}

// ---------------------------------------------------------------------------
// Snapping, angles, linear helpers, and arrow binding

export function snapValue(v, gridSize) {
  return gridSize > 0 ? Math.round(v / gridSize) * gridSize : v;
}

/** Snap endpoint (x1, y1) relative to (x0, y0) to increments of `stepRad` (default 15°). */
export function snapAngle(x0, y0, x1, y1, stepRad = Math.PI / 12) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-6) return [x1, y1];
  const angle = Math.round(Math.atan2(dy, dx) / stepRad) * stepRad;
  return [x0 + Math.cos(angle) * dist, y0 + Math.sin(angle) * dist];
}

/** Midpoint of a line or arrow in world coordinates (for labels). */
export function linearMidpoint(el) {
  const pts = el.points ?? [[0, 0]];
  if (pts.length === 1) return { x: el.x + pts[0][0], y: el.y + pts[0][1] };
  if (pts.length === 2) {
    return {
      x: el.x + (pts[0][0] + pts[1][0]) / 2,
      y: el.y + (pts[0][1] + pts[1][1]) / 2,
    };
  }
  const mid = Math.floor(pts.length / 2);
  return { x: el.x + pts[mid][0], y: el.y + pts[mid][1] };
}

/**
 * Re-origin a line/arrow/freedraw so `points[0]` is `[0, 0]` while keeping world coordinates identical.
 */
export function normalizeLinearOrigin(el) {
  if (!el.points?.length) return el;
  const [ox, oy] = el.points[0];
  if (ox === 0 && oy === 0) return el;
  el.x += ox;
  el.y += oy;
  el.points = el.points.map(([px, py]) => [px - ox, py - oy]);
  return el;
}

/**
 * Compute the point on `shape`'s boundary (rect, diamond, or ellipse) facing `(towardX, towardY)`,
 * offset outward by `gap` px so arrows terminate cleanly at the shape border.
 */
export function shapeAnchorPoint(shape, towardX, towardY, gap = 4, anchor = 'auto') {
  const b = elementBounds(shape);
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const hw = Math.max(1, b.w / 2);
  const hh = Math.max(1, b.h / 2);

  if (anchor === 'top') return { x: cx, y: b.y - gap };
  if (anchor === 'bottom') return { x: cx, y: b.y + b.h + gap };
  if (anchor === 'left') return { x: b.x - gap, y: cy };
  if (anchor === 'right') return { x: b.x + b.w + gap, y: cy };
  if (anchor === 'center') return { x: cx, y: cy };

  let dx = towardX - cx;
  let dy = towardY - cy;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return { x: cx + hw + gap, y: cy };
  const ux = dx / len;
  const uy = dy / len;

  let t = 0;
  if (shape.type === 'ellipse') {
    // Ray (cx + t*ux, cy + t*uy) intersects (x/hw)^2 + (y/hh)^2 = 1
    t = 1 / Math.hypot(ux / hw, uy / hh);
  } else if (shape.type === 'diamond') {
    // |x|/hw + |y|/hh = 1
    t = 1 / (Math.abs(ux) / hw + Math.abs(uy) / hh);
  } else {
    // rect: max(|x|/hw, |y|/hh) = 1
    const tx = Math.abs(ux) > 1e-9 ? hw / Math.abs(ux) : Infinity;
    const ty = Math.abs(uy) > 1e-9 ? hh / Math.abs(uy) : Infinity;
    t = Math.min(tx, ty);
  }

  return { x: cx + ux * (t + gap), y: cy + uy * (t + gap) };
}

/**
 * Update endpoints of all lines/arrows bound to any shape in `movedIds` (or all shapes if null).
 * Returns true if any connector was modified.
 */
export function updateBoundConnectors(elements, movedIds = null) {
  const byId = new Map(elements.map((e) => [e.id, e]));
  let changed = false;

  for (const el of elements) {
    if (!LINEAR_TYPES.has(el.type) || !el.points || el.points.length < 2) continue;
    const sb = el.startBinding;
    const eb = el.endBinding;
    const startShape = sb ? byId.get(sb.elementId) : null;
    const endShape = eb ? byId.get(eb.elementId) : null;
    if (!startShape && !endShape) continue;
    if (movedIds && (!startShape || !movedIds.has(startShape.id)) && (!endShape || !movedIds.has(endShape.id))) {
      continue;
    }

    const lastIdx = el.points.length - 1;
    let sx = el.x + el.points[0][0];
    let sy = el.y + el.points[0][1];
    let ex = el.x + el.points[lastIdx][0];
    let ey = el.y + el.points[lastIdx][1];

    // Aim toward the opposite shape's center (or opposite endpoint) when both ends are bound.
    const startTarget = endShape
      ? (() => { const b = elementBounds(endShape); return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; })()
      : (el.points.length > 2 ? { x: el.x + el.points[1][0], y: el.y + el.points[1][1] } : { x: ex, y: ey });

    const endTarget = startShape
      ? (() => { const b = elementBounds(startShape); return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; })()
      : (el.points.length > 2 ? { x: el.x + el.points[lastIdx - 1][0], y: el.y + el.points[lastIdx - 1][1] } : { x: sx, y: sy });

    if (startShape) {
      const p = shapeAnchorPoint(startShape, startTarget.x, startTarget.y, sb.gap ?? 4, sb.anchor ?? 'auto');
      sx = p.x;
      sy = p.y;
    }
    if (endShape) {
      const p = shapeAnchorPoint(endShape, endTarget.x, endTarget.y, eb.gap ?? 4, eb.anchor ?? 'auto');
      ex = p.x;
      ey = p.y;
    }

    const nextPts = el.points.map(([px, py]) => [el.x + px, el.y + py]);
    nextPts[0] = [sx, sy];
    nextPts[lastIdx] = [ex, ey];
    el.x = nextPts[0][0];
    el.y = nextPts[0][1];
    el.points = nextPts.map(([wx, wy]) => [wx - el.x, wy - el.y]);
    changed = true;
  }

  return changed;
}

// ---------------------------------------------------------------------------
// World <-> Screen transforms & Fit-to-content

/** Convert viewport-relative screen coordinates (sx, sy) into world coordinates. */
export function screenToWorld(sx, sy, view) {
  return {
    x: (sx - view.x) / view.zoom,
    y: (sy - view.y) / view.zoom,
  };
}

/** Convert world coordinates (wx, wy) into viewport-relative screen coordinates. */
export function worldToScreen(wx, wy, view) {
  return {
    x: wx * view.zoom + view.x,
    y: wy * view.zoom + view.y,
  };
}

/** Zoom view around screen point (sx, sy) to `newZoom` (clamped). */
export function zoomAtScreenPoint(view, sx, sy, newZoom) {
  const clamped = Math.max(0.1, Math.min(8, newZoom));
  const world = screenToWorld(sx, sy, view);
  return {
    ...view,
    zoom: clamped,
    x: sx - world.x * clamped,
    y: sy - world.y * clamped,
  };
}

/** Compute `{ x, y, zoom }` that centers and fits `elements` inside a `width x height` viewport. */
export function fitViewToElements(elements, width, height, padding = 56) {
  if (!elements?.length || !width || !height) {
    return { x: Math.round(width / 2), y: Math.round(height / 2), zoom: 1 };
  }
  const b = selectionBounds(elements);
  const bw = Math.max(40, b.w);
  const bh = Math.max(40, b.h);
  const availW = Math.max(80, width - padding * 2);
  const availH = Math.max(80, height - padding * 2);
  const zoom = Math.max(0.1, Math.min(2, Math.min(availW / bw, availH / bh)));
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  return {
    zoom,
    x: width / 2 - cx * zoom,
    y: height / 2 - cy * zoom,
  };
}
