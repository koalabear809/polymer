// Inline Markdown viewer card for plan approvals in agent buffers.
//
// Reuses Polymer's sanitized Markdown viewer renderer (src/markdown/viewer.js) and
// `.md-body` styling so plans appear in full with headings, tables, checkboxes, and
// tree-sitter-highlighted code blocks right above the accept/reject prompt.

import { addHook } from '../core/registry.js';
import { getBufferCreate, generateNewBufferName } from '../core/buffer.js';
import { setMajorMode } from '../core/modes.js';
import { displayBuffer } from '../core/window.js';
import { expandFileName, basename } from '../core/files.js';
import { openExternal } from '../core/open-external.js';
import { focusInput } from '../core/focus.js';
import { message } from '../core/echo.js';
import { renderDocument, openMarkdownViewer } from '../markdown/viewer.js';

const PLAN_TOOL_RE = /\b(exit[-_\s]?plan[-_\s]?mode|plan[-_\s]?mode|accept[-_\s]?plan|approve[-_\s]?plan|review[-_\s]?plan)\b/i;

function firstHeading(markdown) {
  const m = /^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/m.exec(markdown);
  return m ? m[1].trim() : null;
}

function contentText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const c of blocks) {
    if (c?.type === 'content' && c.content?.type === 'text' && typeof c.content.text === 'string' && c.content.text.trim()) {
      parts.push(c.content.text);
    } else if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
      parts.push(c.text);
    }
  }
  return parts.join('\n\n');
}

/**
 * Extract full plan Markdown from an ACP permission request's toolCall / stored tool record.
 * Returns `{ title, markdown, path? }` or null if this permission request isn't a plan approval.
 */
