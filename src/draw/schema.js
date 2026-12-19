// Polymer-native diagram format (.pdraw): schema, element factories, semantic color tokens,
// and lossless JSON parse/serialize.
//
// Designed to be clean for humans, theme-aware (semantic color tokens resolve to active
// Polymer CSS variables), and straightforward for MCP agents and SVG/PNG exporters.

export const PDRAW_FORMAT = 'polymer-draw';
export const PDRAW_VERSION = 1;

export const ELEMENT_TYPES = ['rect', 'diamond', 'ellipse', 'line', 'arrow', 'freedraw', 'text'];
export const SHAPE_TYPES = new Set(['rect', 'diamond', 'ellipse']);
export const LINEAR_TYPES = new Set(['line', 'arrow']);

/** Semantic color tokens mapped to Polymer CSS custom properties (plus fallbacks). */
export const COLOR_TOKENS = {
  transparent: { cssVar: null, fallback: 'transparent', label: 'None' },
  fg: { cssVar: '--fg', fallback: '#ebdbb2', label: 'Foreground' },
  muted: { cssVar: '--fg-muted', fallback: '#a89984', label: 'Muted' },
  accent: { cssVar: '--accent', fallback: '#83a598', label: 'Accent' },
  green: { cssVar: '--green', fallback: '#b8bb26', label: 'Green' },
  yellow: { cssVar: '--yellow', fallback: '#fabd2f', label: 'Yellow' },
  orange: { cssVar: '--match', fallback: '#fe8019', label: 'Orange' },
  red: { cssVar: '--error', fallback: '#fb4934', label: 'Red' },
  purple: { cssVar: '--accent-2', fallback: '#d3869b', label: 'Purple' },
  cyan: { cssVar: '--cyan', fallback: '#8ec07c', label: 'Cyan' },
  'bg-alt': { cssVar: '--bg-alt', fallback: '#1d2021', label: 'Surface' },
  'bg-hl': { cssVar: '--bg-hl', fallback: '#3c3836', label: 'Highlight' },
};

export const STROKE_PALETTE = ['fg', 'muted', 'accent', 'green', 'yellow', 'orange', 'red', 'purple', 'cyan'];
export const FILL_PALETTE = ['transparent', 'bg-alt', 'bg-hl', 'accent', 'green', 'yellow', 'orange', 'red', 'purple', 'cyan'];

export const FONT_FAMILIES = {
  hand: '"Virgil", "Comic Neue", "Bradley Hand", "Segoe Print", "Chalkboard SE", cursive, sans-serif',
  sans: 'var(--font-prose, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif)',
  mono: 'var(--font, "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace)',
};

export const DEFAULT_STYLE = {
  stroke: 'fg',
  fill: 'transparent',
  fillStyle: 'hachure', // 'none' | 'hachure' | 'solid'
  strokeWidth: 2,
  strokeStyle: 'solid', // 'solid' | 'dashed' | 'dotted'
  roughness: 1, // 0 (clean) | 1 (sketch) | 2 (rough)
  opacity: 1,
  roundness: 8,
  fontSize: 18,
  fontFamily: 'hand', // 'hand' | 'sans' | 'mono'
  textAlign: 'center', // 'left' | 'center' | 'right'
  startArrow: 'none', // 'none' | 'arrow' | 'triangle' | 'dot' | 'bar'
  endArrow: 'arrow',
};

export const DEFAULT_VIEW = {
  x: 0,
  y: 0,
  zoom: 1,
  grid: true,
  gridSize: 20,
  snap: false,
};

let idCounter = 0;

/** Generate a short stable element ID. */
export function generateId(prefix = 'el') {
  idCounter = (idCounter + 1) % 1_000_000;
  const rand = Math.floor(Math.random() * 0xffffffff).toString(36).padStart(6, '0');
  const seq = idCounter.toString(36);
  return `${prefix}_${rand}${seq}`;
}

/** Generate a deterministic 32-bit positive integer seed for sketchy strokes. */
export function randomSeed() {
  return (Math.floor(Math.random() * 0x7ffffffe) + 1) | 0;
}

/** Deep clone plain JSON-serializable objects (elements, points, bindings). */
export function cloneData(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

/** Create an empty `.pdraw` scene. */
export function createEmptyScene(overrides = {}) {
  return {
    format: PDRAW_FORMAT,
    version: PDRAW_VERSION,
    view: { ...DEFAULT_VIEW, ...(overrides.view ?? {}) },
    elements: Array.isArray(overrides.elements) ? overrides.elements.map(normalizeElement) : [],
  };
}

/** Normalize a binding object (`{ elementId, anchor, gap }` or `null`). */
export function normalizeBinding(b) {
  if (!b || typeof b !== 'object' || typeof b.elementId !== 'string' || !b.elementId) return null;
  const out = { elementId: b.elementId };
  if (b.anchor && typeof b.anchor === 'string') out.anchor = b.anchor;
  if (Number.isFinite(b.gap)) out.gap = b.gap;
  return out;
}

function normalizePoints(pts, fallback) {
  if (!Array.isArray(pts) || pts.length === 0) return fallback.map(([x, y]) => [x, y]);
  const out = [];
  for (const p of pts) {
    if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
      out.push([p[0], p[1]]);
    }
  }
  return out.length ? out : fallback.map(([x, y]) => [x, y]);
}

