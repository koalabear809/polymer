// Agent buffers: chat with an ACP agent (Claude Code by default).
//
// The buffer is a transcript followed by a "❯ " prompt; text after the prompt is your
// next message (everything before it is read-only). RET sends (in insert state; S-RET or
// C-j for a newline), C-c C-k cancels, C-c m changes the mode. Mention files with @path.
//
// Agents are defined in agent-definitions; add your own ACP agent with defineAgent:
//   defineAgent('gemini', { label: 'Gemini CLI', command: 'gemini', args: ['--experimental-acp'] })
// Built in: claude-code and antigravity (agy acp); start one with (openAgent({ name: 'antigravity' })).

import {
  defcommand, defvar, getVarOr, setq, setLocal, addHook, removeHook, addVariableWatcher, runHooks, call,
} from '../core/registry.js';
import { defineMajorMode, setMajorMode, addEmulationKeymaps } from '../core/modes.js';
import {
  createForm, rowCount, isOtherRow, moveHighlight, toggleRow, stepProblem, formContent, formSummary,
} from './form.js';
import { defineKey } from '../core/keymap.js';
import { getBufferCreate, getBuffer, generateNewBufferName, currentBuffer, bufferList } from '../core/buffer.js';
import { Marker } from '../core/marker.js';
import { selectedWindow, setWindowBuffer, displayBuffer, windowList } from '../core/window.js';
import { completingRead, readString } from '../core/helm/helm.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { invoke, isTauri, appInfo } from '../core/host.js';
import {
  expandFileName, abbreviateFileName, pathInfo, basename, asDirectory, makeDirectory, writeTextFile, listDirectory, extension,
} from '../core/files.js';
import { AcpClient } from './acp.js';
import { viewMetrics, fillColumnLimit, gutterPixels, textScale, invalidateAllViews } from '../core/view.js';
import { scheduleRedisplay } from '../core/redisplay.js';
import { highlightSnippet, snippetGeneration } from '../syntax/treesit.js';
import { renderMarkdown } from './markdown.js';
import { buildAppEmbed, openAgentAppStandalone, disposeAllAgentApps } from './apps.js';
import { extractPlanApproval, buildPlanEmbed, openPlanBuffer, openMarkdownBuffer, syncPoppedMarkdown } from './plan-view.js';
import { buildDiffEmbed } from './diff-view.js';
import { buildDrawEmbed, disposeAllAgentDiagrams } from './draw-embed.js';
import { imageMimeType } from '../commands/image.js';
import { toBase64 } from '../core/clipboard.js';
import { openExternal } from '../core/open-external.js';
import { visualColumn, columnForVisual, charWidth } from '../core/width.js';
import {
  deftextobject, defmotion, enterVisual, vimState, updateVisualOverlays,
} from '../vim/core.js';
import { storeRegister } from '../vim/registers.js';
import { defineCompletionBackend } from '../completion/completion.js';

defvar('agent-definitions', {
  'claude-code': { label: 'Claude Code', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'] },
  // Needs agy 1.5+ and one interactive sign-in (or `agy acp --login`).
  'antigravity': { label: 'Antigravity', command: 'agy', args: ['acp'] },
}, { doc: 'ACP agents: name -> { label, command, args, env }.' });
defvar('agent-default', 'claude-code', { doc: 'The agent started by SPC a a.' });
defvar('agent-env-remove', [
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
], {
  doc: 'Environment variables removed from agent processes. Claude Code refuses to start when it sees it is inside another Claude Code session (CLAUDECODE), which happens if Polymer itself was launched from one.',
});
defvar('agent-mcp-servers', [], { doc: 'Extra MCP servers given to new agent sessions ([{ type: "http", name, url, headers }]).' });
defvar('agent-tool-output-lines', 40, { doc: 'Lines of details (command output, diffs, ...) shown in an expanded tool call.' });
defvar('agent-save-transcripts', true, { doc: 'Save each conversation as Markdown in agent-transcript-directory under the agent\'s directory.' });
defvar('agent-transcript-directory', '.polymer/agent/', { doc: 'Where transcripts go, relative to the agent buffer\'s directory.' });
defvar('agent-transcript-save-delay', 2000, { doc: 'Milliseconds of quiet before a transcript is saved (it is also saved at the end of each turn).' });
defvar('agent-thought-level', 'full', { doc: 'How much of the agent\'s thinking text to display (a display filter only; the agent\'s real effort is set with select-effort): "none" (hide all thoughts), "summary" (show brief thoughts), or "full" (show all thoughts).' });
defvar('agent-models', {}, { doc: 'Extra model labels, merged over what the agent reports: { id: { label, description } }. Normally empty; the session\'s own model list is used.' });
defvar('agent-default-model', null, { doc: 'Model ID to switch new agent sessions to (nil keeps the agent\'s own default).' });
defvar('agent-default-mode', null, { doc: 'Mode ID to switch new agent sessions to (nil keeps the agent\'s own default).' });
defvar('agent-wrap-column', 0, { doc: 'Hard-wrap agent text at this column so wrapped lines are real lines: "auto" (window width), a number, or 0 to disable (default; agent buffers soft-wrap and reflow on resize).' });
defvar('agent-render-markdown', true, { doc: 'Show the agent\'s Markdown formatted (markup hidden, lists as bullets, styled tables) rather than as raw text with highlighting. Saved transcripts are always the raw Markdown.' });
defvar('agent-inline-images', true, { doc: 'Render inline previews below local image links (e.g. [shot.png](file:///path/shot.png)) in assistant responses, in addition to ![alt](src).' });
defvar('agent-inline-media', true, { doc: 'Render inline video and audio players below local media links (e.g. [demo.mp4](file:///path/demo.mp4), [clip.wav](./clip.wav)) in assistant responses.' });
defvar('agent-table-style', 'ui', {
  doc: 'How Markdown tables are rendered in agent buffers: "ui" (default; styled HTML grid cells that work nicely with proportional fonts and wrap natively) or "box" (classic monospace box-drawing characters).',
});
defvar('agent-diff-style', 'side-by-side', {
  doc: 'How diffs are rendered in expanded edit tool calls: "side-by-side" (default; two-column inline card) or "unified" (stacked -/+ lines). Falls back to "unified" when agent-wrap-column is enabled.',
});
defvar('agent-font', null, {
  doc: [
    'Typography overrides for agent buffers (set in init.js, or via setAgentFont(...)):',
    '  family          prose font: "prose" (default system UI), "serif", "mono", or any CSS font-family',
    '  size            prose font size (number in px or CSS length, default ~1.08x editor font size)',
    '  lineHeight      prose line height (unitless number, default 1.55)',
    '  codeFamily      monospace font for code blocks, inline code, tool output, diffs, and box tables (default: editor --font)',
    '  codeSize        code font size (number in px or CSS length, default: editor --font-size)',
    '  codeLineHeight  code line height (unitless number, default: editor --line-height)',
    '  tableFamily     font for UI tables (default: inherits prose family)',
    '  tableSize       font size for UI tables (number in px or CSS length)',
    '  inputFamily     font for the input prompt ("prose", "mono", or CSS font-family; default: monospace / codeFamily)',
    '  headingFamily   font for Markdown headings (default: inherits prose)',
    'A string shorthand (e.g. setAgentFont("Inter, sans-serif") or setAgentFont("mono")) sets family.',
    'Raw CSS variable keys (e.g. "--agent-font-family") are also accepted.',
  ].join('\n'),
});

const AGENT_FONT_PRESETS = {
  prose: 'var(--font-prose, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif)',
  sans: 'var(--font-prose, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif)',
  serif: 'Georgia, "Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif',
  mono: 'var(--font)',
  monospace: 'var(--font)',
  editor: 'var(--font)',
};

const FONT_FAMILY_KEYS = [
  [['family', 'font', 'fontFamily'], '--agent-font-family'],
  [['codeFamily', 'codeFont', 'codeFontFamily'], '--agent-code-font-family'],
  [['tableFamily', 'tableFont', 'tableFontFamily'], '--agent-table-font-family'],
  [['inputFamily', 'inputFont', 'inputFontFamily'], '--agent-input-font-family'],
  [['headingFamily', 'headingFont', 'headingFontFamily'], '--agent-heading-font-family'],
];

const FONT_SIZE_KEYS = [
  [['size', 'fontSize'], '--agent-font-size'],
  [['codeSize', 'codeFontSize'], '--agent-code-font-size'],
  [['tableSize', 'tableFontSize'], '--agent-table-font-size'],
];

const FONT_LH_KEYS = [
  [['lineHeight'], '--agent-line-height'],
  [['codeLineHeight'], '--agent-code-line-height'],
];

function resolveAgentFontFamily(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return AGENT_FONT_PRESETS[s.toLowerCase()] ?? s;
}

function resolveAgentFontSize(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return `${v}px`;
  if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

function resolveAgentLineHeight(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return String(v);
  if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

/** Convert an `agent-font` setting (object or font-family string) into `--agent-*` CSS custom properties. */
export function agentFontVars(cfg = null) {
  const vars = {};
  if (!cfg) return vars;
  const c = typeof cfg === 'string' ? { family: cfg } : (typeof cfg === 'object' ? cfg : null);
  if (!c) return vars;

  const pick = (keys) => {
    for (const k of keys) if (c[k] !== undefined && c[k] !== null && c[k] !== '') return c[k];
    return undefined;
  };

  const rawFamily = pick(['family', 'font', 'fontFamily']);
  const isMonoPreset = typeof rawFamily === 'string' && ['mono', 'monospace', 'editor'].includes(rawFamily.trim().toLowerCase());

  for (const [keys, cssVar] of FONT_FAMILY_KEYS) {
    const val = resolveAgentFontFamily(pick(keys));
    if (val) vars[cssVar] = val;
  }
  for (const [keys, cssVar] of FONT_SIZE_KEYS) {
    const val = resolveAgentFontSize(pick(keys));
    if (val) vars[cssVar] = val;
  }
  for (const [keys, cssVar] of FONT_LH_KEYS) {
    const val = resolveAgentLineHeight(pick(keys));
    if (val) vars[cssVar] = val;
  }
  if (isMonoPreset) {
    if (!('--agent-font-size' in vars)) vars['--agent-font-size'] = 'var(--font-size)';
    if (!('--agent-line-height' in vars)) vars['--agent-line-height'] = 'var(--line-height)';
    if (!('--agent-table-font-size' in vars)) vars['--agent-table-font-size'] = 'var(--font-size)';
  }
  for (const [k, v] of Object.entries(c)) {
    if (k.startsWith('--') && v !== undefined && v !== null && v !== '') vars[k] = String(v);
  }
  return vars;
}

let appliedAgentFontVars = [];
const agentCodeMetricCache = new Map();

function applyAgentFont(cfg = getVarOr('agent-font', null, null)) {
  if (typeof document === 'undefined' || !document.documentElement?.style) return;
  const root = document.documentElement.style;
  const vars = agentFontVars(cfg);
  for (const k of appliedAgentFontVars) if (!(k in vars)) root.removeProperty(k);
  for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
  appliedAgentFontVars = Object.keys(vars);
}

/** Merge font overrides into `agent-font` and apply immediately (for init.js). Pass null to reset. */
export function setAgentFont(overrides = {}) {
  if (overrides === null) return setq('agent-font', null, null);
  const prev = getVarOr('agent-font', null, null);
  const base = typeof prev === 'string' ? { family: prev } : (prev && typeof prev === 'object' ? { ...prev } : {});
  const patch = typeof overrides === 'string' ? { family: overrides } : (overrides && typeof overrides === 'object' ? overrides : {});
  const next = { ...base };
  const aliasGroups = [...FONT_FAMILY_KEYS, ...FONT_SIZE_KEYS, ...FONT_LH_KEYS].map(([keys]) => keys);
  for (const [k, v] of Object.entries(patch)) {
    const group = aliasGroups.find((g) => g.includes(k));
    if (group) for (const alias of group) delete next[alias];
    if (v === null || v === undefined || v === '') delete next[k];
    else next[k] = v;
  }
  return setq('agent-font', Object.keys(next).length ? next : null, null);
}
defvar('agent-thoughts-collapsed', true, { doc: 'Show thinking sections collapsed to their "Thinking" line by default (TAB on one toggles it; S-TAB toggles all sections).' });
defvar('agent-tools-collapsed', true, { doc: 'Show tool calls (commands, searches, reads, edits, ...) collapsed to their header line by default (TAB on one shows its details; S-TAB toggles all sections).' });
defvar('agent-show-banner', false, { doc: 'Show the legacy session header line at the top of agent windows (replaced by the agent sidebar; contents: agent-header-fields).' });
defvar('agent-log-unknown-updates', false, { doc: 'Append unrecognized ACP session/update notifications to the agent log buffer for debugging.' });
defvar('agent-blank-line-height', 1, { doc: 'Height of blank lines between parts of the conversation, as a fraction of a line (1, the default, keeps every line the same height).' });
defvar('agent-header-fields', ['model', 'effort', 'tokens', 'cost'], {
  doc: 'What the agent header line shows, in order. Fields: "model", "effort", "mode" (e.g. plan), "tokens" (input/output this session), "context" (tokens in the context window / its size), "cost" (the session\'s total, as the agent reports it).',
});
defvar('agent-token-costs', {
  'claude-opus-4': { input: 15, output: 75 },
  'claude-sonnet-4': { input: 3, output: 15 },
  'claude-haiku-4': { input: 0.25, output: 1.25 },
}, { doc: 'Token costs per million tokens: { model: { input: cost, output: cost } }. Costs in USD.' });

const userError = (msg) => new PolymerError('user-error', msg);
const PROMPT = '❯ ';
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_MS = 100;
/**
 * Display-only text before the input's first line: the prompt, with a spinner in front
 * while the agent works. The spinner sits in a fixed-width box (.agent-spinner), so a
 * glyph drawn from a fallback font can't shift the prompt from frame to frame.
 */
function promptDecos(a) {
  const prompt = { before: PROMPT, face: 'agent-prompt', priority: 1 };
  if (!a?.busy) return [prompt];
  return [{ before: SPINNER[Math.floor(performance.now() / SPINNER_MS) % SPINNER.length], face: 'agent-spinner', priority: 0 }, prompt];
}
/** Columns the prompt takes, for the indent of the input's other lines. */
const promptWidth = (a) => PROMPT.length + (a?.busy ? SPINNER_COLUMNS : 0);
const SPINNER_COLUMNS = 2; // .agent-spinner's width in style.css

/** Thinking sections, tool calls, inline HTML apps, plans, and diagrams fold under a one-line header (TAB toggles them). */
const isCommand = (item) => item?.type === 'tool' && item.kind === 'execute';
const isFoldable = (item) => item?.type === 'thought' || item?.type === 'tool' || item?.type === 'app' || item?.type === 'plan-doc' || item?.type === 'draw';
function isCollapsed(b, item) {
  if (item.collapsed !== undefined) return item.collapsed;
  if (item.type === 'app') return !!item.app?.collapsed;
  if (item.type === 'draw') return !!item.diagram?.collapsed;
  if (item.type === 'plan-doc') return false;
  return getVarOr(item.type === 'thought' ? 'agent-thoughts-collapsed' : 'agent-tools-collapsed', true, b);
}

/** Text without the Markdown code fence agents wrap tool output in. */
function unfence(text) {
  const m = text.match(/^\s*(`{3,})[^\n`]*\n([\s\S]*?)\n?\1\s*$/);
  return m ? m[2] : text;
}

/** Lines of text with leading/trailing blank lines dropped and runs of blank lines collapsed to one. */
function tidyLines(text) {
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) { if (out.length && out.at(-1) !== '') out.push(''); } else out.push(l.replace(/\s+$/, ''));
  }
  while (out.at(-1) === '') out.pop();
  return out;
}

export function defineAgent(name, def) {
  setq('agent-definitions', { ...getVarOr('agent-definitions', {}, null), [name]: def }, null);
  return name;
}

defineMajorMode('agent-mode', {
  doc: 'Chat with an ACP agent. Type after ❯ and press RET (normal state) or C-c C-c to send; RET in insert state adds newline; C-c C-k cancels; C-c m sets the mode; RET on a tool line opens its file.',
  lighter: 'Agent',
  // Typing / at the start of the input completes the agent's slash commands.
  setup: (b) => setLocal('completion-backends', ['agent-slash-commands'], b),
});

defineCompletionBackend('agent-slash-commands', {
  minPrefix: 0,
  prefix(b, pos) {
    if (!b.agent || !b.readOnlyBefore?.buffer || pos < b.readOnlyBefore.pos) return null;
    const m = /^\s*\/(\S*)$/.exec(b.getText(b.readOnlyBefore.pos, pos));
    return m ? { start: pos - m[1].length } : null;
  },
  candidates: ({ buffer }) => (buffer.agent?.commands ?? []).map((c) => ({
    label: c.name,
    annotation: c.description ?? '',
    kind: 'command',
    doc: [c.description, c.input?.hint && `Argument: ${c.input.hint}`].filter(Boolean).join('\n\n'),
  })),
  // A space after the command, ready for its argument.
  postInsert(cand, { buffer: b }) {
    if (b.getText(b.point.pos, b.point.pos + 1) !== ' ') b.insert(' ');
    else b.point.set(b.point.pos + 1);
  },
});

// Functions that contribute MCP servers to new sessions (Phase 7's editor server uses this).
const mcpProviders = [];
export function addAgentMcpProvider(fn) { if (!mcpProviders.includes(fn)) mcpProviders.push(fn); }

async function mcpServersFor(b) {
  const servers = [...getVarOr('agent-mcp-servers', [], null)];
  for (const p of mcpProviders) {
    try {
      const s = await p(b);
      if (s) servers.push(...[].concat(s));
    } catch (e) {
      console.warn('MCP provider failed:', e);
    }
  }
  return servers;
}

// ---------------------------------------------------------------------------
// Transcript model -> text

const STATUS_ICON = { pending: '…', in_progress: '⟳', completed: '✓', failed: '✗' };
const PLAN_ICON = { pending: '○', in_progress: '⟳', completed: '✓' };

function blockText(content) {
  if (!content) return '';
  if (content.type === 'text') return content.text ?? '';
  if (content.type === 'resource_link') return `[${content.name ?? content.uri}]`;
  if (content.type === 'resource') return content.resource?.text ?? `[${content.resource?.uri}]`;
  if (content.type === 'image') return '[image]';
  return `[${content.type}]`;
}

/** A compact line diff: the changed middle of old vs new. */
function diffLines(oldText, newText) {
  const a = (oldText ?? '').split('\n');
  const b = (newText ?? '').split('\n');
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  return [...a.slice(s, a.length - e).map((l) => `-${l}`), ...b.slice(s, b.length - e).map((l) => `+${l}`)];
}

/** Models for this session: what the agent reported, overlaid with agent-models. { id: { label, description } } */
export function modelsFor(b) {
  const out = {};
  for (const m of b.agent.models ?? []) out[m.modelId] = { label: m.name, description: m.description };
  for (const [id, info] of Object.entries(getVarOr('agent-models', {}, b))) out[id] = { ...out[id], ...info };
  return out;
}

/** Character width for monospace content (code blocks, box tables, rules) inside agent buffers. */
function agentCodeMetrics(b) {
  const scale = textScale(b ?? null);
  const cached = agentCodeMetricCache.get(scale);
  if (cached) return cached;
  if (typeof document === 'undefined' || !document.body) return viewMetrics(b);
  const probe = document.createElement('div');
  probe.style.cssText = [
    'position:absolute', 'visibility:hidden', 'white-space:pre',
    'font-family:var(--agent-code-font-family, var(--font))',
    `font-size:calc(var(--agent-code-font-size, var(--font-size)) * ${scale})`,
  ].join(';');
  const span = document.createElement('span');
  span.textContent = 'M'.repeat(200);
  probe.appendChild(span);
  document.body.appendChild(probe);
  const r = span.getBoundingClientRect();
  probe.remove();
  if (!r.width) return viewMetrics(b);
  const m = { cw: r.width / 200, lh: viewMetrics(b).lh };
  agentCodeMetricCache.set(scale, m);
  return m;
}

/** Text columns in the window showing b (100 if it isn't shown or can't be measured). */
function windowColumns(b) {
  const win = windowList().find((w) => w.buffer === b && w.bodyEl?.clientWidth) ?? windowList().find((w) => w.buffer === b);
  const px = win?.bodyEl?.clientWidth;
  const { cw } = agentCodeMetrics(b);
  const usable = px && cw ? px - gutterPixels(b) : 0;
  const cols = usable > 0 && cw ? Math.max(20, Math.floor(usable / cw) - 1) : 100;
  const fill = fillColumnLimit(b);
  return fill ? Math.min(cols, fill - 1) : cols;
}

/** Column to hard-wrap agent text at (null if disabled). */
function wrapWidth(b) {
  const setting = getVarOr('agent-wrap-column', 0, b);
  if (setting === 0 || setting === false) return null;
  if (typeof setting === 'number') return setting;
  return windowColumns(b);
}

/** Split text into display segments: [{ text, start, end, indent }] (indent = prefix added to continuations). */
function wrapSegments(text, width) {
  if (!width || text.length <= width) return [{ text, start: 0, end: text.length, indent: 0 }];
  const lead = /^(?:\s*(?:│ )*(?:[-*•◦▪]\s+|\d+[.)]\s+)?(?:[☐☑]\s+)?)/.exec(text)[0];
  const pad = ' '.repeat(Math.min(lead.length, Math.floor(width / 2)));
  const segs = [];
  let pos = 0;
  while (pos < text.length) {
    const first = segs.length === 0;
    const room = width - (first ? 0 : pad.length);
    if (text.length - pos <= room) { segs.push({ text: (first ? '' : pad) + text.slice(pos), start: pos, end: text.length, indent: first ? 0 : pad.length }); break; }
    let cut = text.lastIndexOf(' ', pos + room);
    if (cut <= pos + (first ? lead.length : 0)) cut = pos + room; // no good break: hard cut
    segs.push({ text: (first ? '' : pad) + text.slice(pos, cut), start: pos, end: cut, indent: first ? 0 : pad.length });
    pos = cut;
    while (text[pos] === ' ') pos++;
  }
  return segs;
}

