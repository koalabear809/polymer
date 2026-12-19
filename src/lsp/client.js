// A language server connection: one process per (server, project root), shared by every
// buffer of that project the server handles.

import { invoke, createChannel, appInfo } from '../core/host.js';
import { getBufferCreate } from '../core/buffer.js';
import { setMajorMode } from '../core/modes.js';
import { getVarOr } from '../core/registry.js';
import { scheduleRedisplay } from '../core/redisplay.js';
import { LspConnection } from './transport.js';
import { pathToUri, basenameOf } from './util.js';
import { isNotFound } from '../core/installer.js';

export const TextDocumentSyncKind = { None: 0, Full: 1, Incremental: 2 };

/**
 * True when a server process spawned (typically a toolchain shim like rustup/asdf/pyenv
 * or a global wrapper missing its runtime dependency) but immediately failed because the
 * underlying language server isn't actually installed.
 */
export function isMissingServerOutput(text) {
  if (!text) return false;
  return /unknown binary\b|component .* is not installed|not installed for toolchain|no preset version installed|could not find a valid typescript installation/i.test(String(text));
}

const CLIENT_CAPABILITIES = {
  general: { positionEncodings: ['utf-16'] },
  workspace: {
    applyEdit: true,
    workspaceEdit: { documentChanges: true, resourceOperations: ['create', 'rename', 'delete'] },
    configuration: true,
    workspaceFolders: true,
    didChangeConfiguration: { dynamicRegistration: false },
    symbol: { dynamicRegistration: false },
    executeCommand: { dynamicRegistration: false },
  },
  textDocument: {
    synchronization: { dynamicRegistration: false, didSave: true, willSave: false, willSaveWaitUntil: false },
    completion: {
      completionItem: {
        snippetSupport: true,
        documentationFormat: ['markdown', 'plaintext'],
        labelDetailsSupport: true,
        deprecatedSupport: true,
        resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
        insertReplaceSupport: false,
      },
      completionItemKind: { valueSet: Array.from({ length: 25 }, (_, i) => i + 1) },
      contextSupport: true,
    },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    signatureHelp: {
      signatureInformation: {
        documentationFormat: ['markdown', 'plaintext'],
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true,
      },
    },
    declaration: { linkSupport: true },
    definition: { linkSupport: true },
    typeDefinition: { linkSupport: true },
    implementation: { linkSupport: true },
    references: {},
    documentHighlight: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true, symbolKind: { valueSet: Array.from({ length: 26 }, (_, i) => i + 1) } },
    codeAction: {
      codeActionLiteralSupport: {
        codeActionKind: {
          valueSet: ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports', 'source.fixAll'],
        },
      },
      isPreferredSupport: true,
      dataSupport: true,
      resolveSupport: { properties: ['edit'] },
    },
    formatting: {},
    rangeFormatting: {},
    rename: { prepareSupport: true },
    publishDiagnostics: { relatedInformation: true, versionSupport: true, codeDescriptionSupport: true, tagSupport: { valueSet: [1, 2] } },
  },
  window: { workDoneProgress: true, showMessage: { messageActionItem: { additionalPropertiesSupport: false } }, showDocument: { support: true } },
};

/**
 * Callbacks from the editor side:
 *   onNotification(client, method, params)   publishDiagnostics, showMessage, progress, ...
 *   onRequest(client, method, params)        workspace/applyEdit, showMessageRequest, ...
 *   onExit(client, code)
 */
export class LspClient {
  constructor(server, root, ui, launch = null) {
    this.server = server;
    this.name = server.name;
    this.root = root;           // "/path/to/project/" (with the slash)
    this.rootUri = pathToUri(root);
    this.ui = ui;
    // What to run: { command, args, env } (an installed copy), or the server's own (on PATH).
    this.launch = launch ?? { command: server.command, args: server.args ?? [], env: server.env ?? null };
    this.procId = null;
    this.conn = null;
    this.state = 'starting';    // starting | running | exited | failed
    this.capabilities = {};
    this.serverInfo = null;
    this.docs = new Map();      // uri -> { buffer, version, languageId, changes, full }
    this.diagnostics = new Map(); // uri -> Diagnostic[] (also for files not open)
    this.progress = new Map();  // token -> { title, message, percentage }
    this.exitCode = null;
    this.exitedPromise = new Promise((resolve) => { this.resolveExited = resolve; });
    this.flushTimer = null;
    this.ready = null;          // promise of initialize
    this.log = getBufferCreate(`*lsp ${this.name}*`);
    if (this.log.mode !== 'messages-buffer-mode') setMajorMode(this.log, 'messages-buffer-mode');
    this.log.undoEnabled = false;
  }

  get label() { return `${this.name} (${basenameOf(this.root)})`; }

