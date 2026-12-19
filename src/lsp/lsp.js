// Language Server Protocol support.
//
// Visiting a file whose major mode has a language server (servers.js) starts that server
// for the file's project, if it's installed, and turns on lsp-mode in the buffer:
// diagnostics (underlined, with the message at the end of the line), completion as you
// type, go to definition/references, hover documentation, rename, code actions,
// formatting and symbols. One server process serves every buffer of its project.
//
// Keys in lsp-mode buffers (normal state): g d definition, g D declaration, g r references,
// g I implementation, K documentation, ] d / [ d next/previous diagnostic.
// SPC l is the LSP leader: a actions, r rename, f format, h docs, g goto, e errors, w servers, T toggles.

import {
  defcommand, defvar, getVarOr, setLocal, killLocal, addHook, setq, call,
} from '../core/registry.js';
import { defineKey } from '../core/keymap.js';
import { currentBuffer, bufferList } from '../core/buffer.js';
import { defineMinorMode, setMinorMode } from '../core/modes.js';
import { selectedWindow, setWindowBuffer, selectWindow } from '../core/window.js';
import { makeOverlay, deleteOverlay } from '../core/marker.js';
import { message, echo, echoText, clearEcho } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { completingRead, readString, helm, helmActive } from '../core/helm/helm.js';
import { invoke, isTauri } from '../core/host.js';
import { scheduleRedisplay, onRedisplay } from '../core/redisplay.js';
import { cursorClientRect } from '../core/view.js';
import { askInTurn } from '../core/installer.js';
import { undoBoundary } from '../core/undo.js';
import {
  dirname, stripSlash, asDirectory, listDirectory, readTextFile, writeTextFile, findFileNoselect,
  homeDirectory, abbreviateFileName, expandFileName, pathInfo,
} from '../core/files.js';
import { reportError } from '../core/command-loop.js';
import { pushJump, visualRange } from '../vim/core.js';
import { showHelp } from '../commands/help.js';
import { openFile } from '../commands/files.js';
import { indentWidth } from '../commands/electric.js';
import { defineCompletionBackend } from '../completion/completion.js';
import { LspClient } from './client.js';
import { serversForBuffer, languageIdFor, defineLanguageServer, languageServers } from './servers.js';
import {
  installedServer, forgetInstalled, installServer, uninstallServer, installable, installInProgress, installLabel,
  manualInstructions, serverDirectory,
} from './install.js';
import {
  pathToUri, uriToPath, normalizeUri, samePath, toLsp, fromLsp, rangeToLsp, rangeFromLsp,
  expandSnippet, markupToText, COMPLETION_KINDS, SYMBOL_KINDS, SEVERITIES,
} from './util.js';

defvar('lsp-auto-start', true, { doc: 'When true, visiting a file starts its language server (if one is installed) and turns on lsp-mode. Can be set buffer-locally (e.g. in a mode hook) to false.' });
defvar('lsp-warn-missing-server', true, { doc: 'When true, say so (once per major mode) when a file has a known language server that isn\'t installed.' });
defvar('lsp-server-settings', {}, { doc: 'Settings per language server name, answering the server\'s workspace/configuration requests, e.g. { "rust-analyzer": { "rust-analyzer": { check: { command: "clippy" } } } }. Overrides the server definition\'s `settings`.' });
defvar('lsp-root-function', null, { doc: 'Function (buffer, server) => directory (or null) choosing the project root a server starts in. Default: the nearest directory with one of the server\'s root markers, else the git repository, else the file\'s directory.' });
defvar('lsp-diagnostics-inline', true, { doc: 'Show the first diagnostic of a line at the end of the line.' });
defvar('lsp-diagnostics-inline-severity', 3, { doc: 'Most minor diagnostic severity shown at the end of lines: 1 errors, 2 warnings, 3 information, 4 hints.' });
defvar('lsp-diagnostics-echo', true, { doc: 'Show the diagnostic at point in the echo area when the cursor moves onto it.' });
defvar('lsp-signature-help', true, { doc: 'Show the signature of the function being called in the echo area while typing its arguments.' });
defvar('lsp-completion-enable', true, { doc: 'Use the language server for in-buffer completion in lsp-mode buffers (before the other completion-backends).' });
defvar('lsp-format-on-save', false, { doc: 'Format lsp-mode buffers with their language server before saving.' });
defvar('lsp-progress', true, { doc: 'Show what language servers are busy with (indexing, building, ...) in the echo area, when nothing else is shown there.' });
defvar('lsp-log-io', false, { doc: 'Log every message to and from language servers in their *lsp <name>* buffers.' });
defvar('lsp-log-max', 5000, { doc: 'Lines kept in each *lsp <name>* log buffer.' });
defvar('lsp-full-sync-delay', 150, { doc: 'Milliseconds of idle time before sending a whole changed document to servers that don\'t accept incremental changes.' });
defvar('lsp-initialize-timeout', 60000, { doc: 'Milliseconds a language server may take to answer initialize before it is stopped (null: no limit).' });
defvar('lsp-request-timeout', 10000, { doc: 'Milliseconds to wait for a language server to answer an interactive request.' });

const clients = new Map();   // `${server}\0${root}` -> LspClient
const missing = new Set();   // servers whose program wasn't found (this session)
const warnedModes = new Set();
let diagGeneration = 0;

const userError = (msg) => new PolymerError('user-error', msg);

// ---------------------------------------------------------------------------
// Project roots

const dirCache = new Map(); // dir -> { at, names }

async function dirNames(dir) {
  const c = dirCache.get(dir);
  if (c && performance.now() - c.at < 10000) return c.names;
  let names = [];
  try { names = (await listDirectory(dir)).map((e) => e.name); } catch { /* unreadable */ }
  dirCache.set(dir, { at: performance.now(), names });
  return names;
}

