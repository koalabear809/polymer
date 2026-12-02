// A debug session: one adapter connection debugging one program, from initialize to
// disconnect. The editor side (breakpoints, buffers, the debug sidebar) is reached through
// `ui` callbacks, and the connection through a `link`, so this file has no editor imports
// (and runs under Node for tests).
//
//   link.open({ onData(text), onClose(error), onLog(text), onOutput(category, text) })
//     -> Promise<{ write(text), close() }>
//   link.child() -> a link for a child session (startDebugging), or null
//
//   ui (every callback optional):
//     breakpoints()                     -> [{ path, breakpoints: [{ line, condition, hitCondition, logMessage }] }]
//     functionBreakpoints()             -> [{ name, condition }]
//     exceptionFilters(session)         -> filter ids, or null for the adapter's defaults
//     onState(session)                  state, threads or breakpoint status changed
//     onStopped(session, { reason, description, threadId, text })
//     onContinued(session)
//     onOutput(session, category, text, event)
//     onTerminated(session)
//     runInTerminal(session, args)      -> { processId? }
//     startChild(session, args)         a startDebugging request (args.configuration, args.request)
//     log(session, text)

import { DapConnection, DapError } from './protocol.js';

let nextSessionId = 1;

export const CLIENT_CAPABILITIES = {
  clientID: 'polymer',
  clientName: 'Polymer',
  pathFormat: 'path',
  linesStartAt1: true,
  columnsStartAt1: true,
  supportsVariableType: true,
  supportsVariablePaging: false,
  supportsRunInTerminalRequest: true,
  supportsStartDebuggingRequest: true,
  supportsMemoryReferences: false,
  supportsProgressReporting: false,
  supportsInvalidatedEvent: true,
  supportsArgsCanBeInterpretedByShell: false,
};

/** Adapters write Windows paths with backslashes; Polymer uses forward slashes. */
export const normalizePath = (p) => (typeof p === 'string' ? p.replace(/\\/g, '/') : p);

export class DapSession {
  /**
   * adapter: the adapter definition ({ name, ... }); config: the resolved launch
   * configuration (sent as the launch/attach arguments, minus Polymer's own keys).
   */
  constructor({ adapter, config, link, ui = {}, parent = null, timeout = 10000 }) {
    this.id = nextSessionId++;
    this.adapter = adapter;
    this.config = config;
    this.name = config.name ?? adapter.name;
    this.link = link;
    this.ui = ui;
    this.parent = parent;
    this.children = [];
    this.timeout = timeout;
    this.state = 'starting';       // starting | running | stopped | exited
    this.capabilities = {};
    this.threads = new Map();      // id -> { id, name }
    this.threadId = null;          // the thread being looked at (last stopped)
    this.stoppedThreads = new Set();
    this.allStopped = false;
    this.stopReason = null;        // { reason, description, text }
    this.frames = [];              // stack of threadId when stopped
    this.frameIndex = 0;
    this.scopesCache = new Map();  // frameId -> Promise<scopes>
    this.varsCache = new Map();    // variablesReference -> Promise<variables>
    this.bpStatus = new Map();     // path -> [Breakpoint] (the adapter's answers, in order)
    this.exitCode = null;
    this.process = null;           // { name, systemProcessId }
    this.generation = 0;           // bumped on every stop and continue
    this.ended = false;
    this.endedPromise = new Promise((resolve) => { this.resolveEnded = resolve; });
    this.conn = null;
    this.transport = null;
  }

  get label() { return this.parent ? `${this.parent.label} > ${this.name}` : this.name; }
  get frame() { return this.frames[this.frameIndex] ?? null; }
  get running() { return !this.ended && this.state !== 'starting'; }

  call(name, ...args) {
    try {
      return this.ui[name]?.(this, ...args);
    } catch (e) {
      console.error(`DAP ui.${name}:`, e);
      return undefined;
    }
  }

  log(text) { this.call('log', text); }

  // -------------------------------------------------------------------------
  // Starting

  async start() {
    this.conn = new DapConnection((text) => this.transport.write(text), {
      onEvent: (event, body) => this.onEvent(event, body),
      onRequest: (command, args) => this.onRequest(command, args),
      onInvalid: (text) => this.log(`[not DAP] ${text}`),
    });
    try {
      this.transport = await this.link.open({
        onData: (text) => this.conn.feed(text),
        onClose: (error) => this.onClose(error),
        onLog: (text) => this.log(text),
        // (The program's own output, from adapters that don't send it as events.)
        onOutput: (category, text) => this.call('onOutput', category, text, {}),
      });
    } catch (e) {
      this.finish();
      throw e;
    }
    try {
      await this.initialize();
    } catch (e) {
      this.log(`;; ${e.message}`);
      await this.shutdown({ force: true });
      throw e;
    }
    return this;
  }