  logLine(text) {
    const max = getVarOr('lsp-log-max', 5000, null);
    this.log.append(text.endsWith('\n') ? text : `${text}\n`);
    const excess = this.log.lineCount - max;
    if (max && excess > 200) this.log.deleteText(0, this.log.lineStart(excess), { inhibitReadOnly: true, undo: false });
  }

  /** Spawn the server and initialize it. Rejects if it can't be started. */
  start() {
    this.ready ??= this.startInternal();
    return this.ready;
  }

  async startInternal() {
    const s = this.server;
    const conn = new LspConnection((data) => invoke('proc_write', { id: this.procId, data }), {
      onRequest: (method, params) => this.ui.onRequest(this, method, params),
      onNotification: (method, params) => this.ui.onNotification(this, method, params),
      onInvalid: (text) => this.logLine(`[stdout] ${text}`),
    });
    this.conn = conn;
    const traceIo = () => getVarOr('lsp-log-io', false, null);
    if (traceIo()) {
      const write = conn.write.bind(conn);
      conn.write = (msg) => { if (traceIo()) this.logLine(`--> ${JSON.stringify(msg)}`); return write(msg); };
      const handle = conn.handleLine.bind(conn);
      conn.handleLine = (line) => { if (traceIo()) this.logLine(`<-- ${line}`); return handle(line); };
    }
    const channel = createChannel((ev) => {
      if (ev.type === 'stdout') conn.feed(ev.data);
      else if (ev.type === 'stderr') this.logLine(ev.data.replace(/\n$/, ''));
      else if (ev.type === 'exit') this.handleExit(ev.code);
    });
    const l = this.launch;
    const logFrom = this.log.length;
    this.logLine(`;; Starting ${[l.command, ...(l.args ?? [])].join(' ')} in ${this.root}`);
    try {
      this.procId = await invoke('proc_spawn', {
        options: { program: l.command, args: l.args ?? [], cwd: this.root, env: l.env ?? null, tag: 'lsp' },
        channel,
      });
    } catch (e) {
      this.state = 'failed';
      const err = new Error(String(e?.message ?? e));
      err.notFound = isNotFound(err.message);
      this.logLine(`;; ${err.message}`);
      throw err;
    }
    // Shut down while the process was being spawned: it isn't wanted any more.
    if (this.stopping) {
      this.kill();
      throw Object.assign(new Error(`${this.name} was stopped while starting`), { stopped: true });
    }
    this.ui.onSpawn?.(this);
    // A server that fails (or never answers) initialize is stopped: otherwise each retry
    // would leave another process behind.
    try {
      const info = await appInfo();
      const timeout = getVarOr('lsp-initialize-timeout', 60000, null);
      let timer = null;
      const init = await Promise.race([
        conn.request('initialize', {
          processId: null,
          clientInfo: { name: 'Polymer', version: info.version ?? 'dev' },
          locale: navigator.language ?? 'en',
          rootPath: this.root.replace(/\/$/, ''),
          rootUri: this.rootUri,
          workspaceFolders: [{ uri: this.rootUri, name: basenameOf(this.root) }],
          initializationOptions: s.initializationOptions ?? undefined,
          capabilities: CLIENT_CAPABILITIES,
          trace: 'off',
        }),
        new Promise((_, reject) => {
          if (timeout) timer = setTimeout(() => reject(new Error(`no answer to initialize in ${Math.round(timeout / 1000)}s`)), timeout);
        }),
      ]).finally(() => clearTimeout(timer));
      this.capabilities = init?.capabilities ?? {};
      this.serverInfo = init?.serverInfo ?? null;
      await conn.notify('initialized', {});
      if (s.settings) await conn.notify('workspace/didChangeConfiguration', { settings: s.settings });
    } catch (e) {
      this.logLine(`;; Initialization failed: ${e.message}`);
      const stopped = this.stopping;
      this.kill();
      if (stopped) throw Object.assign(e, { stopped: true });
      this.state = 'failed'; // (also when it crashed meanwhile: kill() just said 'exited')
      // Give any trailing stderr IPC chunk (e.g. a rustup proxy message) a moment to arrive.
      await new Promise((r) => setTimeout(r, 30));
      const startupLog = this.log.getText(logFrom, this.log.length);
      if (!this.launch.installed && isMissingServerOutput(`${e.message}\n${startupLog}`)) {
        e.notFound = true;
      }
      throw e;
    }
    // Shut down while initializing: don't come back to life.
    if (this.stopping) {
      this.kill();
      throw Object.assign(new Error(`${this.name} was stopped while starting`), { stopped: true });
    }
    this.state = 'running';
    this.logLine(`;; Initialized${this.serverInfo ? ` ${this.serverInfo.name} ${this.serverInfo.version ?? ''}` : ''}`);
    scheduleRedisplay();
    return this;
  }

