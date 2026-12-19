// DPR-aware HTML5 <canvas> renderer for draw-mode.
// Resolves Polymer theme CSS variables live, draws optional grid, elements with sketchy or
// clean strokes/fills/arrowheads/labels, binding highlights, selection handles, and marquee.

import {
  resolveColor, resolveFontFamily, readThemePalette, LINEAR_TYPES,
} from './schema.js';
import {
  elementBounds, selectionBounds, resizeHandles, endpointHandles, linearMidpoint, normalizeRect,
} from './geometry.js';
import {
  cleanRectOps, sketchRect, diamondPoints, cleanPolygonOps, sketchDiamond,
  cleanEllipseOps, sketchEllipse, sketchPolyline, sketchArrowhead,
  hachurePolygon, hachureEllipse, smoothCurveOps, opsToCanvas,
} from './sketch.js';

const LINE_HEIGHT_RATIO = 1.3;

/** Set Canvas2D font string for an element. */
function setCanvasFont(ctx, fontSize, fontFamily, palette) {
  ctx.font = `${fontSize}px ${resolveFontFamily(fontFamily, palette)}`;
}

/** Wrap text paragraphs to `maxWidth` (or keep explicit newlines when maxWidth is 0/Infinity). */
export function wrapTextLines(ctx, text, maxWidth) {
  const rawLines = String(text ?? '').split('\n');
  if (!maxWidth || !Number.isFinite(maxWidth) || maxWidth <= 20) return rawLines;
  const out = [];
  for (const para of rawLines) {
    if (!para) { out.push(''); continue; }
    const words = para.split(/(\s+)/);
    let cur = '';
    for (const tok of words) {
      const next = cur + tok;
      if (cur && ctx.measureText(next).width > maxWidth) {
        out.push(cur.trimEnd());
        cur = tok.trimStart();
      } else {
        cur = next;
      }
    }
    out.push(cur);
  }
  return out;
}

/** Measure tight world dimensions `{ w, h }` for a standalone text element. */
export function measureTextBox(text, fontSize = 18, fontFamily = 'hand', palette = null) {
  const lines = String(text ?? '').split('\n');
  const lineH = fontSize * LINE_HEIGHT_RATIO;
  let maxW = 24;
  if (typeof document !== 'undefined') {
    const c = measureTextBox._canvas ?? (measureTextBox._canvas = document.createElement('canvas'));
    const ctx = c.getContext?.('2d');
    if (ctx) {
      setCanvasFont(ctx, fontSize, fontFamily, palette);
      for (const line of lines) {
        const w = ctx.measureText(line || ' ').width;
        if (w > maxW) maxW = w;
      }
    }
  } else {
    for (const line of lines) {
      const w = line.length * fontSize * 0.6;
      if (w > maxW) maxW = w;
    }
  }
  return {
    w: Math.max(24, Math.ceil(maxW + 12)),
    h: Math.max(Math.ceil(lineH), Math.ceil(lines.length * lineH + 4)),
  };
}

function strokeDashFor(style, width) {
  if (style === 'dashed') return [Math.max(8, width * 4), Math.max(5, width * 2.5)];
  if (style === 'dotted') return [Math.max(1.5, width), Math.max(4, width * 2.2)];
  return [];
}

function drawGrid(ctx, width, height, view, palette) {
  if (!view.grid) return;
  const baseStep = view.gridSize || 20;
  let step = baseStep;
  // Adapt grid spacing when zoomed far out so dots don't merge into noise.
  while (step * view.zoom < 12) step *= 2;
  const screenStep = step * view.zoom;

  const startX = ((view.x % screenStep) + screenStep) % screenStep;
  const startY = ((view.y % screenStep) + screenStep) % screenStep;

  ctx.save();
  ctx.fillStyle = palette.fgDim;
  ctx.globalAlpha = 0.28;
  const r = view.zoom >= 1.5 ? 1.25 : 1;
  for (let x = startX; x < width; x += screenStep) {
    for (let y = startY; y < height; y += screenStep) {
      ctx.fillRect(x - r * 0.5, y - r * 0.5, r, r);
    }
  }
  ctx.restore();
}