// ---------------------------------------------------------------------------
// Images

// Blob URLs hold their image in memory until revoked. Each agent tracks the images it made
// URLs for (a.imageObjs) and the files it loaded (a.fileImages), and frees them when the
// conversation is cleared or the buffer is killed (releaseImages).

/** A blob: URL for an image { mimeType, data (base64) }, made once and kept on the object. */
function imageUrl(a, im) {
  if (!im.url) {
    const bin = atob(im.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    im.url = URL.createObjectURL(new Blob([bytes], { type: im.mimeType || 'image/png' }));
    a.imageObjs.add(im);
  }
  return im.url;
}

/** Free one image's blob URL (it gets a new one if shown again). */
function releaseImage(a, im) {
  if (im.url) URL.revokeObjectURL(im.url);
  delete im.url;
  a.imageObjs.delete(im);
}

/** Free every blob URL and registered media token the agent made. */
function releaseImages(a) {
  for (const im of a.imageObjs) releaseImage(a, im);
  for (const url of a.fileImages.values()) if (url) URL.revokeObjectURL(url);
  a.fileImages.clear();
  for (const m of a.mediaObjs ?? []) {
    if (m.url) URL.revokeObjectURL(m.url);
    delete m.url;
  }
  a.mediaObjs?.clear();
  if (a.fileMedia) {
    for (const entry of a.fileMedia.values()) {
      if (entry?.id && isTauri) invoke('media_remove', { id: entry.id }).catch(() => {});
    }
    a.fileMedia.clear();
  }
}

const VIDEO_MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm',
  mov: 'video/quicktime', ogv: 'video/ogg', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
};
const AUDIO_MIME = {
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', weba: 'audio/webm',
};

/** { kind: 'video' | 'audio', mime } for a supported media file path, or null. */
export function mediaInfoForPath(path) {
  const ext = extension(path).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(VIDEO_MIME, ext)) return { kind: 'video', mime: VIDEO_MIME[ext] };
  if (Object.prototype.hasOwnProperty.call(AUDIO_MIME, ext)) return { kind: 'audio', mime: AUDIO_MIME[ext] };
  return null;
}

function resolveLocalUrlPath(src, cwd = '/') {
  if (!src) return null;
  if (/^[a-z][\w+.-]+:/i.test(src) && !/^file:/i.test(src)) return null; // http:, https:, ... (C: has a 1-letter scheme, so it falls through)
  let path = src.replace(/^file:\/\//i, '').split(/[?#]/)[0];
  try { path = decodeURIComponent(path); } catch { /* keep it as written */ }
  if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1); // file:///C:/x -> C:/x
  return expandFileName(path.replace(/\\/g, '/'), asDirectory(cwd));
}

