// Commit graph (git-graph): a Git Graph style view of the history. Coloured lanes with
// curved merge and branch lines, branch and tag labels, then date, author and hash
// columns. Uncommitted changes show as a row above HEAD.
//
// It's a text buffer, so motions, search and yanking work as usual. The graph is an SVG
// per row drawn over blank columns at the start of each line (an { svg } decoration).

import { defcommand, defvar, getVarOr, call } from '../core/registry.js';
import { defineMajorMode, setMajorMode } from '../core/modes.js';
import { getBufferCreate, currentBuffer } from '../core/buffer.js';
import { selectedWindow, setWindowBuffer } from '../core/window.js';
import { viewMetrics } from '../core/view.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { basename } from '../core/files.js';
import { runGit, repoRoot } from './git.js';
import { currentDir } from './status.js';
import { layoutGraph } from './graph-layout.js';

defvar('git-graph-max', 500, { doc: 'Commits shown by git-graph.' });
defvar('git-graph-all-branches', true, {
  doc: 'Whether git-graph starts out showing every branch, remote and tag (a toggles it) rather than only HEAD.',
});
defvar('git-graph-description-width', 80, { doc: 'Widest the description (labels and subject) column gets in git-graph.' });
defvar('git-graph-author-width', 20, { doc: 'Widest the author column gets in git-graph.' });

defineMajorMode('git-graph-mode', {
  parent: 'special-mode',
  lighter: 'Git Graph',
  doc: 'Commit graph of the repository. RET shows the commit at point, a toggles all branches, g r refreshes, q quits.',
});

const UNCOMMITTED = '*uncommitted*';
const userError = (msg) => new PolymerError('user-error', msg);

// ---------------------------------------------------------------------------
// Reading the history

/** Labels from git's %D: "HEAD -> main, origin/main, tag: v1". */
function parseRefs(d, remotes) {
  const out = [];
  for (const raw of d ? d.split(', ') : []) {
    if (raw.startsWith('tag: ')) out.push({ name: raw.slice(5), kind: 'tag' });
    else if (raw.startsWith('HEAD -> ')) out.push({ name: raw.slice(8), kind: 'branch', head: true });
    else if (raw === 'HEAD') out.push({ name: 'HEAD', kind: 'branch', head: true });
    else if (remotes.some((r) => raw.startsWith(`${r}/`))) {
      if (!raw.endsWith('/HEAD')) out.push({ name: raw, kind: 'remote' });
    } else out.push({ name: raw, kind: 'branch' });
  }
  return out;
}

async function readHistory(root, all) {
  const max = getVarOr('git-graph-max', 500);
  const [log, head, status, remotes] = await Promise.all([
    runGit(['log', '--date-order', `-n${max}`, '--date=format:%Y-%m-%d %H:%M',
      '--format=%H%x1f%P%x1f%an%x1f%ad%x1f%D%x1f%s',
      ...(all ? ['--branches', '--remotes', '--tags', 'HEAD'] : ['HEAD'])], { cwd: root, allowFail: true }),
    runGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root, allowFail: true }),
    runGit(['status', '--porcelain'], { cwd: root, allowFail: true }),
    runGit(['remote'], { cwd: root, allowFail: true }),
  ]);
  const remoteNames = remotes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const headHash = head.code === 0 ? head.stdout.trim() : null;
  const commits = [];
  if (log.code === 0) {
    for (const line of log.stdout.split('\n')) {
      if (!line) continue;
      const [hash, parents, author, date, refs, subject] = line.split('\x1f');
      commits.push({
        hash, parents: parents ? parents.split(' ') : [], author, date, subject: subject ?? '',
        refs: parseRefs(refs, remoteNames), head: hash === headHash,
      });
    }
  }
  const changes = status.stdout.split('\n').filter(Boolean).length;
  if (changes && headHash && commits.some((c) => c.head)) {
    commits.unshift({
      hash: UNCOMMITTED, parents: [headHash], dashed: true, author: '', date: '', refs: [],
      subject: `Uncommitted Changes (${changes})`,
    });
  }
  return commits;
}

// ---------------------------------------------------------------------------
// Rows of text

/** Cut segments [{ text, face }] down to `width` columns, ending in … when cut. */
function fitSegments(segs, width) {
  const out = [];
  let used = 0;
  for (const s of segs) {
    if (used + s.text.length <= width) { out.push(s); used += s.text.length; continue; }
    const room = width - used;
    if (room > 0) out.push({ ...s, text: `${s.text.slice(0, Math.max(0, room - 1))}…` });
    used = width;
    break;
  }
  return { segs: out, width: used };
}

const pad = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s.padEnd(n));

function descriptionSegments(c, color) {
  const segs = [];
  for (const r of c.refs) {
    const face = r.kind === 'tag' ? 'gg-tag'
      : `gg-ref gg-c${color}${r.kind === 'remote' ? ' gg-ref-remote' : ''}${r.head ? ' gg-ref-head' : ''}`;
    segs.push({ text: ` ${r.name} `, face }, { text: ' ' });
  }
  segs.push({ text: c.subject, face: c.hash === UNCOMMITTED ? 'gg-uncommitted-text' : 'gg-subject' });
  return segs;
}