  async initialize() {
    const conn = this.conn;
    let markInitialized;
    const initialized = new Promise((resolve) => { markInitialized = resolve; });
    this.markInitialized = markInitialized;
    const caps = await conn.request('initialize', {
      ...CLIENT_CAPABILITIES,
      adapterID: this.config.type ?? this.adapter.name,
      locale: globalThis.navigator?.language ?? 'en',
    }, { timeout: this.timeout });
    this.capabilities = caps ?? {};
    // Some adapters answer launch only once they're configured (after configurationDone),
    // and some send `initialized` only after launch: send launch first, then wait for
    // whichever comes.
    const request = this.config.request === 'attach' ? 'attach' : 'launch';
    const launched = conn.request(request, launchArguments(this.config));
    const failed = launched.then(() => null, (e) => e);
    const first = await Promise.race([initialized.then(() => 'initialized'), failed.then((e) => e ?? 'launched')]);
    if (first instanceof Error) throw first;
    if (first === 'launched') {
      // Answered before initialized: it should still come, but don't wait forever.
      await Promise.race([initialized, new Promise((r) => setTimeout(r, this.timeout))]);
    }
    await this.configure();
    const err = await failed;
    if (err) throw err;
    if (this.state === 'starting') this.state = 'running';
    this.call('onState');
  }

  /** Breakpoints, exception filters, then configurationDone. */
  async configure() {
    this.configured = true; // from here on, breakpoint changes are sent as they happen
    const jobs = [];
    for (const { path, breakpoints } of this.ui.breakpoints?.() ?? []) jobs.push(this.setBreakpoints(path, breakpoints).catch((e) => this.log(`;; setBreakpoints ${path}: ${e.message}`)));
    if (this.capabilities.supportsFunctionBreakpoints) {
      const fns = this.ui.functionBreakpoints?.() ?? [];
      if (fns.length) jobs.push(this.setFunctionBreakpoints(fns).catch((e) => this.log(`;; setFunctionBreakpoints: ${e.message}`)));
    }
    if (this.capabilities.exceptionBreakpointFilters?.length) jobs.push(this.setExceptionBreakpoints().catch((e) => this.log(`;; setExceptionBreakpoints: ${e.message}`)));
    await Promise.all(jobs);
    if (this.capabilities.supportsConfigurationDoneRequest) await this.conn.request('configurationDone', {}, { timeout: this.timeout });
  }

  // -------------------------------------------------------------------------
  // Breakpoints

