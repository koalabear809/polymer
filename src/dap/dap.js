// Debugging with the Debug Adapter Protocol.
//
// SPC d d (M-x dap-debug) picks a launch configuration (from the project's
// .vscode/launch.json, the templates of the buffer's debug adapters, or your own from
// defineDebugTemplate) and starts it. If the debug adapter it needs isn't installed, Polymer
// offers to install it (dap-auto-install), into ~/.polymer/debug-adapters/<name>/.
//
// While debugging: F5 / SPC d c continue, F10 / SPC d n next, F11 / SPC d i step in,
// S-F11 / SPC d o step out, F6 / SPC d p pause, S-F5 / SPC d q stop. F9 / SPC d b b toggles a
// breakpoint (clicking the gutter's sign column too). The debug sidebar (SPC d u) shows
// threads, the call stack, variables, watches and breakpoints; *dap-repl* (SPC d r)
// shows the program's output and evaluates expressions in the selected frame.

import {
  defcommand, defvar, getVarOr, setLocal, addHook, setq, call,
} from '../core/registry.js';
import { defineKey, keymap } from '../core/keymap.js';
import { currentBuffer, bufferList, getBuffer, getBufferCreate } from '../core/buffer.js';
import { defineMajorMode, setMajorMode, addEmulationKeymaps } from '../core/modes.js';
import {
  selectedWindow, setWindowBuffer, selectWindow, windowList, displayBuffer, splitWindow,
} from '../core/window.js';
import { Marker } from '../core/marker.js';
import { message, echo } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { completingRead, readString, yesOrNo } from '../core/helm/helm.js';
import { isTauri } from '../core/host.js';
import { scheduleRedisplay } from '../core/redisplay.js';
import { addGlobalDecorator, invalidateAllViews } from '../core/view.js';
import {
  askInTurn, capture, platform,
} from '../core/installer.js';
import { createToolInstaller } from '../core/tool-install.js';
import {
  dirname, asDirectory, stripSlash, readTextFile, findFileNoselect, homeDirectory, abbreviateFileName,
  basename, pathInfo, isAbsolute,
} from '../core/files.js';
import { reportError } from '../core/command-loop.js';
import {
  defineSidebar, showSidebar, toggleSidebar, refreshSidebar, isSidebarVisible, sidebarItemAtPoint,
} from '../core/sidebar.js';
import { pushJump, visualRange, rangeText, setState } from '../vim/core.js';
import { showHelp } from '../commands/help.js';
import { readFileName } from '../commands/files.js';
import { openTerminal } from '../terminal/term.js';
import { defineCompletionBackend } from '../completion/completion.js';
import { DapSession } from './session.js';
import { stdioLink, serverLink, tcpLink, killOrphanDebugAdapters } from './transport.js';
import {
  debugAdapter, debugAdapters, adaptersForBuffer, adaptersForType,
} from './adapters.js';
import {
  parseLaunchJson, contextVariables, substitute, platformConfiguration,
} from './launch.js';
import {
  toggleBreakpoint, setBreakpoint, removeBreakpoint, breakpointAt, breakpointsIn, breakpointLine, allBreakpoints,
  clearBreakpoints, clearTemporaryBreakpoints, breakpointsByFile, breakpointsForAdapter, onBreakpointsChanged,
  breakpointsVersion, loadSavedBreakpoints, breakpointFiles,
} from './breakpoints.js';

defvar('dap-auto-install', 'ask', { doc: 'What to do when debugging needs a debug adapter that isn\'t installed but Polymer can install: "ask" (default), true (install without asking) or false (only say so; M-x dap-debug still offers). M-x dap-install-adapter installs one any time.' });
defvar('dap-adapters-directory', null, { doc: 'Directory debug adapters are installed into (one subdirectory per adapter). Default: debug-adapters/ in the config directory (~/.polymer/debug-adapters/).' });
defvar('dap-auto-show-ui', true, { doc: 'Show the debug sidebar when a debug session starts.' });
defvar('dap-auto-show-repl', true, { doc: 'Show *dap-repl* (the program\'s output and an expression prompt) in another window when a debug session starts.' });
defvar('dap-focus-on-stop', true, { doc: 'When the program stops, select the window showing where (otherwise it\'s shown without moving the cursor there).' });
defvar('dap-sign-column', 'breakpoints', { doc: 'Where the gutter gets a sign column for breakpoints and the current line: "breakpoints" (default: in buffers that have one, or where the program stopped), true (every file a debugger can handle, so clicking there sets the first one), or false (never; breakpoints still work).' });
defvar('dap-debug-templates', [], { doc: 'Your own launch configurations, offered by dap-debug (also defineDebugTemplate(name, config)). Like launch.json entries: { name, type, request, program, ... }; "adapter" names the adapter directly.' });
defvar('dap-exception-filters', {}, { doc: 'Exception breakpoint filters to enable, by adapter name (e.g. { debugpy: ["raised", "uncaught"] }). M-x dap-exception-breakpoints sets them. Adapters not listed use their defaults.' });
defvar('dap-watch-expressions', [], { doc: 'Expressions shown in the Watch section of the debug sidebar (SPC d w adds one).' });
defvar('dap-request-timeout', 10000, { doc: 'Milliseconds to wait for a debug adapter to answer a request.' });
defvar('dap-repl-max-lines', 10000, { doc: 'Lines kept in *dap-repl*.' });
defvar('dap-log-max', 5000, { doc: 'Lines kept in *dap log*.' });
defvar('dap-variables-limit', 300, { doc: 'Most children of one variable shown in the debug sidebar.' });

const installer = createToolInstaller({
  what: 'debug adapter',
  directoryVar: 'dap-adapters-directory',
  subdirectory: 'debug-adapters',
  manifest: 'polymer-adapter.json',
  logBuffer: '*dap install*',
  tag: 'dap-install',
});
export const {
  installedTool: installedAdapter, installTool: installAdapter, uninstallTool: uninstallAdapter, installable, installLabel,
  manualInstructions,
} = installer;

const userError = (msg) => new PolymerError('user-error', msg);
platform().catch(() => {}); // (install recipes are chosen by it)
const timeout = () => getVarOr('dap-request-timeout', 10000, null);

// Breakpoints and watches are kept between sessions.
setq('savehist-variables', [...new Set([...getVarOr('savehist-variables', [], null), 'dap-saved-breakpoints', 'dap-watch-expressions', 'dap-exception-filters'])], null);
addHook('after-init-hook', function dapLoadBreakpoints() {
  loadSavedBreakpoints();
  for (const b of bufferList({ all: true })) updateSignColumn(b);
});

// ---------------------------------------------------------------------------
// Log

let logBuf = null;
function logBuffer() {
  if (!logBuf?.live) {
    logBuf = getBufferCreate('*dap log*');
    if (logBuf.mode !== 'messages-buffer-mode') setMajorMode(logBuf, 'messages-buffer-mode');
    logBuf.undoEnabled = false;
  }
  return logBuf;
}

function logLine(text) {
  logBuffer();
  logBuf.append(text.endsWith('\n') ? text : `${text}\n`);
  const max = getVarOr('dap-log-max', 5000, null);
  const excess = logBuf.lineCount - max;
  if (max && excess > 200) logBuf.deleteText(0, logBuf.lineStart(excess), { inhibitReadOnly: true, undo: false });
}

// ---------------------------------------------------------------------------
// Sessions

const sessions = []; // every live session, children too
let current = null;  // the one commands act on
let marksVersion = 0;

export const debugSessions = () => sessions.filter((s) => !s.ended);
export const currentDebugSession = () => (current && !current.ended ? current : null);
const rootOf = (s) => { let r = s; while (r?.parent) r = r.parent; return r; };

function setCurrent(s) {
  if (current === s) return;
  current = s;
  changed();
}

/** The session to act on: the current one, or a stopped child of it (js-debug runs the program in a child). */
function activeSession() {
  let s = currentDebugSession() ?? debugSessions().at(-1) ?? null;
  if (s && s.state !== 'stopped') {
    const stoppedKid = debugSessions().find((x) => x.state === 'stopped' && rootOf(x) === rootOf(s));
    if (stoppedKid) s = stoppedKid;
  }
  return s;
}

function requireSession({ stopped = false } = {}) {
  const s = activeSession();
  if (!s) throw userError('No debug session (SPC d d starts one)');
  if (stopped && s.state !== 'stopped') throw userError(s.state === 'starting' ? 'The debug session is still starting' : 'The program is running (SPC d p pauses it)');
  return s;
}

let refreshTimer = null;
/** Something about sessions changed: redraw the marks in buffers and (soon) the sidebar. */
function changed() {
  marksVersion++;
  invalidateAllViews();
  scheduleRedisplay();
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (isSidebarVisible(SIDEBAR)) refreshSidebar(SIDEBAR).catch(reportError);
  }, 40);
}

const ui = {
  breakpoints: () => breakpointsByFile(),
  functionBreakpoints: () => functionBreakpoints,
  exceptionFilters: (s) => {
    const all = getVarOr('dap-exception-filters', {}, null) ?? {};
    return Array.isArray(all[s.adapter.name]) ? all[s.adapter.name] : null;
  },
  onState: () => changed(),
  onStopped: (s, info) => onStopped(s, info).catch(reportError),
  onContinued: () => changed(),
  onOutput: (s, category, text) => replOutput(text, OUTPUT_FACES[category] ?? '', s),
  onTerminated: (s) => onEnded(s),
  runInTerminal: (s, args) => runInTerminal(s, args),
  startChild: (s, args) => startChild(s, args),
  log: (s, text) => logLine(`[${s.label}] ${text.replace(/\n$/, '')}`),
};