function drawFill(ctx, el, bounds, fillColor) {
  if (!fillColor || fillColor === 'transparent' || el.fillStyle === 'none') return;
  const { x, y, w, h } = bounds;
  if (w < 1 || h < 1) return;

  ctx.save();
  if (el.fillStyle === 'solid') {
    ctx.fillStyle = fillColor;
    ctx.beginPath();
    if (el.type === 'rect') opsToCanvas(ctx, cleanRectOps(x, y, w, h, el.roundness ?? 0));
    else if (el.type === 'diamond') opsToCanvas(ctx, cleanPolygonOps(diamondPoints(x, y, w, h)));
    else if (el.type === 'ellipse') opsToCanvas(ctx, cleanEllipseOps(x + w / 2, y + h / 2, w / 2, h / 2));
    ctx.fill();
  } else {
    // 'hachure'
    const gap = Math.max(6, (el.strokeWidth ?? 2) * 3.5);
    let ops = [];
    if (el.type === 'rect') {
      const poly = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
      ops = hachurePolygon(poly, { gap, roughness: el.roughness ?? 1, seed: el.seed });
    } else if (el.type === 'diamond') {
      ops = hachurePolygon(diamondPoints(x, y, w, h), { gap, roughness: el.roughness ?? 1, seed: el.seed });
    } else if (el.type === 'ellipse') {
      ops = hachureEllipse(x + w / 2, y + h / 2, w / 2, h / 2, { gap, roughness: el.roughness ?? 1, seed: el.seed });
    }
    if (ops.length) {
      ctx.strokeStyle = fillColor;
      ctx.lineWidth = Math.max(1, (el.strokeWidth ?? 2) * 0.65);
      ctx.lineCap = 'round';
      ctx.beginPath();
      opsToCanvas(ctx, ops);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawShapeLabel(ctx, el, bounds, strokeColor, palette, editingId) {
  if (!el.label || el.id === editingId) return;
  const fontSize = el.fontSize ?? 16;
  const lineH = fontSize * LINE_HEIGHT_RATIO;
  const padX = el.type === 'diamond' ? bounds.w * 0.22 : 12;
  const maxW = Math.max(24, bounds.w - padX * 2);

  ctx.save();
  setCanvasFont(ctx, fontSize, el.fontFamily ?? 'hand', palette);
  ctx.fillStyle = strokeColor === 'transparent' ? palette.fg : strokeColor;
  ctx.textBaseline = 'middle';
  const align = el.textAlign ?? 'center';
  ctx.textAlign = align;

  const lines = wrapTextLines(ctx, el.label, maxW);
  const totalH = lines.length * lineH;
  const startY = bounds.y + bounds.h / 2 - totalH / 2 + lineH / 2;
  const anchorX = align === 'left'
    ? bounds.x + padX
    : align === 'right'
      ? bounds.x + bounds.w - padX
      : bounds.x + bounds.w / 2;

  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], anchorX, startY + i * lineH);
  }
  ctx.restore();
}

function drawLinearLabel(ctx, el, strokeColor, palette, editingId) {
  if (!el.label || el.id === editingId) return;
  const mid = linearMidpoint(el);
  const fontSize = el.fontSize ?? 14;
  const lineH = fontSize * LINE_HEIGHT_RATIO;

  ctx.save();
  setCanvasFont(ctx, fontSize, el.fontFamily ?? 'hand', palette);
  const lines = String(el.label).split('\n');
  let maxW = 0;
  for (const line of lines) {
    const w = ctx.measureText(line).width;
    if (w > maxW) maxW = w;
  }
  const padX = 6;
  const padY = 3;
  const boxW = maxW + padX * 2;
  const boxH = lines.length * lineH + padY * 2;

  // Background pill matching canvas bg so the label stays readable over the line.
  ctx.fillStyle = palette.bg;
  ctx.beginPath();
  opsToCanvas(ctx, cleanRectOps(mid.x - boxW / 2, mid.y - boxH / 2, boxW, boxH, 4));
  ctx.fill();

  ctx.fillStyle = strokeColor === 'transparent' ? palette.fg : strokeColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const startY = mid.y - (lines.length * lineH) / 2 + lineH / 2;
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], mid.x, startY + i * lineH);
  }
  ctx.restore();
}

