// Zero-dependency seeded hand-drawn sketch engine for draw-mode.
//
// Emits resolution-independent path operations (`ops`) consumed identically by both
// Canvas2D (`opsToCanvas`) and SVG export (`opsToSvgPath`).
//
// Op tuples:
//   ['M', x, y]
//   ['L', x, y]
//   ['Q', cpx, cpy, x, y]
//   ['C', cp1x, cp1y, cp2x, cp2y, x, y]
//   ['Z']

/** Deterministic Mulberry32 PRNG in [0, 1). */
export function createRng(seed = 1) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randRange = (rng, min, max) => min + rng() * (max - min);

/**
 * Build one sketchy line segment (single pass) between (x1, y1) and (x2, y2).
 * Roughness 0 produces a straight geometric segment.
 */
function linePass(x1, y1, x2, y2, roughness, rng, overlay = false) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (roughness <= 0 || len < 1) {
    return [['M', x1, y1], ['L', x2, y2]];
  }
  const r = roughness === 2 ? 1.85 : 1.0;
  // Scale jitter down for short segments so small icons/boxes stay tidy.
  const maxOffset = Math.min(len * 0.04, 2.2) * r * (overlay ? 0.85 : 1);
  const bow = Math.min(len * 0.018, 2.4) * r * randRange(rng, -1, 1);

  const dx = x2 - x1;
  const dy = y2 - y1;
  const nx = -dy / len;
  const ny = dx / len;

  const jitter = () => randRange(rng, -maxOffset, maxOffset);
  const sx = x1 + jitter() * 0.5;
  const sy = y1 + jitter() * 0.5;
  const ex = x2 + jitter() * 0.5;
  const ey = y2 + jitter() * 0.5;

  const t1 = 0.35 + randRange(rng, -0.08, 0.08);
  const t2 = 0.68 + randRange(rng, -0.08, 0.08);
  const cp1x = x1 + dx * t1 + nx * (bow + jitter() * 0.6);
  const cp1y = y1 + dy * t1 + ny * (bow + jitter() * 0.6);
  const cp2x = x1 + dx * t2 + nx * (bow * 0.85 + jitter() * 0.6);
  const cp2y = y1 + dy * t2 + ny * (bow * 0.85 + jitter() * 0.6);

  return [
    ['M', sx, sy],
    ['C', cp1x, cp1y, cp2x, cp2y, ex, ey],
  ];
}

/** Hand-drawn line segment (double-pass when roughness > 0). */
export function sketchLine(x1, y1, x2, y2, { roughness = 1, seed = 1 } = {}) {
  const rng = createRng(seed);
  const ops = [...linePass(x1, y1, x2, y2, roughness, rng, false)];
  if (roughness > 0) {
    ops.push(...linePass(x1, y1, x2, y2, roughness, rng, true));
  }
  return ops;
}

/** Build a clean rounded-rectangle closed path (for solid fill or roughness 0). */
export function cleanRectOps(x, y, w, h, roundness = 0) {
  const r = Math.max(0, Math.min(roundness, Math.min(w, h) / 2));
  if (r <= 0.5) {
    return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
  }
  return [
    ['M', x + r, y],
    ['L', x + w - r, y],
    ['Q', x + w, y, x + w, y + r],
    ['L', x + w, y + h - r],
    ['Q', x + w, y + h, x + w - r, y + h],
    ['L', x + r, y + h],
    ['Q', x, y + h, x, y + h - r],
    ['L', x, y + r],
    ['Q', x, y, x + r, y],
    ['Z'],
  ];
}