function register(s) {
  sessions.push(s);
  changed();
}

async function onStopped(s, info) {
  // Run to cursor's breakpoint has done its job (or another stop came first).
  clearTemporaryBreakpoints();
  setCurrent(s);
  const reason = info.description || info.reason || 'paused';
  const text = info.text ? `: ${info.text}` : '';
  message('DAP: %s stopped (%s)%s', s.label, reason, text);
  if (info.focus !== false) await showFrame(s, s.frame, { select: getVarOr('dap-focus-on-stop', true, null) });
  changed();
}

function onEnded(s) {
  const i = sessions.indexOf(s);
  if (i >= 0) sessions.splice(i, 1);
  if (current === s) current = (s.parent && !s.parent.ended ? s.parent : null) ?? debugSessions().at(-1) ?? null;
  if (s.announced && !s.parent) {
    const code = s.exitCode ?? s.children.find((c) => c.exitCode !== null)?.exitCode;
    message('DAP: %s ended%s', s.label, code !== null && code !== undefined ? ` (exit code ${code})` : '');
    replOutput(`--- ${s.label} ended ---\n`, 'dap-repl-dim');
  }
  if (!debugSessions().length) clearTemporaryBreakpoints();
  changed();
}

async function runInTerminal(s, args) {
  const [command, ...rest] = args.args ?? [];
  if (!command) throw new Error('runInTerminal without a program');
  await openTerminal({
    command,
    args: rest,
    cwd: args.cwd || undefined,
    env: args.env ?? undefined,
    name: `*debug: ${args.title ?? s.name}*`,
    otherWindow: true,
  });
  return {};
}

async function startChild(parent, args) {
  const link = parent.link.child?.();
  if (!link) throw new Error(`${parent.adapter.name} asked for a child session, which needs a new connection`);
  const configuration = args.configuration ?? {};
  const config = { ...configuration, request: args.request ?? configuration.request ?? 'launch' };
  const child = new DapSession({ adapter: parent.adapter, config, link, ui, parent, timeout: timeout() });
  parent.children.push(child);
  register(child);
  await child.start();
  if (current === parent) setCurrent(child);
}

// ---------------------------------------------------------------------------
// Finding adapters

const probes = new Map(); // command -> Promise<boolean> (on PATH?)

/** Whether `command` runs at all (it's on PATH). Remembered for the session. */
function onPath(command) {
  if (!probes.has(command)) {
    const ran = capture(command, ['--version']).then(() => true, (e) => !e.notFound);
    // (It started, at least, if it's still going: one that ignores --version.)
    probes.set(command, Promise.race([ran, new Promise((r) => setTimeout(() => r(true), 5000))]));
  }
  return probes.get(command);
}

/** Ways to run `adapter`, best first: { command, args, env, installed }. Only ones that should work. */
async function launchesFor(adapter) {
  const out = [];
  const m = await installedAdapter(adapter.name);
  if (m) {
    const l = adapter.installed ? adapter.installed(m) : { command: m.bin, args: adapter.args ?? [] };
    out.push({ ...l, env: { ...(adapter.env ?? {}), ...(m.env ?? {}) }, installed: true });
  }
  for (const command of [].concat(adapter.command ?? [])) {
    if (adapter.check) {
      const [program, ...args] = adapter.check;
      const ok = await capture(program, args).then((r) => r.code === 0, () => false);
      if (!ok) continue;
    } else if (!(await onPath(command))) {
      continue;
    }
    out.push({ command, args: adapter.args ?? [], env: adapter.env ?? null, installed: false });
  }
  if (adapter.resolve) {
    const [program, ...args] = adapter.resolve;
    const r = await capture(program, args).catch(() => null);
    const path = r?.code === 0 ? r.stdout.trim().split('\n')[0].trim().replace(/\\/g, '/') : '';
    if (path) out.push({ command: path, args: adapter.args ?? [], env: adapter.env ?? null, installed: false });
  }
  return out;
}

/** The first of `adapters` that can run: { adapter, launch }, or null. */
async function findLaunch(adapters) {
  for (const adapter of adapters) {
    const [launch] = await launchesFor(adapter);
    if (launch) return { adapter, launch };
  }
  return null;
}

const offered = new Set(); // adapters offered for install this session (without being asked)

/**
 * None of `adapters` can run: offer to install the first installable one. Resolves with
 * { adapter, launch } once installed, or null. `interactive`: asked for (dap-debug), so
 * it's offered even if offered before or dap-auto-install is false.
 */
async function offerInstall(adapters, what, { interactive }) {
  const candidate = adapters.find((a) => installable(a));
  if (!candidate) {
    const how = adapters.map((a) => manualInstructions(a)).find(Boolean);
    if (interactive) throw userError(`No debug adapter for ${what} is installed${how ? `: ${how}` : ''}`);
    return null;
  }
  if (installer.installInProgress(candidate.name)) {
    if (interactive) message('DAP: %s is being installed (see *dap install*)', candidate.name);
    return null;
  }
  const auto = getVarOr('dap-auto-install', 'ask', null);
  if (!interactive && (auto === false || offered.has(candidate.name))) return null;
  offered.add(candidate.name);
  let answer = auto === true && !interactive ? 'install' : null;
  if (!answer) {
    answer = await askInTurn(async () => {
      try {
        return await completingRead(`No debug adapter for ${what} is installed: `, [
          { label: `Install ${candidate.name} (${installLabel(candidate)})`, value: 'install' },
          { label: 'Not now', value: 'no' },
        ]);
      } catch {
        return 'no';
      }
    }, () => {
      message('DAP: %s isn\'t installed; M-x dap-install-adapter installs it', candidate.name);
      return 'no';
    });
  }
  if (answer !== 'install') return null;
  try {
    await installAdapter(candidate);
  } catch (e) {
    reportError(e);
    return null;
  }
  probes.clear();
  return findLaunch([candidate]);
}

const checkedModes = new Set();

/** A breakpoint was set in `b`: if nothing can debug it yet, offer to install something (once per mode). */
async function maybeOfferInstall(b) {
  if (checkedModes.has(b.mode) || getVarOr('dap-auto-install', 'ask', b) === false) return;
  checkedModes.add(b.mode);
  const adapters = adaptersForBuffer(b);
  if (!adapters.length || (await findLaunch(adapters))) return;
  await offerInstall(adapters, b.mode.replace(/-mode$/, ''), { interactive: false });
}

// ---------------------------------------------------------------------------
// Launch configurations

const templates = new Map(); // name -> config (defineDebugTemplate)

/** Add a launch configuration to dap-debug's list. config: like a launch.json entry. */
export function defineDebugTemplate(name, config) {
  templates.set(name, { ...config, name });
  return name;
}

/** A buffer to take ${file} and the project from: this one, or the last file buffer. */
function sourceBuffer(b = currentBuffer()) {
  if (b?.file && !b.sidebar) return b;
  return bufferList().find((x) => x.file && !x.sidebar) ?? b;
}

async function projectRoot(b) {
  if (b?.lsp?.client?.root) return b.lsp.client.root;
  const dir = b?.file ? dirname(b.file) : asDirectory(getVarOr('default-directory', homeDirectory() ?? '/', b));
  try {
    const { repoRoot } = await import('../git/git.js');
    const git = await repoRoot(dir);
    if (git) return git;
  } catch { /* no git */ }
  return dir;
}

async function readLaunchJson(root) {
  const path = `${root}.vscode/launch.json`;
  if (!(await pathInfo(path)).exists) return null;
  try {
    return parseLaunchJson((await readTextFile(path)).text);
  } catch (e) {
    message('DAP: can\'t read %s: %s', abbreviateFileName(path), e.message);
    return null;
  }
}

/** Choose what to debug. Resolves with { raw, inputs, root, buffer }. */
async function chooseConfiguration(b) {
  const root = await projectRoot(b);
  const cands = [];
  const lj = await readLaunchJson(root);
  for (const c of lj?.configurations ?? []) {
    cands.push({ label: c.name ?? '(unnamed)', value: { raw: c, inputs: lj.inputs }, annotation: `launch.json  ${c.type ?? ''}` });
  }
  for (const c of [...templates.values(), ...[].concat(getVarOr('dap-debug-templates', [], b) ?? [])]) {
    cands.push({ label: c.name ?? '(unnamed)', value: { raw: c }, annotation: `template  ${c.type ?? c.adapter ?? ''}` });
  }
  // The buffer's adapters, those that can run first; then the rest.
  const here = [];
  for (const a of adaptersForBuffer(b)) here.push({ a, ok: (await launchesFor(a)).length > 0 });
  here.sort((x, y) => Number(y.ok) - Number(x.ok));
  const rest = debugAdapters().filter((a) => !here.some((h) => h.a === a)).map((a) => ({ a, ok: null }));
  for (const { a, ok } of [...here, ...rest]) {
    const note = ok === false ? `${a.name} (not installed)` : a.name;
    for (const t of a.templates ?? []) cands.push({ label: t.name, value: { raw: { ...t, adapter: a.name } }, annotation: note });
  }
  if (!cands.length) throw userError('No launch configurations: add .vscode/launch.json or define a template');
  const choice = await completingRead('Debug: ', cands, { history: 'dap-debug' });
  return { ...choice, root, buffer: b };
}