/** Create a new element of `type` with defaults and any `props` applied. */
export function createElement(type, props = {}) {
  if (!ELEMENT_TYPES.includes(type)) {
    throw new Error(`Unknown draw element type: ${type}`);
  }
  const base = {
    id: typeof props.id === 'string' && props.id ? props.id : generateId(),
    type,
    x: Number.isFinite(props.x) ? props.x : 0,
    y: Number.isFinite(props.y) ? props.y : 0,
    stroke: typeof props.stroke === 'string' ? props.stroke : DEFAULT_STYLE.stroke,
    strokeWidth: Number.isFinite(props.strokeWidth) ? Math.max(0.5, props.strokeWidth) : DEFAULT_STYLE.strokeWidth,
    strokeStyle: ['solid', 'dashed', 'dotted'].includes(props.strokeStyle) ? props.strokeStyle : DEFAULT_STYLE.strokeStyle,
    roughness: [0, 1, 2].includes(props.roughness) ? props.roughness : DEFAULT_STYLE.roughness,
    opacity: Number.isFinite(props.opacity) ? Math.max(0, Math.min(1, props.opacity)) : DEFAULT_STYLE.opacity,
    seed: Number.isInteger(props.seed) && props.seed > 0 ? props.seed : randomSeed(),
    groupIds: Array.isArray(props.groupIds) ? props.groupIds.filter((g) => typeof g === 'string') : [],
  };

  // Preserve any unknown custom properties for forward compatibility (MCP metadata, etc.).
  const extras = {};
  for (const [k, v] of Object.entries(props)) {
    if (v !== undefined) extras[k] = v;
  }

  if (SHAPE_TYPES.has(type)) {
    return {
      ...extras,
      ...base,
      w: Number.isFinite(props.w) ? props.w : 0,
      h: Number.isFinite(props.h) ? props.h : 0,
      fill: typeof props.fill === 'string' ? props.fill : DEFAULT_STYLE.fill,
      fillStyle: ['none', 'hachure', 'solid'].includes(props.fillStyle) ? props.fillStyle : DEFAULT_STYLE.fillStyle,
      roundness: type === 'rect'
        ? (Number.isFinite(props.roundness) ? Math.max(0, props.roundness) : DEFAULT_STYLE.roundness)
        : 0,
      label: typeof props.label === 'string' ? props.label : '',
      fontSize: Number.isFinite(props.fontSize) ? Math.max(8, props.fontSize) : DEFAULT_STYLE.fontSize,
      fontFamily: ['hand', 'sans', 'mono'].includes(props.fontFamily) ? props.fontFamily : DEFAULT_STYLE.fontFamily,
      textAlign: ['left', 'center', 'right'].includes(props.textAlign) ? props.textAlign : 'center',
    };
  }

  if (LINEAR_TYPES.has(type)) {
    return {
      ...extras,
      ...base,
      points: normalizePoints(props.points, [[0, 0], [0, 0]]),
      startArrow: typeof props.startArrow === 'string' ? props.startArrow : 'none',
      endArrow: typeof props.endArrow === 'string' ? props.endArrow : (type === 'arrow' ? 'arrow' : 'none'),
      startBinding: normalizeBinding(props.startBinding),
      endBinding: normalizeBinding(props.endBinding),
      label: typeof props.label === 'string' ? props.label : '',
      fontSize: Number.isFinite(props.fontSize) ? Math.max(8, props.fontSize) : 14,
      fontFamily: ['hand', 'sans', 'mono'].includes(props.fontFamily) ? props.fontFamily : DEFAULT_STYLE.fontFamily,
    };
  }

  if (type === 'freedraw') {
    return {
      ...extras,
      ...base,
      points: normalizePoints(props.points, [[0, 0]]),
    };
  }

  // type === 'text'
  return {
    ...extras,
    ...base,
    w: Number.isFinite(props.w) ? Math.max(20, props.w) : 120,
    h: Number.isFinite(props.h) ? Math.max(20, props.h) : 28,
    text: typeof props.text === 'string' ? props.text : '',
    fontSize: Number.isFinite(props.fontSize) ? Math.max(8, props.fontSize) : DEFAULT_STYLE.fontSize,
    fontFamily: ['hand', 'sans', 'mono'].includes(props.fontFamily) ? props.fontFamily : DEFAULT_STYLE.fontFamily,
    textAlign: ['left', 'center', 'right'].includes(props.textAlign) ? props.textAlign : 'left',
  };
}

/** Normalize an arbitrary parsed element object, preserving unknown fields. */
export function normalizeElement(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = ELEMENT_TYPES.includes(raw.type) ? raw.type : null;
  if (!type) return null;
  return createElement(type, raw);
}

