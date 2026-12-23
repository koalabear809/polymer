// Inline draw-mode diagram cards in agent buffers.
//
// Each inline card is backed by a real `draw-mode` buffer so:
//   - Existing `draw_*` MCP tools (draw_get_scene, draw_add_elements, draw_update_elements,
//     draw_delete_elements, draw_export_svg) work directly on it.
//   - Opening the card in a standalone buffer (`↗` or double-click) edits the exact same
//     live scene, and edits sync immediately back to the chat card.

import { defvar, getVarOr, addHook } from '../core/registry.js';
import { getBuffer, getBufferCreate, generateNewBufferName, findBufferVisiting } from '../core/buffer.js';
import { setMajorMode } from '../core/modes.js';
import { displayBuffer } from '../core/window.js';
import { expandFileName } from '../core/files.js';
import { focusInput } from '../core/focus.js';
import { readThemePalette } from '../draw/schema.js';
import { updateBoundConnectors, fitViewToElements } from '../draw/geometry.js';
import { renderCanvas } from '../draw/canvas.js';

defvar('agent-diagram-default-height', 320, {
  doc: 'Default height (px) for inline draw-mode diagram cards in agent buffers.',
});

const mountedDiagrams = new Set(); // { diagram, stage, canvas, view, ro, unsub }
let nextDiagramId = 1;

function clampHeight(h, fallback = 320) {
  const n = Number(h);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(120, Math.min(900, Math.round(n)));
}