let envCache = null;
async function environment() {
  if (envCache) return envCache;
  const p = await platform();
  const res = await (p.windows ? capture('cmd', ['/c', 'set']) : capture('/usr/bin/env', [])).catch(() => null);
  envCache = {};
  for (const line of (res?.stdout ?? '').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) envCache[line.slice(0, i)] = line.slice(i + 1);
  }
  return envCache;
}

async function pickProcess() {
  const p = await platform();
  let cands = [];
  if (p.windows) {
    const res = await capture('tasklist', ['/fo', 'csv', '/nh']);
    cands = res.stdout.split(/\r?\n/).map((l) => l.match(/^"([^"]*)","(\d+)"/)).filter(Boolean).map((m) => ({ label: `${m[2]}  ${m[1]}`, value: Number(m[2]) }));
  } else {
    const res = await capture('ps', ['-axo', 'pid=,args=']);
    cands = res.stdout.split('\n').map((l) => l.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean).map((m) => ({ label: `${m[1]}  ${m[2]}`, value: Number(m[1]) }));
  }
  return completingRead('Attach to process: ', cands.reverse());
}

async function ask(kind, arg, input, root) {
  if (kind === 'prompt') return readString(arg || 'Value: ');
  if (kind === 'pickFile') return readFileName(arg || 'File: ', { initial: root });
  if (kind === 'pickProcess') return pickProcess();
  if (kind === 'input') {
    const prompt = `${input.description ?? input.id}: `;
    if (input.type === 'pickString') {
      return completingRead(prompt, (input.options ?? []).map((o) => (typeof o === 'string' ? o : { label: o.label ?? o.value, value: o.value })), { initial: input.default });
    }
    if (input.type === 'promptString') return readString(prompt, { initial: input.default ?? '' });
    throw new Error(`launch.json input "${input.id}" has type "${input.type}", which Polymer can't answer`);
  }
  throw new Error(`Can't ask for ${kind}`);
}

/** Fill in a configuration's variables and the adapter's defaults. */
async function resolveConfig(raw, adapter, { root, buffer, inputs }) {
  const p = await platform();
  let config = platformConfiguration(JSON.parse(JSON.stringify(raw)), p.os);
  const needsEnv = JSON.stringify(config).includes('${env:');
  let selection = '';
  if (buffer?.state === 'visual') { try { selection = rangeText(buffer, visualRange(buffer)); } catch { /* none */ } }
  const ctx = contextVariables({
    root,
    file: buffer?.file ?? null,
    line: buffer?.file ? buffer.lineAt() : null,
    selection,
    cwd: getVarOr('default-directory', root, buffer),
    home: homeDirectory(),
    env: needsEnv ? await environment() : {},
    windows: p.windows,
  });
  config = await substitute(config, ctx, { ask: (k, a, i) => ask(k, a, i, root), inputs: inputs ?? [] });
  config.name ??= adapter.name;
  if (adapter.prepare) config = (await adapter.prepare(config, { root, buffer, platform: p })) ?? config;
  return config;
}

function makeLink(adapter, launch, config, root) {
  if (config.debugServer) return tcpLink({ host: config.debugServerHost ?? '127.0.0.1', port: Number(config.debugServer) });
  // Adapters that build the program (delve) do it in their working directory.
  const cwd = typeof config.cwd === 'string' && isAbsolute(config.cwd) ? config.cwd : root;
  const common = { command: launch.command, args: launch.args ?? [], cwd: stripSlash(cwd.replace(/\\/g, '/')), env: launch.env && Object.keys(launch.env).length ? launch.env : null };
  return adapter.server ? serverLink({ ...common, pattern: adapter.server }) : stdioLink(common);
}

let lastLaunch = null; // { adapterName, config, root }

/**
 * Start debugging a launch configuration (a launch.json entry or template). Options:
 * buffer (for ${file} and the project), root, inputs (launch.json inputs), resolved (a
 * configuration already filled in: not asked again).
 */
export async function startDebugging(raw, { buffer = sourceBuffer(), root = null, inputs = [], resolved = false } = {}) {
  if (!isTauri) throw userError('Debugging needs the app (not a plain browser)');
  root ??= await projectRoot(buffer);
  const adapters = raw.adapter ? [debugAdapter(raw.adapter)].filter(Boolean)
    : raw.type ? adaptersForType(raw.type, buffer) : adaptersForBuffer(buffer);
  if (!adapters.length) {
    throw userError(raw.adapter ? `No debug adapter named ${raw.adapter}` : raw.type ? `No debug adapter handles type "${raw.type}" (M-x dap-describe-adapters)` : `No debugger is known for ${buffer?.mode ?? 'this buffer'}`);
  }
  const what = raw.type ?? buffer?.mode?.replace(/-mode$/, '') ?? adapters[0].name;
  const found = (await findLaunch(adapters)) ?? (await offerInstall(adapters, what, { interactive: true }));
  if (!found) return null;
  const { adapter, launch } = found;
  if (raw.preLaunchTask) message('DAP: preLaunchTask "%s" isn\'t run by Polymer: run it yourself first', raw.preLaunchTask);
  const config = resolved ? JSON.parse(JSON.stringify(raw)) : await resolveConfig(raw, adapter, { root, buffer, inputs });
  // (Otherwise starting the adapter there fails as if it weren't installed.)
  if (typeof config.cwd === 'string' && isAbsolute(config.cwd) && !(await pathInfo(config.cwd)).isDir) {
    throw userError(`The configuration's cwd doesn't exist: ${config.cwd}`);
  }
  lastLaunch = { adapterName: adapter.name, config, root };
  return launchSession(adapter, launch, config, root);
}

async function launchSession(adapter, launch, config, root) {
  const link = makeLink(adapter, launch, config, root);
  try {
    return await startDebugSession({ adapter, config, link, root });
  } catch (e) {
    if (e.notFound && launch.installed) installer.forgetInstalled(adapter.name);
    if (e.notFound) probes.delete(launch.command);
    const hint = e.notFound && launch.command === 'node' ? ' (it needs Node.js on PATH)' : '';
    throw new PolymerError('error', `Debugging "${config.name}" failed: ${e.message}${hint} (see *dap log*)`);
  }
}

/**
 * Start a debug session over any connection (see `link` in session.js): for packages
 * reaching an adapter some other way. config: the resolved launch configuration.
 */
export async function startDebugSession({ adapter, config, link, root = null }) {
  if (typeof adapter === 'string') adapter = debugAdapter(adapter) ?? { name: adapter, templates: [] };
  const s = new DapSession({ adapter, config, link, ui, timeout: timeout() });
  s.launchInfo = { adapter, config, root };
  logLine(`;; ${new Date().toLocaleTimeString()} Starting ${adapter.name} (${link.describe?.() ?? 'custom connection'}) for "${config.name}"${root ? ` in ${root}` : ''}`);
  logLine(`;; ${config.request ?? 'launch'} ${JSON.stringify(config)}`);
  message('DAP: starting %s...', config.name);
  register(s);
  setCurrent(s);
  if (getVarOr('dap-auto-show-ui', true, null)) showSidebar(SIDEBAR, { select: false }).catch(reportError);
  if (getVarOr('dap-auto-show-repl', true, null)) showRepl({ select: false });
  await s.start();
  s.announced = true;
  if (!s.ended && s.state !== 'stopped') message('DAP: %s running', s.label);
  return s;
}

// ---------------------------------------------------------------------------
// Showing where the program is

let lastSourceWindow = null;

/** A normal window to show source in: one showing `buf`, else one showing a file, else a new split. */
function sourceWindow(buf) {
  const normal = windowList().filter((w) => !w.dedicated);
  const showing = normal.find((w) => w.buffer === buf);
  if (showing) return showing;
  if (lastSourceWindow && normal.includes(lastSourceWindow) && !lastSourceWindow.buffer.dapRepl) return lastSourceWindow;
  const sel = selectedWindow();
  if (!sel.dedicated && !sel.buffer.dapRepl) return sel;
  const file = normal.find((w) => w.buffer.file && !w.buffer.dapRepl) ?? normal.find((w) => !w.buffer.dapRepl);
  if (file) return file;
  return splitWindow(normal[0] ?? sel, 'below');
}

async function sourceRefBuffer(s, source) {
  const name = `*source: ${source.name ?? source.sourceReference}*`;
  const res = await s.source(source.sourceReference, source);
  const b = getBufferCreate(name);
  if (b.mode === 'fundamental-mode' && source.name) {
    try {
      const { modeForFile } = await import('../core/files.js');
      const mode = modeForFile(source.name);
      if (mode) setMajorMode(b, mode);
    } catch { /* plain */ }
  }
  b.readOnly = false;
  b.setText(res.content ?? '');
  b.readOnly = true;
  b.modified = false;
  b.dapSource = { session: s, sourceReference: source.sourceReference };
  return b;
}

/** Show `frame`'s source with the cursor on its line. */
async function showFrame(s, frame, { select = true } = {}) {
  if (!frame) return;
  const src = frame.source;
  let buf = null;
  try {
    if (src?.path) buf = await findFileNoselect(src.path);
    else if (src?.sourceReference) buf = await sourceRefBuffer(s, src);
  } catch (e) {
    message('DAP: can\'t show %s: %s', src?.path ?? src?.name ?? 'the source', e.message);
    return;
  }
  if (!buf) {
    message('DAP: %s has no source', frame.name);
    return;
  }
  const win = sourceWindow(buf);
  lastSourceWindow = win;
  if (select && win === selectedWindow()) pushJump(buf === currentBuffer() ? buf : currentBuffer());
  setWindowBuffer(win, buf);
  const line = Math.max(0, Math.min((frame.line ?? 1) - 1, buf.lineCount - 1));
  const col = Math.max(0, (frame.column ?? 1) - 1);
  const pos = Math.min(buf.offsetAt(line, col), buf.lineEnd(line));
  win.point.set(pos);
  if (select) selectWindow(win);
  if (win === selectedWindow()) buf.point.set(pos);
  updateSignColumn(buf, true);
  changed();
}

