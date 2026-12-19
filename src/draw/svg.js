// Standalone SVG serializer and offscreen-canvas PNG exporter for draw-mode.
// Reuses the exact same sketch.js path primitives and canvas.js renderer so exports match
// the live canvas 1:1 with theme color tokens resolved to concrete CSS colors.

import {
  resolveColor, resolveFontFamily, readThemePalette, LINEAR_TYPES,
} from './schema.js';
import {
  elementBounds, selectionBounds, linearMidpoint,
} from './geometry.js';
import {
  cleanRectOps, sketchRect, diamondPoints, cleanPolygonOps, sketchDiamond,
  cleanEllipseOps, sketchEllipse, sketchPolyline, sketchArrowhead,
  hachurePolygon, hachureEllipse, smoothCurveOps, opsToSvgPath,
} from './sketch.js';
import { drawElement } from './canvas.js';

const LINE_HEIGHT_RATIO = 1.3;

const escapeXml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const fmt = (n) => (Math.round(n * 100) / 100).toString();

function dashAttr(style, width) {
  if (style === 'dashed') return ` stroke-dasharray="${fmt(Math.max(8, width * 4))} ${fmt(Math.max(5, width * 2.5))}"`;
  if (style === 'dotted') return ` stroke-dasharray="${fmt(Math.max(1.5, width))} ${fmt(Math.max(4, width * 2.2))}"`;
  return '';
}

function wrapTextApprox(text, fontSize, maxWidth) {
  const rawLines = String(text ?? '').split('\n');
  if (!maxWidth || !Number.isFinite(maxWidth) || maxWidth <= 20) return rawLines;
  const charW = fontSize * 0.56;
  const maxChars = Math.max(4, Math.floor(maxWidth / charW));
  const out = [];
  for (const para of rawLines) {
    if (!para || para.length <= maxChars) { out.push(para); continue; }
    const words = para.split(/(\s+)/);
    let cur = '';
    for (const tok of words) {
      if (cur && (cur.length + tok.length) > maxChars) {
        out.push(cur.trimEnd());
        cur = tok.trimStart();
      } else {
        cur += tok;
      }
    }
    out.push(cur);
  }
  return out;
}

function svgTextAnchor(align) {
  if (align === 'left') return 'start';
  if (align === 'right') return 'end';
  return 'middle';
}

function renderShapeFillSvg(el, b, fillColor) {
  if (!fillColor || fillColor === 'transparent' || el.fillStyle === 'none') return '';
  if (b.w < 1 || b.h < 1) return '';

  if (el.fillStyle === 'solid') {
    let ops = [];
    if (el.type === 'rect') ops = cleanRectOps(b.x, b.y, b.w, b.h, el.roundness ?? 0);
    else if (el.type === 'diamond') ops = cleanPolygonOps(diamondPoints(b.x, b.y, b.w, b.h));
    else if (el.type === 'ellipse') ops = cleanEllipseOps(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2);
    const d = opsToSvgPath(ops);
    return d ? `<path d="${d}" fill="${escapeXml(fillColor)}" stroke="none"/>` : '';
  }

  // Hachure fill
  const gap = Math.max(6, (el.strokeWidth ?? 2) * 3.5);
  let ops = [];
  if (el.type === 'rect') {
    const poly = [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
    ops = hachurePolygon(poly, { gap, roughness: el.roughness ?? 1, seed: el.seed });
  } else if (el.type === 'diamond') {
    ops = hachurePolygon(diamondPoints(b.x, b.y, b.w, b.h), { gap, roughness: el.roughness ?? 1, seed: el.seed });
  } else if (el.type === 'ellipse') {
    ops = hachureEllipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, { gap, roughness: el.roughness ?? 1, seed: el.seed });
  }
  const d = opsToSvgPath(ops);
  if (!d) return '';
  const lw = Math.max(1, (el.strokeWidth ?? 2) * 0.65);
  return `<path d="${d}" fill="none" stroke="${escapeXml(fillColor)}" stroke-width="${fmt(lw)}" stroke-linecap="round"/>`;
}

function renderShapeLabelSvg(el, b, strokeColor, palette) {
  if (!el.label) return '';
  const fontSize = el.fontSize ?? 16;
  const lineH = fontSize * LINE_HEIGHT_RATIO;
  const padX = el.type === 'diamond' ? b.w * 0.22 : 12;
  const maxW = Math.max(24, b.w - padX * 2);
  const align = el.textAlign ?? 'center';
  const lines = wrapTextApprox(el.label, fontSize, maxW);
  const totalH = lines.length * lineH;
  const startY = b.y + b.h / 2 - totalH / 2 + lineH / 2;
  const anchorX = align === 'left'
    ? b.x + padX
    : align === 'right'
      ? b.x + b.w - padX
      : b.x + b.w / 2;
  const fill = strokeColor === 'transparent' ? palette.fg : strokeColor;
  const family = resolveFontFamily(el.fontFamily ?? 'hand', palette);

  return lines.map((line, i) => (
    `<text x="${fmt(anchorX)}" y="${fmt(startY + i * lineH)}" fill="${escapeXml(fill)}" `
    + `font-family="${escapeXml(family)}" font-size="${fmt(fontSize)}" `
    + `text-anchor="${svgTextAnchor(align)}" dominant-baseline="central">${escapeXml(line)}</text>`
  )).join('');
}