function markerMatches(marker, names) {
  if (!marker.includes('*')) return names.includes(marker);
  const re = new RegExp(`^${marker.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return names.some((n) => re.test(n));
}

/** The directory `server` should start in for buffer `b`, or null if it doesn't apply. */
async function findRoot(b, server) {
  const custom = getVarOr('lsp-root-function', null, b);
  if (typeof custom === 'function') {
    const r = await custom(b, server);
    if (r) return asDirectory(r.replace(/\\/g, '/'));
  }
  const start = dirname(b.file);
  const home = homeDirectory() ? asDirectory(homeDirectory()) : null;
  if (server.rootMarkers?.length) {
    for (let dir = start; dir;) {
      // The home directory is skipped: a stray package.json there shouldn't make it a project.
      if (dir !== home) {
        const names = await dirNames(dir);
        if (server.rootMarkers.some((m) => markerMatches(m, names))) return dir;
      }
      const parent = dirname(stripSlash(dir));
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }
  if (server.requireRootMarker) return null;
  try {
    const { repoRoot } = await import('../git/git.js');
    const git = await repoRoot(start);
    if (git) return git;
  } catch { /* no git */ }
  return start;
}

// ---------------------------------------------------------------------------
// Starting servers and attaching buffers

const canUseLsp = (b) => b?.live && b.file && !b.binary && !b.customRenderer;

/**
 * Start (or reuse) a language server for `b` and attach the buffer to it. `interactive`:
 * asked for explicitly, so problems are reported, a missing server is offered for install
 * and a server command can be entered.
 */
export async function lspAttach(b = currentBuffer(), { interactive = false, promptInstall = null } = {}) {
  if (!canUseLsp(b)) {
    if (interactive) throw userError('LSP needs a buffer visiting a file');
    return null;
  }
  if (b.lsp) return b.lsp.client;
  if (b.lspPending) return b.lspPending;
  b.lspPending = attemptAttach(b, { interactive, promptInstall });
  try {
    return await b.lspPending;
  } finally {
    b.lspPending = null;
  }
}

/** Ways to run `server`: its installed copy (if any), then its command on PATH. */
async function launchesFor(server, interactive) {
  const out = [];
  const installed = await installedServer(server.name);
  if (installed) out.push({ command: installed.bin, args: server.args ?? [], env: { ...(server.env ?? {}), ...(installed.env ?? {}) }, installed: true });
  // (Known to be missing from PATH: not tried again unless asked for.)
  if (!missing.has(server.name) || interactive) out.push({ command: server.command, args: server.args ?? [], env: server.env ?? null, installed: false });
  return out;
}

async function attemptAttach(b, { interactive, promptInstall = null }) {
  const servers = serversForBuffer(b);
  const notInstalled = [];
  for (const server of servers) {
    const root = await findRoot(b, server);
    if (root === null) continue;
    const key = `${server.name}\0${root}`;
    // Another buffer of the project may have started it already (or be starting it).
    const existing = clients.get(key);
    if (existing?.alive) {
      try {
        await existing.start();
        if (!canUseLsp(b) || b.lsp) return b.lsp?.client ?? null;
        attachClient(b, existing);
        return existing;
      } catch { /* it failed for that buffer: try ourselves */ }
    }
    let client = null;
    for (const launch of await launchesFor(server, interactive)) {
      const c = new LspClient(server, root, clientUi, launch);
      clients.set(key, c);
      try {
        await c.start();
        client = c;
        break;
      } catch (e) {
        if (clients.get(key) === c) clients.delete(key);
        if (e.notFound) {
          if (launch.installed) forgetInstalled(server.name); // its files are gone
          else missing.add(server.name);
          continue;
        }
        // Stopped on purpose meanwhile (restart, update, uninstall): not a failure.
        if (!e.stopped) message('LSP: %s failed to start: %s (see *lsp %s*)', server.name, e.message, server.name);
        return null;
      }
    }
    if (!client) {
      notInstalled.push(server);
      continue;
    }
    if (!client.launch.installed) missing.delete(server.name);
    if (!canUseLsp(b) || b.lsp) return b.lsp?.client ?? null;
    attachClient(b, client);
    return client;
  }
  if (!notInstalled.length) return interactive ? startCustomServer(b, []) : null;
  return offerInstall(b, notInstalled, { interactive, promptInstall });
}

const offered = new Set(); // servers already offered for install this session
const mcpDeclined = new Set(); // servers declined with "Don't ask again" from an agent

/** None of `b`'s servers is installed: offer to install one (lsp-auto-install). */
async function offerInstall(b, notInstalled, { interactive, promptInstall = null }) {
  const candidate = notInstalled.find(installable);
  const auto = getVarOr('lsp-auto-install', 'ask', b);
  if (candidate && installInProgress(candidate.name)) {
    if (interactive) message('LSP: %s is being installed; this buffer starts using it when it\'s done', candidate.name);
    return null;
  }
  if (candidate && promptInstall) {
    if (mcpDeclined.has(candidate.name) || auto === false) return null;
    const answer = auto === true
      ? 'install'
      : await promptInstall(candidate, { buffer: b, mode: b.mode, installLabel: installLabel(candidate), notInstalled });
    if (answer === 'never') {
      mcpDeclined.add(candidate.name);
      return null;
    }
    if (answer === 'install') {
      if (!(await installAndAttach(candidate))) return null;
      return canUseLsp(b) && !b.lsp ? attemptAttach(b, { interactive: false, promptInstall: null }) : (b.lsp?.client ?? null);
    }
    return null;
  }
  if (candidate && (interactive || auto)) {
    // Once per server per session (a failed automatic install isn't retried on every file).
    if (!interactive && offered.has(candidate.name)) return null;
    offered.add(candidate.name);
    let answer = auto === true && !interactive ? 'install' : null;
    if (!answer) {
      const choices = [{ label: `Install ${candidate.name} (${installLabel(candidate)})`, value: 'install' }];
      if (interactive) choices.push({ label: 'Enter a language server command', value: 'command' });
      choices.push({ label: 'Not now', value: 'no' });
      // After any other offer on screen (the file's tree-sitter grammar, say).
      answer = await askInTurn(async () => {
        try {
          return await completingRead(`No language server for ${b.mode} is installed: `, choices);
        } catch {
          return 'no';
        }
      }, () => {
        message('LSP: %s isn\'t installed; M-x lsp-install-server installs it', candidate.name);
        return 'no';
      });
    }
    if (answer === 'install') {
      if (!(await installAndAttach(candidate))) return null;
      return canUseLsp(b) && !b.lsp ? attemptAttach(b, { interactive: false }) : (b.lsp?.client ?? null);
    }
    if (answer === 'command') return startCustomServer(b, notInstalled);
    return null;
  }
  if (interactive) return startCustomServer(b, notInstalled);
  if (getVarOr('lsp-warn-missing-server', true, b) && !warnedModes.has(b.mode)) {
    warnedModes.add(b.mode);
    const how = manualInstructions(notInstalled[0]);
    message('LSP: no language server for %s is installed%s', b.mode, how ? `: ${how}` : ` (looked for ${[...new Set(notInstalled.map((s) => s.command))].join(', ')})`);
  }
  return null;
}

/** Install `server`, then start it in every buffer waiting for it. Resolves true if installed. */
async function installAndAttach(server) {
  try {
    await installServer(server);
  } catch (e) {
    reportError(e);
    return false;
  }
  missing.delete(server.name);
  for (const x of bufferList({ all: true })) {
    if (canUseLsp(x) && !x.lsp && !x.lspPending && serversForBuffer(x).includes(server)) lspAttach(x).catch(reportError);
  }
  return true;
}

/** Ask for a server command for a buffer whose mode has none installed. */
async function startCustomServer(b, notInstalled) {
  const tried = [...new Set(notInstalled.map((s) => s.command))];
  const hint = tried.length ? ` (none of ${tried.join(', ')} found)` : '';
  const line = await readString(`Language server command for ${b.mode}${hint}: `, { history: 'lsp-server-command' });
  const argv = (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((a) => a.replace(/^(["'])(.*)\1$/, '$2'));
  if (!argv.length) return null;
  const name = `${b.mode.replace(/-mode$/, '')}-${argv[0].replace(/.*[/\\]/, '')}`;
  defineLanguageServer(name, { modes: [b.mode], command: argv[0], args: argv.slice(1), rootMarkers: ['.git'], priority: 10 });
  missing.delete(name);
  message('LSP: defined %s for this session; to keep it, add defineLanguageServer(%S, { modes: [%S], command: %S, args: %S }) to init.js', name, name, b.mode, argv[0], argv.slice(1));
  return attemptAttach(b, { interactive: false });
}

function attachClient(b, client) {
  const languageId = languageIdFor(client.server, b);
  const uri = pathToUri(b.file);
  const hadBackends = b.locals.has('completion-backends');
  b.lsp = { client, uri, path: b.file, languageId, prevBackends: hadBackends ? b.locals.get('completion-backends') : undefined, hadBackends, pendingRange: null };
  client.didOpen(b, uri, languageId);
  if (getVarOr('lsp-completion-enable', true, b) && client.capabilities.completionProvider) {
    const list = [].concat(getVarOr('completion-backends', [], b) ?? []).filter((x) => x !== 'lsp');
    setLocal('completion-backends', ['lsp', ...list], b);
  }
  if (!b.decorators.includes(diagnosticDecorator)) b.decorators.push(diagnosticDecorator);
  attaching = true;
  try { setMinorMode(b, 'lsp-mode', true); } finally { attaching = false; }
  const stored = client.diagnostics.get(uri);
  if (stored) renderDiagnostics(b, stored);
  b.touch();
}

let attaching = false;
let detaching = false;

/** Detach `b` from its language server (the server keeps running for other buffers). */
export function lspDetach(b = currentBuffer()) {
  const l = b?.lsp;
  if (!l) return;
  l.client.didClose(l.uri);
  clearDiagnostics(b);
  b.decorators = b.decorators.filter((d) => d !== diagnosticDecorator);
  if (l.hadBackends) setLocal('completion-backends', l.prevBackends, b);
  else killLocal('completion-backends', b);
  b.lsp = null;
  if (b.minorModes.has('lsp-mode')) {
    detaching = true;
    try { setMinorMode(b, 'lsp-mode', false); } finally { detaching = false; }
  }
  b.touch();
}

defineMinorMode('lsp-mode', {
  lighter: 'LSP',
  doc: 'Language server support in this buffer: diagnostics, completion, navigation, documentation, rename, code actions and formatting. Turned on automatically when a file\'s language server is installed (lsp-auto-start).',
  setup(b) {
    if (attaching || b.lsp) return;
    // Turned on by hand: start the server (the mode stays on only if that works).
    b.minorModes.delete('lsp-mode');
    lspAttach(b, { interactive: true }).catch(reportError);
  },
  teardown(b) {
    if (!detaching) lspDetach(b);
  },
});

const clientsOf = (pred = () => true) => [...clients.values()].filter(pred);
const buffersOf = (client) => [...client.docs.values()].map((d) => d.buffer).filter((x) => x.live && x.lsp?.client === client);

let suppressAutoStart = 0;

function maybeAutoStart(b) {
  if (suppressAutoStart > 0 || !canUseLsp(b) || b.lsp || !getVarOr('lsp-auto-start', true, b)) return;
  lspAttach(b).catch(reportError);
}

// Mode changes (including the one when a file is visited) start or switch servers.
addHook('change-major-mode-hook', function lspChangeMajorMode(b) { lspDetach(b); });
addHook('after-change-major-mode-hook', function lspAfterMajorMode(b) { maybeAutoStart(b); });
addHook('kill-buffer-hook', function lspKillBuffer(b) { lspDetach(b); });

addHook('before-save-hook', async function lspFormatOnSave(b) {
  if (!b.lsp || !getVarOr('lsp-format-on-save', false, b)) return;
  if (!b.lsp.client.capabilities.documentFormattingProvider) return;
  try { await formatBuffer(b, { timeout: 3000 }); } catch (e) { message('LSP: formatting failed: %s', e.message); }
});

addHook('after-save-hook', function lspAfterSave(b) {
  const l = b.lsp;
  if (!l) return maybeAutoStart(b);
  if (!samePath(l.path, b.file)) {
    // Written to another file (write-file): it's another document now.
    lspDetach(b);
    maybeAutoStart(b);
    return;
  }
  l.client.didSave(l.uri);
});

addHook('after-revert-hook', function lspAfterRevert(b) { if (b.lsp) b.lsp.client.flush(); });

// Keep the server's copy of the text in step with the buffer.
addHook('before-change-functions', function lspBeforeChange(b, from, to) {
  if (b.lsp) b.lsp.pendingRange = rangeToLsp(b, from, to);
});

addHook('after-change-functions', function lspAfterChange(b, from, to) {
  const l = b.lsp;
  if (!l) return;
  const range = l.pendingRange;
  l.pendingRange = null;
  l.client.recordChange(l.uri, range, b.getText(from, to));
});

// ---------------------------------------------------------------------------
// Messages from servers

const clientUi = {
  onSpawn(client) {
    statusMessage('LSP: starting %s in %s', client.name, abbreviateFileName(client.root));
  },

  onNotification(client, method, params) {
    switch (method) {
      case 'textDocument/publishDiagnostics': return publishDiagnostics(client, params);
      case 'window/showMessage': {
        const text = `${client.name}: ${params.message}`;
        client.logLine(`;; ${text}`);
        if (params.type <= 2) message('%s', text);
        else if (params.type === 3) echo(text);
        return;
      }
      case 'window/logMessage': return client.logLine(params.message);
      case '$/progress': return progress(client, params);
      default: return undefined;
    }
  },

  async onRequest(client, method, params) {
    switch (method) {
      case 'workspace/configuration':
        return (params.items ?? []).map((item) => configurationFor(client, item.section));
      case 'workspace/applyEdit':
        try {
          await applyWorkspaceEdit(params.edit);
          return { applied: true };
        } catch (e) {
          return { applied: false, failureReason: e.message };
        }
      case 'workspace/workspaceFolders':
        return [{ uri: client.rootUri, name: client.root }];
      case 'window/showMessageRequest': {
        const actions = params.actions ?? [];
        if (!actions.length || helmActive()) {
          message('%s: %s', client.name, params.message);
          return null;
        }
        try {
          return await completingRead(`${client.name}: ${params.message} `, actions.map((a) => ({ label: a.title, value: a })));
        } catch {
          return null;
        }
      }
      case 'window/showDocument': {
        const path = uriToPath(params.uri);
        if (!path || params.external) return { success: false };
        await gotoLocation({ uri: params.uri, range: params.selection ?? { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } }, { jump: false });
        return { success: true };
      }
      case 'window/workDoneProgress/create':
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'workspace/semanticTokens/refresh':
      case 'workspace/inlayHint/refresh':
      case 'workspace/codeLens/refresh':
      case 'workspace/diagnostic/refresh':
        return null;
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
  },

  onExit(client, code, was) {
    for (const b of buffersOf(client)) lspDetach(b);
    for (const [k, c] of clients) if (c === client) clients.delete(k);
    client.progress.clear();
    scheduleProgressEcho();
    if (was === 'running') message('LSP: %s exited (code %s). M-x lsp-restart to start it again; output in *lsp %s*', client.name, code ?? 'signal', client.name);
    diagGeneration++;
    scheduleRedisplay();
  },
};

function configurationFor(client, section) {
  const settings = getVarOr('lsp-server-settings', {}, null)?.[client.name] ?? client.server.settings ?? {};
  if (!section) return settings;
  let v = settings;
  for (const part of section.split('.')) {
    if (v == null || typeof v !== 'object') return null;
    v = v[part];
  }
  return v ?? null;
}

function progress(client, { token, value }) {
  if (!value || typeof value !== 'object') return;
  if (value.kind === 'end') client.progress.delete(token);
  else {
    const prev = client.progress.get(token) ?? {};
    client.progress.set(token, { title: value.title ?? prev.title, message: value.message ?? prev.message, percentage: value.percentage ?? prev.percentage });
  }
  scheduleProgressEcho();
}

// Server progress (indexing, building, ...) shows in the echo area, but only while it's
// empty or still showing LSP's own last status line: it never replaces another message.
let statusEcho = null; // the text LSP last put in the echo area
let progressTimer = null;

/** Show an LSP status line that later progress may replace. */
function statusMessage(fmt, ...args) {
  statusEcho = message(fmt, ...args);
}

function progressLine() {
  const mine = currentBuffer()?.lsp?.client;
  const order = [...clients.values()].sort((x, y) => (y === mine) - (x === mine));
  for (const c of order) {
    for (const p of c.progress.values()) {
      const pct = p.percentage !== undefined ? ` ${Math.round(p.percentage)}%` : '';
      return `${c.name}: ${[p.title, p.message].filter(Boolean).join(' ')}${pct}`;
    }
  }
  return null;
}

function scheduleProgressEcho() {
  if (progressTimer) return;
  progressTimer = setTimeout(() => {
    progressTimer = null;
    if (!getVarOr('lsp-progress', true, null)) return;
    const shown = echoText();
    if (shown && shown !== statusEcho) return; // someone else's message
    const line = progressLine();
    if (line) {
      echo(line);
      statusEcho = line;
    } else if (shown && shown === statusEcho) {
      clearEcho();
      statusEcho = null;
    }
  }, 200);
}

// ---------------------------------------------------------------------------
// Diagnostics

function bufferForUri(uri) {
  const path = uriToPath(uri);
  if (!path) return null;
  return bufferList({ all: true }).find((b) => b.live && b.file && samePath(b.file, path)) ?? null;
}

function publishDiagnostics(client, { uri: serverUri, diagnostics = [], version }) {
  const uri = normalizeUri(serverUri);
  if (diagnostics.length) client.diagnostics.set(uri, diagnostics);
  else client.diagnostics.delete(uri);
  const doc = client.docs.get(uri);
  const b = doc?.buffer ?? bufferForUri(uri);
  // For an older version of the text: newer ones are on their way.
  if (b?.lsp?.client === client && !(typeof version === 'number' && doc && version < doc.version)) {
    renderDiagnostics(b, diagnostics);
  }
  diagGeneration++;
  scheduleRedisplay();
}

function clearDiagnostics(b) {
  for (const d of b.lspDiags ?? []) deleteOverlay(d.overlay);
  b.lspDiags = [];
  b.lspDiagLines = null;
}

function renderDiagnostics(b, diagnostics) {
  clearDiagnostics(b);
  const out = [];
  for (const d of diagnostics) {
    if (!d?.range) continue;
    let [from, to] = rangeFromLsp(b, d.range);
    if (to <= from) {
      // An empty range: underline the character there (or the one before at a line end).
      const lineEnd = b.lineEnd(b.lineAt(from));
      if (from < lineEnd) to = from + 1;
      else if (from > b.lineStart(b.lineAt(from))) { to = from; from -= 1; }
    }
    const severity = d.severity ?? 1;
    const tags = d.tags ?? [];
    const face = ['lsp-diag', `lsp-diag-${SEVERITIES[severity] ?? 'error'}`, tags.includes(1) ? 'lsp-unnecessary' : '', tags.includes(2) ? 'lsp-deprecated' : ''].filter(Boolean).join(' ');
    const overlay = makeOverlay(b, from, to, { face, priority: 10 - severity, lspDiagnostic: d });
    out.push({ overlay, severity, diag: d });
  }
  out.sort((x, y) => x.overlay.start - y.overlay.start || x.severity - y.severity);
  b.lspDiags = out;
  b.lspDiagLines = null;
  b.lspDiagVersion = (b.lspDiagVersion ?? 0) + 1;
}

/** Line -> the most severe diagnostic starting on it (cached until the text or list changes). */
function diagnosticLines(b) {
  const key = `${b.textVersion}|${b.lspDiagVersion}`;
  if (b.lspDiagLines?.key === key) return b.lspDiagLines.map;
  const map = new Map();
  for (const d of b.lspDiags ?? []) {
    if (!d.overlay.live) continue;
    const line = b.lineAt(d.overlay.start);
    const cur = map.get(line);
    if (!cur || d.severity < cur.severity) map.set(line, { severity: d.severity, diag: d.diag, count: (cur?.count ?? 0) + 1 });
    else cur.count++;
  }
  b.lspDiagLines = { key, map };
  return map;
}

const firstLine = (s) => String(s ?? '').split('\n').find((l) => l.trim()) ?? '';

function diagnosticDecorator(b, line, start, text) {
  if (!b.lspDiags?.length || !getVarOr('lsp-diagnostics-inline', true, b)) return null;
  const d = diagnosticLines(b).get(line);
  if (!d || d.severity > getVarOr('lsp-diagnostics-inline-severity', 3, b)) return null;
  const more = d.count > 1 ? ` (+${d.count - 1})` : '';
  return [{ before: `    ${firstLine(d.diag.message)}${more}`, at: text.length, face: `lsp-inline lsp-inline-${SEVERITIES[d.severity] ?? 'error'}`, priority: -10 }];
}

function diagnosticText(d) {
  const code = d.code !== undefined && d.code !== null ? `[${typeof d.code === 'object' ? d.code.value : d.code}] ` : '';
  const source = d.source ? `${d.source}: ` : '';
  return `${source}${code}${d.message}`;
}

/** Diagnostics covering `pos` in `b`, most severe first. */
function diagnosticsAt(b, pos) {
  return (b.lspDiags ?? []).filter((d) => d.overlay.live && d.overlay.start <= pos && pos < Math.max(d.overlay.end, d.overlay.start + 1))
    .sort((x, y) => x.severity - y.severity);
}

let lastEchoAt = null;
addHook('post-command-hook', function lspEchoDiagnostic() {
  const b = currentBuffer();
  if (!b?.lspDiags?.length || !getVarOr('lsp-diagnostics-echo', true, b) || helmActive()) return;
  const pos = b.point.pos;
  if (lastEchoAt?.buffer === b && lastEchoAt.pos === pos) return;
  lastEchoAt = { buffer: b, pos };
  const here = diagnosticsAt(b, pos);
  if (here.length) echo(firstLine(diagnosticText(here[0].diag)) + (here.length > 1 ? `  (+${here.length - 1} more)` : ''));
});

function stepDiagnostic(dir) {
  const b = currentBuffer();
  const list = (b.lspDiags ?? []).filter((d) => d.overlay.live);
  if (!list.length) throw userError('No diagnostics in this buffer');
  const pos = b.point.pos;
  const target = dir > 0 ? list.find((d) => d.overlay.start > pos) : list.findLast((d) => d.overlay.start < pos);
  if (!target) throw userError(dir > 0 ? 'No more diagnostics' : 'No earlier diagnostics');
  b.point.set(target.overlay.start);
  lastEchoAt = { buffer: b, pos: target.overlay.start };
  echo(firstLine(diagnosticText(target.diag)));
}

defcommand('lsp-next-diagnostic', { doc: 'Go to the next diagnostic (error, warning, ...) in the buffer.' }, () => stepDiagnostic(1));
defcommand('lsp-previous-diagnostic', { doc: 'Go to the previous diagnostic in the buffer.' }, () => stepDiagnostic(-1));

defcommand('lsp-list-diagnostics', { doc: 'Choose from the diagnostics of every file in the current project (with a prefix: every project) and go to it.' }, async () => {
  const b = currentBuffer();
  const pool = b.lsp ? [b.lsp.client] : clientsOf((c) => c.alive);
  if (!pool.length) throw userError('No language server is running');
  const cands = [];
  for (const client of pool) {
    for (const [uri, diags] of client.diagnostics) {
      const path = uriToPath(uri) ?? uri;
      const rel = path.startsWith(client.root) ? path.slice(client.root.length) : abbreviateFileName(path);
      for (const d of diags) {
        const sev = SEVERITIES[d.severity ?? 1] ?? 'error';
        cands.push({
          label: `${rel}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${firstLine(d.message)}`,
          value: { uri, range: d.range },
          annotation: `${sev}${d.source ? ` ${d.source}` : ''}`,
          severity: d.severity ?? 1,
        });
      }
    }
  }
  if (!cands.length) return message('No diagnostics');
  cands.sort((x, y) => x.severity - y.severity);
  const loc = await completingRead('Diagnostic: ', cands, { preview: (v) => gotoLocation(v, { jump: false }) });
  await gotoLocation(loc);
});

// ---------------------------------------------------------------------------
// The mode line: diagnostics counts (progress goes to the echo area, above).

function modeLineSegment(win, b) {
  if (!b.lsp) return '';
  const counts = [0, 0, 0, 0, 0];
  for (const d of b.lspDiags ?? []) counts[d.severity] = (counts[d.severity] ?? 0) + 1;
  return [counts[1] && `E${counts[1]}`, counts[2] && `W${counts[2]}`, counts[3] && `I${counts[3]}`].filter(Boolean).join(' ');
}

setq('mode-line-segments', [...getVarOr('mode-line-segments', [], null), modeLineSegment], null);

// ---------------------------------------------------------------------------
// Requests

function requireLsp(capability) {
  const b = currentBuffer();
  if (!b?.lsp) throw userError(b?.lspPending ? 'The language server is still starting' : 'No language server in this buffer (M-x lsp starts one)');
  const client = b.lsp.client;
  if (capability && !client.capabilities[capability]) throw userError(`${client.name} doesn't support that`);
  return { b, client, uri: b.lsp.uri };
}

async function request(client, method, params, { timeout = getVarOr('lsp-request-timeout', 10000, null), signal } = {}) {
  const ac = new AbortController();
  signal?.addEventListener('abort', () => ac.abort(), { once: true });
  let timer = null;
  const timedOut = new Promise((_, reject) => {
    if (!timeout) return;
    timer = setTimeout(() => {
      ac.abort();
      reject(userError(`${client.name} didn't answer ${method} in time`));
    }, timeout);
  });
  try {
    return await Promise.race([client.request(method, params, ac.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const docPosition = (b, uri, pos = b.point.pos) => ({ textDocument: { uri }, position: toLsp(b, pos) });

// ---------------------------------------------------------------------------
// Locations

function normalizeLocations(res) {
  if (!res) return [];
  return (Array.isArray(res) ? res : [res])
    .map((l) => (l.targetUri ? { uri: l.targetUri, range: l.targetSelectionRange ?? l.targetRange } : { uri: l.uri, range: l.range }))
    .filter((l) => l.uri && l.range);
}

async function bufferForPath(path, { create = true } = {}) {
  const open = bufferList({ all: true }).find((x) => x.live && x.file && samePath(x.file, path));
  if (open || !create) return open ?? null;
  return findFileNoselect(path);
}

/** Show the location in the selected window (recording a jump unless `jump: false`). */
export async function gotoLocation({ uri, range }, { jump = true } = {}) {
  const path = uriToPath(uri);
  if (!path) throw userError(`Can't open ${uri}`);
  const cur = currentBuffer();
  if (jump && cur) pushJump(cur);
  let b = await bufferForPath(path, { create: false });
  if (b) {
    const win = selectedWindow();
    setWindowBuffer(win, b);
    selectWindow(win);
  } else {
    b = await openFile(path);
  }
  b.point.set(fromLsp(b, range.start));
  scheduleRedisplay();
  return b;
}

/** Text of each location's line, reading files that aren't open (once each). */
async function locationLines(locs) {
  const texts = new Map();
  for (const l of locs) {
    const path = uriToPath(l.uri);
    if (!path || texts.has(path) || texts.size > 300) continue;
    const b = await bufferForPath(path, { create: false });
    if (b) texts.set(path, (line) => b.lineText(Math.min(line, b.lineCount - 1)));
    else {
      try {
        const lines = (await readTextFile(path)).text.split('\n');
        texts.set(path, (line) => lines[line] ?? '');
      } catch {
        texts.set(path, () => '');
      }
    }
  }
  return texts;
}

async function chooseLocation(prompt, locs, root) {
  const texts = await locationLines(locs);
  const cands = locs.map((l) => {
    const path = uriToPath(l.uri) ?? l.uri;
    const rel = root && path.startsWith(root) ? path.slice(root.length) : abbreviateFileName(path);
    const line = texts.get(path)?.(l.range.start.line) ?? '';
    return { label: `${rel}:${l.range.start.line + 1}: ${line.trim()}`, value: l };
  });
  return completingRead(prompt, cands, { preview: (v) => gotoLocation(v, { jump: false }) });
}

async function findLocations(method, what, extra = {}) {
  const capability = {
    'textDocument/definition': 'definitionProvider',
    'textDocument/declaration': 'declarationProvider',
    'textDocument/typeDefinition': 'typeDefinitionProvider',
    'textDocument/implementation': 'implementationProvider',
    'textDocument/references': 'referencesProvider',
  }[method];
  const { b, client, uri } = requireLsp(capability);
  const locs = normalizeLocations(await request(client, method, { ...docPosition(b, uri), ...extra }));
  if (!locs.length) throw userError(`No ${what} found`);
  if (locs.length === 1) return gotoLocation(locs[0]);
  const loc = await chooseLocation(`${what[0].toUpperCase()}${what.slice(1)}: `, locs, client.root);
  return gotoLocation(loc);
}

defcommand('lsp-find-definition', { doc: 'Go to the definition of the symbol at point (C-o comes back).' }, () => findLocations('textDocument/definition', 'definition'));
defcommand('lsp-find-declaration', { doc: 'Go to the declaration of the symbol at point.' }, () => findLocations('textDocument/declaration', 'declaration'));
defcommand('lsp-find-type-definition', { doc: 'Go to the definition of the type of the symbol at point.' }, () => findLocations('textDocument/typeDefinition', 'type definition'));
defcommand('lsp-find-implementation', { doc: 'Go to an implementation of the symbol at point.' }, () => findLocations('textDocument/implementation', 'implementation'));
defcommand('lsp-find-references', { doc: 'Choose from the references to the symbol at point.' }, () => findLocations('textDocument/references', 'references', { context: { includeDeclaration: true } }));

// ---------------------------------------------------------------------------
// Editing: text edits, workspace edits

/** Apply TextEdit[] to `b` as one undo step. Point stays on its line/column if an edit covers it. */
export function applyTextEdits(b, edits) {
  if (!edits?.length) return;
  const pos = b.point.pos;
  const { line, col } = b.posAt(pos);
  let coversPoint = false;
  const resolved = edits.map((e, i) => {
    const [from, to] = rangeFromLsp(b, e.range);
    if (from < pos && pos < to) coversPoint = true;
    return { from, to, text: e.newText ?? '', i };
  });
  // From the end, so earlier offsets stay valid; edits at the same place keep their order.
  resolved.sort((x, y) => y.from - x.from || y.i - x.i);
  undoBoundary(b);
  for (const e of resolved) {
    if (b.getText(e.from, e.to) === e.text) continue;
    b.replaceText(e.from, e.to, e.text);
  }
  undoBoundary(b);
  if (coversPoint) b.point.set(b.offsetAt(line, col));
}

/** Apply a WorkspaceEdit: edits to buffers (visiting files as needed) and file operations. */
export async function applyWorkspaceEdit(edit) {
  if (!edit) return { files: 0, edits: 0 };
  let files = 0;
  let count = 0;
  const editDoc = async (uri, edits) => {
    const path = uriToPath(uri);
    if (!path) throw new Error(`Can't edit ${uri}`);
    const b = await bufferForPath(path);
    applyTextEdits(b, edits);
    files++;
    count += edits.length;
  };
  if (edit.documentChanges) {
    for (const change of edit.documentChanges) {
      if (change.kind === 'create') {
        const path = uriToPath(change.uri);
        const exists = (await pathInfo(path)).exists;
        if (!exists || change.options?.overwrite) await writeTextFile(path, '', false);
      } else if (change.kind === 'rename') {
        const from = uriToPath(change.oldUri);
        const to = uriToPath(change.newUri);
        await invoke('rename_path', { from, to });
        const b = await bufferForPath(from, { create: false });
        if (b) { lspDetach(b); b.file = to; maybeAutoStart(b); }
      } else if (change.kind === 'delete') {
        await invoke('delete_path', { path: uriToPath(change.uri), recursive: !!change.options?.recursive });
      } else if (change.textDocument) {
        await editDoc(change.textDocument.uri, change.edits ?? []);
      }
    }
  } else if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) await editDoc(uri, edits);
  }
  return { files, edits: count };
}

// ---------------------------------------------------------------------------
// Rename

const SYMBOL_CHAR = /[\p{L}\p{N}_$]/u;

function symbolAt(b, pos) {
  const line = b.lineAt(pos);
  const text = b.lineText(line);
  let col = pos - b.lineStart(line);
  if (!SYMBOL_CHAR.test(text[col] ?? '') && SYMBOL_CHAR.test(text[col - 1] ?? '')) col--;
  let s = col;
  let e = col;
  while (s > 0 && SYMBOL_CHAR.test(text[s - 1])) s--;
  while (e < text.length && SYMBOL_CHAR.test(text[e])) e++;
  return text.slice(s, e);
}

defcommand('lsp-rename', { doc: 'Rename the symbol at point everywhere (files it\'s in are visited and left unsaved).' }, async () => {
  const { b, client, uri } = requireLsp('renameProvider');
  const params = docPosition(b, uri);
  let current = symbolAt(b, b.point.pos);
  if (client.capabilities.renameProvider?.prepareProvider) {
    const prep = await request(client, 'textDocument/prepareRename', params);
    if (!prep) throw userError('Nothing to rename here');
    if (prep.placeholder) current = prep.placeholder;
    else if (prep.start || prep.range) {
      const [from, to] = rangeFromLsp(b, prep.range ?? prep);
      current = b.getText(from, to);
    }
  }
  const newName = await readString(`Rename ${current} to: `, { initial: current });
  if (!newName || newName === current) return;
  const edit = await request(client, 'textDocument/rename', { ...params, newName });
  if (!edit) throw userError(`${client.name} found nothing to rename`);
  const { files, edits } = await applyWorkspaceEdit(edit);
  message('Renamed %d occurrence%s in %d file%s', edits, edits === 1 ? '' : 's', files, files === 1 ? '' : 's');
});

// ---------------------------------------------------------------------------
// Code actions

/** The visual selection, or the cursor position, as offsets. */
function regionOrPoint(b) {
  if (b.state === 'visual') {
    const r = visualRange(b);
    return [r.from, r.to];
  }
  return [b.point.pos, b.point.pos];
}

async function codeActions(b, client, uri, { only } = {}) {
  const [from, to] = regionOrPoint(b);
  const line = b.lineAt(from);
  const lineFrom = b.lineStart(line);
  const lineTo = b.lineEnd(b.lineAt(to));
  const diagnostics = (b.lspDiags ?? [])
    .filter((d) => d.overlay.live && d.overlay.start <= lineTo && d.overlay.end >= lineFrom)
    .map((d) => d.diag);
  const res = await request(client, 'textDocument/codeAction', {
    textDocument: { uri },
    range: rangeToLsp(b, from, to),
    context: { diagnostics, only, triggerKind: 1 },
  });
  return (res ?? []).filter((a) => !a.disabled);
}

async function runCodeAction(client, action) {
  if (typeof action.command === 'string') {
    // A bare Command.
    return request(client, 'workspace/executeCommand', { command: action.command, arguments: action.arguments });
  }
  if (!action.edit && !action.command && client.capabilities.codeActionProvider?.resolveProvider) {
    action = (await request(client, 'codeAction/resolve', action)) ?? action;
  }
  if (action.edit) await applyWorkspaceEdit(action.edit);
  if (action.command) await request(client, 'workspace/executeCommand', { command: action.command.command, arguments: action.command.arguments });
  return null;
}

defcommand('lsp-code-action', { doc: 'Choose a code action (quick fix, refactoring, ...) for the line at point or the selection.' }, async () => {
  const { b, client, uri } = requireLsp('codeActionProvider');
  const actions = await codeActions(b, client, uri);
  if (!actions.length) throw userError('No code actions here');
  actions.sort((x, y) => (y.isPreferred ? 1 : 0) - (x.isPreferred ? 1 : 0));
  const action = actions.length === 1 && actions[0].isPreferred
    ? actions[0]
    : await completingRead('Code action: ', actions.map((a) => ({ label: a.title, value: a, annotation: a.kind ?? '' })));
  await runCodeAction(client, action);
});

defcommand('lsp-organize-imports', { doc: 'Sort and clean up the imports of this file.' }, async () => {
  const { b, client, uri } = requireLsp('codeActionProvider');
  const saved = b.point.pos;
  b.point.set(0);
  let actions;
  try {
    actions = await codeActions(b, client, uri, { only: ['source.organizeImports'] });
  } finally {
    b.point.set(saved);
  }
  if (!actions.length) throw userError(`${client.name} has no organize-imports action`);
  await runCodeAction(client, actions[0]);
});

// ---------------------------------------------------------------------------
// Formatting

async function formatBuffer(b, { range = null, timeout } = {}) {
  const l = b.lsp;
  const options = {
    tabSize: getVarOr('indent-tabs-mode', false, b) ? getVarOr('tab-width', 4, b) : indentWidth(b),
    insertSpaces: !getVarOr('indent-tabs-mode', false, b),
    trimTrailingWhitespace: true,
    insertFinalNewline: !!getVarOr('require-final-newline', true, b),
  };
  const edits = range
    ? await request(l.client, 'textDocument/rangeFormatting', { textDocument: { uri: l.uri }, range: rangeToLsp(b, range[0], range[1]), options }, { timeout })
    : await request(l.client, 'textDocument/formatting', { textDocument: { uri: l.uri }, options }, { timeout });
  applyTextEdits(b, edits ?? []);
  return edits?.length ?? 0;
}

defcommand('lsp-format-buffer', { doc: 'Format the buffer (or the selection, if the server can format ranges) with the language server.' }, async () => {
  const { b, client } = requireLsp();
  const visual = b.state === 'visual' && client.capabilities.documentRangeFormattingProvider;
  if (!visual && !client.capabilities.documentFormattingProvider) throw userError(`${client.name} can't format documents`);
  const n = await formatBuffer(b, { range: visual ? regionOrPoint(b) : null });
  if (visual) call('vim-normal-state');
  message(n ? 'Formatted' : 'Already formatted');
});

// ---------------------------------------------------------------------------
// Hover documentation

let hoverEl = null;
let hoverShown = null; // { buffer, pos, text }
let hoverWasShown = null;

function ensureHoverEl() {
  if (hoverEl) return hoverEl;
  hoverEl = document.createElement('div');
  hoverEl.className = 'completion-doc lsp-hover';
  hoverEl.hidden = true;
  (document.getElementById('frame') ?? document.body).append(hoverEl);
  onRedisplay(placeHover);
  return hoverEl;
}

function placeHover() {
  if (!hoverEl || hoverEl.hidden || !hoverShown) return;
  const win = selectedWindow();
  if (!win || win.buffer !== hoverShown.buffer || win.buffer.point.pos !== hoverShown.pos || helmActive()) { hideHover(); return; }
  const rect = cursorClientRect(win);
  if (!rect) return;
  const frame = (hoverEl.offsetParent ?? document.body).getBoundingClientRect();
  const w = hoverEl.offsetWidth;
  const h = hoverEl.offsetHeight;
  let left = Math.max(0, Math.min(rect.left - frame.left, frame.width - w));
  let top = rect.bottom - frame.top;
  if (top + h > frame.height - 24 && rect.top - frame.top - h >= 0) top = rect.top - frame.top - h;
  hoverEl.style.left = `${left}px`;
  hoverEl.style.top = `${top}px`;
}

function hideHover() {
  if (hoverEl && !hoverEl.hidden) hoverEl.hidden = true;
  hoverShown = null;
}

addHook('pre-command-hook', function lspHideHover() {
  hoverWasShown = hoverShown;
  hideHover();
});

defcommand('lsp-describe-thing-at-point', { doc: 'Show the documentation of the symbol at point in a popup. Again (while it shows) opens it in *Help*.' }, async () => {
  const { b, client, uri } = requireLsp('hoverProvider');
  const pos = b.point.pos;
  if (hoverWasShown?.buffer === b && hoverWasShown.pos === pos) {
    showHelp(hoverWasShown.text);
    return;
  }
  const res = await request(client, 'textDocument/hover', docPosition(b, uri, pos));
  const text = markupToText(res?.contents);
  if (!text.trim()) throw userError('No documentation here');
  if (currentBuffer() !== b || b.point.pos !== pos) return;
  const el = ensureHoverEl();
  el.textContent = text;
  el.hidden = false;
  hoverShown = { buffer: b, pos, text };
  scheduleRedisplay();
});

// ---------------------------------------------------------------------------
// Signature help (in the echo area while typing arguments)

let signatureActive = false;

function signatureText(help) {
  const sig = help?.signatures?.[help.activeSignature ?? 0] ?? help?.signatures?.[0];
  if (!sig) return '';
  const active = sig.activeParameter ?? help.activeParameter ?? 0;
  const param = sig.parameters?.[active];
  let label = sig.label;
  if (param) {
    let [s, e] = [-1, -1];
    if (Array.isArray(param.label)) [s, e] = param.label;
    else if (typeof param.label === 'string') {
      s = label.indexOf(param.label, label.indexOf('(') + 1);
      if (s < 0) s = label.indexOf(param.label);
      e = s + param.label.length;
    }
    if (s >= 0) label = `${label.slice(0, s)}[${label.slice(s, e)}]${label.slice(e)}`;
  }
  const more = help.signatures.length > 1 ? `  (${(help.activeSignature ?? 0) + 1}/${help.signatures.length})` : '';
  return `${label}${more}`;
}

async function signatureHelp(b, trigger) {
  const l = b.lsp;
  const provider = l?.client.capabilities.signatureHelpProvider;
  if (!provider) return;
  const pos = b.point.pos;
  const help = await request(l.client, 'textDocument/signatureHelp', {
    ...docPosition(b, l.uri, pos),
    context: { triggerKind: trigger ? 2 : 3, triggerCharacter: trigger ?? undefined, isRetrigger: signatureActive },
  }, { timeout: 3000 }).catch(() => null);
  if (currentBuffer() !== b || b.point.pos !== pos || b.state !== 'insert') return;
  const text = signatureText(help);
  signatureActive = !!text;
  if (text) echo(text);
}

addHook('post-self-insert-hook', function lspSignatureHelp(text) {
  const b = currentBuffer();
  if (!b?.lsp || !getVarOr('lsp-signature-help', true, b) || !text) return;
  const provider = b.lsp.client.capabilities.signatureHelpProvider;
  if (!provider) return;
  const ch = text.at(-1);
  const triggers = provider.triggerCharacters ?? ['('];
  const retriggers = provider.retriggerCharacters ?? [','];
  if (triggers.includes(ch)) signatureHelp(b, ch).catch(() => {});
  else if (signatureActive && (retriggers.includes(ch) || ch === ')')) signatureHelp(b, null).catch(() => {});
});

defcommand('lsp-signature-help', { doc: 'Show the signature of the function call at point in the echo area.' }, async () => {
  const { b } = requireLsp('signatureHelpProvider');
  signatureActive = false;
  await signatureHelp(b, null);
  if (!signatureActive) message('No signature here');
});

// ---------------------------------------------------------------------------
// Symbols

function flattenSymbols(list, depth = 0, out = [], container = '') {
  for (const s of list ?? []) {
    if (s.location) {
      out.push({ name: s.name, kind: s.kind, uri: s.location.uri, range: s.location.range, depth: 0, container: s.containerName ?? '' });
    } else {
      out.push({ name: s.name, kind: s.kind, range: s.selectionRange ?? s.range, depth, detail: s.detail, container });
      flattenSymbols(s.children, depth + 1, out, s.name);
    }
  }
  return out;
}

defcommand('lsp-document-symbols', { doc: 'Go to a symbol (function, class, ...) defined in this file.' }, async () => {
  const { b, client, uri } = requireLsp('documentSymbolProvider');
  const symbols = flattenSymbols(await request(client, 'textDocument/documentSymbol', { textDocument: { uri } }));
  if (!symbols.length) throw userError('No symbols in this file');
  const cands = symbols.map((s) => ({
    label: `${'  '.repeat(s.depth)}${s.name}`,
    value: { uri: s.uri ?? uri, range: s.range },
    annotation: [SYMBOL_KINDS[s.kind] ?? '', s.depth ? '' : s.container].filter(Boolean).join(' '),
  }));
  const loc = await completingRead('Symbol: ', cands, { preview: (v) => gotoLocation(v, { jump: false }) });
  await gotoLocation(loc);
});

defcommand('lsp-workspace-symbols', { doc: 'Search the symbols of the whole project by name and go to one.' }, async () => {
  const { client } = requireLsp('workspaceSymbolProvider');
  const loc = await helm({
    prompt: 'Workspace symbol: ',
    sources: [{
      name: `${client.name} symbols`,
      volatile: true,
      match: false,
      delay: 150,
      async candidates({ query, signal }) {
        if (!query) return [];
        const res = await request(client, 'workspace/symbol', { query }, { signal }).catch(() => []);
        return (res ?? []).filter((s) => s.location?.range || s.location?.uri).map((s) => {
          const path = uriToPath(s.location.uri) ?? s.location.uri;
          const rel = path.startsWith(client.root) ? path.slice(client.root.length) : abbreviateFileName(path);
          return {
            label: s.name,
            value: { uri: s.location.uri, range: s.location.range ?? { start: { line: 0, character: 0 } } },
            annotation: `${SYMBOL_KINDS[s.kind] ?? ''} ${s.containerName ? `${s.containerName} ` : ''}${rel}`,
          };
        });
      },
      actions: (v) => v,
      preview: (v) => gotoLocation(v, { jump: false }),
    }],
  });
  await gotoLocation(loc);
});

// ---------------------------------------------------------------------------
// Completion backend

const DASH_LANGUAGES = new Set(['css', 'scss', 'less', 'html', 'vue', 'svelte', 'astro', 'clojure', 'elisp']);

function wordBefore(b, pos) {
  const dash = DASH_LANGUAGES.has(b.lsp?.languageId);
  const isWord = (c) => SYMBOL_CHAR.test(c) || (dash && c === '-');
  const chars = Array.from(b.getText(b.lineStart(b.lineAt(pos)), pos));
  let i = chars.length;
  while (i > 0 && isWord(chars[i - 1])) i--;
  const word = chars.slice(i).join('');
  const after = b.getText(pos, pos + 2);
  return { word, midWord: !!after && isWord(String.fromCodePoint(after.codePointAt(0))) };
}

function triggerCharacterAt(b, pos) {
  const triggers = b.lsp?.client.capabilities.completionProvider?.triggerCharacters ?? [];
  if (!triggers.length || pos === 0) return null;
  const before = b.getText(Math.max(0, pos - 3), pos);
  return triggers.find((t) => t && before.endsWith(t)) ?? null;
}

defineCompletionBackend('lsp', {
  prefix(b, pos, ctx) {
    if (!b.lsp?.client.capabilities.completionProvider) return null;
    const { word, midWord } = wordBefore(b, pos);
    if (midWord) return null;
    if (word) return word.length && /^\p{N}/u.test(word) ? null : word;
    if (triggerCharacterAt(b, pos) || ctx?.manual) return { start: pos, text: '' };
    return null;
  },
  // After a trigger character ("." "::" ...) complete with nothing typed yet.
  minPrefix: (b, pre) => (pre.text === '' ? 0 : undefined),
  async candidates({ buffer: b, prefix, pos, signal, manual }) {
    const l = b.lsp;
    if (!l) return [];
    const trigger = prefix === '' ? triggerCharacterAt(b, pos) : null;
    const context = trigger ? { triggerKind: 2, triggerCharacter: trigger } : { triggerKind: 1 };
    if (l.incompleteAt === pos - prefix.length && !manual) context.triggerKind = 3;
    const res = await request(l.client, 'textDocument/completion', { ...docPosition(b, l.uri, pos), context }, { signal, timeout: 5000 });
    const items = Array.isArray(res) ? res : (res?.items ?? []);
    const incomplete = !Array.isArray(res) && !!res?.isIncomplete;
    l.incompleteAt = incomplete ? pos - prefix.length : null;
    const defaults = !Array.isArray(res) ? res?.itemDefaults : null;
    items.sort((x, y) => (x.sortText ?? x.label).localeCompare(y.sortText ?? y.label));
    return {
      incomplete,
      items: items.map((item) => {
        const edit = item.textEdit ?? (defaults?.editRange ? { range: defaults.editRange, newText: item.textEditText ?? item.insertText ?? item.label } : null);
        const raw = edit?.newText ?? item.insertText ?? item.label;
        const format = item.insertTextFormat ?? defaults?.insertTextFormat;
        const text = format === 2 ? expandSnippet(raw).text : raw;
        return {
          label: item.label,
          insertText: text,
          filterText: item.filterText ?? item.label,
          kind: COMPLETION_KINDS[item.kind] ?? undefined,
          annotation: item.labelDetails?.description ?? item.detail ?? '',
          lsp: { item, edit, format, client: l.client, requestPos: pos, buffer: b },
        };
      }),
    };
  },
  async doc(cand) {
    const { item, client } = cand.lsp;
    let resolved = cand.lsp.resolved ?? item;
    if (!item.documentation && client.capabilities.completionProvider?.resolveProvider && !cand.lsp.resolved) {
      resolved = (await client.request('completionItem/resolve', item).catch(() => null)) ?? item;
      cand.lsp.resolved = resolved;
    }
    const detail = resolved.detail && resolved.detail !== cand.annotation ? resolved.detail : '';
    return [detail, markupToText(resolved.documentation)].filter(Boolean).join('\n\n');
  },
  async insert(cand, ctx) {
    const { item, client, requestPos, format } = cand.lsp;
    const b = ctx.buffer;
    let resolved = cand.lsp.resolved ?? item;
    // Auto-imports and the like often only come with the resolved item.
    if (!resolved.additionalTextEdits && client.capabilities.completionProvider?.resolveProvider && !cand.lsp.resolved) {
      resolved = (await Promise.race([
        client.request('completionItem/resolve', item).catch(() => null),
        new Promise((r) => setTimeout(r, 1000)),
      ])) ?? item;
    }
    const edit = cand.lsp.edit;
    const range = edit?.range ?? edit?.insert;
    const start = range ? fromLsp(b, range.start) : ctx.start;
    // The edit's range ended where completion was asked; whatever was typed since goes too.
    const tail = range ? Math.max(0, fromLsp(b, range.end) - requestPos) : 0;
    const end = Math.min(b.length, ctx.pos + tail);
    const raw = edit?.newText ?? item.insertText ?? item.label;
    const { text, cursor } = format === 2 ? expandSnippet(raw) : { text: raw, cursor: null };
    const edits = [{ from: Math.min(start, end), to: end, text, main: true }];
    for (const e of resolved.additionalTextEdits ?? []) {
      const [from, to] = rangeFromLsp(b, e.range);
      edits.push({ from, to, text: e.newText ?? '' });
    }
    edits.sort((x, y) => y.from - x.from);
    let shift = 0;
    const main = edits.find((e) => e.main);
    for (const e of edits) {
      b.replaceText(e.from, e.to, e.text);
      if (!e.main && e.from < main.from) shift += e.text.length - (e.to - e.from);
    }
    b.point.set(main.from + shift + (cursor ?? text.length));
    if (resolved.command) client.request('workspace/executeCommand', { command: resolved.command.command, arguments: resolved.command.arguments }).catch(() => {});
  },
});

// ---------------------------------------------------------------------------
// Managing servers

function clientForCommand() {
  const b = currentBuffer();
  if (b?.lsp) return b.lsp.client;
  const live = clientsOf((c) => c.alive);
  if (live.length === 1) return live[0];
  return null;
}

async function pickClient(prompt) {
  const c = clientForCommand();
  if (c) return c;
  const live = clientsOf((x) => x.alive);
  if (!live.length) throw userError('No language server is running');
  return completingRead(prompt, live.map((x) => ({ label: x.label, value: x, annotation: abbreviateFileName(x.root) })));
}

defcommand('lsp', { doc: 'Start the language server for this buffer (asking for a server command if none is known or installed).' }, async () => {
  const b = currentBuffer();
  if (b.lsp) return message('%s is already running for this buffer', b.lsp.client.name);
  const client = await lspAttach(b, { interactive: true });
  if (client) message('LSP: %s ready', client.label);
});

defcommand('lsp-shutdown', { doc: 'Shut down the language server of this buffer\'s project.' }, async () => {
  const client = await pickClient('Shut down: ');
  for (const b of buffersOf(client)) lspDetach(b);
  for (const [k, c] of clients) if (c === client) clients.delete(k);
  await client.shutdown();
  message('LSP: %s shut down', client.label);
});

defcommand('lsp-restart', { doc: 'Restart the language server of this buffer\'s project (after changing its settings, or if it misbehaves).' }, async () => {
  const b = currentBuffer();
  const client = b?.lsp?.client ?? (await pickClient('Restart: ').catch(() => null));
  if (!client) {
    // Nothing running here (it exited, say): start fresh.
    missing.clear();
    return call('lsp');
  }
  const bufs = buffersOf(client);
  for (const x of bufs) lspDetach(x);
  for (const [k, c] of clients) if (c === client) clients.delete(k);
  await client.shutdown();
  missing.delete(client.name);
  for (const x of bufs) await lspAttach(x, { interactive: false });
  message('LSP: %s restarted', client.label);
});

defcommand('lsp-show-log', { doc: 'Show the log (stderr and messages) of this buffer\'s language server.' }, async () => {
  const client = await pickClient('Log of: ');
  const { displayBuffer } = await import('../core/window.js');
  displayBuffer(client.log, { otherWindow: true });
});

defcommand('lsp-describe-session', { doc: 'Describe the running language servers: projects, buffers and capabilities.' }, () => {
  const lines = [];
  const all = clientsOf();
  if (!all.length) lines.push('No language servers are running.');
  for (const c of all) {
    const info = c.serverInfo ? `${c.serverInfo.name} ${c.serverInfo.version ?? ''}`.trim() : c.server.command;
    const program = [abbreviateFileName(c.launch.command), ...(c.launch.args ?? [])].join(' ');
    lines.push(`${c.name}  [${c.state}]`, `  Root:     ${abbreviateFileName(c.root)}`, `  Program:  ${program}  (${info}${c.launch.installed ? ', installed by Polymer' : ''})`);
    lines.push(`  Buffers:  ${buffersOf(c).map((b) => b.name).join(', ') || '(none)'}`);
    const caps = Object.keys(c.capabilities).filter((k) => c.capabilities[k]).map((k) => k.replace(/Provider$/, '')).sort();
    lines.push(`  Supports: ${caps.join(', ')}`, '');
  }
  const b = currentBuffer();
  if (b?.file) {
    const candidates = serversForBuffer(b);
    lines.push(`Servers for ${b.mode}: ${candidates.map((s) => `${s.name}${missing.has(s.name) ? ' (not installed)' : ''}`).join(', ') || '(none; M-x lsp to enter a command)'}`);
  }
  showHelp(lines.join('\n'));
});

defcommand('lsp-describe-servers', { doc: 'List every language server Polymer knows: modes, program, how it installs and whether it is.' }, async () => {
  const lines = [
    'Language servers. The first one available for a mode is used; M-x lsp-install-server installs one,',
    'defineLanguageServer adds or changes one.',
    '',
    `${'Server'.padEnd(28)} ${'Modes'.padEnd(30)} ${'Status'.padEnd(26)} Installs with`,
  ];
  const sorted = languageServers().sort((x, y) => (x.modes[0] ?? '').localeCompare(y.modes[0] ?? '') || y.priority - x.priority);
  for (const s of sorted) {
    const m = await installedServer(s.name);
    const status = m ? `installed${m.version ? ` ${m.version}` : ''}` : missing.has(s.name) ? 'not found' : '';
    const how = installable(s) ? installLabel(s) : (manualInstructions(s) ? 'by hand (lsp-install-server says how)' : '');
    lines.push(`${s.name.padEnd(28)} ${s.modes.join(' ').padEnd(30)} ${status.padEnd(26)} ${how}`);
  }
  showHelp(lines.join('\n'));
});

// ---------------------------------------------------------------------------
// Installing servers

/** Detach and stop every running instance of server `name`. Returns the buffers it served. */
async function stopServer(name) {
  const bufs = [];
  for (const [k, c] of [...clients]) {
    if (c.name !== name) continue;
    bufs.push(...buffersOf(c));
    for (const x of buffersOf(c)) lspDetach(x);
    clients.delete(k);
    await c.shutdown();
  }
  return bufs;
}

async function chooseServer(prompt, servers) {
  const b = currentBuffer();
  const here = new Set(b?.file ? serversForBuffer(b) : []);
  const ordered = [...servers].sort((x, y) => (here.has(y) ? 1 : 0) - (here.has(x) ? 1 : 0) || x.name.localeCompare(y.name));
  const cands = [];
  for (const s of ordered) {
    const m = await installedServer(s.name);
    const how = installable(s) ? installLabel(s) : 'manual';
    cands.push({ label: s.name, value: s, annotation: `${s.modes.map((x) => x.replace(/-mode$/, '')).join(' ')}  ${how}${m ? `  [installed${m.version ? ` ${m.version}` : ''}]` : ''}` });
  }
  if (!cands.length) throw userError('No language servers to choose from');
  return completingRead(prompt, cands);
}

defcommand('lsp-install-server', { doc: 'Install a language server into ~/.polymer/servers/ (lsp-servers-directory); servers for the current buffer are listed first. Buffers waiting for it start using it.' }, async () => {
  const server = await chooseServer('Install language server: ', languageServers().filter((s) => s.install));
  if (!installable(server)) {
    message('%s has to be installed by hand: %s', server.name, manualInstructions(server) ?? 'no instructions known');
    return;
  }
  const bufs = await stopServer(server.name);
  if (await installAndAttach(server)) for (const x of bufs) if (!x.lsp) lspAttach(x).catch(reportError);
});

defcommand('lsp-update-server', { doc: 'Reinstall a language server Polymer installed, getting its latest version, and restart it.' }, async () => {
  const installed = [];
  for (const s of languageServers()) if (await installedServer(s.name)) installed.push(s);
  if (!installed.length) throw userError('No language servers are installed by Polymer (M-x lsp-install-server)');
  const server = await chooseServer('Update language server: ', installed);
  const bufs = await stopServer(server.name);
  if (await installAndAttach(server)) for (const x of bufs) if (!x.lsp) lspAttach(x).catch(reportError);
});

defcommand('lsp-uninstall-server', { doc: 'Stop a language server Polymer installed and delete it.' }, async () => {
  const installed = [];
  for (const s of languageServers()) if (await installedServer(s.name)) installed.push(s);
  if (!installed.length) throw userError('No language servers are installed by Polymer');
  const server = await chooseServer('Uninstall language server: ', installed);
  await stopServer(server.name);
  await uninstallServer(server.name);
  offered.add(server.name); // don't offer it straight back
  message('Uninstalled %s (%s)', server.name, abbreviateFileName(serverDirectory(server.name)));
});

/** Kill language servers left over from before a reload (SPC q r). */
export async function killOrphanLanguageServers() {
  if (!isTauri) return;
  const ours = new Set([...clients.values()].map((c) => c.procId));
  for (const p of (await invoke('proc_list')) ?? []) {
    if (p.tag === 'lsp' && !ours.has(p.id)) await invoke('proc_kill', { id: p.id }).catch(() => {});
  }
}

// Leaving the page (a reload, quitting): ask servers to exit.
window.addEventListener('pagehide', () => {
  for (const c of clients.values()) if (c.alive) c.kill();
});

// ---------------------------------------------------------------------------
// Highlighting the symbol at point (textDocument/documentHighlight)

let symbolHighlights = []; // { overlay } for the buffer they're in

function clearSymbolHighlights() {
  for (const ov of symbolHighlights) deleteOverlay(ov);
  symbolHighlights = [];
}

defcommand('lsp-highlight-symbol', { doc: 'Highlight every occurrence of the symbol at point in this buffer (reads and writes differently). They stay until the cursor leaves them or the text changes.' }, async () => {
  const { b, client, uri } = requireLsp('documentHighlightProvider');
  const res = await request(client, 'textDocument/documentHighlight', docPosition(b, uri));
  clearSymbolHighlights();
  if (!res?.length) throw userError('Nothing to highlight here');
  for (const h of res) {
    const [from, to] = rangeFromLsp(b, h.range);
    const kind = { 2: 'read', 3: 'write' }[h.kind] ?? 'text';
    symbolHighlights.push(makeOverlay(b, from, to, { face: `lsp-highlight lsp-highlight-${kind}`, priority: 5 }));
  }
  message('%d occurrence%s', res.length, res.length === 1 ? '' : 's');
});

// They go when the cursor isn't on one of them any more, or the buffer changes.
addHook('post-command-hook', function lspClearSymbolHighlights(name) {
  if (!symbolHighlights.length || name === 'lsp-highlight-symbol') return;
  const b = currentBuffer();
  const live = symbolHighlights.filter((ov) => ov.live);
  if (!live.length || live[0].buffer !== b || !live.some((ov) => ov.start <= b.point.pos && b.point.pos <= ov.end)) clearSymbolHighlights();
});
addHook('after-change-functions', function lspSymbolHighlightsEdited(b) {
  if (symbolHighlights.some((ov) => ov.buffer === b)) clearSymbolHighlights();
});

// ---------------------------------------------------------------------------
// Toggles

function deftoggle(name, variable, what) {
  defcommand(name, { doc: `Turn ${what} on or off (sets ${variable} everywhere).` }, () => {
    const on = !getVarOr(variable, false, null);
    setq(variable, on, null);
    for (const b of bufferList({ all: true })) if (b.lsp) { b.lspDiagLines = null; b.touch(); }
    message('%s %s', what[0].toUpperCase() + what.slice(1), on ? 'on' : 'off');
  });
}

deftoggle('lsp-toggle-inline-diagnostics', 'lsp-diagnostics-inline', 'diagnostics at the end of lines');
deftoggle('lsp-toggle-diagnostics-echo', 'lsp-diagnostics-echo', 'the diagnostic at point in the echo area');
deftoggle('lsp-toggle-signature-help', 'lsp-signature-help', 'signature help while typing');
deftoggle('lsp-toggle-format-on-save', 'lsp-format-on-save', 'formatting on save');
deftoggle('lsp-toggle-progress', 'lsp-progress', 'server progress in the echo area');
deftoggle('lsp-toggle-auto-start', 'lsp-auto-start', 'starting language servers when files are visited');

// ---------------------------------------------------------------------------
// Keys

defineKey({ keymaps: 'lsp-mode-map', states: 'normal' }, {
  'g d': 'lsp-find-definition',
  'g D': 'lsp-find-declaration',
  'g r': 'lsp-find-references',
  'g I': 'lsp-find-implementation',
  'K': 'lsp-describe-thing-at-point',
  '] d': 'lsp-next-diagnostic',
  '[ d': 'lsp-previous-diagnostic',
});

// SPC l: everything LSP. The common actions are one key; goto, errors, workspace (the
// servers themselves) and toggles are groups. In visual state, format and code actions
// apply to the selection.
defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'l': { label: 'lsp' },
  'l a': 'lsp-code-action',
  'l r': 'lsp-rename',
  'l f': 'lsp-format-buffer',
  'l o': 'lsp-organize-imports',
  'l h': 'lsp-describe-thing-at-point',
  'l k': 'lsp-signature-help',
  'l H': 'lsp-highlight-symbol',
  'l s': 'lsp-document-symbols',
  'l S': 'lsp-workspace-symbols',
  'l d': 'lsp-find-definition',
  'l R': 'lsp-find-references',
  'l n': 'lsp-next-diagnostic',
  'l p': 'lsp-previous-diagnostic',
  'l l': 'lsp',

  'l g': { label: 'goto' },
  'l g d': 'lsp-find-definition',
  'l g D': 'lsp-find-declaration',
  'l g r': 'lsp-find-references',
  'l g i': 'lsp-find-implementation',
  'l g t': 'lsp-find-type-definition',
  'l g s': 'lsp-document-symbols',
  'l g S': 'lsp-workspace-symbols',

  'l e': { label: 'errors' },
  'l e l': 'lsp-list-diagnostics',
  'l e n': 'lsp-next-diagnostic',
  'l e p': 'lsp-previous-diagnostic',

  'l w': { label: 'workspace' },
  'l w s': 'lsp',
  'l w r': 'lsp-restart',
  'l w q': 'lsp-shutdown',
  'l w d': 'lsp-describe-session',
  'l w l': 'lsp-show-log',
  'l w a': 'lsp-describe-servers',
  'l w i': 'lsp-install-server',
  'l w u': 'lsp-update-server',
  'l w x': 'lsp-uninstall-server',

  'l T': { label: 'toggle' },
  'l T d': 'lsp-toggle-inline-diagnostics',
  'l T e': 'lsp-toggle-diagnostics-echo',
  'l T s': 'lsp-toggle-signature-help',
  'l T f': 'lsp-toggle-format-on-save',
  'l T p': 'lsp-toggle-progress',
  'l T a': 'lsp-toggle-auto-start',
  'l T m': 'lsp-mode',
});

// ---------------------------------------------------------------------------
// Programmatic query API (used by src/lsp/mcp.js)

const LOCATION_CAPABILITY = {
  'textDocument/definition': 'definitionProvider',
  'textDocument/declaration': 'declarationProvider',
  'textDocument/typeDefinition': 'typeDefinitionProvider',
  'textDocument/implementation': 'implementationProvider',
  'textDocument/references': 'referencesProvider',
};

const SEVERITY_MAP = { error: 1, warning: 2, info: 3, information: 3, hint: 4 };

function clampPositiveInt(v, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function lspPositionFrom1Based(b, line, column = 1) {
  const lineIdx = Math.max(0, Math.min(b.lineCount - 1, clampPositiveInt(line, 1) - 1));
  const lineLen = b.lineText(lineIdx).length;
  const colIdx = Math.max(0, Math.min(lineLen, clampPositiveInt(column, 1) - 1));
  return toLsp(b, b.offsetAt(lineIdx, colIdx));
}

const IDENT_CHAR = /[A-Za-z0-9_$]/;

/**
 * Find the 1-based column of `symbol` in `lineText` (preferring whole-identifier matches),
 * or null if not found.
 */
export function findSymbolColumnOnLine(lineText, symbol, { wholeWordOnly = false } = {}) {
  if (!lineText || !symbol) return null;
  const s = String(symbol);
  let idx = lineText.indexOf(s);
  let firstSubstring = -1;
  while (idx !== -1) {
    if (firstSubstring === -1) firstSubstring = idx;
    const beforeOk = idx === 0 || !IDENT_CHAR.test(lineText[idx - 1]);
    const afterIdx = idx + s.length;
    const afterOk = afterIdx >= lineText.length || !IDENT_CHAR.test(lineText[afterIdx]);
    if (beforeOk && afterOk) return idx + 1;
    idx = lineText.indexOf(s, idx + 1);
  }
  return !wholeWordOnly && firstSubstring >= 0 ? firstSubstring + 1 : null;
}

/**
 * Resolve a 0-based LSP position in `b` from 1-based `{ line, column, symbol }`.
 * When `symbol` is given, locates it on `line` (searching ±5 nearby lines if slightly off,
 * or the whole buffer if `line` is omitted) so callers don't have to count columns.
 */
export function resolveLspPosition(b, { line, column, symbol } = {}) {
  const sym = typeof symbol === 'string' ? symbol.trim() : '';
  const hasLine = line !== undefined && line !== null && Number.isInteger(Number(line)) && Number(line) > 0;
  const hasCol = column !== undefined && column !== null && Number.isInteger(Number(column)) && Number(column) > 0;

  if (sym) {
    const searchLines = (lineIndices) => {
      for (const wholeWordOnly of [true, false]) {
        for (const li of lineIndices) {
          const col1 = findSymbolColumnOnLine(b.lineText(li), sym, { wholeWordOnly });
          if (col1 !== null) return toLsp(b, b.offsetAt(li, col1 - 1));
        }
      }
      return null;
    };
    if (hasLine) {
      const target = Math.max(0, Math.min(b.lineCount - 1, Number(line) - 1));
      const order = [target];
      for (let delta = 1; delta <= 5; delta++) {
        if (target - delta >= 0) order.push(target - delta);
        if (target + delta < b.lineCount) order.push(target + delta);
      }
      const found = searchLines(order);
      if (found) return found;
      if (hasCol) return lspPositionFrom1Based(b, line, column);
      throw new Error(`Symbol "${sym}" not found near line ${line}${b.file ? ` in ${abbreviateFileName(b.file)}` : ''}`);
    }
    const allLines = Array.from({ length: b.lineCount }, (_, i) => i);
    const found = searchLines(allLines);
    if (found) return found;
    throw new Error(`Symbol "${sym}" not found${b.file ? ` in ${abbreviateFileName(b.file)}` : ''}`);
  }

  if (!hasLine) throw new Error('Provide `line` (with `symbol` or `column`) or `symbol`');
  if (hasCol) return lspPositionFrom1Based(b, line, column);
  const lineIdx = Math.max(0, Math.min(b.lineCount - 1, Number(line) - 1));
  const text = b.lineText(lineIdx);
  const firstNonWs = text.search(/\S/);
  return toLsp(b, b.offsetAt(lineIdx, firstNonWs >= 0 ? firstNonWs : 0));
}

async function waitForColdStartIndexing(client, idleMs = 1200, progressMaxMs = 3000) {
  const start = performance.now();
  await new Promise((r) => setTimeout(r, 250));
  while (client.alive) {
    const elapsed = performance.now() - start;
    if (client.progress?.size > 0) {
      if (elapsed >= progressMaxMs) return;
    } else if (elapsed >= idleMs) {
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function openFileForLsp(fullPath) {
  const existing = await bufferForPath(fullPath, { create: false });
  if (existing) return existing;
  suppressAutoStart++;
  try {
    return await findFileNoselect(fullPath);
  } finally {
    suppressAutoStart--;
  }
}

/**
 * Ensure a language server is running and attached to `path` (opening it in the background
 * without stealing focus or triggering Helm install popups).
 */
export async function lspEnsureForPath(path, { cwd, promptInstall = null } = {}) {
  if (!path || typeof path !== 'string') throw new Error('path is required');
  const fullPath = expandFileName(path, cwd || undefined);
  const b = await openFileForLsp(fullPath);
  if (!canUseLsp(b)) throw new Error(`${abbreviateFileName(fullPath)} cannot use LSP (binary or custom buffer)`);
  if (b.lsp?.client?.alive) {
    b.lsp.client.flush?.();
    return { buffer: b, client: b.lsp.client, uri: b.lsp.uri, coldStarted: false };
  }
  const servers = serversForBuffer(b);
  if (!servers.length) {
    throw new Error(`No language server is configured for ${b.mode} (${abbreviateFileName(fullPath)})`);
  }
  // Check whether a matching alive server already exists for this project root.
  let alreadyWarm = false;
  for (const server of servers) {
    const root = await findRoot(b, server);
    if (root !== null && clients.get(`${server.name}\0${root}`)?.alive) {
      alreadyWarm = true;
      break;
    }
  }
  const client = await lspAttach(b, { interactive: false, promptInstall });
  if (!client || !b.lsp) {
    const installing = servers.find((s) => installInProgress(s.name));
    if (installing) {
      throw new Error(`LSP server ${installing.name} is currently being installed; try again once installation finishes.`);
    }
    const names = servers.map((s) => s.name).join(', ');
    const logErr = servers
      .map((s) => {
        const log = bufferList({ all: true }).find((x) => x.name === `*lsp ${s.name}*`);
        if (!log) return null;
        const line = log.getText().split('\n').reverse().find((l) => /failed|error/i.test(l));
        return line ? `${s.name}: ${line.replace(/^;;\s*/, '').trim()}` : null;
      })
      .find(Boolean);
    const how = manualInstructions(servers[0]);
    throw new Error(
      `No language server for ${b.mode} is running (${names}).`
      + (logErr ? ` Last error — ${logErr}` : (how ? ` Install manually: ${how}` : ' It is not installed or installation was declined.')),
    );
  }
  client.flush?.();
  return { buffer: b, client, uri: b.lsp.uri, coldStarted: !alreadyWarm };
}

function relativeToRoot(path, root) {
  if (!path) return '';
  if (root && path.startsWith(root)) return path.slice(root.length);
  return abbreviateFileName(path);
}

/** Query definition / declaration / typeDefinition / implementation / references at 1-based line, column/symbol. */
export async function lspLocationsFor(path, line, column, method, { cwd, symbol, promptInstall = null, extra = {}, limit = 50 } = {}) {
  const capability = LOCATION_CAPABILITY[method];
  if (!capability) throw new Error(`Unsupported LSP location method: ${method}`);
  const { buffer: b, client, uri, coldStarted } = await lspEnsureForPath(path, { cwd, promptInstall });
  if (!client.capabilities[capability]) throw new Error(`${client.name} does not support ${method}`);
  const position = resolveLspPosition(b, { line, column, symbol });
  let all = normalizeLocations(await request(client, method, { textDocument: { uri }, position, ...extra }));
  if (coldStarted && !all.length) {
    await waitForColdStartIndexing(client);
    all = normalizeLocations(await request(client, method, { textDocument: { uri }, position, ...extra }));
  }
  const cap = clampPositiveInt(limit, 50);
  const sliced = all.slice(0, cap);
  const texts = await locationLines(sliced);
  const locations = sliced.map((l) => {
    const locPath = uriToPath(l.uri) ?? l.uri;
    const text = (texts.get(locPath)?.(l.range.start.line) ?? '').trim();
    return {
      path: locPath,
      relativePath: relativeToRoot(locPath, client.root),
      line: l.range.start.line + 1,
      column: l.range.start.character + 1,
      endLine: l.range.end.line + 1,
      endColumn: l.range.end.character + 1,
      text,
    };
  });
  return {
    server: client.name,
    root: client.root,
    coldStarted,
    total: all.length,
    truncated: all.length > cap,
    locations,
  };
}

/** Query hover documentation / type signature at 1-based line, column/symbol. */
export async function lspHoverFor(path, line, column, { cwd, symbol, promptInstall = null } = {}) {
  const { buffer: b, client, uri, coldStarted } = await lspEnsureForPath(path, { cwd, promptInstall });
  if (!client.capabilities.hoverProvider) throw new Error(`${client.name} does not support textDocument/hover`);
  const position = resolveLspPosition(b, { line, column, symbol });
  let res = await request(client, 'textDocument/hover', { textDocument: { uri }, position });
  let contents = markupToText(res?.contents).trim();
  if (coldStarted && !contents) {
    await waitForColdStartIndexing(client);
    res = await request(client, 'textDocument/hover', { textDocument: { uri }, position });
    contents = markupToText(res?.contents).trim();
  }
  const range = res?.range
    ? {
        line: res.range.start.line + 1,
        column: res.range.start.character + 1,
        endLine: res.range.end.line + 1,
        endColumn: res.range.end.character + 1,
      }
    : null;
  return { server: client.name, coldStarted, contents: contents || null, range };
}

/** Query document symbols for `path`. */
export async function lspDocumentSymbolsFor(path, { cwd, promptInstall = null, limit = 200 } = {}) {
  const { buffer: b, client, uri, coldStarted } = await lspEnsureForPath(path, { cwd, promptInstall });
  if (!client.capabilities.documentSymbolProvider) throw new Error(`${client.name} does not support textDocument/documentSymbol`);
  let all = flattenSymbols(await request(client, 'textDocument/documentSymbol', { textDocument: { uri } }));
  if (coldStarted && !all.length) {
    await waitForColdStartIndexing(client);
    all = flattenSymbols(await request(client, 'textDocument/documentSymbol', { textDocument: { uri } }));
  }
  const cap = clampPositiveInt(limit, 200);
  const symbols = all.slice(0, cap).map((s) => ({
    name: s.name,
    kind: SYMBOL_KINDS[s.kind] ?? String(s.kind ?? ''),
    container: s.container || undefined,
    detail: s.detail || undefined,
    line: (s.range?.start?.line ?? 0) + 1,
    column: (s.range?.start?.character ?? 0) + 1,
    endLine: (s.range?.end?.line ?? s.range?.start?.line ?? 0) + 1,
  }));
  return {
    server: client.name,
    coldStarted,
    path: b.file,
    total: all.length,
    truncated: all.length > cap,
    symbols,
  };
}

/** Query workspace symbols matching `query`. Uses `path` (if given) or active workspace LSP clients. */
export async function lspWorkspaceSymbolsFor(query, { path, cwd, promptInstall = null, limit = 50 } = {}) {
  let targetClients = [];
  let coldStarted = false;
  if (path) {
    const res = await lspEnsureForPath(path, { cwd, promptInstall });
    targetClients = [res.client];
    coldStarted = res.coldStarted;
  } else {
    const normCwd = cwd ? asDirectory(cwd.replace(/\\/g, '/')) : null;
    const alive = clientsOf((c) => c.alive && c.capabilities.workspaceSymbolProvider);
    targetClients = normCwd
      ? alive.filter((c) => normCwd.startsWith(c.root) || c.root.startsWith(normCwd))
      : alive;
    if (!targetClients.length && alive.length) targetClients = alive;
    if (!targetClients.length) {
      // Try attaching to an already-open file buffer in cwd.
      const candidateBuf = bufferList({ all: true }).find((b) =>
        canUseLsp(b) && (!normCwd || b.file.startsWith(normCwd)) && serversForBuffer(b).length > 0,
      );
      if (candidateBuf) {
        const res = await lspEnsureForPath(candidateBuf.file, { cwd, promptInstall });
        if (res.client.capabilities.workspaceSymbolProvider) {
          targetClients = [res.client];
          coldStarted = res.coldStarted;
        }
      }
    }
    if (!targetClients.length) {
      throw new Error('No active language server supports workspace/symbol. Pass `path` to any source file in the project to start one.');
    }
  }
  const cap = clampPositiveInt(limit, 50);
  const queryAll = async () => {
    const out = [];
    for (const client of targetClients) {
      if (!client.capabilities.workspaceSymbolProvider) continue;
      const res = await request(client, 'workspace/symbol', { query: String(query ?? '') }).catch(() => []);
      for (const s of res ?? []) {
        const uri = s.location?.uri;
        if (!uri) continue;
        const locPath = uriToPath(uri) ?? uri;
        const range = s.location?.range ?? { start: { line: 0, character: 0 } };
        out.push({
          server: client.name,
          name: s.name,
          kind: SYMBOL_KINDS[s.kind] ?? String(s.kind ?? ''),
          container: s.containerName || undefined,
          path: locPath,
          relativePath: relativeToRoot(locPath, client.root),
          line: range.start.line + 1,
          column: range.start.character + 1,
        });
      }
    }
    return out;
  };
  let all = await queryAll();
  if (coldStarted && !all.length && targetClients[0]) {
    await waitForColdStartIndexing(targetClients[0]);
    all = await queryAll();
  }
  return {
    servers: targetClients.map((c) => c.name),
    coldStarted,
    total: all.length,
    truncated: all.length > cap,
    symbols: all.slice(0, cap),
  };
}

function parseMaxSeverity(severity) {
  if (severity === undefined || severity === null || severity === '') return 4;
  if (typeof severity === 'number') return severity;
  const key = String(severity).toLowerCase();
  if (key in SEVERITY_MAP) return SEVERITY_MAP[key];
  const n = Number(key);
  return Number.isFinite(n) ? n : 4;
}

function formatDiagnostic(d, path, root) {
  return {
    path,
    relativePath: relativeToRoot(path, root),
    line: (d.range?.start?.line ?? 0) + 1,
    column: (d.range?.start?.character ?? 0) + 1,
    endLine: (d.range?.end?.line ?? d.range?.start?.line ?? 0) + 1,
    endColumn: (d.range?.end?.character ?? d.range?.start?.character ?? 0) + 1,
    severity: SEVERITIES[d.severity ?? 1] ?? 'error',
    source: d.source || undefined,
    code: d.code !== undefined && d.code !== null ? String(d.code) : undefined,
    message: String(d.message ?? ''),
  };
}

async function waitForDiagnostics(client, uri, prevGen, maxMs = 1500) {
  const deadline = performance.now() + maxMs;
  while (performance.now() < deadline) {
    if (diagGeneration !== prevGen || client.diagnostics.has(uri)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Return LSP diagnostics for one `path` (starting/attaching LSP as needed) or all active clients. */
export async function lspDiagnosticsFor({ path, cwd, severity, limit = 100, promptInstall = null } = {}) {
  const maxSev = parseMaxSeverity(severity);
  const cap = clampPositiveInt(limit, 100);
  if (path) {
    const prevGen = diagGeneration;
    const { buffer: b, client, uri, coldStarted } = await lspEnsureForPath(path, { cwd, promptInstall });
    if (coldStarted && !client.diagnostics.has(uri)) await waitForDiagnostics(client, uri, prevGen);
    const list = (client.diagnostics.get(uri) ?? []).filter((d) => (d.severity ?? 1) <= maxSev);
    const sorted = [...list].sort((a, x) => (a.range?.start?.line ?? 0) - (x.range?.start?.line ?? 0) || (a.severity ?? 1) - (x.severity ?? 1));
    return {
      server: client.name,
      coldStarted,
      path: b.file,
      total: sorted.length,
      truncated: sorted.length > cap,
      diagnostics: sorted.slice(0, cap).map((d) => formatDiagnostic(d, b.file, client.root)),
    };
  }
  const normCwd = cwd ? asDirectory(cwd.replace(/\\/g, '/')) : null;
  const alive = clientsOf((c) => c.alive);
  const filtered = normCwd
    ? alive.filter((c) => normCwd.startsWith(c.root) || c.root.startsWith(normCwd))
    : alive;
  const targetClients = filtered.length ? filtered : alive;
  const all = [];
  for (const client of targetClients) {
    for (const [uri, list] of client.diagnostics.entries()) {
      const p = uriToPath(uri) ?? uri;
      if (normCwd && !p.startsWith(normCwd)) continue;
      for (const d of list) {
        if ((d.severity ?? 1) <= maxSev) all.push(formatDiagnostic(d, p, client.root));
      }
    }
  }
  all.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
  return {
    servers: targetClients.map((c) => c.name),
    total: all.length,
    truncated: all.length > cap,
    diagnostics: all.slice(0, cap),
  };
}