// ---------------------------------------------------------------------------
// Signs: breakpoints and the current line, in the gutter

const SIGNS = {
  breakpoint: '●', conditional: '◆', log: '◆', disabled: '○', current: '▶', frame: '▷',
};

function signColumnWanted(b, force) {
  const setting = getVarOr('dap-sign-column', 'breakpoints', b);
  if (!setting || !b?.file) return false;
  if (force || breakpointsIn(b.file).length) return true;
  return setting === true && adaptersForBuffer(b).length > 0;
}

/** Turn on the sign column in `b` if it has breakpoints (or `force`: it's where the program stopped). */
function updateSignColumn(b, force = false) {
  if (!b?.live || !b.file) return;
  if (signColumnWanted(b, force) && !getVarOr('sign-column', false, b)) setLocal('sign-column', true, b);
}

addHook('after-change-major-mode-hook', function dapSignColumn(b) { updateSignColumn(b); });
addHook('find-file-hook', function dapSignColumnOnVisit(b) { updateSignColumn(b); });

function breakpointSign(bp) {
  const line = breakpointLine(bp) + 1;
  let verified = null;
  for (const s of debugSessions()) {
    const st = s.breakpointStatus(bp.path, line);
    if (st) verified = verified || st.verified !== false;
  }
  if (!bp.enabled) return { sign: SIGNS.disabled, signFace: 'dap-sign-disabled' };
  const unverified = verified === false ? ' dap-sign-unverified' : '';
  if (bp.logMessage) return { sign: SIGNS.log, signFace: `dap-sign-log${unverified}` };
  if (bp.condition || bp.hitCondition) return { sign: SIGNS.conditional, signFace: `dap-sign-conditional${unverified}` };
  return { sign: SIGNS.breakpoint, signFace: `dap-sign-breakpoint${unverified}` };
}

function lineMarks(buf) {
  const key = `${buf.textVersion}|${breakpointsVersion()}|${marksVersion}`;
  if (buf.dapMarks?.key === key) return buf.dapMarks.map;
  const map = new Map();
  for (const bp of breakpointsIn(buf.file)) map.set(breakpointLine(bp), [{ ...breakpointSign(bp), priority: 1 }]);
  const s = activeSession();
  if (s?.state === 'stopped') {
    const top = s.frames.find((f) => f.source?.path);
    const f = s.frame;
    if (f?.source?.path === buf.file && f.line) {
      const isTop = f === s.frames[0] || f === top;
      const line = f.line - 1;
      const mark = { sign: isTop ? SIGNS.current : SIGNS.frame, signFace: isTop ? 'dap-sign-current' : 'dap-sign-frame', lineFace: isTop ? 'dap-current-line' : 'dap-frame-line', priority: 2 };
      map.set(line, [...(map.get(line) ?? []), mark]);
    }
  }
  buf.dapMarks = { key, map };
  return map;
}

addGlobalDecorator(function dapMarks(buf, line) {
  if (!buf.file) return null;
  if (!breakpointFiles().length && !debugSessions().length) return null;
  return lineMarks(buf).get(line) ?? null;
});

// Breakpoint changes go to every session at once.
onBreakpointsChanged((path) => {
  for (const s of debugSessions()) {
    if (!s.configured || s.ended) continue;
    const paths = path ? [path] : breakpointFiles();
    for (const p of paths) s.setBreakpoints(p, breakpointsForAdapter(p)).catch((e) => logLine(`[${s.label}] setBreakpoints: ${e.message}`));
  }
  if (path) {
    const b = bufferList({ all: true }).find((x) => x.file === path);
    if (b) updateSignColumn(b);
  }
  changed();
});

const functionBreakpoints = []; // { name, condition }

function sendFunctionBreakpoints() {
  for (const s of debugSessions()) {
    if (s.configured && s.capabilities.supportsFunctionBreakpoints) s.setFunctionBreakpoints(functionBreakpoints).catch((e) => logLine(`[${s.label}] ${e.message}`));
  }
  changed();
}

addHook('mouse-sign-column-click-hook', function dapSignColumnClick(win, line) {
  const b = win.buffer;
  if (!b?.file) return;
  toggleBreakpoint(b.file, line);
  maybeOfferInstall(b).catch(reportError);
});

// ---------------------------------------------------------------------------
// The REPL: program output, and expressions evaluated in the selected frame

const REPL = '*dap-repl*';
const PROMPT = '> ';
const OUTPUT_FACES = { stderr: 'dap-repl-stderr', console: 'dap-repl-dim', important: 'dap-repl-important', stdout: '' };

defineMajorMode('dap-repl-mode', {
  lighter: 'DAP-REPL',
  doc: 'The debug console: the debugged program\'s output, and a prompt that evaluates expressions in the selected stack frame (RET). M-p / M-n go through the history.',
});

function replBuffer(create = true) {
  const existing = getBuffer(REPL);
  if (existing?.live && existing.dapRepl) return existing;
  if (!create) return null;
  const b = getBufferCreate(REPL);
  setMajorMode(b, 'dap-repl-mode');
  setLocal('display-line-numbers', false, b);
  setLocal('truncate-lines', false, b);
  setLocal('completion-backends', ['dap', 'completion-dabbrev'], b);
  b.undoEnabled = false;
  b.setText(PROMPT);
  b.dapRepl = { faces: new Map(), partial: '', partialFace: '', timer: null, history: [], historyIndex: -1, promptStart: new Marker(b, 0, true) };
  b.readOnlyBefore = new Marker(b, PROMPT.length);
  b.point.set(b.length);
  b.decorators.push(replDecorator);
  return b;
}

function replDecorator(buf, line, start, text) {
  const r = buf.dapRepl;
  if (!r) return null;
  if (line === buf.lineAt(r.promptStart.pos)) return [{ from: 0, to: Math.min(PROMPT.length, text.length), face: 'dap-repl-prompt' }];
  const face = r.faces.get(line);
  return face && text.length ? [{ from: 0, to: text.length, face }] : null;
}

function replInsert(b, text, face) {
  const r = b.dapRepl;
  const at = r.promptStart.pos;
  const first = b.lineAt(at);
  b.insertText(at, text, { inhibitReadOnly: true, undo: false });
  if (face) for (let l = first; l < b.lineAt(r.promptStart.pos); l++) r.faces.set(l, face);
  // Keep it bounded.
  const max = getVarOr('dap-repl-max-lines', 10000, null);
  const excess = b.lineCount - max;
  if (max && excess > 500) {
    b.deleteText(0, b.lineStart(excess), { inhibitReadOnly: true, undo: false });
    const faces = new Map();
    for (const [l, f] of r.faces) if (l >= excess) faces.set(l - excess, f);
    r.faces = faces;
  }
  // Windows showing the end follow the output.
  for (const w of windowList()) {
    if (w.buffer === b && w !== selectedWindow() && w.point.pos >= b.readOnlyBefore.pos) w.point.set(b.length);
  }
}

/** Add output to the REPL. Text is added a whole line at a time (a partial line waits a moment). */
function replOutput(text, face = '') {
  if (!text) return;
  const b = replBuffer();
  const r = b.dapRepl;
  r.partial += text.replace(/\r\n/g, '\n');
  r.partialFace = face;
  const i = r.partial.lastIndexOf('\n');
  if (i >= 0) {
    replInsert(b, r.partial.slice(0, i + 1), face);
    r.partial = r.partial.slice(i + 1);
  }
  clearTimeout(r.timer);
  if (r.partial) {
    r.timer = setTimeout(() => {
      if (!r.partial || !b.live) return;
      replInsert(b, `${r.partial}\n`, r.partialFace);
      r.partial = '';
    }, 150);
  }
}

function flushRepl(b) {
  const r = b.dapRepl;
  clearTimeout(r.timer);
  if (r.partial) {
    replInsert(b, `${r.partial}\n`, r.partialFace);
    r.partial = '';
  }
}

function showRepl({ select = true } = {}) {
  const b = replBuffer();
  const shown = windowList().find((w) => w.buffer === b);
  const win = shown ?? displayBuffer(b, { otherWindow: true, select });
  if (select) {
    selectWindow(win);
    if (b.point.pos < b.readOnlyBefore.pos) b.point.set(b.length);
  } else {
    win.point.set(b.length);
  }
  return b;
}

const valueText = (res) => {
  const v = res?.result ?? '';
  return res?.type && !String(v).startsWith(res.type) && res.variablesReference ? `${v}` : String(v);
};

defcommand('dap-repl-send', { doc: 'Evaluate the expression after the prompt in the selected stack frame (RET in *dap-repl*).' }, async () => {
  const b = currentBuffer();
  if (!b?.dapRepl) return;
  const input = b.getText(b.readOnlyBefore.pos, b.length);
  if (!input.trim()) return;
  const r = b.dapRepl;
  if (r.history[0] !== input) r.history.unshift(input);
  r.history.length = Math.min(r.history.length, 200);
  r.historyIndex = -1;
  b.deleteText(b.readOnlyBefore.pos, b.length, { undo: false });
  flushRepl(b);
  replInsert(b, `${PROMPT}${input}\n`, 'dap-repl-input');
  const s = activeSession();
  if (!s) {
    replInsert(b, 'No debug session (SPC d d starts one)\n', 'dap-repl-stderr');
    return;
  }
  try {
    const res = await s.evaluate(input, 'repl');
    const out = valueText(res);
    if (out) replInsert(b, `${out}\n`, '');
    changed(); // the expression may have changed variables
  } catch (e) {
    replInsert(b, `${e.message}\n`, 'dap-repl-stderr');
  }
});