function renderLinearLabelSvg(el, strokeColor, palette, background = true) {
  if (!el.label) return '';
  const mid = linearMidpoint(el);
  const fontSize = el.fontSize ?? 14;
  const lineH = fontSize * LINE_HEIGHT_RATIO;
  const lines = String(el.label).split('\n');
  const maxChars = Math.max(1, ...lines.map((l) => l.length));
  const boxW = maxChars * fontSize * 0.6 + 14;
  const boxH = lines.length * lineH + 6;
  const fill = strokeColor === 'transparent' ? palette.fg : strokeColor;
  const family = resolveFontFamily(el.fontFamily ?? 'hand', palette);

  const pill = background
    ? `<rect x="${fmt(mid.x - boxW / 2)}" y="${fmt(mid.y - boxH / 2)}" width="${fmt(boxW)}" height="${fmt(boxH)}" rx="4" fill="${escapeXml(palette.bg)}"/>`
    : '';
  const startY = mid.y - (lines.length * lineH) / 2 + lineH / 2;
  const texts = lines.map((line, i) => (
    `<text x="${fmt(mid.x)}" y="${fmt(startY + i * lineH)}" fill="${escapeXml(fill)}" `
    + `font-family="${escapeXml(family)}" font-size="${fmt(fontSize)}" `
    + `text-anchor="middle" dominant-baseline="central">${escapeXml(line)}</text>`
  )).join('');
  return pill + texts;
}

function renderElementSvg(el, palette, background = true) {
  const strokeColor = resolveColor(el.stroke, palette);
  const fillColor = resolveColor(el.fill, palette);
  const strokeWidth = el.strokeWidth ?? 2;
  const roughness = el.roughness ?? 1;
  const opacity = el.opacity ?? 1;
  const parts = [];

  if (el.type === 'rect' || el.type === 'diamond' || el.type === 'ellipse') {
    const b = elementBounds(el);
    const fillSvg = renderShapeFillSvg(el, b, fillColor);
    if (fillSvg) parts.push(fillSvg);
    if (strokeColor !== 'transparent' && (b.w > 0.5 || b.h > 0.5)) {
      let ops = [];
      if (el.type === 'rect') ops = sketchRect(b.x, b.y, b.w, b.h, { roundness: el.roundness ?? 0, roughness, seed: el.seed });
      else if (el.type === 'diamond') ops = sketchDiamond(b.x, b.y, b.w, b.h, { roughness, seed: el.seed });
      else ops = sketchEllipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, { roughness, seed: el.seed });
      const d = opsToSvgPath(ops);
      if (d) {
        parts.push(
          `<path d="${d}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${fmt(strokeWidth)}" `
          + `stroke-linecap="round" stroke-linejoin="round"${dashAttr(el.strokeStyle, strokeWidth)}/>`,
        );
      }
    }
    const labelSvg = renderShapeLabelSvg(el, b, strokeColor, palette);
    if (labelSvg) parts.push(labelSvg);
  } else if (LINEAR_TYPES.has(el.type)) {
    const worldPts = (el.points ?? [[0, 0]]).map(([px, py]) => [el.x + px, el.y + py]);
    if (strokeColor !== 'transparent' && worldPts.length >= 2) {
      const d = opsToSvgPath(sketchPolyline(worldPts, { roughness, seed: el.seed }));
      if (d) {
        parts.push(
          `<path d="${d}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${fmt(strokeWidth)}" `
          + `stroke-linecap="round" stroke-linejoin="round"${dashAttr(el.strokeStyle, strokeWidth)}/>`,
        );
      }
      const addHead = (fx, fy, tx, ty, kind, seedOff) => {
        if (!kind || kind === 'none') return;
        const head = sketchArrowhead(fx, fy, tx, ty, kind, { strokeWidth, roughness, seed: el.seed + seedOff });
        if (head.fill.length) {
          parts.push(`<path d="${opsToSvgPath(head.fill)}" fill="${escapeXml(strokeColor)}" stroke="none"/>`);
        }
        if (head.stroke.length) {
          parts.push(
            `<path d="${opsToSvgPath(head.stroke)}" fill="none" stroke="${escapeXml(strokeColor)}" `
            + `stroke-width="${fmt(strokeWidth)}" stroke-linecap="round" stroke-linejoin="round"/>`,
          );
        }
      };
      const last = worldPts.length - 1;
      addHead(worldPts[1][0], worldPts[1][1], worldPts[0][0], worldPts[0][1], el.startArrow, 100);
      addHead(worldPts[last - 1][0], worldPts[last - 1][1], worldPts[last][0], worldPts[last][1], el.endArrow, 200);
    }
    const labelSvg = renderLinearLabelSvg(el, strokeColor, palette, background);
    if (labelSvg) parts.push(labelSvg);
  } else if (el.type === 'freedraw') {
    const worldPts = (el.points ?? [[0, 0]]).map(([px, py]) => [el.x + px, el.y + py]);
    if (strokeColor !== 'transparent' && worldPts.length) {
      const d = opsToSvgPath(smoothCurveOps(worldPts));
      if (d) {
        parts.push(
          `<path d="${d}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${fmt(strokeWidth)}" `
          + `stroke-linecap="round" stroke-linejoin="round"${dashAttr(el.strokeStyle, strokeWidth)}/>`,
        );
      }
    }
  } else if (el.type === 'text' && el.text) {
    const fontSize = el.fontSize ?? 18;
    const lineH = fontSize * LINE_HEIGHT_RATIO;
    const b = elementBounds(el);
    const align = el.textAlign ?? 'left';
    const anchorX = align === 'center' ? b.x + b.w / 2 : align === 'right' ? b.x + b.w : b.x;
    const fill = strokeColor === 'transparent' ? palette.fg : strokeColor;
    const family = resolveFontFamily(el.fontFamily ?? 'hand', palette);
    const lines = String(el.text).split('\n');
    for (let i = 0; i < lines.length; i++) {
      parts.push(
        `<text x="${fmt(anchorX)}" y="${fmt(b.y + i * lineH + fontSize * 0.85)}" fill="${escapeXml(fill)}" `
        + `font-family="${escapeXml(family)}" font-size="${fmt(fontSize)}" `
        + `text-anchor="${svgTextAnchor(align)}">${escapeXml(lines[i])}</text>`,
      );
    }
  }

  if (!parts.length) return '';
  const opAttr = opacity < 0.999 ? ` opacity="${fmt(opacity)}"` : '';
  return `<g data-id="${escapeXml(el.id)}"${opAttr}>${parts.join('')}</g>`;
}