  async setBreakpoints(path, breakpoints) {
    if (this.ended) return [];
    const bps = breakpoints.map((bp) => {
      const out = { line: bp.line };
      if (bp.condition && this.capabilities.supportsConditionalBreakpoints !== false) out.condition = bp.condition;
      if (bp.hitCondition && this.capabilities.supportsHitConditionalBreakpoints) out.hitCondition = bp.hitCondition;
      if (bp.logMessage && this.capabilities.supportsLogPoints) out.logMessage = bp.logMessage;
      return out;
    });
    const res = await this.conn.request('setBreakpoints', {
      source: { path, name: path.replace(/.*\//, '') },
      breakpoints: bps,
      lines: bps.map((b) => b.line),
      sourceModified: false,
    }, { timeout: this.timeout });
    const status = (res.breakpoints ?? []).map((b, i) => ({ ...b, requestedLine: bps[i]?.line }));
    if (status.length) this.bpStatus.set(path, status);
    else this.bpStatus.delete(path);
    this.call('onState');
    return status;
  }

  async setFunctionBreakpoints(fns) {
    if (!this.capabilities.supportsFunctionBreakpoints) return [];
    const res = await this.conn.request('setFunctionBreakpoints', { breakpoints: fns.map((f) => ({ name: f.name, ...(f.condition ? { condition: f.condition } : {}) })) });
    return res.breakpoints ?? [];
  }

  /** The exception filters to use: the ui's choice, else those the adapter enables by default. */
  exceptionFilters() {
    const available = this.capabilities.exceptionBreakpointFilters ?? [];
    const chosen = this.ui.exceptionFilters?.(this);
    if (chosen) return chosen.filter((id) => available.some((f) => f.filter === id));
    return available.filter((f) => f.default).map((f) => f.filter);
  }

  async setExceptionBreakpoints() {
    if (this.ended || !this.capabilities.exceptionBreakpointFilters) return;
    await this.conn.request('setExceptionBreakpoints', { filters: this.exceptionFilters() }, { timeout: this.timeout });
  }

  /** The adapter's view of the breakpoint at `line` of `path` (verified, actual line, message). */
  breakpointStatus(path, line) {
    return (this.bpStatus.get(path) ?? []).find((b) => b.requestedLine === line) ?? null;
  }

  // -------------------------------------------------------------------------
  // Events

  onEvent(event, body) {
    switch (event) {
      case 'initialized': this.markInitialized?.(); return;
      case 'stopped': this.onStoppedEvent(body); return;
      case 'continued': this.onContinuedEvent(body); return;
      case 'thread':
        if (body.reason === 'exited') {
          this.threads.delete(body.threadId);
          this.stoppedThreads.delete(body.threadId);
        } else if (!this.threads.has(body.threadId)) {
          this.threads.set(body.threadId, { id: body.threadId, name: `Thread ${body.threadId}` });
        }
        this.call('onState');
        return;
      case 'output':
        if (body.category === 'telemetry') return;
        this.call('onOutput', body.category ?? 'console', body.output ?? '', body);
        return;
      case 'breakpoint': this.onBreakpointEvent(body); return;
      case 'exited':
        this.exitCode = body.exitCode ?? null;
        this.call('onOutput', 'console', `Process exited with code ${this.exitCode}\n`, body);
        return;
      case 'terminated':
        this.terminatedEvent = body ?? {};
        this.shutdown({ terminated: true }).catch(() => {});
        return;
      case 'process': this.process = body; this.call('onState'); return;
      case 'capabilities': Object.assign(this.capabilities, body.capabilities ?? {}); return;
      case 'invalidated':
        if (this.state === 'stopped') this.refreshStopped({ keepFrame: true }).catch(() => {});
        return;
      default:
    }
  }

  onStoppedEvent(body) {
    this.state = 'stopped';
    this.generation++;
    this.varsCache.clear();
    this.scopesCache.clear();
    const threadId = body.threadId ?? this.threadId ?? [...this.threads.keys()][0] ?? null;
    if (body.allThreadsStopped) {
      this.allStopped = true;
      for (const id of this.threads.keys()) this.stoppedThreads.add(id);
    }
    if (threadId !== null) this.stoppedThreads.add(threadId);
    // A thread that stops on its own (another thread's breakpoint) shouldn't take the view
    // away from the one being stepped, unless that one is running.
    const keep = body.preserveFocusHint && this.threadId !== null && this.stoppedThreads.has(this.threadId);
    if (!keep) this.threadId = threadId;
    this.stopReason = { reason: body.reason, description: body.description ?? null, text: body.text ?? null, threadId };
    const gen = this.generation;
    this.refreshStopped({}).then(() => {
      if (gen !== this.generation) return;
      this.call('onStopped', { ...this.stopReason, focus: !keep });
    }).catch((e) => this.log(`;; ${e.message}`));
  }

  onContinuedEvent(body) {
    if (body.allThreadsContinued === false && body.threadId !== undefined && body.threadId !== this.threadId) {
      this.stoppedThreads.delete(body.threadId);
      this.call('onState');
      return;
    }
    this.markRunning();
    this.call('onContinued');
  }

  markRunning() {
    this.state = 'running';
    this.generation++;
    this.allStopped = false;
    this.stoppedThreads.clear();
    this.frames = [];
    this.frameIndex = 0;
    this.stopReason = null;
    this.varsCache.clear();
    this.scopesCache.clear();
    this.call('onState');
  }

  onBreakpointEvent({ reason, breakpoint }) {
    if (!breakpoint || breakpoint.id === undefined) return;
    for (const [path, list] of this.bpStatus) {
      const i = list.findIndex((b) => b.id === breakpoint.id);
      if (i < 0) continue;
      if (reason === 'removed') list.splice(i, 1);
      else list[i] = { ...list[i], ...breakpoint };
      this.bpStatus.set(path, list);
    }
    this.call('onState');
  }

  /** Threads and the stack of the thread being looked at. */
  async refreshStopped({ keepFrame = false }) {
    const gen = this.generation;
    await this.fetchThreads();
    if (gen !== this.generation) return;
    if (this.allStopped) for (const id of this.threads.keys()) this.stoppedThreads.add(id);
    const frames = this.threadId !== null ? await this.stackTrace(this.threadId) : [];
    if (gen !== this.generation) return;
    const index = keepFrame ? Math.min(this.frameIndex, Math.max(0, frames.length - 1)) : firstUserFrame(frames);
    this.frames = frames;
    this.frameIndex = index;
    this.call('onState');
  }

  async fetchThreads() {
    try {
      const res = await this.conn.request('threads', undefined, { timeout: this.timeout });
      const map = new Map();
      for (const t of res.threads ?? []) map.set(t.id, { id: t.id, name: t.name ?? `Thread ${t.id}` });
      this.threads = map;
    } catch (e) {
      this.log(`;; threads: ${e.message}`);
    }
    return [...this.threads.values()];
  }

  async stackTrace(threadId, levels = 200) {
    try {
      const res = await this.conn.request('stackTrace', { threadId, startFrame: 0, levels }, { timeout: this.timeout });
      return (res.stackFrames ?? []).map((f) => ({ ...f, source: f.source ? { ...f.source, path: normalizePath(f.source.path) } : null }));
    } catch (e) {
      this.log(`;; stackTrace: ${e.message}`);
      return [];
    }
  }

  /** Look at another stopped thread. */
  async selectThread(threadId) {
    this.threadId = threadId;
    this.frames = await this.stackTrace(threadId);
    this.frameIndex = firstUserFrame(this.frames);
    this.call('onState');
  }

  selectFrame(index) {
    if (index < 0 || index >= this.frames.length) return null;
    this.frameIndex = index;
    this.call('onState');
    return this.frames[index];
  }

  // -------------------------------------------------------------------------
  // Reverse requests

  async onRequest(command, args) {
    if (command === 'runInTerminal') {
      if (!this.ui.runInTerminal) throw new Error('runInTerminal is not supported');
      return (await this.ui.runInTerminal(this, args)) ?? {};
    }
    if (command === 'startDebugging') {
      if (!this.ui.startChild) throw new Error('startDebugging is not supported');
      // Answer first: the adapter waits for the answer before it accepts the child.
      Promise.resolve().then(() => this.ui.startChild(this, args)).catch((e) => this.log(`;; startDebugging: ${e.message}`));
      return {};
    }
    throw new Error(`Unsupported request: ${command}`);
  }

  // -------------------------------------------------------------------------
  // Execution

  requireStopped() {
    if (this.ended) throw new DapError('', 'The debug session has ended');
    if (this.state !== 'stopped') throw new DapError('', 'The program is running');
  }

  stepArgs() {
    const threadId = this.threadId ?? [...this.threads.keys()][0];
    return { threadId, ...(this.capabilities.supportsSingleThreadExecutionRequests ? { singleThread: false } : {}) };
  }

  /**
   * Send a request that sets the program running. The adapter needn't send `continued` for
   * it, so the session is marked running when it's answered, unless it stopped again
   * meanwhile (a stopped event that came before the answer).
   */
  async resume(command, args) {
    this.requireStopped();
    const gen = this.generation;
    await this.conn.request(command, args, { timeout: this.timeout });
    if (gen === this.generation) {
      this.markRunning();
      this.call('onContinued');
    }
  }

  continue() {
    return this.resume('continue', this.stepArgs());
  }

  async step(kind) {
    this.requireStopped();
    const command = { over: 'next', in: 'stepIn', out: 'stepOut', back: 'stepBack' }[kind];
    if (!command) throw new Error(`Unknown step: ${kind}`);
    if (kind === 'back' && !this.capabilities.supportsStepBack) throw new DapError(command, `${this.adapter.name} can't step back`);
    await this.resume(command, this.stepArgs());
  }

  async pause() {
    if (this.ended) throw new DapError('pause', 'The debug session has ended');
    if (this.state === 'stopped') return;
    const threadId = this.threadId ?? [...this.threads.keys()][0] ?? (await this.fetchThreads())[0]?.id;
    if (threadId === undefined) throw new DapError('pause', 'No thread to pause');
    await this.conn.request('pause', { threadId }, { timeout: this.timeout });
  }

  async restartFrame() {
    this.requireStopped();
    if (!this.capabilities.supportsRestartFrame) throw new DapError('restartFrame', `${this.adapter.name} can't restart frames`);
    await this.resume('restartFrame', { frameId: this.frame.id });
  }

  // -------------------------------------------------------------------------
  // Inspecting

  scopes(frameId = this.frame?.id) {
    if (frameId === undefined || frameId === null) return Promise.resolve([]);
    if (!this.scopesCache.has(frameId)) {
      const p = this.conn.request('scopes', { frameId }, { timeout: this.timeout }).then((r) => r.scopes ?? []);
      p.catch(() => this.scopesCache.delete(frameId));
      this.scopesCache.set(frameId, p);
    }
    return this.scopesCache.get(frameId);
  }

  variables(ref) {
    if (!ref) return Promise.resolve([]);
    if (!this.varsCache.has(ref)) {
      const p = this.conn.request('variables', { variablesReference: ref }, { timeout: this.timeout }).then((r) => r.variables ?? []);
      p.catch(() => this.varsCache.delete(ref));
      this.varsCache.set(ref, p);
    }
    return this.varsCache.get(ref);
  }

  /** Evaluate `expression` (context: 'repl' | 'watch' | 'hover' | 'clipboard') in the selected frame. */
  async evaluate(expression, context = 'repl') {
    if (this.ended) throw new DapError('evaluate', 'The debug session has ended');
    const frameId = this.state === 'stopped' ? this.frame?.id : undefined;
    const res = await this.conn.request('evaluate', { expression, context, ...(frameId !== undefined ? { frameId } : {}) }, { timeout: this.timeout });
    // Evaluating may have changed variables.
    if (context === 'repl') this.varsCache.clear();
    return res;
  }

  async setVariable(ref, name, value) {
    if (!this.capabilities.supportsSetVariable) throw new DapError('setVariable', `${this.adapter.name} can't change variables`);
    const res = await this.conn.request('setVariable', { variablesReference: ref, name, value }, { timeout: this.timeout });
    this.varsCache.clear();
    this.call('onState');
    return res;
  }

  async completions(text, column) {
    if (!this.capabilities.supportsCompletionsRequest || this.ended) return [];
    const frameId = this.state === 'stopped' ? this.frame?.id : undefined;
    const res = await this.conn.request('completions', { text, column, ...(frameId !== undefined ? { frameId } : {}) }, { timeout: 3000 });
    return res.targets ?? [];
  }

  async source(sourceReference, source) {
    const res = await this.conn.request('source', { sourceReference, source }, { timeout: this.timeout });
    return res;
  }

  // -------------------------------------------------------------------------
  // Ending

  /**
   * End the session. Asks the debuggee to terminate (launch) or leaves it running
   * (attach), unless `terminateDebuggee` says otherwise. `force`: just close the connection.
   */
  async shutdown({ force = false, terminated = false, terminateDebuggee = undefined } = {}) {
    if (this.ended) return this.endedPromise;
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      const kids = [...this.children];
      await Promise.all(kids.map((c) => c.shutdown({ force, terminateDebuggee }).catch(() => {})));
      const conn = this.conn;
      if (!force && conn && !conn.closed) {
        const quick = { timeout: 2000 };
        const launch = this.config.request !== 'attach';
        try {
          if (!terminated && launch && this.capabilities.supportsTerminateRequest && terminateDebuggee !== false && !this.terminateSent) {
            this.terminateSent = true;
            await conn.request('terminate', {}, quick);
            // It ends by itself after terminated.
            await Promise.race([this.endedPromise, new Promise((r) => setTimeout(r, 1500))]);
          }
        } catch { /* go on to disconnect */ }
        if (!this.ended && !conn.closed) {
          try {
            await conn.request('disconnect', { restart: false, terminateDebuggee: terminateDebuggee ?? launch }, quick);
          } catch { /* closing anyway */ }
        }
      }
      this.finish();
    })();
    return this.stopping;
  }

  onClose(error) {
    if (error) this.log(`;; Connection closed: ${error}`);
    this.finish();
  }

  /** The end: close the connection and tell the ui (once). */
  finish() {
    if (this.ended) return;
    this.ended = true;
    this.state = 'exited';
    this.frames = [];
    this.conn?.close('The debug session has ended');
    try { this.transport?.close(); } catch { /* gone */ }
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    for (const c of this.children) c.finish();
    this.call('onTerminated');
    this.resolveEnded();
  }
}

/** The launch/attach arguments: the configuration without Polymer's own keys. */
export function launchArguments(config) {
  const out = {};
  for (const [k, v] of Object.entries(config)) {
    if (k === 'adapter' || k === 'preLaunchTask' || k === 'postDebugTask' || k === 'presentation' || k === 'internalConsoleOptions') continue;
    out[k] = v;
  }
  return out;
}

/** The first frame with a source to show (skipping frames in code the adapter can't show). */
export function firstUserFrame(frames) {
  const i = frames.findIndex((f) => f.source && (f.source.path || f.source.sourceReference) && f.source.presentationHint !== 'deemphasize' && f.presentationHint !== 'label' && f.presentationHint !== 'subtle');
  return i < 0 ? 0 : i;
}