function replHistory(step) {
  const b = currentBuffer();
  const r = b?.dapRepl;
  if (!r?.history.length) return;
  r.historyIndex = Math.max(-1, Math.min(r.history.length - 1, r.historyIndex + step));
  const text = r.historyIndex < 0 ? '' : r.history[r.historyIndex];
  b.replaceText(b.readOnlyBefore.pos, b.length, text, { undo: false });
  b.point.set(b.length);
}

defcommand('dap-repl-previous-input', { doc: 'Replace the input with the previous one from the history (M-p).' }, () => replHistory(1));
defcommand('dap-repl-next-input', { doc: 'Replace the input with the next one from the history (M-n).' }, () => replHistory(-1));

defcommand('dap-repl-clear', { doc: 'Clear *dap-repl* (the output; not the input).' }, () => {
  const b = replBuffer(false);
  if (!b) return;
  const r = b.dapRepl;
  b.deleteText(0, r.promptStart.pos, { inhibitReadOnly: true, undo: false });
  r.faces.clear();
});

// Completion at the prompt, from the adapter (completions request).
const WORD = /[\p{L}\p{N}_$]*$/u;
defineCompletionBackend('dap', {
  prefix(b, pos) {
    if (!b.dapRepl || pos < b.readOnlyBefore.pos) return null;
    const s = activeSession();
    if (!s?.capabilities.supportsCompletionsRequest) return null;
    const before = b.getText(b.readOnlyBefore.pos, pos);
    const word = WORD.exec(before)[0];
    if (word) return word;
    if (before.endsWith('.')) return { start: pos, text: '' };
    return null;
  },
  minPrefix: (b, pre) => (pre.text === '' ? 0 : undefined),
  async candidates({ buffer: b, pos }) {
    const s = activeSession();
    if (!s) return [];
    const input = b.getText(b.readOnlyBefore.pos, pos);
    const targets = await s.completions(input, input.length + 1);
    return targets.map((t) => ({ label: t.label, insertText: t.text ?? t.label, kind: t.type, annotation: t.detail ?? t.type ?? '' }));
  },
});

// ---------------------------------------------------------------------------
// The debug sidebar

const SIDEBAR = 'debug';
const expanded = new Set();        // variable keys shown open
const scopeOverrides = new Map();  // scope key -> open (scopes are open unless expensive)

defineMajorMode('dap-ui-mode', {
  parent: 'sidebar-mode',
  lighter: 'Debug',
  doc: 'The debug sidebar: sessions, threads, call stack, variables, watches and breakpoints. RET acts on the line (select a frame, open a variable, jump to a breakpoint), TAB opens or closes a variable, E edits (a variable\'s value, a watch, a breakpoint\'s condition), D deletes (a watch, a breakpoint), A adds a watch, g r refreshes, q hides it.',
});

const oneLine = (s) => String(s ?? '').replace(/\s*\n\s*/g, ' ');
const fit = (s, cols) => (cols && s.length > cols ? `${s.slice(0, Math.max(1, cols - 1))}…` : s);
const heading = (text) => ({ text, face: 'dap-ui-heading' });

function stateText(s) {
  if (s.state === 'stopped') return `paused${s.stopReason?.reason ? ` (${s.stopReason.description ?? s.stopReason.reason})` : ''}`;
  return { starting: 'starting', running: 'running', exited: 'ended' }[s.state] ?? s.state;
}

async function renderUi(sidebar) {
  const cols = sidebar.columns ?? 40;
  const items = [];
  const all = debugSessions();
  const s = activeSession();
  if (!s) {
    items.push(heading('No debug session'));
    items.push({ text: '  SPC d d  start debugging', face: 'dap-ui-dim' });
    items.push({ text: '  F9       toggle a breakpoint', face: 'dap-ui-dim' });
  } else {
    // Sessions (only worth a section when there are several).
    if (all.length > 1) {
      items.push(heading('Sessions'));
      for (const x of all) {
        const mark = x === s ? '▸ ' : '  ';
        const text = fit(`${mark}${x.label}  ${stateText(x)}`, cols);
        items.push({ text, faces: [{ from: 2, to: 2 + x.label.length, face: x === s ? 'dap-ui-selected' : '' }], key: `session:${x.id}`, col: 2, action: () => { setCurrent(x); changed(); } });
      }
      items.push('');
    } else {
      const text = fit(`${s.label}: ${stateText(s)}`, cols);
      items.push({ text, faces: [{ from: 0, to: Math.min(text.length, s.label.length), face: 'dap-ui-heading' }, { from: s.label.length + 2, to: text.length, face: s.state === 'stopped' ? 'dap-ui-paused' : 'dap-ui-dim' }], key: 'status' });
      if (s.stopReason?.text) items.push({ text: fit(`  ${oneLine(s.stopReason.text)}`, cols), face: 'dap-repl-stderr' });
      items.push('');
    }
    // Threads (when there's more than one).
    if (s.threads.size > 1) {
      items.push(heading('Threads'));
      for (const t of s.threads.values()) {
        const paused = s.stoppedThreads.has(t.id) || s.allStopped;
        const mark = t.id === s.threadId ? '▶ ' : '  ';
        items.push({
          text: fit(`${mark}${t.name}${paused ? '  (paused)' : ''}`, cols),
          faces: [{ from: 0, to: 2, face: 'dap-sign-current' }],
          key: `thread:${t.id}`,
          col: 2,
          action: async () => {
            await s.selectThread(t.id);
            await showFrame(s, s.frame, { select: false });
          },
        });
      }
      items.push('');
    }
    // Call stack.
    if (s.state === 'stopped') {
      items.push(heading('Call stack'));
      s.frames.forEach((f, i) => {
        const where = f.source ? `${f.source.name ?? basename(f.source.path ?? '')}:${f.line}` : '';
        const mark = i === s.frameIndex ? '▶ ' : '  ';
        const text = fit(`${mark}${f.name}  ${where}`, cols);
        const subtle = f.presentationHint === 'subtle' || f.source?.presentationHint === 'deemphasize';
        items.push({
          text,
          faces: [{ from: 0, to: 2, face: 'dap-sign-current' }, { from: 2 + f.name.length, to: text.length, face: 'dap-ui-dim' }, ...(subtle ? [{ from: 2, to: 2 + f.name.length, face: 'dap-ui-dim' }] : [])],
          key: `frame:${i}`,
          col: 2,
          data: { kind: 'frame', index: i },
          action: async () => {
            s.selectFrame(i);
            await showFrame(s, s.frame, { select: false });
          },
        });
      });
      if (!s.frames.length) items.push({ text: '  (no frames)', face: 'dap-ui-dim' });
      items.push('');
      // Variables.
      items.push(heading('Variables'));
      let scopes = [];
      try { scopes = await s.scopes(); } catch (e) { items.push({ text: fit(`  ${e.message}`, cols), face: 'dap-repl-stderr' }); }
      for (const scope of scopes) {
        const key = `scope:${scope.name}`;
        const open = scopeOverrides.get(key) ?? !scope.expensive;
        items.push({
          text: fit(`${open ? '▾' : '▸'} ${scope.name}`, cols),
          faces: [{ from: 0, to: 1, face: 'dap-ui-dim' }, { from: 2, to: 2 + scope.name.length, face: 'dap-ui-scope' }],
          key,
          col: 2,
          data: { kind: 'scope', key, open },
          action: () => { scopeOverrides.set(key, !open); changed(); },
        });
        if (open) await renderVariables(s, scope.variablesReference, 1, key, items, cols);
      }
      items.push('');
    }
  }
  // Watches.
  const watches = getVarOr('dap-watch-expressions', [], null) ?? [];
  if (watches.length) {
    items.push(heading('Watch'));
    for (const [i, expr] of watches.entries()) {
      let value = '';
      let face = 'dap-ui-value';
      if (s?.state === 'stopped') {
        try {
          value = valueText(await s.evaluate(expr, 'watch'));
        } catch (e) {
          value = `<${oneLine(e.message)}>`;
          face = 'dap-ui-dim';
        }
      } else {
        face = 'dap-ui-dim';
      }
      const text = fit(`  ${expr} = ${oneLine(value)}`, cols);
      items.push({ text, faces: [{ from: 2, to: 2 + expr.length, face: 'dap-ui-name' }, { from: 2 + expr.length + 3, to: text.length, face }], key: `watch:${i}:${expr}`, col: 2, data: { kind: 'watch', index: i, expr } });
    }
    items.push('');
  }
  // Breakpoints.
  const bps = allBreakpoints().filter((bp) => !bp.temporary);
  if (bps.length || functionBreakpoints.length || s?.capabilities.exceptionBreakpointFilters?.length) {
    items.push(heading('Breakpoints'));
    for (const bp of bps) {
      const { sign, signFace } = breakpointSign(bp);
      const where = `${basename(bp.path)}:${breakpointLine(bp) + 1}`;
      const extra = [bp.condition && `if ${bp.condition}`, bp.hitCondition && `hits ${bp.hitCondition}`, bp.logMessage && `log ${bp.logMessage}`].filter(Boolean).join('  ');
      const text = fit(`${sign} ${where}${extra ? `  ${extra}` : ''}`, cols);
      items.push({
        text,
        faces: [{ from: 0, to: 1, face: signFace }, { from: 2 + where.length, to: text.length, face: 'dap-ui-dim' }],
        key: `bp:${bp.id}`,
        col: 2,
        data: { kind: 'breakpoint', bp },
        action: () => gotoBreakpoint(bp),
      });
    }
    for (const [i, fb] of functionBreakpoints.entries()) {
      items.push({ text: fit(`ƒ ${fb.name}${fb.condition ? `  if ${fb.condition}` : ''}`, cols), faces: [{ from: 0, to: 1, face: 'dap-sign-breakpoint' }], key: `fbp:${fb.name}`, col: 2, data: { kind: 'function-breakpoint', index: i } });
    }
    const filters = s?.capabilities.exceptionBreakpointFilters ?? [];
    if (filters.length) {
      const on = new Set(s.exceptionFilters());
      for (const f of filters) {
        const text = fit(`${on.has(f.filter) ? '☑' : '☐'} ${f.label}`, cols);
        items.push({ text, faces: [{ from: 0, to: 1, face: on.has(f.filter) ? 'dap-sign-breakpoint' : 'dap-ui-dim' }], key: `exc:${f.filter}`, col: 2, data: { kind: 'exception', filter: f.filter }, action: () => toggleExceptionFilter(s, f.filter) });
      }
    }
  }
  return items;
}