/** Hand-drawn rectangle (with optional corner roundness). */
export function sketchRect(x, y, w, h, { roundness = 0, roughness = 1, seed = 1 } = {}) {
  if (roughness <= 0) return cleanRectOps(x, y, w, h, roundness);
  const rng = createRng(seed);
  const r = Math.max(0, Math.min(roundness, Math.min(w, h) / 2));
  const ops = [];
  const passes = roughness >= 2 ? 2 : 2;

  for (let p = 0; p < passes; p++) {
    const ov = p > 0;
    if (r <= 0.5) {
      ops.push(...linePass(x, y, x + w, y, roughness, rng, ov));
      ops.push(...linePass(x + w, y, x + w, y + h, roughness, rng, ov));
      ops.push(...linePass(x + w, y + h, x, y + h, roughness, rng, ov));
      ops.push(...linePass(x, y + h, x, y, roughness, rng, ov));
    } else {
      const jit = () => randRange(rng, -0.9, 0.9) * (roughness === 2 ? 1.5 : 0.85);
      // 4 edges + 4 quadratic rounded corners
      ops.push(...linePass(x + r, y, x + w - r, y, roughness, rng, ov));
      ops.push(['M', x + w - r + jit() * 0.4, y + jit() * 0.4]);
      ops.push(['Q', x + w + jit() * 0.5, y + jit() * 0.5, x + w + jit() * 0.4, y + r + jit() * 0.4]);

      ops.push(...linePass(x + w, y + r, x + w, y + h - r, roughness, rng, ov));
      ops.push(['M', x + w + jit() * 0.4, y + h - r + jit() * 0.4]);
      ops.push(['Q', x + w + jit() * 0.5, y + h + jit() * 0.5, x + w - r + jit() * 0.4, y + h + jit() * 0.4]);

      ops.push(...linePass(x + w - r, y + h, x + r, y + h, roughness, rng, ov));
      ops.push(['M', x + r + jit() * 0.4, y + h + jit() * 0.4]);
      ops.push(['Q', x + jit() * 0.5, y + h + jit() * 0.5, x + jit() * 0.4, y + h - r + jit() * 0.4]);

      ops.push(...linePass(x, y + h - r, x, y + r, roughness, rng, ov));
      ops.push(['M', x + jit() * 0.4, y + r + jit() * 0.4]);
      ops.push(['Q', x + jit() * 0.5, y + jit() * 0.5, x + r + jit() * 0.4, y + jit() * 0.4]);
    }
  }
  return ops;
}

/** Clean diamond polygon vertices & closed ops. */
export function diamondPoints(x, y, w, h) {
  return [
    [x + w / 2, y],
    [x + w, y + h / 2],
    [x + w / 2, y + h],
    [x, y + h / 2],
  ];
}

export function cleanPolygonOps(pts) {
  if (!pts.length) return [];
  const ops = [['M', pts[0][0], pts[0][1]]];
  for (let i = 1; i < pts.length; i++) ops.push(['L', pts[i][0], pts[i][1]]);
  ops.push(['Z']);
  return ops;
}

/** Hand-drawn diamond. */
export function sketchDiamond(x, y, w, h, { roughness = 1, seed = 1 } = {}) {
  const pts = diamondPoints(x, y, w, h);
  if (roughness <= 0) return cleanPolygonOps(pts);
  const rng = createRng(seed);
  const ops = [];
  for (let p = 0; p < 2; p++) {
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      ops.push(...linePass(a[0], a[1], b[0], b[1], roughness, rng, p > 0));
    }
  }
  return ops;
}

/** Clean ellipse approximated with 4 cubic Beziers (works identically on Canvas and SVG). */
export function cleanEllipseOps(cx, cy, rx, ry) {
  const k = 0.5522847498;
  const ox = rx * k;
  const oy = ry * k;
  return [
    ['M', cx, cy - ry],
    ['C', cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy],
    ['C', cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry],
    ['C', cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy],
    ['C', cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry],
    ['Z'],
  ];
}

/** Hand-drawn ellipse using smooth Catmull-Rom-to-cubic spline around jittered ellipse samples. */
export function sketchEllipse(cx, cy, rx, ry, { roughness = 1, seed = 1 } = {}) {
  if (rx <= 0.5 || ry <= 0.5) return [];
  if (roughness <= 0) return cleanEllipseOps(cx, cy, rx, ry);
  const rng = createRng(seed);
  const ops = [];
  const rScale = roughness === 2 ? 1.8 : 1.0;
  const steps = Math.max(12, Math.min(24, Math.round(Math.hypot(rx, ry) / 10) + 10));
  const jitterMag = Math.min(2.4, Math.min(rx, ry) * 0.055) * rScale;

  for (let pass = 0; pass < 2; pass++) {
    const startAngle = randRange(rng, 0, Math.PI * 2);
    const overlap = pass === 0 ? 0.22 : 0.14;
    const pts = [];
    const total = steps + 2;
    for (let i = 0; i <= total; i++) {
      const t = i / steps;
      const angle = startAngle + t * (Math.PI * 2 + overlap);
      const rxJ = rx + randRange(rng, -jitterMag, jitterMag);
      const ryJ = ry + randRange(rng, -jitterMag, jitterMag);
      pts.push([cx + Math.cos(angle) * rxJ, cy + Math.sin(angle) * ryJ]);
    }
    ops.push(...smoothCurveOps(pts));
  }
  return ops;
}