  handleExit(code) {
    const was = this.state;
    this.exitCode = code;
    this.resolveExited('exited');
    this.state = was === 'starting' ? 'failed' : 'exited';
    clearTimeout(this.flushTimer);
    this.conn?.close(`${this.name} exited (${code ?? 'signal'})`);
    this.logLine(`;; Exited with code ${code ?? 'signal'}`);
    this.ui.onExit?.(this, code, was);
  }

  get alive() { return this.state === 'starting' || this.state === 'running'; }

  // -------------------------------------------------------------------------
  // Requests

  async request(method, params, signal) {
    await this.start();
    if (!this.alive) throw new Error(`${this.name} is not running`);
    this.flush();
    return this.conn.requestWithSignal(method, params, signal);
  }

  async notify(method, params) {
    await this.start();
    if (!this.alive) return;
    this.flush();
    await this.conn.notify(method, params);
  }

  // -------------------------------------------------------------------------
  // Documents

  get syncKind() {
    const sync = this.capabilities.textDocumentSync;
    if (typeof sync === 'number') return sync;
    return sync?.change ?? TextDocumentSyncKind.None;
  }

  get openClose() {
    const sync = this.capabilities.textDocumentSync;
    return typeof sync === 'number' ? sync !== TextDocumentSyncKind.None : (sync?.openClose ?? true);
  }

  didOpen(buffer, uri, languageId) {
    if (this.docs.has(uri)) return;
    const doc = { buffer, version: 0, languageId, changes: [], full: false };
    this.docs.set(uri, doc);
    if (!this.openClose) return;
    this.conn.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: doc.version, text: buffer.getText() },
    }).catch(() => {});
  }

  didClose(uri) {
    const doc = this.docs.get(uri);
    if (!doc) return;
    this.flush();
    this.docs.delete(uri);
    if (this.alive && this.openClose) this.conn.notify('textDocument/didClose', { textDocument: { uri } }).catch(() => {});
  }

  /** Record a change: `range` in the text before it, `text` what replaced it. */
  recordChange(uri, range, text) {
    const doc = this.docs.get(uri);
    if (!doc || !this.alive) return;
    const kind = this.syncKind;
    if (kind === TextDocumentSyncKind.None) return;
    // (No range: the change wasn't seen starting. The whole text is sent instead.)
    if (kind === TextDocumentSyncKind.Full || !range) doc.full = true;
    else doc.changes.push({ range, text });
    // Changes are batched; anything that asks the server something sends them first.
    if (!this.flushTimer) {
      const delay = kind === TextDocumentSyncKind.Full ? getVarOr('lsp-full-sync-delay', 150, null) : 0;
      this.flushTimer = setTimeout(() => this.flush(), delay);
    }
  }

  /** Send pending changes. */
  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.state !== 'running') return;
    for (const [uri, doc] of this.docs) {
      if (!doc.full && !doc.changes.length) continue;
      const contentChanges = doc.full ? [{ text: doc.buffer.getText() }] : doc.changes;
      doc.changes = [];
      doc.full = false;
      doc.version++;
      this.conn.notify('textDocument/didChange', { textDocument: { uri, version: doc.version }, contentChanges }).catch(() => {});
    }
  }

  didSave(uri) {
    const doc = this.docs.get(uri);
    if (!doc || this.state !== 'running') return;
    const sync = this.capabilities.textDocumentSync;
    const save = typeof sync === 'object' ? sync.save : null;
    if (!save) return;
    this.flush();
    const params = { textDocument: { uri } };
    if (typeof save === 'object' && save.includeText) params.text = doc.buffer.getText();
    this.conn.notify('textDocument/didSave', params).catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Shutting down

  /** Ask the server to exit; resolves once its process is gone (killed if it lingers). */
  async shutdown() {
    if (!this.alive) return;
    clearTimeout(this.flushTimer);
    const starting = this.state === 'starting';
    this.stopping = true;
    this.state = 'exited';
    const wait = (ms) => Promise.race([this.exitedPromise, new Promise((r) => setTimeout(r, ms))]);
    if (starting) {
      // Not initialized: there's no protocol shutdown. If it isn't even spawned yet,
      // startInternal kills it as soon as it is.
      if (this.procId === null) await this.ready?.catch(() => {});
      else await invoke('proc_kill', { id: this.procId }).catch(() => {});
      if (this.procId !== null) await wait(2000);
      return;
    }
    try {
      await Promise.race([this.conn.request('shutdown', null), new Promise((r) => setTimeout(r, 1500))]);
      await this.conn.notify('exit', null);
    } catch { /* already gone */ }
    // Give it a moment to exit by itself, then make sure (its files may be replaced next).
    if ((await wait(1000)) === 'exited') return;
    await invoke('proc_kill', { id: this.procId }).catch(() => {});
    await wait(2000);
  }

  kill() {
    clearTimeout(this.flushTimer);
    this.stopping = true; // if it's still being spawned, startInternal kills it once it is
    if (this.procId !== null) invoke('proc_kill', { id: this.procId }).catch(() => {});
    this.state = 'exited';
  }
}