export function extractPlanApproval(toolCall, tool) {
  const sources = [toolCall, tool].filter(Boolean);
  let markdown = null;
  let path = null;
  let isPlanTool = false;

  for (const s of sources) {
    const label = `${s.toolName ?? ''} ${s.title ?? ''}`;
    if (PLAN_TOOL_RE.test(label)) isPlanTool = true;
    const raw = s.rawInput;
    if (raw && typeof raw === 'object') {
      if (!path && typeof (raw.Path ?? raw.path) === 'string') path = raw.Path ?? raw.path;
      if (!markdown && typeof raw.plan === 'string' && raw.plan.trim()) {
        markdown = raw.plan;
      } else if (!markdown && typeof (raw.planContent ?? raw.plan_content) === 'string' && (raw.planContent ?? raw.plan_content).trim()) {
        markdown = raw.planContent ?? raw.plan_content;
      } else if (!markdown && raw.ArtifactMetadata?.RequestFeedback && typeof raw.Content === 'string' && raw.Content.trim()) {
        markdown = raw.Content;
        isPlanTool = true;
      }
    }
  }

  if (!markdown && isPlanTool) {
    for (const s of sources) {
      const fromContent = contentText(s.content);
      if (fromContent.trim()) { markdown = fromContent; break; }
      const raw = s.rawInput;
      const fromRaw = raw?.markdown ?? raw?.content ?? raw?.text;
      if (typeof fromRaw === 'string' && fromRaw.trim()) { markdown = fromRaw; break; }
    }
  }

  if (!markdown || !markdown.trim()) return null;
  const title = firstHeading(markdown)
    || (path ? basename(path) : null)
    || 'Implementation Plan';
  return { title, markdown: markdown.replace(/\s+$/, ''), ...(path ? { path } : {}) };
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

function sectionMarkdown(item) {
  return String(item?.markdown ?? item?.text ?? '').replace(/\s+$/, '');
}

function deriveSectionTitle(item, fallback = 'Markdown') {
  if (item?.title) return item.title;
  const md = sectionMarkdown(item);
  const heading = firstHeading(md);
  if (heading) return heading.slice(0, 60);
  const firstLine = md.split('\n').map((l) => l.trim()).find(Boolean);
  if (!firstLine) return fallback;
  const plain = firstLine.replace(/^[-*+>\d.)\s`#]+/, '').trim();
  return (plain || fallback).slice(0, 48);
}

/** Sync an already popped-out Markdown section buffer with updated/streamed text. */
export function syncPoppedMarkdown(item) {
  const src = item?.sourceBuf;
  if (!src?.live) return;
  const next = `${sectionMarkdown(item)}\n`;
  if (src.getText(0, src.length) !== next) {
    src.setText(next);
    src.modified = false;
  }
}

/**
 * Pop a Markdown section (`plan-doc` or `assistant` item) out into its own buffer.
 * Opens the rendered `markdown-view-mode` buffer by default (press `e` there to edit the
 * underlying `markdown-mode` source buffer), reusing the buffer if already open.
 */
export function openMarkdownBuffer(item, {
  cwd = null, otherWindow = true, prefix = 'markdown', view = true, agentBuffer = null,
} = {}) {
  const title = deriveSectionTitle(item, prefix === 'plan' ? 'Plan' : 'Markdown');
  const md = sectionMarkdown(item);
  if (agentBuffer) item.agentBuffer = agentBuffer;

  let src = item.sourceBuf?.live ? item.sourceBuf : null;
  if (!src) {
    src = getBufferCreate(generateNewBufferName(`*${prefix}: ${title}*`));
    try {
      setMajorMode(src, 'markdown-mode');
    } catch {
      try { setMajorMode(src, 'text-mode'); } catch { /* fundamental-mode */ }
    }
    if (cwd) src.locals.set('default-directory', cwd);
    src.setText(`${md}\n`);
    src.modified = false;
    src.point.set(0);
    src.agentMarkdownItem = item;
    item.sourceBuf = src;
  } else {
    syncPoppedMarkdown(item);
  }

  let shown = src;
  if (view) {
    shown = openMarkdownViewer(src, { otherWindow, viewerName: `*view: ${title}*` });
    shown.agentMarkdownItem = item;
    item.viewerBuf = shown;
  } else {
    displayBuffer(src, { otherWindow });
  }
  item.agentBuffer?.agent?.redrawNow?.();
  return shown;
}

/** Open a plan Markdown document in its own rendered Markdown viewer buffer. */
export function openPlanBuffer(item, { cwd = null, otherWindow = true, view = true, agentBuffer = null } = {}) {
  return openMarkdownBuffer(item, { cwd, otherWindow, prefix: 'plan', view, agentBuffer });
}

addHook('kill-buffer-hook', function agentMarkdownBufferKilled(b) {
  const item = b?.agentMarkdownItem;
  if (!item) return;
  if (item.sourceBuf === b) item.sourceBuf = null;
  if (item.viewerBuf === b) item.viewerBuf = null;
  item.agentBuffer?.agent?.redrawNow?.();
});

function renderPlanBody(body, item, { cwd = null } = {}) {
  const article = document.createElement('article');
  article.className = 'md-body agent-plan-md';
  const render = () => {
    const frag = renderDocument(item.markdown ?? '', render);
    article.replaceChildren(frag);
  };
  render();

  article.addEventListener('click', async (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    const href = a.getAttribute('href');
    if (!href) return;
    try {
      if (/^(https?|mailto):/i.test(href)) {
        await openExternal(href);
      } else if (href.startsWith('#')) {
        const target = article.querySelector(`[data-md-anchor="${CSS.escape(href.slice(1))}"]`);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else {
        const { openFile } = await import('../commands/files.js');
        await openFile(expandFileName(href, cwd ?? undefined));
      }
    } catch (err) {
      message('%s', err.message ?? err);
    }
  });

  body.replaceChildren(article);
}

/** Decorator payload `{ key, build, update, destroy }` for an inline plan Markdown card. */
export function buildPlanEmbed(item, { cwd = null, agentBuffer = null, onToggle } = {}) {
  const key = `plan-doc:${item.id}`;
  return {
    key,
    build() {
      const card = document.createElement('div');
      card.className = 'agent-app-card agent-plan-card';
      card.dataset.planId = item.id;
      if (item.expanded) card.classList.add('is-expanded');

      const bar = document.createElement('div');
      bar.className = 'agent-app-toolbar';

      const left = document.createElement('div');
      left.className = 'agent-app-toolbar-left';
      const badge = document.createElement('span');
      badge.className = 'agent-app-badge agent-plan-badge';
      badge.textContent = 'PLAN';
      const titleEl = document.createElement('span');
      titleEl.className = 'agent-app-title';
      titleEl.textContent = item.title || 'Implementation Plan';
      left.append(badge, titleEl);

      const expandBtn = makeToolButton(
        item.expanded ? '⤡' : '⤢',
        item.expanded ? 'Constrain height (scrollable)' : 'Show full height inline',
        () => {
          item.expanded = !item.expanded;
          card.classList.toggle('is-expanded', !!item.expanded);
          expandBtn.textContent = item.expanded ? '⤡' : '⤢';
          expandBtn.title = item.expanded ? 'Constrain height (scrollable)' : 'Show full height inline';
          focusInput();
        },
      );

      const right = document.createElement('div');
      right.className = 'agent-app-toolbar-right';
      right.append(
        expandBtn,
        makeToolButton('↗', 'Pop out into Markdown viewer buffer', () => openPlanBuffer(item, { cwd, agentBuffer, otherWindow: true })),
        makeToolButton('−', 'Collapse plan card', () => {
          onToggle?.(item);
          focusInput();
        }),
      );
      bar.append(left, right);

      const body = document.createElement('div');
      body.className = 'agent-plan-body';
      renderPlanBody(body, item, { cwd });

      card.pmMarkdown = item.markdown;
      card.append(bar, body);
      return card;
    },
    update(el) {
      const titleEl = el.querySelector('.agent-app-title');
      const nextTitle = item.title || 'Implementation Plan';
      if (titleEl && titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle;
      el.classList.toggle('is-expanded', !!item.expanded);
      if (el.pmMarkdown !== item.markdown) {
        const body = el.querySelector('.agent-plan-body');
        if (body) renderPlanBody(body, item, { cwd });
        el.pmMarkdown = item.markdown;
      }
    },
    destroy() {},
  };
}