function makeToolButton(label, title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'agent-app-btn';
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function subscribeDraw(buf, fn) {
  if (!buf) return () => {};
  if (!buf.drawListeners) buf.drawListeners = new Set();
  buf.drawListeners.add(fn);
  return () => { buf.drawListeners?.delete(fn); };
}

function resolveOrCreateDrawBuffer({ buffer, path, title, elements, normalize, display = false } = {}) {
  let b = null;
  if (path) {
    const abs = expandFileName(path);
    b = findBufferVisiting(abs);
    if (!b) {
      const name = abs.split('/').pop() || 'diagram.pdraw';
      b = getBufferCreate(generateNewBufferName(name));
      b.file = abs;
      setMajorMode(b, 'draw-mode');
    } else if (b.mode !== 'draw-mode') {
      setMajorMode(b, 'draw-mode');
    }
  } else if (buffer) {
    b = getBuffer(buffer);
    if (!b) {
      b = getBufferCreate(buffer);
      setMajorMode(b, 'draw-mode');
    } else if (b.mode !== 'draw-mode') {
      setMajorMode(b, 'draw-mode');
    }
  } else {
    const rawName = title ? (title.startsWith('*') ? title : `*draw: ${title}*`) : '*draw*';
    b = getBufferCreate(generateNewBufferName(rawName));
    setMajorMode(b, 'draw-mode');
  }

  if (Array.isArray(elements)) {
    const st = b.draw;
    st.history.record(st.scene.elements, st.selection);
    const created = normalize ? elements.map((spec) => normalize(spec, st.palette)) : elements;
    updateBoundConnectors(created, null);
    st.scene.elements = created;
    st.selection = new Set();
    st.needsFit = true;
    b.modified = true;
    b.touch();
  }

  if (display) {
    try { displayBuffer(b, { otherWindow: true }); } catch { /* headless */ }
  }
  return b;
}

function renderInlineDiagram(entry, { fit = false } = {}) {
  const { diagram, stage, canvas } = entry;
  const b = diagram.drawBuf;
  if (!b?.live || !b.draw) return;
  const st = b.draw;
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  if (!w || !h) return;

  if (fit || entry.needsFit) {
    entry.needsFit = false;
    const fitted = fitViewToElements(st.scene.elements, w, h, 28);
    entry.view.x = fitted.x;
    entry.view.y = fitted.y;
    entry.view.zoom = fitted.zoom;
  }

  const pal = st.palette ?? readThemePalette(typeof document !== 'undefined' ? document.documentElement : null);
  const proxyState = {
    ...st,
    palette: pal,
    selection: new Set(),
    marquee: null,
    bindTargetId: null,
    editingId: null,
    scene: {
      elements: st.scene.elements,
      view: { ...st.scene.view, grid: false, x: entry.view.x, y: entry.view.y, zoom: entry.view.zoom },
    },
  };
  renderCanvas(canvas, stage, proxyState);
}

function updateCardHeader(el, diagram) {
  const titleEl = el.querySelector('.agent-app-title');
  if (titleEl && titleEl.textContent !== diagram.title) titleEl.textContent = diagram.title;
  const countEl = el.querySelector('.agent-draw-count');
  const count = diagram.drawBuf?.draw?.scene?.elements?.length ?? 0;
  const nextCount = `${count} ${count === 1 ? 'el' : 'els'}`;
  if (countEl && countEl.textContent !== nextCount) countEl.textContent = nextCount;
  const stage = el.querySelector('.agent-draw-stage');
  if (stage) stage.style.height = `${diagram.height}px`;
}

addHook('after-load-theme-hook', function agentDiagramsSyncTheme() {
  for (const entry of mountedDiagrams) {
    if (entry.diagram.drawBuf?.draw) entry.diagram.drawBuf.draw.palette = null;
    renderInlineDiagram(entry);
  }
});

/** Create or update an inline draw-mode diagram card in agent buffer `agentBuf`. */
export function createAgentDiagram(agentBuf, opts = {}) {
  const defaultH = getVarOr('agent-diagram-default-height', 320, agentBuf);
  const existing = opts.diagramId
    ? (agentBuf.agent.diagrams ?? []).find((d) => d.id === opts.diagramId && !d.dead)
    : null;
  if (existing) {
    return updateAgentDiagram(existing.id, opts, agentBuf);
  }

  const display = opts.display || 'inline';
  const showStandalone = display === 'standalone' || display === 'both';
  const drawBuf = resolveOrCreateDrawBuffer({
    buffer: opts.buffer,
    path: opts.path,
    title: opts.title,
    elements: opts.elements,
    normalize: opts.normalize,
    display: showStandalone,
  });

  const id = `diagram-${nextDiagramId++}`;
  const title = opts.title || drawBuf.name.replace(/^\*draw:\s*/i, '').replace(/\*$/, '') || 'Diagram';
  const diagram = {
    id,
    title,
    drawBuf,
    agentBuffer: agentBuf,
    height: clampHeight(opts.height ?? defaultH, defaultH),
    version: 1,
    dead: false,
    collapsed: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  agentBuf.agent.diagrams ??= [];
  agentBuf.agent.diagrams.push(diagram);
  if (display !== 'standalone') {
    agentBuf.agent.items.push({ type: 'draw', id, diagram });
  }
  agentBuf.agent.redrawNow?.();
  return diagram;
}

/** Update an existing inline diagram card by id. */
export function updateAgentDiagram(diagramId, patch = {}, preferredAgentBuf = null) {
  let diagram = null;
  if (preferredAgentBuf?.agent?.diagrams) {
    diagram = preferredAgentBuf.agent.diagrams.find((d) => d.id === diagramId && !d.dead) ?? null;
  }
  if (!diagram) {
    for (const entry of mountedDiagrams) {
      if (entry.diagram.id === diagramId && !entry.diagram.dead) { diagram = entry.diagram; break; }
    }
  }
  if (!diagram) throw new Error(`No live diagram with id "${diagramId}"`);

  if (typeof patch.title === 'string' && patch.title.trim()) diagram.title = patch.title.trim();
  if (patch.height !== undefined && patch.height !== null) diagram.height = clampHeight(patch.height, diagram.height);

  const b = diagram.drawBuf;
  if (Array.isArray(patch.elements) && b?.live && b.draw) {
    const st = b.draw;
    st.history.record(st.scene.elements, st.selection);
    const created = patch.normalize ? patch.elements.map((spec) => patch.normalize(spec, st.palette)) : patch.elements;
    updateBoundConnectors(created, null);
    st.scene.elements = created;
    st.selection = new Set();
    b.modified = true;
    b.touch();
  }

  diagram.version += 1;
  diagram.updatedAt = Date.now();

  for (const entry of mountedDiagrams) {
    if (entry.diagram === diagram) {
      updateCardHeader(entry.card, diagram);
      renderInlineDiagram(entry, { fit: patch.fit ?? Array.isArray(patch.elements) });
    }
  }
  diagram.agentBuffer?.agent?.redrawNow?.();
  return diagram;
}

export function listAgentDiagrams(agentBuf) {
  return (agentBuf?.agent?.diagrams ?? []).filter((d) => !d.dead && d.drawBuf?.live);
}

export function closeAgentDiagram(idOrDiagram, preferredAgentBuf = null) {
  const diagram = typeof idOrDiagram === 'string'
    ? (preferredAgentBuf?.agent?.diagrams ?? []).find((d) => d.id === idOrDiagram)
    : idOrDiagram;
  if (!diagram || diagram.dead) return false;
  diagram.dead = true;
  for (const entry of [...mountedDiagrams]) {
    if (entry.diagram === diagram) {
      entry.ro?.disconnect();
      entry.unsub?.();
      mountedDiagrams.delete(entry);
    }
  }
  const owner = diagram.agentBuffer;
  if (owner?.agent) {
    owner.agent.diagrams = (owner.agent.diagrams ?? []).filter((d) => d !== diagram);
    owner.agent.items = owner.agent.items.filter((it) => !(it.type === 'draw' && it.diagram === diagram));
    owner.agent.redrawNow?.();
  }
  return true;
}

export function disposeAllAgentDiagrams(agentBuf) {
  if (!agentBuf?.agent?.diagrams?.length) return;
  for (const d of [...agentBuf.agent.diagrams]) closeAgentDiagram(d, agentBuf);
}

/** Decorator payload `{ key, build, update, destroy }` for an inline draw-mode card. */
export function buildDrawEmbed(diagram, { onToggle } = {}) {
  return {
    key: `draw:${diagram.id}`,
    build() {
      const card = document.createElement('div');
      card.className = 'agent-app-card agent-draw-card';
      card.dataset.diagramId = diagram.id;

      const bar = document.createElement('div');
      bar.className = 'agent-app-toolbar';

      const left = document.createElement('div');
      left.className = 'agent-app-toolbar-left';
      const badge = document.createElement('span');
      badge.className = 'agent-app-badge agent-draw-badge';
      badge.textContent = 'DRAW';
      const titleEl = document.createElement('span');
      titleEl.className = 'agent-app-title';
      titleEl.textContent = diagram.title;
      const countEl = document.createElement('span');
      countEl.className = 'agent-draw-count';
      left.append(badge, titleEl, countEl);

      const stage = document.createElement('div');
      stage.className = 'agent-draw-stage';
      stage.style.height = `${diagram.height}px`;
      const canvas = document.createElement('canvas');
      canvas.className = 'agent-draw-canvas';
      stage.appendChild(canvas);

      const entry = {
        diagram,
        card,
        stage,
        canvas,
        view: { x: 0, y: 0, zoom: 1 },
        needsFit: true,
        ro: null,
        unsub: null,
      };

      // Lightweight drag-to-pan + Ctrl/Cmd-wheel zoom (plain scroll scrolls the chat!).
      let drag = null;
      stage.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        drag = { sx: e.clientX, sy: e.clientY, vx: entry.view.x, vy: entry.view.y };
        stage.setPointerCapture?.(e.pointerId);
        stage.classList.add('is-panning');
      });
      stage.addEventListener('pointermove', (e) => {
        if (!drag) return;
        entry.view.x = drag.vx + (e.clientX - drag.sx) / entry.view.zoom;
        entry.view.y = drag.vy + (e.clientY - drag.sy) / entry.view.zoom;
        renderInlineDiagram(entry);
      });
      const endDrag = () => {
        drag = null;
        stage.classList.remove('is-panning');
      };
      stage.addEventListener('pointerup', endDrag);
      stage.addEventListener('pointercancel', endDrag);
      stage.addEventListener('dblclick', (e) => {
        e.preventDefault();
        if (diagram.drawBuf?.live) displayBuffer(diagram.drawBuf, { otherWindow: true });
      });
      stage.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.metaKey) return; // let normal wheel scroll the chat buffer
        e.preventDefault();
        const rect = stage.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const factor = Math.exp(-e.deltaY * 0.005);
        const nextZoom = Math.max(0.1, Math.min(8, entry.view.zoom * factor));
        const wx = px / entry.view.zoom - entry.view.x;
        const wy = py / entry.view.zoom - entry.view.y;
        entry.view.zoom = nextZoom;
        entry.view.x = px / nextZoom - wx;
        entry.view.y = py / nextZoom - wy;
        renderInlineDiagram(entry);
      }, { passive: false });

      const right = document.createElement('div');
      right.className = 'agent-app-toolbar-right';
      right.append(
        makeToolButton('⊡', 'Fit diagram to view', () => renderInlineDiagram(entry, { fit: true })),
        makeToolButton('↗', 'Edit in draw-mode buffer', () => {
          if (diagram.drawBuf?.live) displayBuffer(diagram.drawBuf, { otherWindow: true });
        }),
        makeToolButton('−', 'Collapse diagram card', () => {
          onToggle?.(diagram);
          focusInput();
        }),
      );
      bar.append(left, right);

      if (typeof ResizeObserver !== 'undefined') {
        entry.ro = new ResizeObserver(() => renderInlineDiagram(entry));
        entry.ro.observe(stage);
      }
      entry.unsub = subscribeDraw(diagram.drawBuf, () => {
        updateCardHeader(card, diagram);
        renderInlineDiagram(entry);
      });

      card.pmDrawEntry = entry;
      mountedDiagrams.add(entry);
      card.append(bar, stage);
      updateCardHeader(card, diagram);
      requestAnimationFrame(() => renderInlineDiagram(entry, { fit: true }));
      return card;
    },
    update(el) {
      updateCardHeader(el, diagram);
      if (el.pmDrawEntry) renderInlineDiagram(el.pmDrawEntry);
    },
    destroy(el) {
      const entry = el.pmDrawEntry;
      if (!entry) return;
      entry.ro?.disconnect();
      entry.unsub?.();
      mountedDiagrams.delete(entry);
      el.pmDrawEntry = null;
    },
  };
}