export function drawElement(ctx, el, palette, editingId = null) {
  const strokeColor = resolveColor(el.stroke, palette);
  const fillColor = resolveColor(el.fill, palette);
  const strokeWidth = el.strokeWidth ?? 2;
  const roughness = el.roughness ?? 1;

  ctx.save();
  ctx.globalAlpha = el.opacity ?? 1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (el.type === 'rect' || el.type === 'diamond' || el.type === 'ellipse') {
    const b = elementBounds(el);
    drawFill(ctx, el, b, fillColor);
    if (strokeColor !== 'transparent' && (b.w > 0.5 || b.h > 0.5)) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = strokeWidth;
      ctx.setLineDash(strokeDashFor(el.strokeStyle, strokeWidth));
      let ops = [];
      if (el.type === 'rect') ops = sketchRect(b.x, b.y, b.w, b.h, { roundness: el.roundness ?? 0, roughness, seed: el.seed });
      else if (el.type === 'diamond') ops = sketchDiamond(b.x, b.y, b.w, b.h, { roughness, seed: el.seed });
      else ops = sketchEllipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, { roughness, seed: el.seed });
      ctx.beginPath();
      opsToCanvas(ctx, ops);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    drawShapeLabel(ctx, el, b, strokeColor, palette, editingId);
  } else if (LINEAR_TYPES.has(el.type)) {
    const worldPts = (el.points ?? [[0, 0]]).map(([px, py]) => [el.x + px, el.y + py]);
    if (strokeColor !== 'transparent' && worldPts.length >= 2) {
      ctx.strokeStyle = strokeColor;
      ctx.fillStyle = strokeColor;
      ctx.lineWidth = strokeWidth;
      ctx.setLineDash(strokeDashFor(el.strokeStyle, strokeWidth));
      const ops = sketchPolyline(worldPts, { roughness, seed: el.seed });
      ctx.beginPath();
      opsToCanvas(ctx, ops);
      ctx.stroke();

      // Arrowheads always draw solid.
      ctx.setLineDash([]);
      const drawHead = (fx, fy, tx, ty, kind, seedOff) => {
        if (!kind || kind === 'none') return;
        const head = sketchArrowhead(fx, fy, tx, ty, kind, { strokeWidth, roughness, seed: el.seed + seedOff });
        if (head.fill.length) {
          ctx.beginPath();
          opsToCanvas(ctx, head.fill);
          ctx.fill();
        }
        if (head.stroke.length) {
          ctx.beginPath();
          opsToCanvas(ctx, head.stroke);
          ctx.stroke();
        }
      };
      const last = worldPts.length - 1;
      drawHead(worldPts[1][0], worldPts[1][1], worldPts[0][0], worldPts[0][1], el.startArrow, 100);
      drawHead(worldPts[last - 1][0], worldPts[last - 1][1], worldPts[last][0], worldPts[last][1], el.endArrow, 200);
    }
    drawLinearLabel(ctx, el, strokeColor, palette, editingId);
  } else if (el.type === 'freedraw') {
    const worldPts = (el.points ?? [[0, 0]]).map(([px, py]) => [el.x + px, el.y + py]);
    if (strokeColor !== 'transparent' && worldPts.length) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = strokeWidth;
      ctx.setLineDash(strokeDashFor(el.strokeStyle, strokeWidth));
      const ops = smoothCurveOps(worldPts);
      ctx.beginPath();
      opsToCanvas(ctx, ops);
      ctx.stroke();
    }
  } else if (el.type === 'text') {
    if (el.id !== editingId && el.text) {
      const fontSize = el.fontSize ?? 18;
      const lineH = fontSize * LINE_HEIGHT_RATIO;
      const b = elementBounds(el);
      setCanvasFont(ctx, fontSize, el.fontFamily ?? 'hand', palette);
      ctx.fillStyle = strokeColor === 'transparent' ? palette.fg : strokeColor;
      ctx.textBaseline = 'top';
      const align = el.textAlign ?? 'left';
      ctx.textAlign = align;
      const anchorX = align === 'center' ? b.x + b.w / 2 : align === 'right' ? b.x + b.w : b.x;
      const lines = String(el.text).split('\n');
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], anchorX, b.y + i * lineH);
      }
    }
  }

  ctx.restore();
}