/** Resolve a local image URL/path (file://, absolute, or relative to cwd), or return null. */
export function localImagePath(src, cwd = '/') {
  if (!src || /^data:image\//i.test(src)) return null;
  const path = resolveLocalUrlPath(src, cwd);
  return path && imageMimeType(path) ? path : null;
}

/** Resolve a local video/audio URL/path (file://, absolute, or relative to cwd), or return null. */
export function localMediaPath(src, cwd = '/') {
  if (!src || /^data:(video|audio)\//i.test(src)) return null;
  const path = resolveLocalUrlPath(src, cwd);
  return path && mediaInfoForPath(path) ? path : null;
}

let cachedMediaBaseUrl = null;
async function mediaBaseUrl() {
  if (cachedMediaBaseUrl) return cachedMediaBaseUrl;
  if (!isTauri) return null;
  try {
    const info = await appInfo();
    cachedMediaBaseUrl = info?.platform === 'windows' ? 'http://polymer-media.localhost/' : 'polymer-media://localhost/';
  } catch {
    cachedMediaBaseUrl = 'polymer-media://localhost/';
  }
  return cachedMediaBaseUrl;
}

/** A blob: URL for a video/audio content block { mimeType, data (base64) }, cached on the object. */
function mediaUrl(a, item) {
  if (!item.url) {
    const bin = atob(item.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const fallback = item.type === 'video' ? 'video/mp4' : 'audio/mpeg';
    item.url = URL.createObjectURL(new Blob([bytes], { type: item.mimeType || fallback }));
    a.mediaObjs.add(item);
  }
  return item.url;
}

/**
 * Media descriptor ({ src, kind, mime, label }) for a video/audio link or `data:` URL.
 * Local files are registered with Rust's `polymer-media://` protocol so seeking/streaming
 * uses HTTP Range requests without loading the whole file into JS memory.
 */
function markdownMediaEntry(b, src, alt) {
  if (!src) return null;
  const dataMatch = /^data:(video|audio)\/([^;,]+)/i.exec(src);
  if (dataMatch) {
    const kind = dataMatch[1].toLowerCase();
    return { src, kind, mime: `${kind}/${dataMatch[2].toLowerCase()}`, label: alt || kind };
  }
  const path = localMediaPath(src, b.agent.cwd);
  if (!path || !isTauri) return null;
  const info = mediaInfoForPath(path);
  const { fileMedia } = b.agent;
  if (fileMedia.has(path)) {
    const entry = fileMedia.get(path);
    return entry ? { ...entry, label: alt && alt !== src ? alt : entry.label } : null;
  }
  fileMedia.set(path, null);
  Promise.all([mediaBaseUrl(), invoke('media_register', { path })])
    .then(([base, id]) => {
      if (fileMedia.get(path) !== null || !b.live) {
        if (id) invoke('media_remove', { id }).catch(() => {});
        return;
      }
      if (!base || !id) return;
      fileMedia.set(path, { id, src: `${base}${id}`, kind: info.kind, mime: info.mime, label: basename(path) });
      scheduleRedraw(b);
    })
    .catch(() => {});
  return null;
}

/**
 * What to show for ![alt](src) (or local image links) in the agent's Markdown: data: URLs
 * and local image files (absolute, file://, or relative to the agent's directory). Remote
 * images aren't loaded (the webview's CSP blocks them); null also while a file is still being read.
 */
function markdownImageUrl(b, src) {
  if (/^data:image\//i.test(src)) return src;
  const path = localImagePath(src, b.agent.cwd);
  if (!path || !isTauri) return null;
  const type = imageMimeType(path);
  const { fileImages } = b.agent;
  if (fileImages.has(path)) return fileImages.get(path);
  fileImages.set(path, null);
  invoke('read_binary_file', { path })
    .then((buf) => {
      // Released (conversation cleared, buffer killed) while it was loading: drop it.
      if (fileImages.get(path) !== null || !b.live) return;
      fileImages.set(path, URL.createObjectURL(new Blob([buf], { type })));
      scheduleRedraw(b);
    })
    .catch(() => {});
  return null;
}

/**
 * Drop pasted images whose [image #n] text is gone from both the input and the queued
 * prompts, freeing their memory.
 */
function pruneAttachments(b) {
  const a = b.agent;
  const texts = [b.getText(b.readOnlyBefore.pos, b.length), ...a.promptQueue];
  a.attachments = a.attachments.filter((att) => {
    if (texts.some((t) => t.includes(`[image #${att.n}]`))) return true;
    releaseImage(a, att);
    return false;
  });
}

/** A pasted image: attach it to the next message and mark its place in the input. */
function attachImage(b, image) {
  const a = b.agent;
  if (!a.client?.agentCapabilities?.promptCapabilities?.image) {
    throw userError(a.sessionId ? `${a.label} doesn't accept images` : `${a.label} isn't connected yet`);
  }
  const n = a.nextImage++;
  a.attachments.push({ n, ...image });
  if (b.point.pos < b.readOnlyBefore.pos) b.point.set(b.length);
  b.insert(`[image #${n}] `);
  scheduleRedraw(b);
}

/**
 * How the input refers to a file: "@path", relative to the agent's directory when inside
 * it (ignoring case for Windows drive paths), quoted as @"path" when it has spaces
 * (promptBlocks reads both).
 */
function mentionFor(b, path) {
  const root = asDirectory(b.agent.cwd);
  const fold = (s) => (/^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s);
  const inside = path.length > root.length && fold(path).startsWith(fold(root));
  const rel = inside ? path.slice(root.length) : path;
  return /\s/.test(rel) && !rel.includes('"') ? `@"${rel}"` : `@${rel}`;
}

// Image types agents accept in prompts; other images (svg, ico, ...) are mentioned instead.
const PROMPT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_DROPPED_IMAGE = 5 * 1024 * 1024; // bytes; bigger ones are mentioned instead

/**
 * Files dropped on the agent's window: images are attached (when the agent takes them),
 * anything else, and directories, go into the input as @mentions. An image that can't be
 * read or is too big is mentioned instead.
 */
async function dropFiles(b, paths) {
  const takesImages = b.agent.client?.agentCapabilities?.promptCapabilities?.image;
  for (const path of paths) {
    if (!b.live) return;
    if (b.point.pos < b.readOnlyBefore.pos) b.point.set(b.length);
    const type = takesImages && imageMimeType(path);
    if (PROMPT_IMAGE_TYPES.has(type)) {
      try {
        const buf = await invoke('read_binary_file', { path });
        if (!b.live) return;
        if (buf.byteLength <= MAX_DROPPED_IMAGE) {
          attachImage(b, { mimeType: type, data: toBase64(new Uint8Array(buf)) });
          continue;
        }
      } catch {
        if (!b.live) return; // otherwise mention it instead
      }
    }
    b.insert(`${mentionFor(b, path)} `);
  }
  b.state = 'insert';
  b.touch();
  scheduleRedraw(b);
}

/** 12345 -> "12.3k", 1000000 -> "1M". */
export function compactNumber(n) {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

/** Header fields (agent-header-fields): name -> (agent, buffer, modelInfo, mode) -> text or null. */
const HEADER_FIELDS = {
  model: (a, b, modelInfo) => `Model: ${modelInfo?.label || a.currentModel || 'unknown'}`,
  effort: (a) => {
    const e = a.effortOption && flatChoices(a.effortOption).find((o) => o.value === a.effortOption.currentValue);
    return e ? `Effort: ${e.name ?? e.value}` : null;
  },
  mode: (a, b, modelInfo, mode) => (mode ? `Mode: ${mode.name}` : null),
  tokens: (a) => `Tokens: ${(a.tokens.input + a.tokens.output).toLocaleString()} (in: ${a.tokens.input.toLocaleString()}, out: ${a.tokens.output.toLocaleString()})`,
  // Tokens in the context window / its size, as the agent reports them (usage_update).
  context: (a) => {
    const c = a.context;
    if (!c?.size) return 'Context: –';
    return `Context: ${compactNumber(c.used ?? 0)} / ${compactNumber(c.size)} (${Math.round(((c.used ?? 0) / c.size) * 100)}%)`;
  },
  // The session's total cost as the agent reports it; otherwise estimated from agent-token-costs.
  cost: (a, b) => {
    if (a.cost?.amount !== undefined) {
      return a.cost.currency && a.cost.currency !== 'USD' ? `Cost: ${a.cost.amount.toFixed(4)} ${a.cost.currency}` : `Cost: $${a.cost.amount.toFixed(4)}`;
    }
    const costs = a.currentModel && getVarOr('agent-token-costs', {}, b)[a.currentModel];
    if (!costs) return 'Cost: –';
    return `Cost: ~$${((a.tokens.input / 1e6) * costs.input + (a.tokens.output / 1e6) * costs.output).toFixed(4)}`;
  },
};

/**
 * An assistant message rendered as Markdown lines, cached on the item. Streaming redraws
 * on every chunk; without the cache each one re-rendered every reply in the conversation.
 * The cache is rebuilt when the text, the width or the raw setting changes, or, for a
 * reply whose code blocks rendered unhighlighted, when a highlighter language has loaded.
 */
function assistantMarkdown(b, item, columns) {
  const raw = !getVarOr('agent-render-markdown', true, b);
  const tableStyle = wrapWidth(b) ? 'box' : getVarOr('agent-table-style', 'ui', b);
  const gen = snippetGeneration();
  const c = item.mdCache;
  if (c && c.text === item.text && c.columns === columns && c.raw === raw && c.tableStyle === tableStyle && (!c.missed || c.gen === gen)) return c.lines;
  let missed = false; // a code block came back unhighlighted (unknown or still-loading language)
  const lines = renderMarkdown(item.text, {
    raw,
    columns,
    tableStyle,
    highlight: (lang, code) => {
      const h = highlightSnippet(lang, code, () => scheduleRedraw(b));
      if (!h) missed = true;
      return h;
    },
  });
  // Not enumerable, so saving or copying items leaves it out.
  Object.defineProperty(item, 'mdCache', { value: { text: item.text, columns, raw, tableStyle, gen, missed, lines }, writable: true, configurable: true });
  return lines;
}

const TOOL_LABEL = { execute: 'Command', search: 'Search', read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', fetch: 'Fetch', think: 'Think', other: 'Tool' };

/**
 * The lines of a tool call's expanded section, [{ text, face, prompt?, images? }]: for a
 * command, the command itself and then its output; for any tool, its text (without the
 * Markdown fence agents wrap it in), diffs and terminal output.
 */
function toolBody(a, item, { skipDiffs = false } = {}) {
  const rows = [];
  const add = (text, face) => { for (const l of text.replace(/\s+$/, '').split('\n')) rows.push({ text: l, face }); };
  if (isCommand(item)) {
    const command = String(item.rawInput?.command ?? item.title ?? '').replace(/\s+$/, '');
    command.split('\n').forEach((l, k) => rows.push({ text: k ? `  ${l}` : `$ ${l}`, face: 'agent-command', prompt: !k }));
  }
  for (const c of item.content ?? []) {
    if (c.type === 'content' && c.content?.type === 'image' && c.content.data) {
      rows.push({ text: '[image]', face: 'agent-output', images: [{ src: imageUrl(a, c.content), alt: 'image' }] });
    } else if (c.type === 'content') {
      const text = unfence(blockText(c.content));
      if (text.trim()) add(text, 'agent-output');
    } else if (c.type === 'diff') {
      if (skipDiffs) continue;
      if (c.path) rows.push({ text: abbreviateFileName(c.path), face: 'agent-dim' });
      for (const l of diffLines(c.oldText, c.newText)) rows.push({ text: l, face: l[0] === '+' ? 'git-diff-add' : l[0] === '-' ? 'git-diff-del' : 'agent-dim' });
    } else if (c.type === 'terminal') {
      const t = a.client?.terminals.get(c.terminalId);
      if (!t) continue;
      if (!isCommand(item)) rows.push({ text: `$ ${t.command}`, face: 'agent-command', prompt: true });
      if (t.output.trim()) add(t.output, 'agent-output');
      if (t.exit) rows.push({ text: `[exit ${t.exit.exitCode ?? t.exit.signal}]`, face: 'agent-dim' });
    }
  }
  return rows;
}

function render(b) {
  const a = b.agent;
  const wrapAt = wrapWidth(b);
  const lines = [];
  const meta = []; // per line: { decos, lineFace, item, images }
  const push = (text, { images, embeds, ...extra } = {}) => {
    const segs = extra.table?.ui ? [{ text, start: 0, end: text.length, indent: 0 }] : wrapSegments(text, wrapAt);
    segs.forEach((seg, k) => {
      const decos = extra.decos?.flatMap((d) => {
        const from = Math.max(d.from, seg.start), to = Math.min(d.to, seg.end);
        return to > from || (d.from === d.to && d.from >= seg.start && d.from <= seg.end)
          ? [{ ...d, from: from - seg.start + seg.indent, to: to - seg.start + seg.indent }] : [];
      });
      lines.push(seg.text);
      const m = decos ? { ...extra, decos } : { ...extra };
      if (images?.length && k === segs.length - 1) m.images = images; // pictures go under the last row
      if (embeds?.length && k === segs.length - 1) m.embeds = embeds; // embedded apps go under the last row
      if (m.table && segs.length > 1) delete m.table;
      meta.push(m);
    });
  };
  const maxOut = getVarOr('agent-tool-output-lines', 40, b);
  const indentAll = (text, prefix, face, item) => {
    for (const l of tidyLines(text)) push(l ? `${prefix}${l}` : prefix.trimEnd(), { lineFace: face, item });
  };
  
  const title = `${a.label}  ·  ${abbreviateFileName(a.cwd)}`;
  push(title, { decos: [{ from: 0, to: a.label.length, face: 'agent-title' }, { from: a.label.length, to: title.length, face: 'agent-dim' }] });
  const mode = a.modes?.availableModes?.find((m) => m.id === a.currentMode);
  const models = modelsFor(b);
  const modelInfo = a.currentModel && models[a.currentModel];
  const sub = [
    mode && `mode: ${mode.name}`,
    modelInfo && `model: ${modelInfo.label || a.currentModel}`,
    a.status,
  ].filter(Boolean).join('  ·  ');
  push(sub, { decos: [{ from: 0, to: sub.length, face: 'agent-dim' }] });
  
  // Build header line content (shown at top of window, not in buffer)
  let headerLine = null;
  if (getVarOr('agent-show-banner', true, b) && a.sessionId) {
    const fields = getVarOr('agent-header-fields', ['model', 'effort', 'tokens', 'cost'], b);
    const bannerParts = fields.map((f) => HEADER_FIELDS[f]?.(a, b, modelInfo, mode)).filter(Boolean);
    headerLine = `Session  │  ${bannerParts.join('  │  ')}`;
  }

  let prevType = null;
  for (const item of a.items) {
    // Items that render nothing must not leave a blank line behind.
    if ((item.type === 'thought' && (getVarOr('agent-thought-level', 'full', b) === 'none' || !item.text.trim()))
      || (item.type === 'assistant' && !item.text.trim())) continue;
    const grouped = (item.type === 'assistant' || item.type === 'thought') && prevType === 'tool';
    if (!(item.type === 'tool' && prevType === 'tool') || grouped) push('');
    if (item.type === 'user' && prevType) push(''); // a wider gap where each new turn starts
    prevType = item.type;
    if (item.type === 'user') {
      const shown = item.text.split('\n').map((l, k) => (k ? `  ${l}` : `${PROMPT}${l}`));
      const images = (item.images ?? []).map((im) => ({ src: imageUrl(a, im), alt: 'image' }));
      shown.forEach((l, k) => push(l, { decos: [{ from: 0, to: l.length, face: 'agent-user' }], item, ...(k === shown.length - 1 ? { images } : {}) }));
    } else if (item.type === 'assistant') {
      const inlineImages = getVarOr('agent-inline-images', true, b);
      const inlineMedia = getVarOr('agent-inline-media', true, b);
      for (const l of assistantMarkdown(b, item, wrapAt ?? windowColumns(b))) {
        const seenImages = new Set();
        const images = [];
        const seenMedia = new Set();
        const media = [];
        for (const d of l.decos) {
          if (inlineMedia && d.url && (localMediaPath(d.url, a.cwd) || /^data:(video|audio)\//i.test(d.url))) {
            const entry = markdownMediaEntry(b, d.url, d.alt);
            if (entry && !seenMedia.has(entry.src)) {
              seenMedia.add(entry.src);
              media.push(entry);
            }
            continue;
          }
          if (!d.picture && !(inlineImages && d.url && localImagePath(d.url, a.cwd))) continue;
          const src = markdownImageUrl(b, d.url);
          if (!src || seenImages.has(src)) continue;
          seenImages.add(src);
          images.push({ src, alt: d.alt ?? d.url });
        }
        push(l.text, {
          decos: l.decos,
          item,
          images,
          ...(media.length ? { media } : {}),
          ...(l.lineFace ? { lineFace: l.lineFace } : {}),
          ...(l.table ? { table: l.table } : {}),
        });
      }
    } else if (item.type === 'image') {
      const src = item.data ? imageUrl(a, item) : null;
      const label = src ? '[image]' : `[image: ${item.uri ?? item.mimeType}]`;
      push(label, { decos: [{ from: 0, to: label.length, face: 'agent-dim' }], item, images: src ? [{ src, alt: 'image' }] : [] });
    } else if (item.type === 'video' || item.type === 'audio') {
      const entry = item.data
        ? { src: mediaUrl(a, item), kind: item.type, mime: item.mimeType || (item.type === 'video' ? 'video/mp4' : 'audio/mpeg'), label: item.uri ? basename(item.uri) : item.type }
        : (item.uri ? markdownMediaEntry(b, item.uri, basename(item.uri)) : null);
      const label = entry ? `[${item.type}]` : `[${item.type}: ${item.uri ?? item.mimeType}]`;
      push(label, { decos: [{ from: 0, to: label.length, face: 'agent-dim' }], item, ...(entry ? { media: [entry] } : {}) });
    } else if (item.type === 'thought') {
      const thoughtLevel = getVarOr('agent-thought-level', 'full', b);
      if (thoughtLevel !== 'none') {
        const all = tidyLines(item.text);
        const collapsed = isCollapsed(b, item);
        const count = all.length === 1 ? '' : ` (${all.length} lines)`;
        const preview = collapsed ? `  ${all.find((l) => l)?.slice(0, 70) ?? ''}${all[0].length > 70 ? '…' : ''}` : '';
        const head = `${collapsed ? '▸' : '▾'} Thinking${count}`;
        push(`${head}${preview}`, { lineFace: 'agent-thought', item, decos: [{ from: 0, to: 1, face: 'agent-fold' }, { from: head.length, to: head.length + preview.length, face: 'agent-dim' }] });
        if (!collapsed) {
          let text = all.join('\n');
          if (thoughtLevel === 'summary') {
            // For summary mode, show only first 2 lines or first 100 chars
            if (all.length > 2 || text.length > 100) {
              text = all.slice(0, 2).join('\n').slice(0, 100);
              if (item.text.length > text.length) text += '…';
            }
          }
          indentAll(text, '', 'agent-thought agent-section-body', item);
        }
      }
    } else if (item.type === 'tool') {
      // Each tool call is a section: a header line, and its details when expanded.
      //   ▸ Command  ✓ ls -la            (a command shows its first line collapsed,
      //   ▾ Command  ✓ List the files     its description expanded)
      //   │ $ ls -la
      //   │ total 8 ...
      const icon = STATUS_ICON[item.status] ?? '•';
      const label = TOOL_LABEL[item.kind] ?? 'Tool';
      const useSideBySide = !wrapAt && getVarOr('agent-diff-style', 'side-by-side', b) !== 'unified';
      const diffBlocks = useSideBySide ? (item.content ?? []).filter((c) => c.type === 'diff') : [];
      const body = toolBody(a, item, { skipDiffs: diffBlocks.length > 0 });
      const hasBody = body.length > 0 || diffBlocks.length > 0;
      const collapsed = isCollapsed(b, item);
      let summary;
      if (isCommand(item)) {
        const first = String(item.rawInput?.command ?? item.title ?? '').split('\n')[0];
        summary = collapsed ? first : (item.rawInput?.description || first);
      } else {
        summary = String(item.title ?? item.kind ?? '').split('\n')[0];
        if (summary.toLowerCase().startsWith(`${label.toLowerCase()} `)) summary = summary.slice(label.length + 1);
        const loc = item.locations?.[0];
        const file = loc?.path?.split(/[\\/]/).pop();
        if (file && !summary.includes(file)) summary += `  ${abbreviateFileName(loc.path)}${loc.line ? `:${loc.line}` : ''}`;
      }
      if (summary.length > 100) summary = `${summary.slice(0, 99)}…`;
      const head = `${hasBody ? (collapsed ? '▸' : '▾') : ' '} ${label.padEnd(7)}  `;
      const line = `${head}${icon}${summary ? ` ${summary}` : ''}`;
      const embeds = !collapsed && diffBlocks.length
        ? diffBlocks.map((c, idx) => buildDiffEmbed(c, {
          key: `diff:${item.id ?? a.items.indexOf(item)}:${idx}`,
          maxLines: maxOut,
          onOpenFile: (p) => openAgentLink(b, p),
          onToggleStyle: () => call('agent-toggle-diff-style'),
        }))
        : [];
      push(line, {
        item,
        lineFace: 'agent-tool-line',
        ...(embeds.length ? { embeds } : {}),
        decos: [
          { from: 0, to: 1, face: 'agent-fold' },
          { from: 2, to: 2 + label.length, face: 'agent-tool' },
          { from: head.length, to: head.length + 1, face: `agent-status-${item.status}` },
          { from: head.length + 1, to: line.length, face: collapsed || !isCommand(item) ? 'agent-command' : 'agent-dim' },
        ],
      });
      if (!collapsed && body.length) {
        const shown = body.length > maxOut ? [...body.slice(0, maxOut), { text: `… ${body.length - maxOut} more lines`, face: 'agent-dim' }] : body;
        for (const r of shown) {
          push(r.text, {
            lineFace: r.face ? `${r.face} agent-section-body` : 'agent-section-body',
            item,
            decos: r.prompt ? [{ from: 0, to: 1, face: 'agent-prompt' }] : [],
            ...(r.images ? { images: r.images } : {}),
          });
        }
      }
    } else if (item.type === 'plan') {
      push('  ☰ Plan', { decos: [{ from: 2, to: 8, face: 'agent-tool' }], item });
      for (const e of item.entries) {
        const icon = PLAN_ICON[e.status] ?? '○';
        push(`    ${icon} ${e.content}`, { decos: [{ from: 4, to: 5, face: `agent-status-${e.status}` }, ...(e.status === 'completed' ? [{ from: 6, to: 6 + e.content.length, face: 'agent-done' }] : [])], item });
      }
    } else if (item.type === 'app' && item.app && !item.app.dead) {
      const app = item.app;
      const collapsed = isCollapsed(b, item);
      const marker = collapsed ? '▸' : '▾';
      const label = 'App';
      const standaloneHint = app.standaloneBuf?.live ? '  [open in buffer]' : '';
      const head = `${marker} ${label}  `;
      const line = `${head}${app.title}${standaloneHint}`;
      const embeds = collapsed ? [] : [buildAppEmbed(app, { onToggle: () => toggleFold(b, item) })];
      push(line, {
        item,
        lineFace: 'agent-app-line',
        ...(embeds.length ? { embeds } : {}),
        decos: [
          { from: 0, to: 1, face: 'agent-fold' },
          { from: 2, to: 2 + label.length, face: 'agent-tool' },
          { from: head.length, to: head.length + app.title.length, face: 'agent-command' },
          ...(standaloneHint ? [{ from: line.length - standaloneHint.length, to: line.length, face: 'agent-dim' }] : []),
        ],
      });
    } else if (item.type === 'plan-doc' && item.markdown) {
      const collapsed = isCollapsed(b, item);
      const marker = collapsed ? '▸' : '▾';
      const label = 'Plan';
      const titleText = item.title || 'Implementation Plan';
      const standaloneHint = (item.viewerBuf?.live || item.sourceBuf?.live) ? '  [open in buffer]' : '';
      const head = `${marker} ${label}  `;
      const line = `${head}${titleText}${standaloneHint}`;
      const embeds = collapsed ? [] : [buildPlanEmbed(item, { cwd: a.cwd, agentBuffer: b, onToggle: () => toggleFold(b, item) })];
      push(line, {
        item,
        lineFace: 'agent-app-line',
        ...(embeds.length ? { embeds } : {}),
        decos: [
          { from: 0, to: 1, face: 'agent-fold' },
          { from: 2, to: 2 + label.length, face: 'agent-tool' },
          { from: head.length, to: head.length + titleText.length, face: 'agent-command' },
          ...(standaloneHint ? [{ from: line.length - standaloneHint.length, to: line.length, face: 'agent-dim' }] : []),
        ],
      });
    } else if (item.type === 'draw' && item.diagram && !item.diagram.dead) {
      const diagram = item.diagram;
      const collapsed = isCollapsed(b, item);
      const marker = collapsed ? '▸' : '▾';
      const label = 'Draw';
      const head = `${marker} ${label}  `;
      const count = diagram.drawBuf?.draw?.scene?.elements?.length ?? 0;
      const hint = `  (${count} ${count === 1 ? 'el' : 'els'})`;
      const line = `${head}${diagram.title}${hint}`;
      const embeds = collapsed ? [] : [buildDrawEmbed(diagram, { onToggle: () => toggleFold(b, item) })];
      push(line, {
        item,
        lineFace: 'agent-app-line',
        ...(embeds.length ? { embeds } : {}),
        decos: [
          { from: 0, to: 1, face: 'agent-fold' },
          { from: 2, to: 2 + label.length, face: 'agent-tool' },
          { from: head.length, to: head.length + diagram.title.length, face: 'agent-command' },
          { from: line.length - hint.length, to: line.length, face: 'agent-dim' },
        ],
      });
    } else if (item.type === 'command-output') {
      indentAll(item.text, '', 'agent-output', item);
    } else if (item.type === 'info' || item.type === 'error') {
      indentAll(item.text, '', item.type === 'error' ? 'agent-error' : 'agent-info', item);
    }
  }
  push('');
  // While the agent works, a spinner shows by the input's prompt (see promptDecos).
  const status = a.promptQueue.length > 0;
  if (status) {
    push(`· Queue: ${a.promptQueue.length} prompt${a.promptQueue.length === 1 ? '' : 's'} waiting  (C-c q to view/clear)`, { lineFace: 'agent-info' });
  }
  if (a.attachments.length) {
    if (!status) push('');
    for (const att of a.attachments) {
      const label = `📎 [image #${att.n}]`;
      const hint = '  goes with your next message (delete its [image #n] text to drop it)';
      push(label + hint, {
        decos: [{ from: 0, to: label.length, face: 'agent-tool' }, { from: label.length, to: label.length + hint.length, face: 'agent-dim' }],
        images: [{ src: imageUrl(a, att), alt: `image #${att.n}` }],
      });
    }
    if (!status) push('');
  }
  // A rule (with padding) between the conversation and the input area.
  if (status) push('');
  // An empty line; the rule itself is CSS (.agent-separator), so it shrinks with the window.
  push('', { lineFace: 'agent-separator' });
  // A question from the agent takes over the prompt area (see askForm).
  if (a.form) renderForm(b, push);
  push('');
  // The input starts on a line of its own, so vim line commands (dd, yy, o, O, cc, 0, ...)
  // work on it as in any buffer. Its "❯ " is display-only (see the decorator in openAgent).
  const transcript = `${lines.join('\n')}\n`;
  return { transcript, meta, headerLine };
}

/**
 * The transcript above the input grew or shrank by `delta`: move the input's undo records
 * with it. (Undo works on absolute offsets and ignores read-only, so stale records would
 * edit the transcript.)
 */
function shiftUndo(b, from, delta) {
  const move = (g) => {
    for (const c of g.changes) if (c.from >= from) c.from += delta;
    if (g.pointBefore >= from) g.pointBefore += delta;
    if (g.pointAfter >= from) g.pointAfter += delta;
  };
  for (const g of b.undoList ?? []) move(g);
  for (const g of b.redoList ?? []) move(g);
  if (b.undoGroup) move(b.undoGroup);
}

/** Capture a logical anchor for `line` so redraws can keep point and viewport aligned. */
function captureLineAnchor(b, line) {
  const meta = b.agent?.meta;
  const m = meta?.[line];
  if (m?.table?.kind === 'row') {
    return {
      kind: 'table',
      item: m.item,
      tableId: m.table.id,
      row: m.table.row,
      rowLine: m.table.rowLine,
    };
  }
  if (m?.item) {
    let first = line;
    while (first > 0 && meta[first - 1]?.item === m.item) first--;
    return { kind: 'item', item: m.item, offset: line - first, text: b.lineText(line).slice(0, 80) };
  }
  return { kind: 'line', line, text: b.lineText(line).slice(0, 80) };
}

/** Find the best matching buffer line in the new `meta` for a captured anchor. */
function resolveLineAnchor(b, anchor) {
  const meta = b.agent?.meta;
  if (!anchor || !meta?.length) return 0;
  if (anchor.kind === 'table') {
    let fallback = -1;
    for (let l = 0; l < meta.length; l++) {
      const m = meta[l];
      if (m?.item === anchor.item && m?.table?.id === anchor.tableId && m?.table?.kind === 'row' && m?.table?.row === anchor.row) {
        if (m.table.rowLine === anchor.rowLine) return l;
        if (fallback < 0) fallback = l;
      }
    }
    if (fallback >= 0) return fallback;
  }
  if (anchor.kind === 'item') {
    const idxs = [];
    for (let l = 0; l < meta.length; l++) if (meta[l]?.item === anchor.item) idxs.push(l);
    if (idxs.length) {
      if (anchor.text) {
        let best = -1;
        let bestDist = Infinity;
        for (let k = 0; k < idxs.length; k++) {
          if (b.lineText(idxs[k]).slice(0, 80) === anchor.text) {
            const dist = Math.abs(k - anchor.offset);
            if (dist < bestDist) { bestDist = dist; best = idxs[k]; }
          }
        }
        if (best >= 0) return best;
      }
      return idxs[Math.max(0, Math.min(idxs.length - 1, anchor.offset))];
    }
  }
  return Math.max(0, Math.min(b.lineCount - 1, anchor.line ?? 0));
}

/** Snapshot each visible window's scroll position relative to the rendered content. */
function captureScrollAnchors(b) {
  const anchors = [];
  for (const win of windowList()) {
    if (win.buffer !== b || !win.bodyEl?.clientHeight) continue;
    const body = win.bodyEl;
    const capturedScrollTop = body.scrollTop;
    const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
    const atBottom = maxScroll > 0 && maxScroll - capturedScrollTop <= 4;
    if (atBottom) {
      anchors.push({ win, atBottom: true, capturedScrollTop });
      continue;
    }
    let topLine = -1;
    let topOffset = 0;
    let bestTop = Infinity;
    if (win.lineEls?.size) {
      for (const [line, el] of win.lineEls) {
        const bottom = el.offsetTop + el.offsetHeight;
        if (bottom > capturedScrollTop + 0.5 && el.offsetTop < bestTop) {
          bestTop = el.offsetTop;
          topLine = line;
          topOffset = el.offsetTop - capturedScrollTop;
        }
      }
    }
    if (topLine < 0) {
      const { lh } = viewMetrics(b);
      topLine = Math.max(0, Math.min(b.lineCount - 1, Math.floor(capturedScrollTop / (lh || 20))));
    }
    anchors.push({
      win,
      atBottom: false,
      anchor: captureLineAnchor(b, topLine),
      pixelOffset: topOffset,
      capturedElTop: bestTop === Infinity ? null : bestTop,
      capturedScrollTop,
    });
  }
  return anchors;
}

/** Set win.pendingScrollAnchor synchronously so view.js restores scroll in the same frame without jumping to point. */
function applyScrollAnchors(b, anchors) {
  for (const { win, atBottom, anchor, pixelOffset, capturedElTop, capturedScrollTop } of anchors) {
    if (win.buffer !== b) continue;
    win.pendingScrollAnchor = atBottom
      ? { atBottom: true, capturedScrollTop }
      : { atBottom: false, line: resolveLineAnchor(b, anchor), pixelOffset, capturedElTop, capturedScrollTop };
  }
}

/** Redraw the read-only part, leaving the input alone. Only the changed tail is replaced. */
function redraw(b) {
  const a = b.agent;
  if (!a || !b.live || !b.readOnlyBefore) return;
  const scrollAnchors = captureScrollAnchors(b);
  a.lastColumns = windowColumns(b);
  a.lastLayoutKey = null;
  const { transcript, meta, headerLine } = render(b);
  document.documentElement.style.setProperty('--agent-gap', String(getVarOr('agent-blank-line-height', 1, b)));
  const inputStart = b.readOnlyBefore.pos;
  const old = b.getText(0, inputStart);
  let i = 0;
  const n = Math.min(old.length, transcript.length);
  while (i < n && old.charCodeAt(i) === transcript.charCodeAt(i)) i++;
  // Keep point anchored to the same logical content (input offset, table cell, or message line).
  const pt = b.point.pos;
  const inInput = pt >= inputStart;
  const fromEnd = b.length - pt;
  const before = pt < i ? null : b.posAt(pt);
  const pointAnchor = !inInput && before ? captureLineAnchor(b, before.line) : null;
  const pointCell = !inInput && before ? tableCellAt(b, pt) : null;
  if (i < old.length || i < transcript.length) {
    b.replaceText(i, inputStart, transcript.slice(i), { inhibitReadOnly: true, undo: false });
  }
  b.readOnlyBefore.set(transcript.length);
  if (transcript.length !== inputStart) shiftUndo(b, inputStart, transcript.length - inputStart);
  a.meta = meta;
  if (inInput) {
    b.point.set(b.length - fromEnd);
  } else if (pointAnchor) {
    const newLine = resolveLineAnchor(b, pointAnchor);
    let newCol = before.col;
    if (pointCell && !pointCell.onBorder) {
      const c = meta[newLine]?.table?.cols?.[pointCell.colIndex];
      if (c) newCol = Math.max(c.textFrom, Math.min(c.textTo > c.textFrom ? c.textTo - 1 : c.textFrom, before.col));
    }
    b.point.set(b.offsetAt(newLine, newCol));
  }

  // Window redisplay shows it in whichever windows display this buffer.
  b.headerLine = headerLine;

  if (i < old.length || i < transcript.length) applyScrollAnchors(b, scrollAnchors);
  b.touch();
  updateSpinner(b);
  runHooks('agent-redraw-hook', b);
}

/** While the agent is busy, update the spinner glyph in place (no full-buffer redisplay). */
function updateSpinner(b) {
  const a = b.agent;
  if (a.busy && !a.spinnerTimer) {
    a.spinnerTimer = setInterval(() => {
      if (b.agent === a && a.busy && b.live) {
        const frame = SPINNER[Math.floor(performance.now() / SPINNER_MS) % SPINNER.length];
        const inputLine = b.readOnlyBefore?.buffer ? b.lineAt(b.readOnlyBefore.pos) : -1;
        for (const win of windowList()) {
          if (win.buffer !== b) continue;
          const sp = win.lineEls?.get(inputLine)?.querySelector?.('.agent-spinner');
          if (sp && sp.textContent !== frame) sp.textContent = frame;
        }
        return;
      }
      clearInterval(a.spinnerTimer);
      a.spinnerTimer = null;
      if (b.live) b.touch(); // back to the plain prompt
    }, SPINNER_MS);
  }
}

// Re-wrap immediately when the window changes size (frame resize, split drag, sidebar resize, zoom).
const redrawAllAgents = () => {
  for (const x of bufferList({ all: true })) {
    if (x.agent && !x.agent.dead && windowList().some((w) => w.buffer === x && w.bodyEl?.clientWidth)) {
      scheduleRedraw(x);
    }
  }
};
addVariableWatcher('agent-font', (_name, value) => {
  applyAgentFont(value);
  agentCodeMetricCache.clear();
  invalidateAllViews();
  scheduleRedisplay();
  redrawAllAgents();
});
addVariableWatcher('agent-table-style', () => {
  for (const x of bufferList({ all: true })) {
    if (x.agent && !x.agent.dead) scheduleRedraw(x);
  }
});
addVariableWatcher('agent-diff-style', () => {
  for (const x of bufferList({ all: true })) {
    if (x.agent && !x.agent.dead) scheduleRedraw(x);
  }
});
addHook('after-load-theme-hook', function agentReapplyFont() {
  applyAgentFont();
  agentCodeMetricCache.clear();
});
applyAgentFont();
if (typeof document !== 'undefined' && document.fonts?.ready) {
  document.fonts.ready.then(() => { agentCodeMetricCache.clear(); redrawAllAgents(); });
}
addHook('window-configuration-change-hook', redrawAllAgents);
addHook('text-scale-mode-hook', redrawAllAgents); // zooming changes the columns that fit
addHook('post-redisplay-hook', function agentRefitColumns() {
  let seen = null;
  for (const win of windowList()) {
    const b = win.buffer;
    const a = b?.agent;
    if (!a || a.dead || a.redrawPending) continue;
    const viewW = win.geom?.viewW;
    if (!viewW) continue;
    if (seen?.has(b)) continue;
    (seen ??= new Set()).add(b);
    const layoutKey = `${viewW}|${textScale(b)}|${gutterPixels(b)}|${fillColumnLimit(b)}`;
    if (a.lastLayoutKey === layoutKey) continue;
    a.lastLayoutKey = layoutKey;
    if (windowColumns(b) !== a.lastColumns) scheduleRedraw(b);
  }
});
if (typeof window !== 'undefined') window.addEventListener('resize', redrawAllAgents);

function scheduleRedraw(b) {
  if (b.agent.redrawPending) return;
  b.agent.redrawPending = true;
  requestAnimationFrame(() => {
    if (!b.agent) return;
    b.agent.redrawPending = false;
    redraw(b);
  });
}

// ---------------------------------------------------------------------------
// Protocol events

function lastItem(a, type) {
  const last = a.items.at(-1);
  return last?.type === type ? last : null;
}

function onUpdate(b, { update }) {
  const a = b.agent;
  if (!update) return;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      if (update.content?.type === 'image' || update.content?.type === 'video' || update.content?.type === 'audio') {
        a.items.push({ type: update.content.type, mimeType: update.content.mimeType, data: update.content.data, uri: update.content.uri });
        break;
      }
      const item = lastItem(a, 'assistant') ?? (a.items.push({ type: 'assistant', text: '' }), a.items.at(-1));
      item.text += blockText(update.content);
      if (item.sourceBuf?.live) syncPoppedMarkdown(item);
      break;
    }
    case 'agent_thought_chunk': {
      const item = lastItem(a, 'thought') ?? (a.items.push({ type: 'thought', text: '' }), a.items.at(-1));
      item.text += blockText(update.content);
      break;
    }
    case 'user_message_chunk': {
      const item = lastItem(a, 'user') ?? (a.items.push({ type: 'user', text: '' }), a.items.at(-1));
      item.text += blockText(update.content);
      break;
    }
    case 'tool_call':
    case 'tool_call_update': {
      let item = a.items.find((x) => x.type === 'tool' && x.id === update.toolCallId);
      if (!item) {
        item = { type: 'tool', id: update.toolCallId, status: 'pending', content: [], startedAt: Date.now() };
        a.items.push(item);
      }
      for (const k of ['title', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput', 'parentToolCallId', 'toolName']) {
        if (update[k] !== undefined && update[k] !== null) item[k] = update[k];
      }
      if (update._meta && typeof update._meta === 'object') {
        item._meta = { ...(item._meta ?? {}), ...update._meta };
      }
      if ((item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') && !item.endedAt) {
        item.endedAt = Date.now();
      }
      break;
    }
    case 'plan': {
      let item = a.items.find((x) => x.type === 'plan');
      if (!item) { item = { type: 'plan', entries: [] }; a.items.push(item); }
      item.entries = update.entries ?? [];
      break;
    }
    case 'available_commands_update':
      a.commands = update.availableCommands ?? [];
      break;
    case 'current_mode_update':
      a.currentMode = update.currentModeId;
      break;
    case 'usage_update':
      // Context window use, and (at the end of a turn) the session's total cost.
      a.context = { used: update.used, size: update.size };
      if (update.cost) a.cost = update.cost;
      break;
    default: {
      if (getVarOr('agent-log-unknown-updates', false, b)) {
        const log = getBufferCreate(`*${a.label} log*`);
        log.undoEnabled = false;
        log.append(`[acp-update] ${JSON.stringify(update)}\n`);
      }
      runHooks('agent-update-hook', b, update);
      return;
    }
  }
  runHooks('agent-update-hook', b, update);
  scheduleRedraw(b);
  scheduleTranscriptSave(b);
}

/** Extract the tool name if this ACP tool call targets Polymer's own MCP server. */
export function polymerMcpTool(toolCall, tool) {
  const title = toolCall?.title ?? tool?.title ?? '';
  if (title.startsWith('mcp__polymer__')) return title.slice('mcp__polymer__'.length);
  // Antigravity (agy acp) titles MCP calls "MCP Tool <name>" and passes ServerName/ToolName in rawInput.
  for (const raw of [toolCall?.rawInput, tool?.rawInput]) {
    const server = raw?.ServerName ?? raw?.serverName;
    const name = raw?.ToolName ?? raw?.toolName;
    if (server === 'polymer' && typeof name === 'string') return name;
  }
  return null;
}

const PERMISSION_LABELS = {
  allow_once: 'Allow',
  allow_always: 'Always allow',
  reject_once: 'Reject',
  reject_always: 'Always reject',
};

/** Build the in-buffer form schema for an ACP session/request_permission prompt. */
export function permissionFormParams(agentLabel, toolCall, options, { isPlanApproval = false, planTitle = null } = {}) {
  const title = toolCall?.title ?? 'the tool call';
  const cmd = toolCall?.rawInput?.command ?? toolCall?.rawInput?.CommandLine;
  const prompt = isPlanApproval
    ? `${agentLabel} wants to proceed with the plan above${planTitle ? ` (${planTitle})` : ''}.`
    : (cmd && !String(title).includes(String(cmd))
      ? `${agentLabel} wants to: ${title}\n$ ${cmd}`
      : `${agentLabel} wants to: ${title}`);
  const oneOf = (options ?? []).map((o) => {
    const kindLabel = PERMISSION_LABELS[o.kind] ?? o.kind ?? '';
    const name = o.name ?? (kindLabel || o.optionId);
    return {
      const: o.optionId,
      title: name,
      description: kindLabel && kindLabel !== name ? kindLabel : '',
    };
  });
  return {
    mode: 'form',
    message: prompt,
    requestedSchema: {
      type: 'object',
      properties: {
        permission: {
          type: 'string',
          title: 'Permission',
          description: prompt,
          oneOf,
        },
      },
      required: ['permission'],
    },
  };
}

async function requestPermission(b, params) {
  const { toolCall, options } = params;
  const title = toolCall?.title ?? 'the tool call';
  const tool = b.agent.items.find((x) => x.type === 'tool' && x.id === toolCall?.toolCallId);
  if (tool && toolCall) Object.assign(tool, Object.fromEntries(Object.entries(toolCall).filter(([, v]) => v !== undefined && v !== null)));
  scheduleRedraw(b);
  // Skip agent permission prompts for Polymer's own MCP server tools when allowed in init.js:
  //   - eval_js follows mcp-allow-eval === true
  //   - all other polymer MCP tools follow mcp-allow-all-commands === true
  const mcpTool = polymerMcpTool(toolCall, tool);
  const autoAllow = mcpTool === 'eval_js'
    ? getVarOr('mcp-allow-eval', 'ask') === true
    : mcpTool !== null && getVarOr('mcp-allow-all-commands', false) === true;
  if (autoAllow) {
    const allow = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always');
    if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  }
  if (!options?.length) return { outcome: { outcome: 'cancelled' } };
  const planApproval = extractPlanApproval(toolCall, tool);
  if (planApproval) {
    const toolCallId = toolCall?.toolCallId ?? tool?.id ?? null;
    const existing = toolCallId
      ? b.agent.items.find((x) => x.type === 'plan-doc' && x.sourceToolCallId === toolCallId)
      : null;
    if (existing) {
      existing.title = planApproval.title;
      existing.markdown = planApproval.markdown;
      existing.path = planApproval.path;
      existing.collapsed = false;
      syncPoppedMarkdown(existing);
    } else {
      b.agent.items.push({
        type: 'plan-doc',
        id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        sourceToolCallId: toolCallId,
        title: planApproval.title,
        markdown: planApproval.markdown,
        ...(planApproval.path ? { path: planApproval.path } : {}),
        collapsed: false,
      });
    }
    scheduleRedraw(b);
  }
  const formParams = permissionFormParams(
    b.agent.label,
    tool ?? toolCall,
    options,
    planApproval ? { isPlanApproval: true, planTitle: planApproval.title } : undefined,
  );
  const res = await enqueueForm(b, () => {
    const form = createForm(formParams);
    form.kind = 'permission';
    form.permissionTitle = planApproval ? `Plan: ${planApproval.title}` : title;
    form.permissionOptions = options;
    return form;
  }, {
    hookParams: params,
    notifyMessage: planApproval ? '%s has a plan for review in %s' : '%s needs permission in %s',
  });
  if (res?.action === 'accept' && res.content?.permission !== undefined) {
    return { outcome: { outcome: 'selected', optionId: res.content.permission } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

// ---------------------------------------------------------------------------
// Questions for the user (form elicitations & permission prompts)
//
// The form takes over the prompt area: its current question and options are drawn above
// the "❯" (read-only), and the text after the prompt is that question's answer in your
// own words ("Other", or a note to the option chosen, or a text field's value). Your
// unsent message is put aside meanwhile and comes back afterwards.
//   ↑/↓ (C-p/C-n) choose · TAB checks a box · M-1…M-9 pick by number · RET next question
//   (submits after the last) · S-TAB back · C-c C-c submit · C-c C-k skip/cancel

const inputText = (b) => b.getText(b.readOnlyBefore.pos, b.length);

function setInput(b, text) {
  b.replaceText(b.readOnlyBefore.pos, b.length, text, { undo: false });
  b.point.set(b.length);
}

/** Queue a form (question or permission prompt) inside agent buffer `b`. */
function enqueueForm(b, buildForm, { hookParams = null, notifyMessage = '%s has a question for you in %s' } = {}) {
  const a = b.agent;
  // One form at a time: a second waits for the first.
  const ask = () => new Promise((resolve) => {
    // The turn or the agent may have ended while this one waited.
    if (a.dead || !a.busy || b.agent !== a || !b.live) { resolve({ action: 'cancel' }); return; }
    const form = buildForm();
    if (!form?.steps?.length) { resolve({ action: 'accept', content: {} }); return; }
    form.resolve = resolve;
    form.draft = inputText(b); // the message being written, back afterwards
    form.error = null;
    a.form = form;
    setInput(b, form.answers[0].text);
    redraw(b);
    if (currentBuffer() === b) {
      b.state = 'insert';
      b.point.set(b.length);
    } else if (notifyMessage) {
      message(notifyMessage, a.label, b.name);
    }
    runHooks('agent-question-hook', b, hookParams ?? form.params);
  });
  a.formChain = (a.formChain ?? Promise.resolve()).then(ask, ask);
  return a.formChain;
}

/** Build the in-buffer form schema for a single-choice confirmation prompt (no Other row). */
export function choiceFormParams(title, prompt, options) {
  return {
    mode: 'form',
    message: prompt,
    requestedSchema: {
      type: 'object',
      properties: {
        choice: {
          type: 'string',
          title,
          description: prompt,
          oneOf: (options ?? []).map((o) => ({
            const: o.value,
            title: o.label,
            description: o.description ?? '',
          })),
        },
      },
      required: ['choice'],
    },
  };
}

/**
 * Ask the user a single-choice question inside agent buffer `b` (using the in-buffer form UI).
 * Returns the chosen option's `value`, or null if cancelled/skipped/unavailable.
 */
export async function askAgentBufferChoice(b, {
  title = 'Question',
  prompt,
  options,
  kind = 'choice',
  notifyMessage = '%s has a question for you in %s',
  waitingLabel = null,
  summaryLabel = null,
  cancelText = null,
} = {}) {
  if (!b?.live || !b.agent || b.agent.dead || !options?.length) return null;
  const formParams = choiceFormParams(title, prompt, options);
  const res = await enqueueForm(b, () => {
    const form = createForm(formParams);
    form.kind = kind;
    form.isChoice = true;
    form.choiceOptions = options;
    form.waitingLabel = waitingLabel;
    form.summaryLabel = summaryLabel ?? title;
    form.cancelText = cancelText;
    return form;
  }, {
    hookParams: formParams,
    notifyMessage,
  });
  if (res?.action === 'accept' && res.content?.choice !== undefined) return res.content.choice;
  return null;
}

/** Answer an elicitation/create request: show the form, resolve with the response. */
function askForm(b, params) {
  if (params?.mode !== 'form') return { action: 'cancel' }; // URL elicitations aren't supported
  return enqueueForm(b, () => createForm(params), {
    hookParams: params,
    notifyMessage: '%s has a question for you in %s',
  });
}

/** Close the form with `response` ({ action, content }), putting the draft back. */
function finishForm(b, response) {
  const a = b.agent;
  const form = a.form;
  if (!form) return;
  a.form = null;
  if (form.kind === 'permission') {
    if (response.action === 'accept') {
      const id = response.content?.permission;
      const opt = form.permissionOptions?.find((o) => o.optionId === id);
      const chosen = opt?.name ?? PERMISSION_LABELS[opt?.kind] ?? id;
      a.items.push({ type: 'info', text: `Permission (${form.permissionTitle}): ${chosen}` });
    } else if (response.action === 'decline') {
      a.items.push({ type: 'info', text: `Cancelled permission: ${form.permissionTitle}` });
    }
  } else if (form.isChoice) {
    if (response.action === 'accept') {
      const val = response.content?.choice;
      const opt = form.choiceOptions?.find((o) => o.value === val);
      a.items.push({ type: 'info', text: `${form.summaryLabel}: ${opt?.label ?? val}` });
    } else if (response.action === 'decline') {
      a.items.push({ type: 'info', text: form.cancelText ?? `Cancelled: ${form.summaryLabel}` });
    }
  } else if (response.action === 'accept') {
    a.items.push({ type: 'info', text: `Answered:\n${formSummary(form).map((l) => `  ${l}`).join('\n')}` });
  } else if (response.action === 'decline') {
    a.items.push({ type: 'info', text: 'Skipped the question.' });
  }
  if (b.live) setInput(b, form.draft);
  scheduleRedraw(b);
  scheduleTranscriptSave(b);
  form.resolve(response);
}

/** Store the prompt's text as the current step's answer. */
const saveStepText = (b) => { b.agent.form.answers[b.agent.form.index].text = inputText(b); };

function gotoStep(b, i) {
  const form = b.agent.form;
  saveStepText(b);
  form.index = Math.max(0, Math.min(form.steps.length - 1, i));
  form.error = null;
  setInput(b, form.answers[form.index].text);
  redraw(b);
}

function submitForm(b) {
  const form = b.agent.form;
  saveStepText(b);
  for (let i = 0; i < form.steps.length; i++) {
    const problem = stepProblem(form, i);
    if (!problem) continue;
    gotoStep(b, i);
    form.error = problem;
    redraw(b);
    return;
  }
  finishForm(b, { action: 'accept', content: formContent(form) });
}

/** Lines for the form, above the prompt. */
function renderForm(b, push) {
  const form = b.agent.form;
  const step = form.steps[form.index];
  const ans = form.answers[form.index];
  const n = form.steps.length;
  const tag = { form: true };
  const head = `? ${step.title || (n > 1 ? `Question ${form.index + 1}` : 'Question')}`;
  const count = n > 1 ? `  ·  ${form.index + 1} of ${n}` : '';
  push(`${head}${count}`, { ...tag, decos: [{ from: 0, to: 1, face: 'agent-form-mark' }, { from: 2, to: head.length, face: 'agent-form-title' }, { from: head.length, to: head.length + count.length, face: 'agent-dim' }] });
  if (n > 1 && form.message && form.index === 0 && form.message !== step.prompt) push(`  ${form.message}`, { ...tag, lineFace: 'agent-dim' });
  for (const l of String(step.prompt).split('\n')) push(`  ${l}`, { ...tag, decos: [{ from: 2, to: l.length + 2, face: 'agent-form-question' }] });
  if (step.options) {
    const rows = rowCount(step);
    for (let r = 0; r < rows; r++) {
      const current = r === ans.highlight;
      const other = isOtherRow(step, r);
      const opt = step.options[r];
      let box;
      if (step.kind === 'multi') box = other ? (ans.text.trim() ? '☑' : '☐') : (ans.picked.has(opt.value) ? '☑' : '☐');
      else box = current ? '●' : '○';
      const num = r < 9 ? `${r + 1}.` : '  ';
      const label = other ? 'Other' : opt.label;
      const hint = other ? `  ${step.kind === 'multi' ? 'add your own: type it in the prompt below' : 'type your answer in the prompt below'}` : (opt.description ? `  ${opt.description}` : '');
      const lead = `  ${current ? '❯' : ' '} ${box} ${num} `;
      const line = `${lead}${label}${hint}`;
      push(line, {
        ...tag,
        formRow: r,
        lineFace: current ? 'agent-form-current' : undefined,
        decos: [
          { from: 2, to: 3, face: 'agent-prompt' },
          { from: 4, to: 5, face: 'agent-form-box' },
          { from: 6, to: lead.length, face: 'agent-dim' },
          { from: lead.length, to: lead.length + label.length, face: other ? 'agent-form-other' : 'agent-form-option' },
          { from: lead.length + label.length, to: line.length, face: 'agent-dim' },
        ],
      });
    }
  } else {
    const what = step.kind === 'number' ? 'a number' : 'your answer';
    push(`  Type ${what} in the prompt below${step.required ? '' : ' (optional)'}`, { ...tag, lineFace: 'agent-dim' });
  }
  if (form.error) push(`  ${form.error}`, { ...tag, lineFace: 'agent-error' });
  const last = form.index === n - 1;
  const confirmMode = form.kind === 'permission' || form.isChoice;
  const keys = [
    step.options && '↑↓ choose',
    step.kind === 'multi' && 'TAB check',
    `RET ${confirmMode ? 'confirm' : (last ? 'submit' : 'next')}`,
    form.index > 0 && 'S-TAB back',
    !last && 'C-c C-c submit',
    confirmMode ? 'C-c C-k cancel' : 'C-c C-k skip',
  ].filter(Boolean).join('  ·  ');
  push(`  ${keys}`, { ...tag, lineFace: 'agent-form-hint' });
}

/** Whether the form's keys apply: a form is open and point is in it or in the prompt. */
function inForm(b) {
  const a = b?.agent;
  if (!a?.form) return false;
  const first = a.meta.findIndex((m) => m?.form);
  return first >= 0 && b.point.pos >= b.lineStart(first);
}

addEmulationKeymaps((b) => (inForm(b) ? ['agent-form-map'] : null));

function requireForm() {
  const b = requireAgent();
  if (!b.agent.form) throw userError(`${b.agent.label} isn't asking anything`);
  return b;
}

defcommand('agent-form-next-option', { doc: 'Highlight the next option of the agent\'s question (↓, C-n).' }, () => {
  const b = requireForm();
  moveHighlight(b.agent.form, 1);
  redraw(b);
});

defcommand('agent-form-previous-option', { doc: 'Highlight the previous option of the agent\'s question (↑, C-p).' }, () => {
  const b = requireForm();
  moveHighlight(b.agent.form, -1);
  redraw(b);
});

defcommand('agent-form-toggle', { doc: 'Check or uncheck the highlighted option of a multiple-choice question (TAB).' }, () => {
  const b = requireForm();
  toggleRow(b.agent.form);
  b.agent.form.error = null;
  redraw(b);
});

defcommand('agent-form-confirm', { doc: 'Answer the current question and go to the next, or submit after the last (RET).' }, () => {
  const b = requireForm();
  const form = b.agent.form;
  saveStepText(b);
  const problem = stepProblem(form, form.index);
  if (problem) { form.error = problem; redraw(b); return; }
  if (form.index === form.steps.length - 1) submitForm(b);
  else gotoStep(b, form.index + 1);
});

defcommand('agent-form-back', { doc: 'Go back to the previous question (S-TAB).' }, () => {
  const b = requireForm();
  if (b.agent.form.index > 0) gotoStep(b, b.agent.form.index - 1);
});

defcommand('agent-form-submit', { doc: 'Send the answers now (C-c C-c); unanswered optional questions are left blank.' }, () => submitForm(requireForm()));

defcommand('agent-form-skip', { doc: 'Skip the agent\'s questions without answering (C-c C-k); the agent carries on.' }, () => {
  finishForm(requireForm(), { action: 'decline' });
});

for (let i = 1; i <= 9; i++) {
  defcommand(`agent-form-pick-${i}`, { doc: `Pick option ${i} of the agent's question (M-${i}): one choice moves on, a checkbox toggles.` }, () => {
    const b = requireForm();
    const form = b.agent.form;
    if (!toggleRow(form, i - 1)) return;
    form.error = null;
    const kind = form.steps[form.index].kind;
    if (kind === 'single' || kind === 'boolean') return call('agent-form-confirm');
    redraw(b);
  });
}

// Clicking an option highlights it (and checks a box); typing then goes to the prompt.
addHook('mouse-set-point-hook', function agentFormClick(win, off) {
  const b = win.buffer;
  const form = b?.agent?.form;
  if (!form) return;
  const row = b.agent.meta[b.lineAt(off)]?.formRow;
  if (row === undefined) return;
  saveStepText(b);
  toggleRow(form, row);
  form.error = null;
  redraw(b);
  b.point.set(b.length);
});

defineKey({ keymaps: 'agent-form-map', states: ['insert', 'normal'] }, {
  '<down>': 'agent-form-next-option',
  '<up>': 'agent-form-previous-option',
  'C-n': 'agent-form-next-option',
  'C-p': 'agent-form-previous-option',
  'TAB': 'agent-form-toggle',
  'S-TAB': 'agent-form-back',
  'RET': 'agent-form-confirm',
  'C-c C-c': 'agent-form-submit',
  'C-c C-k': 'agent-form-skip',
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`M-${i + 1}`, `agent-form-pick-${i + 1}`])),
});

// ---------------------------------------------------------------------------
// Sessions

/** Find (or start) the agent buffer for an agent and directory. */
export async function openAgent({ name = getVarOr('agent-default', 'claude-code'), cwd, display = true } = {}) {
  if (!isTauri) throw userError('Agents need the app (not a plain browser)');
  const def = getVarOr('agent-definitions', {}, null)[name];
  if (!def) throw userError(`Unknown agent: ${name} (see agent-definitions)`);
  cwd = cwd ?? await projectRoot();
  const existing = bufferList({ all: true }).find((x) => x.agent?.name === name && x.agent.cwd === cwd && !x.agent.dead);
  if (existing) {
    if (display) {
      setWindowBuffer(selectedWindow(), existing);
      runHooks('agent-opened-hook', existing);
    }
    return existing;
  }
  const label = def.label ?? name;
  const b = getBufferCreate(generateNewBufferName(`*${label}: ${basename(cwd)}*`));
  setMajorMode(b, 'agent-mode');
  b.undoEnabled = true;
  b.locals.set('default-directory', cwd);
  b.locals.set('display-line-numbers', false);
  b.locals.set('truncate-lines', false); // soft-wrap; reflows automatically on resize
  b.locals.set('view-bottom-padding', 1); // a blank row between the input and the mode line
  b.readOnlyBefore = new Marker(b, 0);
  b.agent = { 
    name, label, cwd, def, items: [], meta: [], busy: false, status: 'starting…', 
    startedAt: Date.now(),
    modes: null, currentMode: null, currentModel: null, models: null, 
    commands: [], mcpServers: [], subagentEvents: new Map(),
    client: null, sessionId: null, promptQueue: [], processingQueue: false,
    tokens: { input: 0, output: 0 }, // Token usage tracking
    attachments: [], nextImage: 1, // pasted images waiting to be sent: [{ n, mimeType, data }]
    imageObjs: new Set(), fileImages: new Map(), // blob URLs to free (see releaseImages)
    mediaObjs: new Set(), fileMedia: new Map(),  // media blob URLs & polymer-media tokens
    apps: [],
    diagrams: [],
    redrawNow: null,
  };
  b.agent.redrawNow = () => scheduleRedraw(b);
  b.mixedFonts = true;
  b.onPasteImage = (image) => attachImage(b, image);
  b.onDropFiles = (paths) => dropFiles(b, paths);
  b.decorators.push((buf, line) => {
    // Input lines: the prompt (and an indent on continuation lines) is display-only text.
    const inputLine = buf.lineAt(buf.readOnlyBefore.pos);
    if (line >= inputLine) {
      return [
        { lineFace: 'agent-input' },
        ...(line === inputLine ? promptDecos(buf.agent) : [{ before: ' '.repeat(promptWidth(buf.agent)), face: 'agent-input-indent' }]),
      ];
    }
    const m = buf.agent?.meta?.[line];
    if (!m) return [];
    if (!m.lineFace && !m.images && !m.media && !m.embeds && buf.lineText(line) === '') return [{ lineFace: 'agent-gap' }]; // a shorter blank line
    return [
      ...(m.decos ?? []),
      ...(m.lineFace ? [{ lineFace: m.lineFace }] : []),
      ...(m.table?.ui ? [{ tableRow: { cols: m.table.cols, gridTemplate: m.table.gridTemplate, maxWidth: m.table.maxWidth } }] : []),
      ...(m.images ?? []).map((image) => ({ image })),
      ...(m.media ?? []).map((media) => ({ media })),
      ...(m.embeds ?? []).map((embed) => ({ embed })),
    ];
  });
  redraw(b);
  if (display) {
    setWindowBuffer(selectedWindow(), b);
    runHooks('agent-opened-hook', b);
  }
  b.state = 'insert';
  b.point.set(b.length);
  startSession(b).catch((e) => {
    b.agent.status = 'not connected';
    b.agent.items.push({ type: 'error', text: `Could not start ${label}: ${e.message ?? e}` });
    const why = stderrTail(b);
    if (why) b.agent.items.push({ type: 'info', text: `The agent said:\n${why}` });
    if (/ENOENT|not found|No such file/i.test(String(e.message ?? e))) {
      b.agent.items.push({ type: 'info', text: `Is "${def.command}" installed and on your PATH? (Claude Code needs Node.js for npx.)` });
    }
    scheduleRedraw(b);
  });
  return b;
}

async function projectRoot() {
  const dir = getVarOr('default-directory', '/');
  try {
    const { repoRoot } = await import('../git/git.js');
    return (await repoRoot(dir)) ?? dir;
  } catch {
    return dir;
  }
}

/** The last few lines the agent wrote to stderr (where its real error messages go). */
function stderrTail(b, lines = 6) {
  const log = getBuffer(`*${b.agent.label} log*`);
  if (!log) return '';
  // Only what this start attempt wrote.
  const text = log.getText(b.agent.logFrom ?? 0, log.length).replace(/\x1b\[[0-9;]*m/g, '');
  return text.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-lines).join('\n');
}

async function startSession(b) {
  const a = b.agent;
  const stderr = getBufferCreate(`*${a.label} log*`);
  a.logFrom = stderr.length;
  // After agent-restart the old process's events can still arrive (killing it on Windows
  // reports exit code 1 a moment later); only the buffer's current client may change it.
  const current = () => a.client === client;
  const client = new AcpClient({ ...a.def, cwd: a.cwd, envRemove: [...getVarOr('agent-env-remove', [], null), ...(a.def.envRemove ?? [])] }, {
    onUpdate: (p) => { if (current()) onUpdate(b, p); },
    requestPermission: (p) => (current() ? requestPermission(b, p) : { outcome: { outcome: 'cancelled' } }),
    elicit: (p) => (current() ? askForm(b, p) : { action: 'cancel' }),
    onStderr: (text) => {
      stderr.undoEnabled = false;
      stderr.append(text);
      if (a.turn) a.turn.stderr += text; // local command output arrives here (see finishTurn)
    },
    onExit: (code) => {
      if (!current()) return;
      finishForm(b, { action: 'cancel' }); // nobody left to answer
      a.dead = true;
      a.busy = false;
      a.status = 'disconnected';
      a.items.push({ type: 'info', text: `[${a.label} exited${code !== null && code !== undefined ? ` with code ${code}` : ''}; M-x agent-restart to start again]` });
      scheduleRedraw(b);
      saveTranscript(b).catch(() => {});
    },
    onTerminalOutput: () => { if (current()) scheduleRedraw(b); },
  });
  a.client = client;
  a.status = 'connecting…';
  scheduleRedraw(b);
  await client.start();
  await newSession(b);
}

async function newSession(b) {
  const a = b.agent;
  try {
    const servers = await mcpServersFor(b);
    a.mcpServers = servers;
    const res = await a.client.newSession(a.cwd.replace(/\/$/, '') || '/', servers);
    a.sessionId = res.sessionId;
    a.startedAt = Date.now();
    a.context = null; // filled in by the agent's usage updates
    a.cost = null;
    a.modes = res.modes ?? null;
    a.currentMode = res.modes?.currentModeId ?? null;
    // Newer agents report models as a "model" config option; older ones as `models`.
    if (findOption(res.configOptions, 'model', 'model')) {
      applyConfigOptions(a, res.configOptions);
    } else {
      a.models = res.models?.availableModels ?? null;
      a.currentModel = res.models?.currentModelId ?? null;
      a.modelConfigId = null;
    }
    const wantMode = getVarOr('agent-default-mode', null, b);
    if (wantMode && wantMode !== a.currentMode && a.modes?.availableModes?.some((m) => m.id === wantMode)) {
      await a.client.setMode(a.sessionId, wantMode).then(() => { a.currentMode = wantMode; }).catch(() => {});
    }
    const want = getVarOr('agent-default-model', null, b);
    if (want && want !== a.currentModel && a.models?.some((m) => m.modelId === want)) {
      await setAgentModel(a, want).then(() => { a.currentModel = want; }).catch(() => {});
    }
    a.status = null;
    runHooks('agent-session-started-hook', b);
  } catch (e) {
    if (e.code === -32000 || /auth/i.test(e.message)) {
      a.status = 'needs login';
      const methods = a.client.authMethods.map((m) => `${m.name ?? m.id}${m.description ? ` (${m.description})` : ''}`).join('; ');
      a.items.push({ type: 'error', text: `Authentication required. ${methods ? `Methods: ${methods}. ` : ''}Run M-x agent-authenticate, or log in from a terminal (for Antigravity: run "agy acp --login"; for Claude Code: run "claude" and use /login), then M-x agent-restart.` });
    } else {
      throw e;
    }
  }
  scheduleRedraw(b);
}

export const flatChoices = (opt) => (opt?.options ?? []).flatMap((o) => o.options ?? [o]);
const findOption = (opts, id, category) => opts?.find((o) => o.id === id || (category && o.category === category));

/** Take the agent's current configOptions (model, effort, ...) as the truth. */
function applyConfigOptions(a, opts) {
  if (!opts) return;
  a.configOptions = opts;
  const model = findOption(opts, 'model', 'model');
  if (model) {
    a.models = flatChoices(model).map((o) => ({ modelId: o.value, name: o.name, description: o.description }));
    a.currentModel = model.currentValue ?? null;
    a.modelConfigId = model.id;
  }
  const effort = findOption(opts, 'effort', 'thought_level');
  a.effortOption = effort ?? null;
}

async function setAgentModel(a, modelId) {
  if (!a.modelConfigId) return a.client.setModel(a.sessionId, modelId);
  const res = await a.client.setConfigOption(a.sessionId, a.modelConfigId, modelId);
  applyConfigOptions(a, res?.configOptions); // a model switch can change the effort choices
}

let targetAgentOverride = null;

/** Run `fn` with `b` treated as the current agent buffer (e.g. from the agent sidebar). */
export async function withAgentBuffer(b, fn) {
  if (!b?.agent) throw userError('Not an agent buffer');
  const prev = targetAgentOverride;
  targetAgentOverride = b;
  try {
    return await fn(b);
  } finally {
    targetAgentOverride = prev;
  }
}

/** Display agent buffer `b` in a normal window and move point to `item`'s first rendered line. */
export function jumpToAgentItem(b, item) {
  if (!b?.live || !b.agent) return;
  displayBuffer(b);
  if (item) {
    const line = b.agent.meta.findIndex((m) => m?.item === item);
    if (line >= 0) {
      const pos = b.offsetAt(line, 0);
      b.point.set(pos);
      for (const w of windowList()) if (w.buffer === b) w.point.set(pos);
    }
  }
}

function requireAgent() {
  const b = targetAgentOverride ?? currentBuffer();
  if (!b?.agent) throw userError('Not an agent buffer');
  return b;
}

/** Turn "@path" mentions into resource links the agent can read. */
async function promptBlocks(text, cwd, images = []) {
  const blocks = [{ type: 'text', text }];
  for (const im of images) blocks.push({ type: 'image', mimeType: im.mimeType, data: im.data });
  
  const seen = new Set();
  for (const m of text.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s]+))/g)) {
    const name = m[1] ?? m[2];
    const path = expandFileName(name, cwd);
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      if ((await pathInfo(path)).isFile) blocks.push({ type: 'resource_link', uri: `file://${path}`, name });
    } catch { /* not a file */ }
  }
  return blocks;
}

/** Output blocks of locally run commands found in agent stderr: [{ stream, text }]. */
const localOutputs = (s) => [...s.matchAll(/<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/g)]
  .map((m) => ({ stream: m[1], text: m[2].replace(/\x1b\[[0-9;]*m/g, '').trim() }))
  .filter((o) => o.text);

/**
 * End of a turn. Claude Code runs some slash commands (/usage, /cost, /status, ...)
 * locally, and its ACP adapter only logs their output to stderr; show it here. A turn
 * that produced nothing at all says so instead of ending silently.
 */
async function finishTurn(b) {
  const a = b.agent;
  const t = a.turn;
  if (!t) return;
  const produced = () => a.items.slice(t.start).some((i) => i.type !== 'info');
  // stderr and the turn's reply travel on different pipes; give stderr a moment.
  if (!produced() && !localOutputs(t.stderr).length) await new Promise((r) => setTimeout(r, 150));
  if (!produced()) {
    for (const o of localOutputs(t.stderr)) a.items.push({ type: o.stream === 'stderr' ? 'error' : 'command-output', text: o.text });
  }
  if (!produced()) {
    const cmd = /^\/(\S+)/.exec(t.text)?.[1];
    const known = (a.commands ?? []).some((c) => c.name === cmd);
    a.items.push({
      type: 'info',
      text: cmd && !known && a.commands?.length
        ? `[no response: /${cmd} isn't one of ${a.label}'s available commands here; C-c / lists them]`
        : '[no response]',
    });
  }
}

/** Process the prompt queue if not already processing. */
async function processQueue(b) {
  const a = b.agent;
  if (a.processingQueue || a.busy || a.promptQueue.length === 0) return;
  
  a.processingQueue = true;
  while (a.promptQueue.length > 0 && !a.dead) {
    const nextPrompt = a.promptQueue.shift();
    scheduleRedraw(b);
    try {
      await agentSend(b, nextPrompt);
    } catch (e) {
      a.items.push({ type: 'error', text: `Queue error: ${e.message ?? e}` });
      scheduleRedraw(b);
      break; // Stop processing queue on error
    }
  }
  a.processingQueue = false;
  scheduleRedraw(b);
}

/** Send a message (default: the input after the prompt). */
export async function agentSend(b, text, options = {}) {
  const a = b.agent;
  const { skipQueue = false } = options;
  const inputStart = b.readOnlyBefore.pos;
  const fromInput = text === undefined; // else (the queue) the input holds a draft that stays
  if (fromInput) {
    text = b.getText(inputStart, b.length).trim();
    if (!text) return;
  }
  if (a.dead || !a.sessionId) throw userError(`${a.label} isn't connected (M-x agent-restart)`);
  if (a.busy && !skipQueue) throw userError(`${a.label} is still working (C-c C-k to cancel)`);
  if (fromInput) {
    b.deleteText(inputStart, b.length, { undo: false });
    // Undo history belongs to the message just sent; it would reinsert stale text.
    b.undoList = []; b.redoList = []; b.undoGroup = null;
  }
  const images = a.attachments.filter((x) => text.includes(`[image #${x.n}]`));
  a.attachments = a.attachments.filter((x) => !images.includes(x));
  // Sending the input cleared it and its undo history, so images it no longer mentions
  // can't come back. (A queued send leaves the draft, which undo may still restore.)
  if (fromInput) pruneAttachments(b);
  a.items.push({ type: 'user', text, ...(images.length ? { images } : {}) });
  a.busy = true;
  a.turn = { text, stderr: '', start: a.items.length, startedAt: Date.now() };
  redraw(b);
  scheduleTranscriptSave(b);
  b.point.set(b.length);
  try {
    const res = await a.client.prompt(a.sessionId, await promptBlocks(text, a.cwd, images));
    await finishTurn(b);
    
    // Update token usage if provided
    if (res?.usage) {
      a.tokens.input += res.usage.inputTokens || 0;
      a.tokens.output += res.usage.outputTokens || 0;
    }
    
    if (res?.stopReason && res.stopReason !== 'end_turn') a.items.push({ type: 'info', text: `[stopped: ${res.stopReason.replace(/_/g, ' ')}]` });
  } catch (e) {
    a.items.push({ type: 'error', text: `Error: ${e.message ?? e}` });
  } finally {
    // A question still open when its turn ends (cancelled, say) can't be answered any more.
    finishForm(b, { action: 'cancel' });
    a.turn = null;
    a.busy = false;
    scheduleRedraw(b);
    saveTranscript(b).catch((e) => message('Could not save transcript: %s', e.message ?? e));
    runHooks('agent-turn-finished-hook', b);
    // Process next item in queue if any
    if (!skipQueue) processQueue(b);
  }
}

// ---------------------------------------------------------------------------
// Commands

defcommand('agent', { doc: 'Open the default agent (Claude Code) for this project (SPC a a).' }, () => openAgent());

defcommand('agent-select', { doc: 'Start a chosen agent for this project (SPC a A).' }, async () => {
  const defs = getVarOr('agent-definitions', {}, null);
  const name = await completingRead('Agent: ', Object.entries(defs).map(([k, d]) => ({ label: d.label ?? k, value: k, annotation: [d.command, ...(d.args ?? [])].join(' ') })));
  return openAgent({ name });
});

defcommand('select-agent', { doc: 'Switch to an active agent buffer or start a new one.' }, async () => {
  const agents = bufferList({ all: true }).filter((b) => b.agent && !b.agent.dead);
  const defs = getVarOr('agent-definitions', {}, null);
  
  if (agents.length === 0) {
    // No active agents, start a new one
    const name = await completingRead('Start agent: ', Object.entries(defs).map(([k, d]) => ({ label: d.label ?? k, value: k, annotation: [d.command, ...(d.args ?? [])].join(' ') })));
    return openAgent({ name });
  }
  
  // Build list of active agents + option to start new
  const choices = [
    ...agents.map((b) => ({
      label: `${b.agent.label} (${abbreviateFileName(b.agent.cwd)})`,
      value: { type: 'buffer', buffer: b },
      annotation: b.agent.status || (b.agent.busy ? 'working…' : 'ready'),
    })),
    { label: '── Start new agent ──', value: { type: 'new' }, annotation: '' },
  ];
  
  const choice = await completingRead('Agent: ', choices);
  
  if (choice.type === 'buffer') {
    setWindowBuffer(selectedWindow(), choice.buffer);
    return choice.buffer;
  } else {
    // Start a new agent
    const name = await completingRead('Start agent: ', Object.entries(defs).map(([k, d]) => ({ label: d.label ?? k, value: k, annotation: [d.command, ...(d.args ?? [])].join(' ') })));
    return openAgent({ name });
  }
});

defcommand('agent-send', { doc: 'Send the input to the agent (RET in normal state, C-c C-c).' }, () => agentSend(requireAgent()));

defcommand('agent-queue-prompt', { doc: 'Add the current input to the prompt queue for sequential execution.' }, () => {
  const b = requireAgent();
  const a = b.agent;
  const inputStart = b.readOnlyBefore.pos;
  const text = b.getText(inputStart, b.length).trim();
  if (!text) throw userError('No prompt to queue');
  
  a.promptQueue.push(text);
  b.deleteText(inputStart, b.length, { undo: false });
  b.undoList = []; b.redoList = []; b.undoGroup = null;
  message('Prompt queued (%d in queue)', a.promptQueue.length);
  scheduleRedraw(b);
  
  // Start processing if not busy
  if (!a.busy) processQueue(b);
});

defcommand('agent-view-queue', { doc: 'View and manage the prompt queue.' }, async () => {
  const b = requireAgent();
  const a = b.agent;
  
  if (a.promptQueue.length === 0) {
    message('Queue is empty');
    return;
  }
  
  const choices = [
    ...a.promptQueue.map((p, i) => ({
      label: `${i + 1}. ${p.slice(0, 60)}${p.length > 60 ? '…' : ''}`,
      value: { action: 'remove', index: i },
      annotation: `${p.length} chars`,
    })),
    { label: '── Clear all ──', value: { action: 'clear' }, annotation: '' },
  ];
  
  try {
    const choice = await completingRead('Queue: ', choices);
    if (choice.action === 'clear') {
      a.promptQueue = [];
      message('Queue cleared');
    } else if (choice.action === 'remove') {
      const removed = a.promptQueue.splice(choice.index, 1)[0];
      message('Removed from queue: %s', removed.slice(0, 40));
    }
    pruneAttachments(b);
    scheduleRedraw(b);
  } catch (e) {
    // User cancelled
  }
});

/** Parse a Markdown link URL from an agent buffer into { kind: 'external' | 'file' | 'unsupported', ... }. */
export function parseAgentLink(url, cwd = null) {
  if (!url) return null;
  if (/^(https?|mailto):/i.test(url)) return { kind: 'external', url };
  let raw = url;
  let line = 0;
  let col = 0;
  const hashIdx = raw.indexOf('#');
  if (hashIdx >= 0) {
    const frag = raw.slice(hashIdx + 1);
    raw = raw.slice(0, hashIdx);
    const lm = /^L(\d+)(?:-L?\d+)?$/i.exec(frag);
    if (lm) line = Math.max(0, Number(lm[1]) - 1);
  }
  try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
  const isFileUrl = /^file:\/\//i.test(raw);
  const hasOtherScheme = !isFileUrl && /^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z]:[\\/]/i.test(raw);
  if (hasOtherScheme) return { kind: 'unsupported', url };
  let path = raw.replace(/^file:\/\//i, '');
  if (/^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
  if (!line) {
    const colon = /:(\d+)(?::(\d+))?$/.exec(path);
    if (colon) {
      path = path.slice(0, colon.index);
      line = Math.max(0, Number(colon[1]) - 1);
      col = colon[2] ? Math.max(0, Number(colon[2]) - 1) : 0;
    }
  }
  path = expandFileName(path.replace(/\\/g, '/'), cwd ? asDirectory(cwd) : undefined);
  return { kind: 'file', path, line, col };
}

/** Open a link from an agent buffer (web/mail externally; file/relative paths in another window). */
export async function openAgentLink(b, url) {
  const target = parseAgentLink(url, b?.agent?.cwd ?? null);
  if (!target) return;
  if (target.kind === 'external') return openExternal(target.url);
  if (target.kind === 'unsupported') throw userError(`Not opening ${target.url}`);
  const { openFile } = await import('../commands/files.js');
  const fb = await openFile(target.path, { otherWindow: true });
  if (fb && target.line) {
    const pos = fb.offsetAt(Math.min(target.line, fb.lineCount - 1), target.col);
    fb.point.set(pos);
    for (const w of windowList()) if (w.buffer === fb) w.point.set(pos);
  }
  return fb;
}

defcommand('agent-return', { doc: 'RET: send when in the input; on a link or tool line, open it.' }, async () => {
  const b = requireAgent();
  if (b.point.pos >= b.readOnlyBefore.pos) return agentSend(b);
  const m = b.agent.meta[b.lineAt()];
  const item = m?.item;
  if (item?.type === 'thought') return call('agent-toggle-thought');
  if (item?.type === 'app' && item.app && !item.app.dead) return openAgentAppStandalone(item.app, { otherWindow: true });
  if (item?.type === 'plan-doc' && item.markdown) return openPlanBuffer(item, { cwd: b.agent.cwd, agentBuffer: b, otherWindow: true });
  if (item?.type === 'draw' && item.diagram?.drawBuf?.live) return displayBuffer(item.diagram.drawBuf, { otherWindow: true });
  const col = b.posAt(b.point.pos).col;
  const link = m?.decos?.find((d) => d.url && d.from <= col && col < d.to);
  if (link) return openAgentLink(b, link.url);
  const loc = item?.locations?.[0];
  if (loc?.path) {
    const { openFile } = await import('../commands/files.js');
    const fb = await openFile(loc.path, { otherWindow: true });
    if (loc.line) fb.point.set(fb.offsetAt(loc.line - 1, 0));
    return;
  }
  if (isFoldable(item)) return call('agent-toggle-thought'); // a tool call without a file
  b.point.set(b.length);
});

/** The thinking or command section at point, if any. */
function foldAtPoint(b) {
  const item = b.agent.meta[b.lineAt()]?.item;
  return isFoldable(item) ? item : null;
}

/** Redraw and put point on the item's first line (its body may have just disappeared). */
function redrawAt(b, item) {
  redraw(b);
  const line = b.agent.meta.findIndex((m) => m?.item === item);
  if (line >= 0) b.point.set(b.offsetAt(line, 0));
}

defcommand('agent-open-markdown', { doc: 'Pop the Markdown section at point (or the latest one) out into its own Markdown viewer buffer (C-c o, SPC a o).' }, () => {
  const b = requireAgent();
  const a = b.agent;
  const atPoint = b.point.pos < b.readOnlyBefore.pos ? a.meta[b.lineAt()]?.item : null;
  if (atPoint?.type === 'plan-doc' && atPoint.markdown) {
    return openPlanBuffer(atPoint, { cwd: a.cwd, agentBuffer: b, otherWindow: true });
  }
  if (atPoint?.type === 'assistant' && atPoint.text?.trim()) {
    return openMarkdownBuffer(atPoint, { cwd: a.cwd, agentBuffer: b, otherWindow: true, prefix: 'markdown' });
  }
  if (atPoint?.type === 'draw' && atPoint.diagram?.drawBuf?.live) {
    return displayBuffer(atPoint.diagram.drawBuf, { otherWindow: true });
  }
  if (atPoint?.type === 'app' && atPoint.app && !atPoint.app.dead) {
    return openAgentAppStandalone(atPoint.app, { otherWindow: true });
  }
  const latest = [...a.items].reverse().find((it) => (it.type === 'plan-doc' && it.markdown) || (it.type === 'assistant' && it.text?.trim()));
  if (!latest) throw userError('No Markdown section in this conversation');
  if (latest.type === 'plan-doc') return openPlanBuffer(latest, { cwd: a.cwd, agentBuffer: b, otherWindow: true });
  return openMarkdownBuffer(latest, { cwd: a.cwd, agentBuffer: b, otherWindow: true, prefix: 'markdown' });
});

defcommand('agent-toggle-thought', { doc: 'Expand or collapse the thinking or command section at point (TAB).' }, () => {
  const b = requireAgent();
  const item = foldAtPoint(b);
  if (!item) { message('No thinking or command section here (move onto one, or S-TAB for all)'); return; }
  toggleFold(b, item);
});

function toggleFold(b, item) {
  item.collapsed = !isCollapsed(b, item);
  if (item.type === 'app' && item.app) item.app.collapsed = item.collapsed;
  if (item.type === 'draw' && item.diagram) item.diagram.collapsed = item.collapsed;
  redrawAt(b, item);
}

defcommand('agent-tab', { doc: 'TAB: move to the next table cell or toggle the section at point in the transcript; indent in the input.' }, () => {
  const b = requireAgent();
  if (b.point.pos < b.readOnlyBefore.pos) return call('agent-tab-normal');
  return call('indent-for-tab-command');
});

// ---------------------------------------------------------------------------
// Table navigation & cell selection

/** Collect the contiguous line span and logical rows of the table at `line`. */
function tableBoundsAt(meta, line) {
  const target = meta[line];
  if (!target?.table) return null;
  const { item, table } = target;
  const matches = (l) => meta[l]?.item === item && meta[l]?.table?.id === table.id;
  let start = line;
  while (start > 0 && matches(start - 1)) start--;
  let end = line;
  while (end + 1 < meta.length && matches(end + 1)) end++;
  const rows = [];
  for (let l = start; l <= end; l++) {
    const t = meta[l].table;
    if (t.kind === 'row' && t.rowLine === 0) {
      rows.push([l, Math.min(end, l + t.rowEndOffset)]);
    }
  }
  return { start, end, rows, colCount: table.colCount };
}

function columnIndexAt(cols, col) {
  if (!cols?.length) return 0;
  for (let k = 0; k < cols.length; k++) {
    if (col <= cols[k].innerTo) return k;
  }
  return cols.length - 1;
}

/**
 * Inspect the table cell under `pos` (default: point), or null outside a rendered table.
 * Returns { start, end, rows, colCount, rowIndex, rowStart, rowEnd, colIndex, onBorder }.
 */
export function tableCellAt(b, pos = b.point.pos) {
  const meta = b.agent?.meta;
  if (!meta?.length) return null;
  const { line, col } = b.posAt(pos);
  const t = meta[line]?.table;
  if (!t) return null;
  const bounds = tableBoundsAt(meta, line);
  if (!bounds?.rows.length) return null;
  if (t.kind === 'row') {
    const rowStart = line + t.rowStartOffset;
    const rowEnd = Math.min(bounds.end, line + t.rowEndOffset);
    const rowIndex = bounds.rows.findIndex(([s]) => s === rowStart);
    if (rowIndex < 0) return null;
    return {
      ...bounds,
      rowIndex,
      rowStart,
      rowEnd,
      colIndex: columnIndexAt(t.cols, col),
      onBorder: false,
    };
  }
  // On a horizontal border line: pick nearest row below, else last row above.
  let rowIndex = bounds.rows.findIndex(([s]) => s > line);
  if (rowIndex < 0) rowIndex = bounds.rows.length - 1;
  const [rowStart, rowEnd] = bounds.rows[rowIndex];
  const rowCols = meta[rowStart].table.cols;
  return {
    ...bounds,
    rowIndex,
    rowStart,
    rowEnd,
    colIndex: columnIndexAt(rowCols, col),
    onBorder: true,
  };
}

/** UTF-16 offset of the last character whose visual end column is <= `endV`. */
function colAtVisualEnd(lineText, endV, tw) {
  let v = 0;
  let i = 0;
  let last = 0;
  while (i < lineText.length) {
    const c = lineText.charCodeAt(i);
    let w;
    let step = 1;
    if (c === 9) w = tw - (v % tw);
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < lineText.length) { w = charWidth(lineText.codePointAt(i)); step = 2; }
    else w = charWidth(c);
    if (v + w > endV) break;
    last = i;
    v += w;
    i += step;
  }
  return last;
}

function makeBlockRange(b, startLine, endLine, startV, endV) {
  const tw = getVarOr('tab-width', 4, b);
  const anchor = b.offsetAt(startLine, columnForVisual(b.lineText(startLine), startV, tw));
  const endCol = endV > startV ? colAtVisualEnd(b.lineText(endLine), endV, tw) : columnForVisual(b.lineText(endLine), startV, tw);
  const point = b.offsetAt(endLine, endCol);
  const from = b.offsetAt(startLine, columnForVisual(b.lineText(startLine), startV, tw));
  const to = b.offsetAt(endLine, columnForVisual(b.lineText(endLine), endV, tw));
  return { type: 'block', startLine, endLine, startV, endV, from, to, anchor, point };
}

/**
 * Range for the table cell at `pos`.
 * - inner = true: trimmed text (char range on one line, tight block range when wrapped across lines)
 * - inner = false: full padded cell box between vertical borders across the logical row
 */
export function tableCellRange(b, pos = b.point.pos, inner = true) {
  const cell = tableCellAt(b, pos);
  if (!cell) return null;
  const meta = b.agent.meta;
  const tw = getVarOr('tab-width', 4, b);
  const { rowStart, rowEnd, colIndex } = cell;

  if (!inner) {
    if (rowStart === rowEnd) {
      const c = meta[rowStart].table.cols[colIndex];
      return { type: 'char', from: b.offsetAt(rowStart, c.innerFrom), to: b.offsetAt(rowStart, c.innerTo) };
    }
    const c0 = meta[rowStart].table.cols[colIndex];
    const startV = visualColumn(b.lineText(rowStart), c0.innerFrom, tw);
    const endV = visualColumn(b.lineText(rowStart), c0.innerTo, tw);
    return makeBlockRange(b, rowStart, rowEnd, startV, endV);
  }

  const textLines = [];
  for (let l = rowStart; l <= rowEnd; l++) {
    const c = meta[l]?.table?.cols?.[colIndex];
    if (c && c.textTo > c.textFrom) textLines.push({ line: l, col: c });
  }
  if (!textLines.length) {
    const c = meta[rowStart].table.cols[colIndex];
    const fromCol = c.contentTo > c.contentFrom ? c.contentFrom : c.innerFrom;
    const toCol = c.contentTo > c.contentFrom ? c.contentTo : c.innerTo;
    return { type: 'char', from: b.offsetAt(rowStart, fromCol), to: b.offsetAt(rowStart, toCol) };
  }
  if (textLines.length === 1) {
    const { line, col } = textLines[0];
    return { type: 'char', from: b.offsetAt(line, col.textFrom), to: b.offsetAt(line, col.textTo) };
  }
  let startV = Infinity;
  let endV = 0;
  for (const { line, col } of textLines) {
    const lt = b.lineText(line);
    startV = Math.min(startV, visualColumn(lt, col.textFrom, tw));
    endV = Math.max(endV, visualColumn(lt, col.textTo, tw));
  }
  return makeBlockRange(b, textLines[0].line, textLines.at(-1).line, startV, endV);
}

/** Clean, unwrapped text of the logical table cell at `pos`. */
export function tableCellText(b, pos = b.point.pos) {
  const cell = tableCellAt(b, pos);
  if (!cell) return null;
  const meta = b.agent.meta;
  const parts = [];
  for (let l = cell.rowStart; l <= cell.rowEnd; l++) {
    const c = meta[l]?.table?.cols?.[cell.colIndex];
    if (c && c.textTo > c.textFrom) parts.push(b.lineText(l).slice(c.textFrom, c.textTo));
  }
  return parts.join(' ');
}

/** Target offset moving `delta * count` cells (wrapping within the table), or null outside a table. */
export function moveTableCell(b, delta, count = 1) {
  const cell = tableCellAt(b);
  if (!cell) return null;
  const total = cell.rows.length * cell.colCount;
  if (!total) return null;
  let next;
  if (cell.onBorder) {
    const line = b.lineAt();
    if (delta > 0) {
      const below = cell.rows.findIndex(([s]) => s > line);
      const targetRow = below >= 0 ? below : 0;
      next = targetRow * cell.colCount + Math.max(0, count - 1);
    } else {
      let above = -1;
      for (let i = cell.rows.length - 1; i >= 0; i--) {
        if (cell.rows[i][1] < line) { above = i; break; }
      }
      const targetRow = above >= 0 ? above : cell.rows.length - 1;
      next = (targetRow + 1) * cell.colCount - 1 - Math.max(0, count - 1);
    }
    next = ((next % total) + total) % total;
  } else {
    const curIdx = cell.rowIndex * cell.colCount + cell.colIndex;
    next = (((curIdx + delta * count) % total) + total) % total;
  }
  const targetRow = Math.floor(next / cell.colCount);
  const targetCol = next % cell.colCount;
  const targetLine = cell.rows[targetRow][0];
  const c = b.agent.meta[targetLine].table.cols[targetCol];
  return b.offsetAt(targetLine, c.textFrom);
}

/** Target offset moving `delta * count` logical rows in the same column, or null at edges / outside a table. */
export function moveTableRow(b, delta, count = 1) {
  const cell = tableCellAt(b);
  if (!cell) return null;
  const targetRow = Math.max(0, Math.min(cell.rows.length - 1, cell.rowIndex + delta * count));
  if (targetRow === cell.rowIndex && !cell.onBorder) return null;
  const targetLine = cell.rows[targetRow][0];
  const c = b.agent.meta[targetLine].table.cols[cell.colIndex];
  return b.offsetAt(targetLine, c.textFrom);
}

deftextobject('agent-inner-table-cell', { doc: 'Inner Markdown table cell text (ic).' }, (_count, { buf, start }) => tableCellRange(buf, start, true));
deftextobject('agent-a-table-cell', { doc: 'Full Markdown table cell slot between vertical borders (ac).' }, (_count, { buf, start }) => tableCellRange(buf, start, false));

defmotion('agent-table-next-cell', { type: 'exclusive', doc: 'Jump to the next table cell (TAB / ]c).' }, (count, { buf }) => moveTableCell(buf, 1, count ?? 1));
defmotion('agent-table-prev-cell', { type: 'exclusive', doc: 'Jump to the previous table cell (S-TAB / [c).' }, (count, { buf }) => moveTableCell(buf, -1, count ?? 1));
defmotion('agent-table-next-row', { type: 'exclusive', doc: 'Jump to the same column in the next logical table row (]r).' }, (count, { buf }) => moveTableRow(buf, 1, count ?? 1));
defmotion('agent-table-prev-row', { type: 'exclusive', doc: 'Jump to the same column in the previous logical table row ([r).' }, (count, { buf }) => moveTableRow(buf, -1, count ?? 1));

defcommand('agent-table-select-cell', { doc: 'Visually select the entire table cell at point.' }, () => {
  const b = requireAgent();
  const r = tableCellRange(b, b.point.pos, true);
  if (!r) throw userError('Not in a table');
  if (r.type === 'block') {
    enterVisual(b, 'block', r.anchor);
    const v = vimState(b).visual;
    v.toEol = false;
    b.goto(r.point);
    updateVisualOverlays(b);
  } else {
    enterVisual(b, 'char', r.from);
    b.goto(Math.max(r.from, r.to - 1));
    updateVisualOverlays(b);
  }
});

defcommand('agent-table-copy-cell', { doc: 'Copy the unwrapped text of the table cell at point.' }, () => {
  const b = requireAgent();
  const text = tableCellText(b, b.point.pos);
  if (text === null) throw userError('Not in a table');
  storeRegister('"', text, 'char', 'yank');
  message('Copied cell: %s', text.length > 60 ? `${text.slice(0, 59)}…` : text);
});

defcommand('agent-tab-normal', { doc: 'TAB in agent normal mode: next table cell inside a table, otherwise toggle the section at point.' }, () => {
  const b = requireAgent();
  if (tableCellAt(b)) return call('agent-table-next-cell');
  return call('agent-toggle-thought');
});

defcommand('agent-backtab-normal', { doc: 'S-TAB in agent normal mode: previous table cell inside a table, otherwise toggle all sections.' }, () => {
  const b = requireAgent();
  if (tableCellAt(b)) return call('agent-table-prev-cell');
  return call('agent-toggle-all-thoughts');
});

// Clicking a link opens it (web/mail in the system app; file:// and paths in Polymer).
// Waits for mouseup so dragging across a link selects text instead of opening it.
addHook('mouse-set-point-hook', function agentClickLink(win, off) {
  const b = win.buffer;
  if (!b?.agent || !b.readOnlyBefore || off >= b.readOnlyBefore.pos) return;
  const { line, col } = b.posAt(off);
  const link = b.agent.meta[line]?.decos?.find((d) => d.url && !d.picture && d.from <= col && col < d.to);
  if (!link) return;
  if (typeof document === 'undefined') {
    openAgentLink(b, link.url).catch((e) => message('%s', e.message ?? e));
    return;
  }
  const onUp = () => {
    document.removeEventListener('mouseup', onUp);
    if (win.buffer === b && b.point.pos === off) {
      openAgentLink(b, link.url).catch((e) => message('%s', e.message ?? e));
    }
  };
  document.addEventListener('mouseup', onUp);
});

// Clicking the ▾/▸ marker of a thinking or command section toggles it.
addHook('mouse-set-point-hook', function agentClickFold(win, off) {
  const b = win.buffer;
  if (!b?.agent || off >= b.readOnlyBefore.pos) return;
  const { line, col } = b.posAt(off);
  const m = b.agent.meta[line];
  if (col > 1 || !isFoldable(m?.item) || b.agent.meta.findIndex((x) => x?.item === m.item) !== line) return;
  toggleFold(b, m.item);
});

defcommand('agent-toggle-all-thoughts', { doc: 'Collapse all thinking and command sections, or expand them all if they are all collapsed (S-TAB).' }, () => {
  const b = requireAgent();
  const folds = b.agent.items.filter(isFoldable);
  if (!folds.length) return;
  const collapse = folds.some((f) => !isCollapsed(b, f));
  for (const f of folds) f.collapsed = collapse;
  redrawAt(b, foldAtPoint(b) ?? folds.at(-1));
  message(collapse ? 'Sections collapsed' : 'Sections expanded');
});

defcommand('agent-newline', { doc: 'Insert a newline in the input (S-RET, C-j).' }, () => {
  const b = requireAgent();
  if (b.point.pos < b.readOnlyBefore.pos) b.point.set(b.length);
  b.insert('\n');
});

defcommand('agent-cancel', { doc: 'Cancel the agent\'s current turn (C-c C-k).' }, async () => {
  const b = requireAgent();
  if (!b.agent.busy) return message('Nothing to cancel');
  await b.agent.client.cancel(b.agent.sessionId);
  message('Cancelling…');
});

defcommand('agent-set-mode', { doc: 'Change the session mode, e.g. plan or accept edits (C-c m).' }, async () => {
  const b = requireAgent();
  const modes = b.agent.modes?.availableModes;
  if (!modes?.length) throw userError(`${b.agent.label} has no modes`);
  const id = await completingRead('Mode: ', modes.map((m) => ({ label: m.name, value: m.id, annotation: `${m.id === b.agent.currentMode ? 'current  ' : ''}${m.description ?? ''}` })));
  await b.agent.client.setMode(b.agent.sessionId, id);
  b.agent.currentMode = id;
  scheduleRedraw(b);
});

defcommand('select-effort', { doc: 'Set the agent\'s effort level (how hard it thinks), as Claude Code\'s /model does.' }, async () => {
  const b = requireAgent();
  const a = b.agent;
  if (!a.sessionId) throw userError('No active session');
  const opt = a.effortOption;
  if (!opt) throw userError('This agent/model has no effort setting');
  const choices = flatChoices(opt).map((o) => ({
    label: o.name ?? o.value,
    value: o.value,
    annotation: `${o.value === opt.currentValue ? 'current  ' : ''}${o.description ?? ''}`,
  }));
  const value = await completingRead('Effort: ', choices);
  const res = await a.client.setConfigOption(a.sessionId, opt.id, value);
  if (res?.configOptions) applyConfigOptions(a, res.configOptions);
  else opt.currentValue = value;
  scheduleRedraw(b);
  message('Effort set to: %s', choices.find((c) => c.value === value)?.label ?? value);
});

defcommand('select-model', { doc: 'Change the AI model used by the agent.' }, async () => {
  const b = requireAgent();
  if (!b.agent.sessionId) throw userError('No active session');
  const models = modelsFor(b);
  if (Object.keys(models).length === 0) throw userError('The agent reported no models');
  
  const current = b.agent.currentModel;
  const choices = Object.entries(models).map(([id, info]) => ({
    label: info.label || id,
    value: id,
    annotation: `${id === current ? 'current  ' : ''}${info.description || ''}`,
  }));
  
  const modelId = await completingRead('Model: ', choices);
  
  try {
    await setAgentModel(b.agent, modelId);
    b.agent.currentModel = modelId;
    scheduleRedraw(b);
    message('Model changed to: %s', models[modelId]?.label || modelId);
  } catch (e) {
    // If the protocol doesn't support model switching, just update locally
    if (e.code === -32601) {
      b.agent.currentModel = modelId;
      scheduleRedraw(b);
      message('Model preference set to: %s (may take effect on next session)', models[modelId]?.label || modelId);
    } else {
      throw e;
    }
  }
});

defcommand('agent-new-session', { doc: 'Start a fresh conversation in this buffer.' }, async () => {
  const b = requireAgent();
  if (b.agent.busy) await b.agent.client.cancel(b.agent.sessionId).catch(() => {});
  finishForm(b, { action: 'cancel' });
  await saveTranscript(b).catch(() => {});
  b.agent.transcript = null; // the next conversation gets its own file
  releaseImages(b.agent);
  disposeAllAgentApps(b);
  disposeAllAgentDiagrams(b);
  b.agent.items = [];
  b.agent.attachments = [];
  b.agent.tokens = { input: 0, output: 0 };
  b.agent.subagentEvents?.clear();
  b.agent.status = 'new session…';
  redraw(b);
  await newSession(b);
});

export function terminalAuthLaunch(def = {}, method = {}) {
  const args = [...(def.args ?? []), ...(method.args ?? [])];
  const env = { ...(def.env ?? {}) };
  if (Array.isArray(method.env)) {
    for (const entry of method.env) {
      if (entry?.name !== undefined) env[entry.name] = entry.value;
    }
  } else if (method.env && typeof method.env === 'object') {
    Object.assign(env, method.env);
  }
  return { command: def.command, args, env: Object.keys(env).length ? env : undefined };
}

async function restartAgent(b) {
  await b.agent.client?.kill();
  b.agent.dead = false;
  b.agent.busy = false;
  b.agent.items.push({ type: 'info', text: '[restarting…]' });
  await startSession(b).catch((e) => {
    b.agent.items.push({ type: 'error', text: `Could not start: ${e.message ?? e}` });
    const why = stderrTail(b);
    if (why) b.agent.items.push({ type: 'info', text: `The agent said:\n${why}` });
    scheduleRedraw(b);
  });
}

async function authenticateInTerminal(b, method) {
  const { openTerminal } = await import('../terminal/term.js');
  const launch = terminalAuthLaunch(b.agent.def, method);
  const termBuf = await openTerminal({
    name: `*${b.agent.label} login*`,
    command: launch.command,
    args: launch.args,
    cwd: b.agent.cwd,
    env: launch.env,
    otherWindow: true,
  });
  const cleanup = () => {
    removeHook('term-exit-hook', onExit);
    removeHook('kill-buffer-hook', onKill);
  };
  const onExit = (buf, code) => {
    if (buf !== termBuf) return;
    cleanup();
    if (code === 0 && b.live) {
      message('Authenticated; restarting %s…', b.agent.label);
      restartAgent(b);
    } else if (code !== 0) {
      message('Authentication terminal exited with code %s', code ?? 'signal');
    }
  };
  const onKill = (buf) => {
    if (buf === termBuf) cleanup();
  };
  addHook('term-exit-hook', onExit);
  addHook('kill-buffer-hook', onKill);
  message('Complete login in %s; %s will restart when it exits.', termBuf.name, b.agent.label);
}

defcommand('agent-restart', { doc: 'Restart the agent process and start a new session.' }, async () => {
  const b = requireAgent();
  await restartAgent(b);
});

defcommand('agent-authenticate', { doc: 'Choose an authentication method offered by the agent.' }, async () => {
  const b = requireAgent();
  const methods = b.agent.client?.authMethods ?? [];
  if (!methods.length) throw userError('The agent offers no authentication methods');
  const id = await completingRead('Authenticate with: ', methods.map((m) => ({ label: m.name ?? m.id, value: m.id, annotation: m.description ?? '' })));
  const method = methods.find((m) => m.id === id);
  if (method?.type === 'terminal') {
    await authenticateInTerminal(b, method);
    return;
  }
  await b.agent.client.authenticate(id);
  message('Authenticated; starting a session…');
  await newSession(b);
});

defcommand('agent-slash-command', { doc: 'Insert one of the agent\'s slash commands into the input.' }, async () => {
  const b = requireAgent();
  const cmds = b.agent.commands ?? [];
  if (!cmds.length) throw userError('The agent has not advertised any commands');
  const name = await completingRead('Command: ', cmds.map((c) => ({ label: `/${c.name}`, value: c.name, annotation: c.description ?? '' })));
  b.point.set(b.length);
  b.insert(`/${name} `);
  await call('vim-insert');
});

/** From any buffer: put a reference to the file (and selection) into the agent's input. */
defcommand('agent-add-context', { doc: 'Add the current file (and selected lines) to the agent\'s input as an @mention (SPC a f).' }, async () => {
  const src = currentBuffer();
  if (!src.file) throw userError('Buffer is not visiting a file');
  let range = '';
  if (src.state === 'visual' && src.vim?.visual) {
    const { visualRange, exitVisual } = await import('../vim/core.js');
    const r = visualRange(src);
    exitVisual(src);
    const l1 = src.lineAt(r.from) + 1;
    const l2 = src.lineAt(Math.max(r.from, r.to - 1)) + 1;
    range = l1 === l2 ? ` (line ${l1})` : ` (lines ${l1}-${l2})`;
  }
  const b = await openAgent({ display: false });
  displayBuffer(b, { otherWindow: true });
  b.point.set(b.length);
  b.insert(`${mentionFor(b, src.file)}${range} `);
  b.state = 'insert';
  b.touch();
});

// i/a/I/A/o/O in the transcript jump to the end of the input (and just insert there);
// in the input they behave as usual.
for (const [key, cmd] of [['i', 'vim-insert'], ['a', 'vim-append'], ['I', 'vim-insert-line'], ['A', 'vim-append-line'], ['o', 'vim-open-below'], ['O', 'vim-open-above']]) {
  defcommand(`agent-${cmd}`, { doc: `${cmd}, jumping to the input first when the cursor is in the transcript.` }, () => {
    const b = requireAgent();
    if (b.point.pos < b.readOnlyBefore.pos) {
      b.point.set(b.length);
      return call('vim-insert');
    }
    return call(cmd);
  });
  defineKey({ keymaps: 'agent-mode-map', states: 'normal' }, { [key]: `agent-${cmd}` });
}

addHook('kill-buffer-hook', function agentStop(b) {
  if (!b.agent) return;
  saveTranscript(b).catch(() => {});
  if (b.agent.client) b.agent.client.kill();
  disposeAllAgentApps(b);
  disposeAllAgentDiagrams(b);
  releaseImages(b.agent);
});

// ---------------------------------------------------------------------------
// Transcripts (Markdown in <cwd>/.polymer/agent/)

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
const fence = (text, lang = '') => {
  // A fence longer than any backtick run inside the text.
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const f = '`'.repeat(longest + 1);
  return `${f}${lang}\n${text.replace(/\n+$/, '')}\n${f}`;
};

/** The conversation as Markdown. */
export function transcriptMarkdown(b) {
  const a = b.agent;
  const out = [`# ${a.label} — ${abbreviateFileName(a.cwd)}`, ''];
  const started = a.transcript?.startedAt ?? new Date();
  out.push(`Started ${started.toLocaleString()}${a.sessionId ? ` · session \`${a.sessionId}\`` : ''}`, '');
  const STATUS = { pending: '…', in_progress: '⟳', completed: '✓', failed: '✗' };
  for (const item of a.items) {
    if (item.type === 'user') {
      out.push('## You', '', item.text, '');
      if (item.images?.length) out.push(`_[${item.images.length} image${item.images.length === 1 ? '' : 's'} attached]_`, '');
    } else if (item.type === 'image') {
      out.push(`_[image${item.uri ? `: ${item.uri}` : ''}]_`, '');
    } else if (item.type === 'video' || item.type === 'audio') {
      out.push(`_[${item.type}${item.uri ? `: ${item.uri}` : ''}]_`, '');
    } else if (item.type === 'assistant') {
      out.push(`## ${a.label}`, '', item.text.replace(/\n+$/, ''), '');
    } else if (item.type === 'thought') {
      out.push(item.text.replace(/\n+$/, '').split('\n').map((l) => `> _${l || ' '}_`).join('\n'), '');
    } else if (item.type === 'tool') {
      const loc = item.locations?.[0]?.path ? ` — \`${abbreviateFileName(item.locations[0].path)}${item.locations[0].line ? `:${item.locations[0].line}` : ''}\`` : '';
      out.push(`**${STATUS[item.status] ?? '•'} ${item.title ?? item.kind ?? 'tool'}**${loc}`, '');
      for (const c of item.content ?? []) {
        if (c.type === 'diff') {
          out.push(`\`${abbreviateFileName(c.path ?? '')}\``, '', fence(diffLines(c.oldText, c.newText).join('\n'), 'diff'), '');
        } else if (c.type === 'content') {
          const t = blockText(c.content);
          if (t.trim()) out.push(fence(t), '');
        } else if (c.type === 'terminal') {
          const t = a.client?.terminals.get(c.terminalId);
          if (t) {
            const lines = t.output.replace(/\n+$/, '').split('\n');
            const shown = lines.length > 200 ? [...lines.slice(-200)] : lines;
            out.push(fence(`$ ${t.command}\n${shown.join('\n')}${t.exit ? `\n[exit ${t.exit.exitCode ?? t.exit.signal}]` : ''}`, 'console'), '');
          }
        }
      }
    } else if (item.type === 'plan') {
      out.push('### Plan', '', ...item.entries.map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}${e.status === 'in_progress' ? ' _(in progress)_' : ''}`), '');
    } else if (item.type === 'command-output') {
      out.push(fence(item.text), '');
    } else if (item.type === 'app' && item.app) {
      out.push(`_[interactive app: ${item.app.title} (${item.app.id})]_`, '');
    } else if (item.type === 'plan-doc' && item.markdown) {
      out.push(`### ${item.title || 'Plan'}`, '', item.markdown, '');
    } else if (item.type === 'draw' && item.diagram) {
      const count = item.diagram.drawBuf?.draw?.scene?.elements?.length ?? 0;
      out.push(`_[draw-mode diagram: ${item.diagram.title} (${count} elements)]_`, '');
    } else if (item.type === 'info' || item.type === 'error') {
      out.push(`_${item.text}_`, '');
    }
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

const transcriptDir = (b) => asDirectory(expandFileName(getVarOr('agent-transcript-directory', '.polymer/agent/', b), asDirectory(b.agent.cwd)));

/** Write the transcript now (only once the conversation has a message). Returns the path. */
export async function saveTranscript(b) {
  const a = b.agent;
  if (!a || !getVarOr('agent-save-transcripts', true, b)) return null;
  clearTimeout(a.saveTimer);
  if (!a.items.some((i) => i.type === 'user')) return null;
  if (!a.transcript) {
    const startedAt = new Date();
    a.transcript = { startedAt, path: `${transcriptDir(b)}${stamp(startedAt)}-${a.name}.md` };
  }
  await makeDirectory(transcriptDir(b));
  await writeTextFile(a.transcript.path, transcriptMarkdown(b), false);
  runHooks('agent-transcript-saved-hook', b, a.transcript.path);
  return a.transcript.path;
}

function scheduleTranscriptSave(b) {
  const a = b.agent;
  if (!a || !getVarOr('agent-save-transcripts', true, b)) return;
  clearTimeout(a.saveTimer);
  a.saveTimer = setTimeout(() => saveTranscript(b).catch(() => {}), getVarOr('agent-transcript-save-delay', 2000, b));
}

defcommand('agent-open-transcript', { doc: 'Open this conversation\'s saved transcript (SPC a t).' }, async () => {
  const b = requireAgent();
  const path = await saveTranscript(b);
  if (!path) throw userError('Nothing to save yet');
  const { openFile } = await import('../commands/files.js');
  return openFile(path, { otherWindow: true });
});

defcommand('agent-browse-transcripts', { doc: 'Open a saved transcript from this project (SPC a T).' }, async () => {
  const b = currentBuffer();
  const cwd = b.agent?.cwd ?? await projectRoot();
  const dir = asDirectory(expandFileName(getVarOr('agent-transcript-directory', '.polymer/agent/', b), asDirectory(cwd)));
  let entries = [];
  try { entries = (await listDirectory(dir)).filter((e) => !e.isDir && e.name.endsWith('.md')); } catch { /* none yet */ }
  if (!entries.length) throw userError(`No transcripts in ${abbreviateFileName(dir)}`);
  const names = entries.map((e) => e.name).sort().reverse(); // newest first
  const name = await completingRead('Transcript: ', names);
  const { openFile } = await import('../commands/files.js');
  return openFile(dir + name);
});

/** Kill agent processes left over from before a webview reload (their state is gone). */
export async function killOrphanAgents() {
  if (!isTauri) return;
  for (const p of (await invoke('proc_list')) ?? []) {
    if (p.tag === 'acp' || p.tag === 'acp-terminal') await invoke('proc_kill', { id: p.id }).catch(() => {});
  }
}

defcommand('agent-set-font', { doc: 'Choose the prose font for agent buffers (code blocks stay monospaced).' }, async () => {
  const choices = [
    { label: 'Prose (System UI)', value: 'prose', annotation: 'readable sans-serif, monospace code blocks (default)' },
    { label: 'Serif', value: 'serif', annotation: 'Georgia / Palatino, monospace code blocks' },
    { label: 'Monospace (Editor font)', value: 'mono', annotation: 'same font as code buffers' },
    { label: 'Custom CSS font-family…', value: '__custom__', annotation: 'enter any CSS font-family' },
    { label: 'Reset to defaults', value: '__reset__', annotation: 'clear all agent-font overrides' },
  ];
  const pick = await completingRead('Agent font: ', choices);
  if (pick === '__reset__') {
    setAgentFont(null);
    message('Agent font reset to defaults');
    return;
  }
  if (pick === '__custom__') {
    const custom = await readString('Agent font CSS font-family: ');
    if (!custom || !custom.trim()) return;
    setAgentFont({ family: custom.trim() });
    message('Agent font set to %s', custom.trim());
    return;
  }
  setAgentFont({ family: pick });
  message('Agent font set to %s', pick);
});

defcommand('agent-toggle-table-style', { doc: 'Toggle Markdown table rendering in agent buffers between styled UI grids ("ui") and ASCII boxes ("box").' }, () => {
  const cur = getVarOr('agent-table-style', 'ui', null);
  const next = cur === 'ui' ? 'box' : 'ui';
  setq('agent-table-style', next, null);
  message('Agent table style: %s', next === 'ui' ? 'UI grid' : 'ASCII box');
});

defcommand('agent-toggle-diff-style', { doc: 'Toggle diff rendering in expanded edit tool calls between side-by-side ("side-by-side") and unified ("unified").' }, () => {
  const cur = getVarOr('agent-diff-style', 'side-by-side', null);
  const next = cur === 'side-by-side' ? 'unified' : 'side-by-side';
  setq('agent-diff-style', next, null);
  message('Agent diff style: %s', next === 'side-by-side' ? 'side-by-side' : 'unified');
});

// ---------------------------------------------------------------------------
// Keys

defineKey({ keymaps: 'agent-mode-map', states: 'insert' }, {
  'TAB': 'agent-tab',
  'RET': 'agent-newline',
  'C-j': 'agent-newline',
});
defineKey({ keymaps: 'agent-mode-map', states: 'normal' }, {
  'RET': 'agent-return',
  'TAB': 'agent-tab-normal',
  'S-TAB': 'agent-backtab-normal',
  'z a': 'agent-toggle-thought',
  'z A': 'agent-toggle-all-thoughts',
});
defineKey({ keymaps: 'agent-mode-map', states: ['operator', 'visual'] }, {
  'i c': 'agent-inner-table-cell',
  'a c': 'agent-a-table-cell',
});
defineKey({ keymaps: 'agent-mode-map', states: ['normal', 'visual', 'operator'] }, {
  '] c': 'agent-table-next-cell',
  '[ c': 'agent-table-prev-cell',
  '] r': 'agent-table-next-row',
  '[ r': 'agent-table-prev-row',
});
defineKey({ keymaps: 'agent-mode-map', states: ['normal', 'insert'] }, {
  'C-c t': 'agent-toggle-thought',
  'C-c T': 'agent-toggle-all-thoughts',
  'C-c': { label: 'agent' },
  'C-c C-c': 'agent-send',
  'C-c C-k': 'agent-cancel',
  'C-c m': 'agent-set-mode',
  'C-c M': 'select-model',
  'C-c n': 'agent-new-session',
  'C-c /': 'agent-slash-command',
  'C-c o': 'agent-open-markdown',
  'C-c q': 'agent-view-queue',
  'C-c Q': 'agent-queue-prompt',
  'C-c v': 'select-effort',
});
defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'a': { label: 'agent' },
  'a a': 'agent',
  'a A': 'agent-select',
  'a s': 'select-agent',
  'a f': 'agent-add-context',
  'a m': 'agent-set-mode',
  'a M': 'select-model',
  'a n': 'agent-new-session',
  'a o': 'agent-open-markdown',
  'a r': 'agent-restart',
  'a t': 'agent-open-transcript',
  'a T': 'agent-browse-transcripts',
  'a v': 'select-effort',
  'a q': 'agent-view-queue',
  'a Q': 'agent-queue-prompt',
});