/** Build the buffer's lines and the per-line data its decorator draws from. */
function buildRows(commits) {
  const { rows, maxLanes } = layoutGraph(commits);
  const graphCols = Math.max(1, maxLanes) * 2 + 1;
  const descs = commits.map((c, i) => descriptionSegments(c, rows[i].color));
  const descLen = (segs) => segs.reduce((n, s) => n + s.text.length, 0);
  const descW = Math.min(getVarOr('git-graph-description-width', 80), Math.max(0, ...descs.map(descLen)));
  const authorW = Math.min(getVarOr('git-graph-author-width', 20), Math.max(0, ...commits.map((c) => c.author.length)));
  const lines = [];
  const meta = [];
  commits.forEach((c, i) => {
    const desc = fitSegments(descs[i], descW);
    const segs = [{ text: ' '.repeat(graphCols) }, ...desc.segs, { text: ' '.repeat(descW - desc.width) }];
    if (c.hash !== UNCOMMITTED) {
      segs.push(
        { text: '  ' }, { text: c.date.padEnd(16), face: 'gg-date' },
        { text: '  ' }, { text: pad(c.author, authorW), face: 'gg-author' },
        { text: '  ' }, { text: c.hash.slice(0, 8), face: 'git-hash' },
      );
    }
    let col = 0;
    const decos = [];
    for (const s of segs) {
      if (s.face) decos.push({ from: col, to: col + s.text.length, face: s.face });
      col += s.text.length;
    }
    lines.push(segs.map((s) => s.text).join('').trimEnd());
    meta.push({ hash: c.hash, row: rows[i], head: !!c.head, dashed: !!c.dashed, decos, svg: null, svgKey: null });
  });
  return { lines, meta, graphCols };
}

// ---------------------------------------------------------------------------
// Drawing

/** The SVG for one row, in pixels for the current font. */
function rowSvg(m, graphCols, cw, lh) {
  const x = (lane) => (2 * lane + 1) * cw;
  const y = { top: 0, mid: lh / 2, bottom: lh };
  const parts = [];
  for (const e of m.row.edges) {
    const x1 = x(e.x1); const x2 = x(e.x2);
    const y1 = y[e.y1]; const y2 = y[e.y2];
    const ym = (y1 + y2) / 2;
    const d = x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${ym} ${x2} ${ym} ${x2} ${y2}`;
    parts.push(`<path class="gg-edge gg-c${e.color}${e.dashed ? ' gg-uncommitted' : ''}" d="${d}"/>`);
  }
  const r = Math.max(2.5, Math.min(cw * 0.5, lh * 0.25));
  const dotClass = m.dashed ? ' gg-uncommitted' : m.head ? ' gg-head' : '';
  parts.push(`<circle class="gg-dot gg-c${m.row.color}${dotClass}" cx="${x(m.row.lane)}" cy="${lh / 2}" r="${r}"/>`);
  const w = graphCols * cw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" viewBox="0 0 ${w} ${lh}" preserveAspectRatio="none">${parts.join('')}</svg>`;
}

function graphDecorator(buf, line) {
  const g = buf.git?.graph;
  const m = g?.meta[line];
  if (!m) return [];
  const { cw, lh } = viewMetrics(buf);
  const key = `${cw},${lh}`;
  if (m.svgKey !== key) { m.svg = rowSvg(m, g.graphCols, cw, lh); m.svgKey = key; }
  return [{ svg: m.svg }, ...m.decos];
}

// ---------------------------------------------------------------------------
// Commands

async function showGraph(root, all, buf = null) {
  const commits = await readHistory(root, all);
  const b = buf ?? getBufferCreate(`*git-graph: ${basename(root)}*`);
  if (b.mode !== 'git-graph-mode') setMajorMode(b, 'git-graph-mode');
  // Keep point on the same commit across a refresh.
  const oldHash = b.git?.graph?.meta[b.lineAt()]?.hash;
  const { lines, meta, graphCols } = buildRows(commits);
  b.git = { root, graph: { all, meta, graphCols } };
  b.locals.set('default-directory', root);
  b.decorators = [graphDecorator];
  b.setText(lines.length ? lines.join('\n') : 'No commits yet.');
  const line = Math.max(0, meta.findIndex((m) => m.hash === oldHash));
  b.point.set(b.lineStart(line) + Math.min(graphCols, b.lineText(line).length));
  return b;
}

defcommand('git-graph', {
  doc: 'Show the commit graph of the repository, Git Graph style: every branch by default (see git-graph-all-branches).',
}, async () => {
  const r = await repoRoot(currentDir());
  if (!r) throw userError('Not inside a git repository');
  const b = await showGraph(r, getVarOr('git-graph-all-branches', true));
  setWindowBuffer(selectedWindow(), b);
});

function graphBuffer() {
  const b = currentBuffer();
  if (!b.git?.graph) throw userError('Not in a git-graph buffer');
  return b;
}

defcommand('git-graph-refresh', { doc: 'Read the history again (g r).' }, async () => {
  const b = graphBuffer();
  await showGraph(b.git.root, b.git.graph.all, b);
});

defcommand('git-graph-toggle-all', { doc: 'Switch between every branch and only HEAD\'s history (a).' }, async () => {
  const b = graphBuffer();
  const all = !b.git.graph.all;
  await showGraph(b.git.root, all, b);
  message(all ? 'Showing all branches' : 'Showing HEAD only');
});

defcommand('git-graph-visit', { doc: 'Show the commit at point, or the status buffer for uncommitted changes (RET).' }, () => {
  const b = graphBuffer();
  const m = b.git.graph.meta[b.lineAt()];
  if (!m) return;
  if (m.hash === UNCOMMITTED) return call('git-status');
  return call('git-show-commit', m.hash, b.git.root);
});