/** Smooth open curve through points using quadratic midpoints. */
export function smoothCurveOps(pts) {
  if (!pts.length) return [];
  if (pts.length === 1) return [['M', pts[0][0], pts[0][1]], ['L', pts[0][0] + 0.1, pts[0][1]]];
  if (pts.length === 2) return [['M', pts[0][0], pts[0][1]], ['L', pts[1][0], pts[1][1]]];
  const ops = [['M', pts[0][0], pts[0][1]]];
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2;
    const my = (pts[i][1] + pts[i + 1][1]) / 2;
    ops.push(['Q', pts[i][0], pts[i][1], mx, my]);
  }
  const last = pts[pts.length - 1];
  ops.push(['L', last[0], last[1]]);
  return ops;
}

/** Hand-drawn polyline through world points `[[x, y], ...]`. */
export function sketchPolyline(worldPts, { roughness = 1, seed = 1 } = {}) {
  if (!worldPts?.length) return [];
  if (worldPts.length === 1) return [['M', worldPts[0][0], worldPts[0][1]], ['L', worldPts[0][0] + 0.1, worldPts[0][1]]];
  if (roughness <= 0) {
    const ops = [['M', worldPts[0][0], worldPts[0][1]]];
    for (let i = 1; i < worldPts.length; i++) ops.push(['L', worldPts[i][0], worldPts[i][1]]);
    return ops;
  }
  const rng = createRng(seed);
  const ops = [];
  for (let p = 0; p < 2; p++) {
    for (let i = 0; i < worldPts.length - 1; i++) {
      ops.push(...linePass(worldPts[i][0], worldPts[i][1], worldPts[i + 1][0], worldPts[i + 1][1], roughness, rng, p > 0));
    }
  }
  return ops;
}

/** Arrowhead ops at tip `(tx, ty)` arriving from `(fx, fy)`. */
export function sketchArrowhead(fx, fy, tx, ty, kind, { strokeWidth = 2, roughness = 1, seed = 1 } = {}) {
  if (!kind || kind === 'none') return { stroke: [], fill: [] };
  const angle = Math.atan2(ty - fy, tx - fx);
  const size = Math.max(10, strokeWidth * 4.5 + 4);
  const spread = 0.45; // ~26 deg

  if (kind === 'bar') {
    const nx = Math.cos(angle + Math.PI / 2) * (size * 0.55);
    const ny = Math.sin(angle + Math.PI / 2) * (size * 0.55);
    return {
      stroke: sketchLine(tx - nx, ty - ny, tx + nx, ty + ny, { roughness, seed: seed + 17 }),
      fill: [],
    };
  }

  if (kind === 'dot') {
    const r = Math.max(3.5, strokeWidth * 2);
    return {
      stroke: sketchEllipse(tx, ty, r, r, { roughness: Math.min(roughness, 1), seed: seed + 23 }),
      fill: cleanEllipseOps(tx, ty, r, r),
    };
  }

  const lx = tx - Math.cos(angle - spread) * size;
  const ly = ty - Math.sin(angle - spread) * size;
  const rx = tx - Math.cos(angle + spread) * size;
  const ry = ty - Math.sin(angle + spread) * size;

  if (kind === 'triangle') {
    const tri = [[tx, ty], [lx, ly], [rx, ry]];
    const stroke = roughness <= 0
      ? cleanPolygonOps(tri)
      : [
        ...sketchLine(tx, ty, lx, ly, { roughness, seed: seed + 31 }),
        ...sketchLine(lx, ly, rx, ry, { roughness, seed: seed + 37 }),
        ...sketchLine(rx, ry, tx, ty, { roughness, seed: seed + 41 }),
      ];
    return { stroke, fill: cleanPolygonOps(tri) };
  }

  // Default open 'arrow'
  return {
    stroke: [
      ...sketchLine(lx, ly, tx, ty, { roughness, seed: seed + 11 }),
      ...sketchLine(rx, ry, tx, ty, { roughness, seed: seed + 13 }),
    ],
    fill: [],
  };
}

// ---------------------------------------------------------------------------
// Hachure fill (diagonal sketchy hatch lines clipped to shapes)