function drawSelectionOverlay(ctx, state, palette) {
  const { scene, selection, marquee, bindTargetId, editingId } = state;
  const view = scene.view;
  const invZ = 1 / view.zoom;

  // Bind-target highlight while drawing or moving an arrow endpoint near a shape.
  if (bindTargetId) {
    const target = scene.elements.find((e) => e.id === bindTargetId);
    if (target) {
      const b = elementBounds(target);
      const pad = 6 * invZ;
      ctx.save();
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 2 * invZ;
      ctx.setLineDash([5 * invZ, 4 * invZ]);
      ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
      ctx.restore();
    }
  }

  const selectedEls = scene.elements.filter((e) => selection.has(e.id) && e.id !== editingId);
  if (selectedEls.length) {
    ctx.save();
    ctx.strokeStyle = palette.accent;
    ctx.fillStyle = palette.bg;
    ctx.lineWidth = 1.25 * invZ;

    if (selectedEls.length === 1 && LINEAR_TYPES.has(selectedEls[0].type)) {
      // Single line/arrow: draw crisp circular endpoint handles.
      const handles = endpointHandles(selectedEls[0]);
      const r = 5 * invZ;
      for (const h of handles) {
        ctx.beginPath();
        ctx.arc(h.x, h.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    } else {
      const bounds = selectionBounds(selectedEls);
      const pad = 5 * invZ;
      ctx.setLineDash(selectedEls.length > 1 ? [4 * invZ, 3 * invZ] : []);
      ctx.strokeRect(bounds.x - pad, bounds.y - pad, bounds.w + pad * 2, bounds.h + pad * 2);
      ctx.setLineDash([]);

      // 8 resize handles
      const hs = 7 * invZ;
      for (const h of resizeHandles(bounds, pad)) {
        ctx.fillRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
        ctx.strokeRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
      }
    }
    ctx.restore();
  }

  // Marquee selection box
  if (marquee) {
    const m = normalizeRect(marquee.x, marquee.y, marquee.w, marquee.h);
    ctx.save();
    ctx.fillStyle = palette.accent;
    ctx.globalAlpha = 0.14;
    ctx.fillRect(m.x, m.y, m.w, m.h);
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = 1.2 * invZ;
    ctx.strokeRect(m.x, m.y, m.w, m.h);
    ctx.restore();
  }
}

/** Render the entire draw scene onto `canvas` at native device pixel ratio. */
export function renderCanvas(canvas, hostEl, state) {
  const width = hostEl.clientWidth;
  const height = hostEl.clientHeight;
  if (!width || !height) return;

  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const pxW = Math.round(width * dpr);
  const pxH = Math.round(height * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const palette = state.palette ?? readThemePalette(hostEl);
  state.palette = palette;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Background
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);

  const view = state.scene.view;
  drawGrid(ctx, width, height, view, palette);

  // World-space transform
  ctx.translate(view.x, view.y);
  ctx.scale(view.zoom, view.zoom);

  for (const el of state.scene.elements) {
    drawElement(ctx, el, palette, state.editingId);
  }
  drawSelectionOverlay(ctx, state, palette);

  ctx.restore();
}