/**
 * Serialize a draw scene (or subset of elements) into a standalone SVG document string.
 */
export function sceneToSvg(scene, { palette = null, padding = 24, background = true, elements = null } = {}) {
  const pal = palette ?? readThemePalette(null);
  const items = elements ?? scene.elements ?? [];
  const bounds = selectionBounds(items) ?? { x: 0, y: 0, w: 400, h: 300 };
  const vx = bounds.x - padding;
  const vy = bounds.y - padding;
  const vw = Math.max(1, bounds.w + padding * 2);
  const vh = Math.max(1, bounds.h + padding * 2);

  const body = [];
  if (background) {
    body.push(`<rect x="${fmt(vx)}" y="${fmt(vy)}" width="${fmt(vw)}" height="${fmt(vh)}" fill="${escapeXml(pal.bg)}"/>`);
  }
  for (const el of items) {
    const g = renderElementSvg(el, pal, background);
    if (g) body.push(g);
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vx)} ${fmt(vy)} ${fmt(vw)} ${fmt(vh)}" `
    + `width="${Math.ceil(vw)}" height="${Math.ceil(vh)}">\n`
    + `  ${body.join('\n  ')}\n`
    + `</svg>\n`
  );
}

/**
 * Render a draw scene onto an offscreen canvas at `scale`× resolution and return
 * `{ blob, pngBytes, width, height, rgba }`.
 */
export async function renderSceneToPng(scene, { palette = null, padding = 24, background = true, scale = 2, elements = null } = {}) {
  if (typeof document === 'undefined') throw new Error('PNG export requires a browser/webview canvas');
  const pal = palette ?? readThemePalette(document.documentElement);
  const items = elements ?? scene.elements ?? [];
  const bounds = selectionBounds(items) ?? { x: 0, y: 0, w: 400, h: 300 };
  const vx = bounds.x - padding;
  const vy = bounds.y - padding;
  const vw = Math.max(1, Math.ceil(bounds.w + padding * 2));
  const vh = Math.max(1, Math.ceil(bounds.h + padding * 2));

  const s = Math.max(1, Math.min(4, scale));
  const width = Math.ceil(vw * s);
  const height = Math.ceil(vh * s);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not acquire 2D canvas context');

  ctx.save();
  ctx.scale(s, s);
  if (background) {
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, vw, vh);
  }
  ctx.translate(-vx, -vy);
  for (const el of items) {
    drawElement(ctx, el, pal, null);
  }
  ctx.restore();

  const rgba = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Failed to encode PNG'))), 'image/png');
  });
  const pngBytes = new Uint8Array(await blob.arrayBuffer());
  return { blob, pngBytes, width, height, rgba };
}