/**
 * Parse `.pdraw` JSON text into a normalized scene, preserving unknown top-level keys.
 * Empty/whitespace-only text produces a fresh empty scene.
 */
export function parseScene(text) {
  if (!text || !String(text).trim()) return createEmptyScene();
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid .pdraw file: expected a JSON object');
  }
  const viewRaw = parsed.view && typeof parsed.view === 'object' ? parsed.view : {};
  const view = {
    ...DEFAULT_VIEW,
    ...viewRaw,
    x: Number.isFinite(viewRaw.x) ? viewRaw.x : DEFAULT_VIEW.x,
    y: Number.isFinite(viewRaw.y) ? viewRaw.y : DEFAULT_VIEW.y,
    zoom: Number.isFinite(viewRaw.zoom) ? Math.max(0.1, Math.min(8, viewRaw.zoom)) : DEFAULT_VIEW.zoom,
    grid: typeof viewRaw.grid === 'boolean' ? viewRaw.grid : DEFAULT_VIEW.grid,
    gridSize: Number.isFinite(viewRaw.gridSize) && viewRaw.gridSize >= 4 ? viewRaw.gridSize : DEFAULT_VIEW.gridSize,
    snap: typeof viewRaw.snap === 'boolean' ? viewRaw.snap : DEFAULT_VIEW.snap,
  };
  const elements = Array.isArray(parsed.elements)
    ? parsed.elements.map(normalizeElement).filter(Boolean)
    : [];
  // Preserve any extra top-level metadata keys on round-trip.
  const out = { ...parsed };
  out.format = PDRAW_FORMAT;
  out.version = Number.isInteger(parsed.version) ? parsed.version : PDRAW_VERSION;
  out.view = view;
  out.elements = elements;
  return out;
}

/** Serialize a scene to clean pretty-printed JSON with a trailing newline. */
export function serializeScene(scene) {
  const out = {
    ...scene,
    format: PDRAW_FORMAT,
    version: scene.version ?? PDRAW_VERSION,
    view: {
      ...DEFAULT_VIEW,
      ...(scene.view ?? {}),
      x: round2(scene.view?.x ?? 0),
      y: round2(scene.view?.y ?? 0),
      zoom: round3(scene.view?.zoom ?? 1),
    },
    elements: (scene.elements ?? []).map(cleanElementForSave),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

function round2(n) { return Math.round(n * 100) / 100; }
function round3(n) { return Math.round(n * 1000) / 1000; }

function cleanElementForSave(el) {
  const copy = { ...el };
  if (Number.isFinite(copy.x)) copy.x = round2(copy.x);
  if (Number.isFinite(copy.y)) copy.y = round2(copy.y);
  if (Number.isFinite(copy.w)) copy.w = round2(copy.w);
  if (Number.isFinite(copy.h)) copy.h = round2(copy.h);
  if (Array.isArray(copy.points)) {
    copy.points = copy.points.map(([px, py]) => [round2(px), round2(py)]);
  }
  return copy;
}

/**
 * Resolve a semantic color token (or raw CSS color) against a computed theme palette map.
 * `themeColors` maps token names (or CSS vars) to concrete CSS colors.
 */
export function resolveColor(color, themeColors = null) {
  if (!color || color === 'transparent' || color === 'none') return 'transparent';
  const tok = COLOR_TOKENS[color];
  if (tok) {
    if (themeColors && themeColors[color]) return themeColors[color];
    return tok.fallback;
  }
  return color;
}

/** Read current Polymer theme colors from a DOM element's computed styles. */
export function readThemePalette(el) {
  const palette = {};
  const cs = el && typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
  for (const [token, def] of Object.entries(COLOR_TOKENS)) {
    if (!def.cssVar) {
      palette[token] = def.fallback;
      continue;
    }
    const v = cs?.getPropertyValue(def.cssVar)?.trim();
    palette[token] = v || def.fallback;
  }
  palette.bg = cs?.getPropertyValue('--bg')?.trim() || '#282828';
  palette.fgDim = cs?.getPropertyValue('--fg-dim')?.trim() || '#7c6f64';
  palette.border = cs?.getPropertyValue('--border')?.trim() || '#1d2021';
  palette.bgSel = cs?.getPropertyValue('--bg-sel')?.trim() || '#504945';
  palette.fontMono = cs?.getPropertyValue('--font')?.trim() || FONT_FAMILIES.mono;
  palette.fontProse = cs?.getPropertyValue('--font-prose')?.trim()
    || 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  return palette;
}

/** Resolve fontFamily token ('hand' | 'sans' | 'mono') to a concrete Canvas/SVG font-family string. */
export function resolveFontFamily(family, palette = null) {
  if (family === 'mono') return palette?.fontMono || '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace';
  if (family === 'sans') return palette?.fontProse || 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  if (family === 'hand') return FONT_FAMILIES.hand;
  return family || FONT_FAMILIES.hand;
}