/** Clip parallel hatch lines against a convex polygon. */
export function hachurePolygon(polygon, { gap = 8, angleDeg = -41, roughness = 1, seed = 1 } = {}) {
  if (!polygon?.length) return [];
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Rotate polygon so hatch lines are horizontal (constant y = v).
  const rot = polygon.map(([x, y]) => [x * cos + y * sin, -x * sin + y * cos]);
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [, v] of rot) {
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const rng = createRng(seed + 997);
  const ops = [];
  const step = Math.max(4, gap);
  for (let v = minV + step * 0.5; v < maxV; v += step) {
    const xs = [];
    for (let i = 0; i < rot.length; i++) {
      const [u1, v1] = rot[i];
      const [u2, v2] = rot[(i + 1) % rot.length];
      if ((v1 <= v && v2 > v) || (v2 <= v && v1 > v)) {
        const t = (v - v1) / (v2 - v1);
        xs.push(u1 + t * (u2 - u1));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const uA = xs[i];
      const uB = xs[i + 1];
      if (uB - uA < 1) continue;
      // Rotate back
      const x1 = uA * cos - v * sin;
      const y1 = uA * sin + v * cos;
      const x2 = uB * cos - v * sin;
      const y2 = uB * sin + v * cos;
      ops.push(...linePass(x1, y1, x2, y2, roughness, rng, false));
    }
  }
  return ops;
}

/** Diagonal hatch lines clipped to an ellipse. */
export function hachureEllipse(cx, cy, rx, ry, { gap = 8, angleDeg = -41, roughness = 1, seed = 1 } = {}) {
  if (rx <= 1 || ry <= 1) return [];
  // Approximate ellipse as 28-gon for exact clipping.
  const n = 28;
  const poly = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    poly.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return hachurePolygon(poly, { gap, angleDeg, roughness, seed });
}

// ---------------------------------------------------------------------------
// Freedraw simplification (Ramer-Douglas-Peucker)

function perpDist(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Simplify a freehand polyline while preserving its visual fidelity. */
export function simplifyPoints(pts, epsilon = 1.4) {
  if (!pts || pts.length <= 2) return pts ? pts.map(([x, y]) => [x, y]) : [];
  let maxDist = 0;
  let index = 0;
  const end = pts.length - 1;
  for (let i = 1; i < end; i++) {
    const d = perpDist(pts[i], pts[0], pts[end]);
    if (d > maxDist) { maxDist = d; index = i; }
  }
  if (maxDist > epsilon) {
    const left = simplifyPoints(pts.slice(0, index + 1), epsilon);
    const right = simplifyPoints(pts.slice(index), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [[pts[0][0], pts[0][1]], [pts[end][0], pts[end][1]]];
}

// ---------------------------------------------------------------------------
// Output adapters: Canvas2D & SVG path `d`

/** Replay `ops` onto a Canvas2D context (caller calls `beginPath()` / `stroke()` / `fill()`). */
export function opsToCanvas(ctx, ops) {
  for (const op of ops) {
    switch (op[0]) {
      case 'M': ctx.moveTo(op[1], op[2]); break;
      case 'L': ctx.lineTo(op[1], op[2]); break;
      case 'Q': ctx.quadraticCurveTo(op[1], op[2], op[3], op[4]); break;
      case 'C': ctx.bezierCurveTo(op[1], op[2], op[3], op[4], op[5], op[6]); break;
      case 'Z': ctx.closePath(); break;
    }
  }
}

const fmt = (n) => (Math.round(n * 100) / 100).toString();

/** Convert `ops` into a compact SVG `<path d="...">` string. */
export function opsToSvgPath(ops) {
  const parts = [];
  for (const op of ops) {
    switch (op[0]) {
      case 'M': parts.push(`M${fmt(op[1])} ${fmt(op[2])}`); break;
      case 'L': parts.push(`L${fmt(op[1])} ${fmt(op[2])}`); break;
      case 'Q': parts.push(`Q${fmt(op[1])} ${fmt(op[2])} ${fmt(op[3])} ${fmt(op[4])}`); break;
      case 'C': parts.push(`C${fmt(op[1])} ${fmt(op[2])} ${fmt(op[3])} ${fmt(op[4])} ${fmt(op[5])} ${fmt(op[6])}`); break;
      case 'Z': parts.push('Z'); break;
    }
  }
  return parts.join(' ');
}