async function renderVariables(s, ref, depth, keyPrefix, items, cols) {
  let vars;
  try {
    vars = await s.variables(ref);
  } catch (e) {
    items.push({ text: fit(`${'  '.repeat(depth + 1)}${oneLine(e.message)}`, cols), face: 'dap-ui-dim' });
    return;
  }
  const limit = getVarOr('dap-variables-limit', 300, null);
  for (const v of vars.slice(0, limit)) {
    const key = `${keyPrefix}/${v.name}`;
    const hasKids = v.variablesReference > 0;
    const open = hasKids && expanded.has(key);
    const indent = '  '.repeat(depth);
    const twisty = hasKids ? (open ? '▾ ' : '▸ ') : '  ';
    const head = `${indent}${twisty}`;
    const value = oneLine(v.value);
    const text = fit(`${head}${v.name} = ${value}`, cols);
    items.push({
      text,
      faces: [
        { from: indent.length, to: head.length, face: 'dap-ui-dim' },
        { from: head.length, to: head.length + v.name.length, face: 'dap-ui-name' },
        { from: head.length + v.name.length + 3, to: text.length, face: 'dap-ui-value' },
      ],
      key,
      col: head.length,
      data: { kind: 'variable', key, ref, variable: v, hasKids, open },
      action: hasKids ? () => { toggleVariable(key); } : undefined,
    });
    if (open) await renderVariables(s, v.variablesReference, depth + 1, key, items, cols);
  }
  if (vars.length > limit) items.push({ text: fit(`${'  '.repeat(depth + 1)}… ${vars.length - limit} more`, cols), face: 'dap-ui-dim' });
}

function toggleVariable(key) {
  if (expanded.has(key)) {
    for (const k of [...expanded]) if (k === key || k.startsWith(`${key}/`)) expanded.delete(k);
  } else {
    expanded.add(key);
  }
  changed();
}

defineSidebar(SIDEBAR, {
  side: 'right',
  width: 380,
  title: 'Debug',
  buffer: '*debug*',
  mode: 'dap-ui-mode',
  render: renderUi,
});

const itemData = () => sidebarItemAtPoint()?.data ?? null;

defcommand('dap-ui-toggle', { doc: 'Open or close the variable or scope at point (TAB in the debug sidebar).' }, () => {
  const d = itemData();
  if (d?.kind === 'variable' && d.hasKids) toggleVariable(d.key);
  else if (d?.kind === 'scope') { scopeOverrides.set(d.key, !d.open); changed(); }
});

defcommand('dap-ui-edit', { doc: 'In the debug sidebar: set the variable at point (if the adapter can), change the watch expression, or a breakpoint\'s condition (E).' }, async () => {
  const d = itemData();
  if (!d) return;
  if (d.kind === 'variable') {
    const s = requireSession({ stopped: true });
    const value = await readString(`Set ${d.variable.name} to: `, { initial: d.variable.value });
    await s.setVariable(d.ref, d.variable.name, value);
  } else if (d.kind === 'watch') {
    const watches = [...getVarOr('dap-watch-expressions', [], null)];
    const expr = await readString('Watch: ', { initial: d.expr });
    if (expr.trim()) watches[d.index] = expr.trim();
    else watches.splice(d.index, 1);
    setq('dap-watch-expressions', watches, null);
    changed();
  } else if (d.kind === 'breakpoint') {
    const condition = await readString('Condition (empty: none): ', { initial: d.bp.condition ?? '' });
    setBreakpoint(d.bp.path, breakpointLine(d.bp), { condition });
  }
});

defcommand('dap-ui-delete', { doc: 'In the debug sidebar: remove the watch or breakpoint at point (D).' }, () => {
  const d = itemData();
  if (d?.kind === 'watch') {
    setq('dap-watch-expressions', getVarOr('dap-watch-expressions', [], null).filter((_, i) => i !== d.index), null);
    changed();
  } else if (d?.kind === 'breakpoint') {
    removeBreakpoint(d.bp);
  } else if (d?.kind === 'function-breakpoint') {
    functionBreakpoints.splice(d.index, 1);
    sendFunctionBreakpoints();
  }
});

// ---------------------------------------------------------------------------
// Commands: starting and stopping

defcommand('dap-debug', { doc: 'Start debugging: choose a launch configuration (from .vscode/launch.json, your templates, or the templates of the debug adapters for this buffer). Offers to install the debug adapter if it isn\'t.' }, async () => {
  const b = sourceBuffer();
  const choice = await chooseConfiguration(b);
  await startDebugging(choice.raw, { buffer: b, root: choice.root, inputs: choice.inputs });
});

defcommand('dap-debug-last', { doc: 'Debug the last configuration again (with the same answers to its questions).' }, async () => {
  if (!lastLaunch) return call('dap-debug');
  const { adapterName, config, root } = lastLaunch;
  await startDebugging({ ...config, adapter: adapterName }, { root, resolved: true });
});

defcommand('dap-continue', { doc: 'Continue the paused program (F5). Without a debug session, start one (the last configuration, or choose one).' }, async () => {
  const s = activeSession();
  if (!s) return call(lastLaunch ? 'dap-debug-last' : 'dap-debug');
  if (s.state !== 'stopped') return message('DAP: %s is %s', s.label, stateText(s));
  await s.continue();
});

const stepCommand = (name, kind, doc) => defcommand(name, { doc }, async () => {
  await requireSession({ stopped: true }).step(kind);
});
stepCommand('dap-next', 'over', 'Step over: run to the next line in this function (F10).');
stepCommand('dap-step-in', 'in', 'Step into the function called on this line (F11).');
stepCommand('dap-step-out', 'out', 'Step out: run until this function returns (S-F11).');
stepCommand('dap-step-back', 'back', 'Step back one line (for adapters that can).');

defcommand('dap-pause', { doc: 'Pause the running program (F6).' }, async () => {
  const s = requireSession();
  if (s.state === 'stopped') return message('DAP: already paused');
  await s.pause();
});

defcommand('dap-disconnect', { doc: 'Stop debugging (S-F5): end the session, terminating a program it launched (one it attached to keeps running).' }, async () => {
  const s = requireSession();
  await rootOf(s).shutdown();
});

defcommand('dap-stop-all', { doc: 'End every debug session.' }, async () => {
  await Promise.all(debugSessions().filter((s) => !s.parent).map((s) => s.shutdown()));
});

defcommand('dap-restart', { doc: 'Restart the debug session: stop it and start the same configuration again (C-S-F5).' }, async () => {
  const s = activeSession();
  if (!s) return call('dap-debug-last');
  const root = rootOf(s);
  const { adapter, config, root: dir } = root.launchInfo ?? {};
  await root.shutdown();
  if (!adapter) return call('dap-debug-last');
  await startDebugging({ ...config, adapter: adapter.name }, { root: dir, resolved: true });
});

defcommand('dap-run-to-cursor', { doc: 'Continue until the program reaches the line of the cursor (with a temporary breakpoint).' }, async () => {
  const s = requireSession({ stopped: true });
  const b = currentBuffer();
  if (!b.file) throw userError('Run to cursor needs a buffer visiting a file');
  if (!breakpointAt(b.file, b.lineAt())) {
    setBreakpoint(b.file, b.lineAt(), { temporary: true });
    // Sent by the breakpoint listener; make sure it's there before continuing.
    await s.setBreakpoints(b.file, breakpointsForAdapter(b.file));
  }
  await s.continue();
});

defcommand('dap-restart-frame', { doc: 'Restart the selected stack frame (for adapters that can).' }, async () => {
  await requireSession({ stopped: true }).restartFrame();
});

// ---------------------------------------------------------------------------
// Commands: frames, threads, sessions

async function moveFrame(delta) {
  const s = requireSession({ stopped: true });
  const i = s.frameIndex + delta;
  if (i < 0 || i >= s.frames.length) throw userError(delta > 0 ? 'Outermost frame' : 'Innermost frame');
  s.selectFrame(i);
  await showFrame(s, s.frame);
}

defcommand('dap-up-frame', { doc: 'Select the calling frame (up the stack).' }, () => moveFrame(1));
defcommand('dap-down-frame', { doc: 'Select the frame called from this one (down the stack).' }, () => moveFrame(-1));

defcommand('dap-goto-current', { doc: 'Show where the program is paused (the selected frame).' }, async () => {
  const s = requireSession({ stopped: true });
  await showFrame(s, s.frame);
});

defcommand('dap-select-frame', { doc: 'Choose a stack frame of the paused thread.' }, async () => {
  const s = requireSession({ stopped: true });
  const i = await completingRead('Frame: ', s.frames.map((f, idx) => ({
    label: f.name,
    value: idx,
    annotation: f.source ? `${f.source.name ?? basename(f.source.path ?? '')}:${f.line}` : '',
  })), { follow: false });
  s.selectFrame(i);
  await showFrame(s, s.frame);
});

defcommand('dap-select-thread', { doc: 'Choose which thread to look at.' }, async () => {
  const s = requireSession();
  const threads = await s.fetchThreads();
  if (!threads.length) throw userError('No threads');
  const id = await completingRead('Thread: ', threads.map((t) => ({ label: t.name, value: t.id, annotation: s.stoppedThreads.has(t.id) ? 'paused' : '' })));
  await s.selectThread(id);
  if (s.frame) await showFrame(s, s.frame);
});

defcommand('dap-switch-session', { doc: 'Choose which debug session commands act on.' }, async () => {
  const all = debugSessions();
  if (!all.length) throw userError('No debug sessions');
  const s = await completingRead('Debug session: ', all.map((x) => ({ label: x.label, value: x, annotation: stateText(x) })));
  setCurrent(s);
  if (s.state === 'stopped') await showFrame(s, s.frame);
});

// ---------------------------------------------------------------------------
// Commands: evaluating

/** The expression at point: the selection, else the dotted name under the cursor. */
function thingAtPoint(b = currentBuffer()) {
  if (b.state === 'visual') {
    try { return rangeText(b, visualRange(b)).trim(); } catch { /* fall through */ }
  }
  const line = b.lineText(b.lineAt());
  const col = b.point.pos - b.lineStart(b.lineAt());
  const re = /[\p{L}\p{N}_$]+(?:(?:\.|->|::)[\p{L}\p{N}_$]+)*/gu;
  for (const m of line.matchAll(re)) {
    if (m.index <= col && col < m.index + m[0].length) {
      // Up to the end of the part under the cursor ("a.b|.c" -> "a.b").
      const rest = line.slice(col).match(/^[\p{L}\p{N}_$]*/u)[0];
      return line.slice(m.index, col + rest.length);
    }
  }
  return '';
}

defcommand('dap-eval', { doc: 'Evaluate an expression in the selected stack frame and show the result.' }, async () => {
  const s = requireSession();
  const expr = await readString('Evaluate: ', { initial: thingAtPoint(), history: 'dap-eval' });
  if (!expr.trim()) return;
  try {
    const res = await s.evaluate(expr, 'repl');
    message('%s = %s', expr, valueText(res));
    changed();
  } catch (e) {
    throw userError(e.message);
  }
});

defcommand('dap-eval-thing-at-point', { doc: 'Show the value of the expression at point (or the selection) in the selected stack frame.' }, async () => {
  const s = requireSession();
  const expr = thingAtPoint();
  if (!expr) throw userError('Nothing to evaluate here');
  const context = s.capabilities.supportsEvaluateForHovers ? 'hover' : 'watch';
  try {
    const res = await s.evaluate(expr, context);
    echo(`${expr} = ${oneLine(valueText(res))}`);
  } catch (e) {
    throw userError(`${expr}: ${e.message}`);
  }
});

defcommand('dap-add-watch', { doc: 'Watch an expression: its value is shown in the debug sidebar whenever the program pauses.' }, async () => {
  const expr = (await readString('Watch: ', { initial: thingAtPoint(sourceBuffer()), history: 'dap-watch' })).trim();
  if (!expr) return;
  setq('dap-watch-expressions', [...getVarOr('dap-watch-expressions', [], null), expr], null);
  if (!isSidebarVisible(SIDEBAR)) showSidebar(SIDEBAR, { select: false }).catch(reportError);
  changed();
});

defcommand('dap-repl', { doc: 'Show *dap-repl*: the program\'s output, and a prompt that evaluates expressions in the selected frame.' }, () => {
  const b = showRepl({ select: true });
  setState(b, 'insert');
});

defcommand('dap-ui', { doc: 'Show or hide the debug sidebar (threads, call stack, variables, watches, breakpoints).' }, async () => {
  await toggleSidebar(SIDEBAR);
  if (isSidebarVisible(SIDEBAR)) changed(); // (it isn't kept up to date while hidden)
});

defcommand('dap-show-log', { doc: 'Show *dap log*: what debug adapters print, and what Polymer started.' }, () => {
  displayBuffer(logBuffer(), { otherWindow: true });
});

// ---------------------------------------------------------------------------
// Commands: breakpoints

function requireFileLine() {
  const b = sourceBuffer();
  if (!b?.file) throw userError('Breakpoints go in buffers visiting files');
  return { b, path: b.file, line: b === currentBuffer() ? b.lineAt() : b.lineAt(b.point.pos) };
}

defcommand('dap-toggle-breakpoint', { doc: 'Set or remove a breakpoint on this line (F9; clicking the sign column too).' }, () => {
  const { b, path, line } = requireFileLine();
  const bp = toggleBreakpoint(path, line);
  updateSignColumn(b);
  echo(bp ? `Breakpoint at line ${line + 1}` : `Removed the breakpoint at line ${line + 1}`);
  maybeOfferInstall(b).catch(reportError);
});

async function editBreakpoint(field, prompt) {
  const { b, path, line } = requireFileLine();
  const existing = breakpointAt(path, line);
  const value = await readString(prompt, { initial: existing?.[field] ?? '' });
  setBreakpoint(path, line, { [field]: value.trim() || null });
  updateSignColumn(b);
  maybeOfferInstall(b).catch(reportError);
}

defcommand('dap-breakpoint-condition', { doc: 'Set a breakpoint on this line that stops only when an expression is true (empty: always).' }, () => editBreakpoint('condition', 'Stop when: '));
defcommand('dap-breakpoint-hit-condition', { doc: 'Set a breakpoint on this line that stops only after some hits (e.g. "3" or ">= 5"; what\'s understood depends on the adapter).' }, () => editBreakpoint('hitCondition', 'Hit count: '));
defcommand('dap-breakpoint-log', { doc: 'Set a log point on this line: it prints a message (with {expressions} filled in) instead of stopping.' }, () => editBreakpoint('logMessage', 'Log message ({expr} for values): '));

defcommand('dap-toggle-breakpoint-enabled', { doc: 'Disable the breakpoint on this line (it stays, but doesn\'t stop), or enable it again.' }, () => {
  const { path, line } = requireFileLine();
  const bp = breakpointAt(path, line);
  if (!bp) throw userError('No breakpoint on this line');
  setBreakpoint(path, line, { enabled: !bp.enabled });
  echo(`Breakpoint ${bp.enabled ? 'enabled' : 'disabled'}`);
});

defcommand('dap-delete-all-breakpoints', { doc: 'Remove every breakpoint (in every file).' }, async () => {
  const n = allBreakpoints().length + functionBreakpoints.length;
  if (!n) return message('No breakpoints');
  if (!(await yesOrNo(`Remove all ${n} breakpoint${n === 1 ? '' : 's'}?`))) return;
  clearBreakpoints();
  functionBreakpoints.length = 0;
  sendFunctionBreakpoints();
});

async function gotoBreakpoint(bp) {
  const buf = await findFileNoselect(bp.path);
  const win = sourceWindow(buf);
  setWindowBuffer(win, buf);
  selectWindow(win);
  pushJump(buf);
  buf.point.set(buf.lineStart(Math.min(breakpointLine(bp), buf.lineCount - 1)));
}

defcommand('dap-list-breakpoints', { doc: 'Choose a breakpoint to go to (or remove).' }, async () => {
  const bps = allBreakpoints().filter((bp) => !bp.temporary);
  if (!bps.length) throw userError('No breakpoints');
  const { helm } = await import('../core/helm/helm.js');
  await helm({
    prompt: 'Breakpoint: ',
    sources: [{
      name: 'Breakpoints',
      candidates: bps.map((bp) => {
        const buf = bufferList({ all: true }).find((x) => x.file === bp.path);
        const line = breakpointLine(bp);
        const code = buf ? buf.lineText(line).trim() : '';
        return { label: `${abbreviateFileName(bp.path)}:${line + 1}  ${code}`, value: bp, annotation: [bp.enabled ? '' : 'disabled', bp.condition && `if ${bp.condition}`, bp.logMessage && 'log'].filter(Boolean).join(' ') };
      }),
      actions: {
        'Go to': (bp) => gotoBreakpoint(bp),
        Remove: (bp) => removeBreakpoint(bp),
      },
    }],
  });
});

defcommand('dap-function-breakpoint', { doc: 'Stop whenever a function (by name) is called (for adapters that support it).' }, async () => {
  const name = (await readString('Break on function: ', { initial: thingAtPoint(sourceBuffer()) })).trim();
  if (!name) return;
  if (!functionBreakpoints.some((f) => f.name === name)) functionBreakpoints.push({ name });
  sendFunctionBreakpoints();
  const s = activeSession();
  if (s && !s.capabilities.supportsFunctionBreakpoints) message('DAP: %s doesn\'t support function breakpoints', s.adapter.name);
});

function toggleExceptionFilter(s, filter) {
  const all = { ...(getVarOr('dap-exception-filters', {}, null) ?? {}) };
  const on = new Set(s.exceptionFilters());
  if (on.has(filter)) on.delete(filter);
  else on.add(filter);
  all[s.adapter.name] = [...on];
  setq('dap-exception-filters', all, null);
  for (const x of debugSessions()) if (x.adapter === s.adapter && x.configured) x.setExceptionBreakpoints().catch((e) => logLine(e.message));
  changed();
}

defcommand('dap-exception-breakpoints', { doc: 'Choose which exceptions stop the program (the kinds the debug adapter offers; remembered per adapter).' }, async () => {
  const s = requireSession();
  const filters = s.capabilities.exceptionBreakpointFilters ?? [];
  if (!filters.length) throw userError(`${s.adapter.name} has no exception breakpoints`);
  for (;;) {
    const on = new Set(s.exceptionFilters());
    const choice = await completingRead('Stop on exceptions (RET toggles): ', [
      ...filters.map((f) => ({ label: `${on.has(f.filter) ? '[x]' : '[ ]'} ${f.label}`, value: f.filter, annotation: f.description ?? '' })),
      { label: 'Done', value: null },
    ]);
    if (choice === null) return;
    toggleExceptionFilter(s, choice);
  }
});

// ---------------------------------------------------------------------------
// Commands: debug adapters

async function chooseAdapter(prompt, list) {
  const here = new Set(adaptersForBuffer(sourceBuffer()));
  const ordered = [...list].sort((x, y) => (here.has(y) ? 1 : 0) - (here.has(x) ? 1 : 0) || x.name.localeCompare(y.name));
  const cands = [];
  for (const a of ordered) {
    const m = await installedAdapter(a.name);
    const how = installable(a) ? installLabel(a) : 'manual';
    cands.push({ label: a.name, value: a, annotation: `${a.modes.map((x) => x.replace(/-mode$/, '')).join(' ')}  ${how}${m ? `  [installed${m.version ? ` ${m.version}` : ''}]` : ''}` });
  }
  if (!cands.length) throw userError('No debug adapters to choose from');
  return completingRead(prompt, cands);
}

/** End the sessions using `adapter` (before reinstalling or removing it). */
async function stopAdapter(adapter) {
  await Promise.all(debugSessions().filter((s) => s.adapter === adapter && !s.parent).map((s) => s.shutdown({ force: false })));
}

defcommand('dap-install-adapter', { doc: 'Install a debug adapter into ~/.polymer/debug-adapters/ (dap-adapters-directory); ones for the current buffer are listed first.' }, async () => {
  const a = await chooseAdapter('Install debug adapter: ', debugAdapters().filter((x) => x.install));
  if (!installable(a)) {
    message('%s has to be installed by hand: %s', a.name, manualInstructions(a) ?? 'no instructions known');
    return;
  }
  await stopAdapter(a);
  await installAdapter(a);
  probes.clear();
});

defcommand('dap-update-adapter', { doc: 'Reinstall a debug adapter Polymer installed, getting its latest version.' }, async () => {
  const list = [];
  for (const a of debugAdapters()) if (await installedAdapter(a.name)) list.push(a);
  if (!list.length) throw userError('No debug adapters are installed by Polymer (M-x dap-install-adapter)');
  const a = await chooseAdapter('Update debug adapter: ', list);
  await stopAdapter(a);
  await installAdapter(a);
});

defcommand('dap-uninstall-adapter', { doc: 'Delete a debug adapter Polymer installed.' }, async () => {
  const list = [];
  for (const a of debugAdapters()) if (await installedAdapter(a.name)) list.push(a);
  if (!list.length) throw userError('No debug adapters are installed by Polymer');
  const a = await chooseAdapter('Uninstall debug adapter: ', list);
  await stopAdapter(a);
  await uninstallAdapter(a.name);
  offered.add(a.name); // don't offer it straight back
  message('Uninstalled %s (%s)', a.name, abbreviateFileName(installer.toolDirectory(a.name)));
});

defcommand('dap-describe-adapters', { doc: 'List the debug adapters Polymer knows: modes, how each installs and whether it is.' }, async () => {
  const lines = [
    'Debug adapters. For a mode, the first available one is used; M-x dap-install-adapter installs one,',
    'defineDebugAdapter adds or changes one.',
    '',
    `${'Adapter'.padEnd(14)} ${'Modes'.padEnd(44)} ${'Status'.padEnd(24)} Installs with`,
  ];
  for (const a of [...debugAdapters()].sort((x, y) => (x.modes[0] ?? '').localeCompare(y.modes[0] ?? '') || y.priority - x.priority)) {
    const m = await installedAdapter(a.name);
    let status = m ? `installed${m.version ? ` ${m.version}` : ''}` : '';
    if (!status && (await launchesFor(a)).length) status = 'available';
    const how = installable(a) ? installLabel(a) : (manualInstructions(a) ? `by hand: ${manualInstructions(a)}` : '');
    lines.push(`${a.name.padEnd(14)} ${a.modes.map((x) => x.replace(/-mode$/, '')).join(' ').padEnd(44)} ${status.padEnd(24)} ${how}`);
  }
  lines.push('', `Installed into ${abbreviateFileName(installer.toolsDirectory())}`);
  showHelp(lines.join('\n'));
});

// ---------------------------------------------------------------------------
// Mode line, reloads

function dapModeLine() {
  const s = activeSession();
  if (!s) return '';
  return s.state === 'stopped' ? '[DBG paused]' : `[DBG ${stateText(s)}]`;
}
setq('mode-line-segments', [...getVarOr('mode-line-segments', [], null).filter((f) => f.name !== 'dapModeLine'), dapModeLine], null);

/** Adapters from before a reload (SPC q r): their sessions are gone. */
export async function killOrphanDebugSessions() {
  await killOrphanDebugAdapters(new Set());
}

window.addEventListener('pagehide', () => {
  for (const s of sessions) {
    try { s.transport?.close(); } catch { /* gone */ }
  }
});

// ---------------------------------------------------------------------------
// Keys

// Function keys, as in VS Code. F5 and F9 always; the stepping keys only while a debug
// session is running (F11 is otherwise full screen). Never in terminals, whose programs
// get their function keys.
const KEY_STATES = ['normal', 'visual', 'insert'];
keymap('dap-keys-map');
keymap('dap-session-keys-map');
defineKey({ keymaps: 'dap-keys-map', states: KEY_STATES }, {
  '<f5>': 'dap-continue',
  '<f9>': 'dap-toggle-breakpoint',
});
defineKey({ keymaps: 'dap-session-keys-map', states: KEY_STATES }, {
  'S-<f5>': 'dap-disconnect',
  'C-S-<f5>': 'dap-restart',
  '<f6>': 'dap-pause',
  '<f10>': 'dap-next',
  '<f11>': 'dap-step-in',
  'S-<f11>': 'dap-step-out',
});
addEmulationKeymaps((b) => {
  if (!b || b.term) return null;
  return debugSessions().length ? ['dap-session-keys-map', 'dap-keys-map'] : ['dap-keys-map'];
});

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'd': { label: 'debug' },
  'd d': 'dap-debug',
  'd l': 'dap-debug-last',
  'd R': 'dap-restart',
  'd q': 'dap-disconnect',
  'd c': 'dap-continue',
  'd n': 'dap-next',
  'd i': 'dap-step-in',
  'd o': 'dap-step-out',
  'd p': 'dap-pause',
  'd C': 'dap-run-to-cursor',
  'd F': 'dap-restart-frame',
  'd k': 'dap-up-frame',
  'd j': 'dap-down-frame',
  'd f': 'dap-select-frame',
  'd t': 'dap-select-thread',
  'd s': 'dap-switch-session',
  'd g': 'dap-goto-current',
  'd e': 'dap-eval',
  'd v': 'dap-eval-thing-at-point',
  'd w': 'dap-add-watch',
  'd r': 'dap-repl',
  'd u': 'dap-ui',

  'd b': { label: 'breakpoints' },
  'd b b': 'dap-toggle-breakpoint',
  'd b c': 'dap-breakpoint-condition',
  'd b h': 'dap-breakpoint-hit-condition',
  'd b l': 'dap-breakpoint-log',
  'd b e': 'dap-toggle-breakpoint-enabled',
  'd b f': 'dap-function-breakpoint',
  'd b x': 'dap-exception-breakpoints',
  'd b s': 'dap-list-breakpoints',
  'd b D': 'dap-delete-all-breakpoints',

  'd a': { label: 'adapters' },
  'd a a': 'dap-describe-adapters',
  'd a i': 'dap-install-adapter',
  'd a u': 'dap-update-adapter',
  'd a x': 'dap-uninstall-adapter',
  'd a l': 'dap-show-log',
});

defineKey({ keymaps: 'dap-ui-mode-map', states: 'normal' }, {
  'TAB': 'dap-ui-toggle',
  'E': 'dap-ui-edit',
  'D': 'dap-ui-delete',
  'A': 'dap-add-watch',
});

defineKey({ keymaps: 'dap-repl-mode-map', states: 'insert' }, {
  'RET': 'dap-repl-send',
  'M-p': 'dap-repl-previous-input',
  'M-n': 'dap-repl-next-input',
});
defineKey({ keymaps: 'dap-repl-mode-map', states: 'normal' }, {
  'RET': 'dap-repl-send',
  'M-p': 'dap-repl-previous-input',
  'M-n': 'dap-repl-next-input',
});
