// node --test src/dap/session.test.js
//
// DapSession against a fake adapter in memory (the real adapters were tried by hand:
// debugpy, delve, lldb-dap).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DapConnection, responseErrorText } from './protocol.js';
import { DapSession, firstUserFrame, launchArguments } from './session.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * A fake adapter. `handlers[command](args, adapter)` answers requests (a body, or throws);
 * unhandled ones answer {}. It records the requests it got, in order.
 */
function fakeAdapter(handlers = {}) {
  const adapter = { requests: [], conn: null, closed: false };
  const link = {
    async open(h) {
      adapter.conn = new DapConnection((text) => { setTimeout(() => h.onData(text), 0); }, {
        onRequest: async (command, args) => {
          adapter.requests.push(command);
          adapter.lastArgs = { ...(adapter.lastArgs ?? {}), [command]: args };
          return handlers[command] ? handlers[command](args, adapter) : {};
        },
      });
      adapter.h = h;
      return {
        write: (text) => { adapter.conn.feed(text); },
        close: () => { adapter.closed = true; },
      };
    },
    child: () => fakeAdapter(handlers).link,
  };
  adapter.link = link;
  adapter.event = (event, body) => adapter.conn.write({ type: 'event', event, body });
  return adapter;
}

function recordingUi(extra = {}) {
  const calls = [];
  const ui = new Proxy(extra, {
    get(target, name) {
      if (name in target) return target[name];
      if (name === 'breakpoints' || name === 'functionBreakpoints' || name === 'exceptionFilters') return undefined;
      return (...args) => { calls.push([name, ...args.slice(1)]); };
    },
  });
  return { ui, calls };
}

test('framing survives split chunks and multi-byte text', () => {
  const got = [];
  const conn = new DapConnection(() => {}, { onEvent: (e, b) => got.push([e, b]) });
  const body = JSON.stringify({ seq: 1, type: 'event', event: 'output', body: { output: 'héllo ✓\n' } });
  const bytes = new TextEncoder().encode(body).length;
  const msg = `Content-Length: ${bytes}\r\n\r\n${body}`;
  for (const part of [msg.slice(0, 7), msg.slice(7, 30), msg.slice(30)]) conn.feed(part);
  assert.deepEqual(got, [['output', { output: 'héllo ✓\n' }]]);
});

test('error responses use their format string', () => {
  assert.equal(responseErrorText({ command: 'launch', message: 'x', body: { error: { format: 'No file {path} here', variables: { path: '/a' } } } }), 'No file /a here');
  assert.equal(responseErrorText({ command: 'launch', message: 'plain' }), 'plain');
  assert.equal(responseErrorText({ command: 'launch' }), 'launch failed');
});

test('start: initialize, launch, then breakpoints and configurationDone once initialized', async () => {
  // Like debugpy: `initialized` comes after launch, and launch is answered only after configurationDone.
  let finishLaunch;
  const adapter = fakeAdapter({
    initialize: () => ({ supportsConfigurationDoneRequest: true, exceptionBreakpointFilters: [{ filter: 'raised', label: 'Raised' }, { filter: 'uncaught', label: 'Uncaught', default: true }] }),
    launch: (args, a) => {
      setTimeout(() => a.event('initialized', {}), 0);
      return new Promise((r) => { finishLaunch = r; });
    },
    setBreakpoints: (args) => ({ breakpoints: args.breakpoints.map((b, i) => ({ id: i + 1, verified: b.line !== 99, line: b.line })) }),
    configurationDone: () => { setTimeout(() => finishLaunch({}), 0); return {}; },
  });
  const { ui } = recordingUi({ breakpoints: () => [{ path: '/p/a.py', breakpoints: [{ line: 3 }, { line: 99, condition: 'x > 1' }] }] });
  const s = new DapSession({ adapter: { name: 'fake' }, config: { name: 'test', type: 'python', request: 'launch', program: '/p/a.py', adapter: 'fake' }, link: adapter.link, ui });
  await s.start();
  assert.deepEqual(adapter.requests, ['initialize', 'launch', 'setBreakpoints', 'setExceptionBreakpoints', 'configurationDone']);
  assert.equal(adapter.lastArgs.initialize.adapterID, 'python');
  assert.equal(adapter.lastArgs.initialize.linesStartAt1, true);
  assert.equal(adapter.lastArgs.launch.adapter, undefined, 'Polymer\'s own keys aren\'t sent');
  assert.deepEqual(adapter.lastArgs.setBreakpoints.breakpoints, [{ line: 3 }, { line: 99, condition: 'x > 1' }]);
  assert.deepEqual(adapter.lastArgs.setExceptionBreakpoints.filters, ['uncaught'], 'the default filters');
  assert.equal(s.state, 'running');
  assert.equal(s.breakpointStatus('/p/a.py', 3).verified, true);
  assert.equal(s.breakpointStatus('/p/a.py', 99).verified, false);
});

test('a launch that fails before initialized rejects with its message, and the session ends', async () => {
  const adapter = fakeAdapter({
    initialize: () => ({}),
    launch: () => { throw new Error('No such program'); },
  });
  const { ui, calls } = recordingUi();
  const s = new DapSession({ adapter: { name: 'fake' }, config: { request: 'launch' }, link: adapter.link, ui });
  await assert.rejects(s.start(), /No such program/);
  assert.equal(s.ended, true);
  assert.ok(calls.some(([n]) => n === 'onTerminated'));
});

test('stopping, inspecting, stepping and terminating', async () => {
  const adapter = fakeAdapter({
    initialize: (args, a) => { setTimeout(() => a.event('initialized', {}), 0); return { supportsConfigurationDoneRequest: true, supportsTerminateRequest: false }; },
    threads: () => ({ threads: [{ id: 1, name: 'main' }, { id: 2, name: 'worker' }] }),
    stackTrace: () => ({ stackFrames: [
      { id: 10, name: '<lib>', line: 1, source: { path: 'C:\\lib\\x.py', presentationHint: 'deemphasize' } },
      { id: 11, name: 'add', line: 2, column: 5, source: { path: '/p/a.py', name: 'a.py' } },
    ] }),
    scopes: (args) => ({ scopes: [{ name: 'Locals', variablesReference: args.frameId * 100 }] }),
    variables: (args) => ({ variables: [{ name: 'a', value: '1', variablesReference: 0 }, { name: 'ref', value: `${args.variablesReference}`, variablesReference: 0 }] }),
    evaluate: (args) => ({ result: `${args.expression}@${args.frameId}`, variablesReference: 0 }),
    next: () => ({}),
    disconnect: () => ({}),
  });
  const stops = [];
  const { ui, calls } = recordingUi({ onStopped: (s, info) => stops.push(info) });
  const s = new DapSession({ adapter: { name: 'fake' }, config: { request: 'launch' }, link: adapter.link, ui });
  await s.start();
  adapter.event('stopped', { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
  while (!stops.length) await tick();
  assert.equal(s.state, 'stopped');
  assert.equal(stops[0].reason, 'breakpoint');
  assert.equal(s.frameIndex, 1, 'library frames are skipped');
  assert.equal(s.frames[0].source.path, 'C:/lib/x.py', 'paths get forward slashes');
  assert.equal(s.frame.name, 'add');
  assert.deepEqual([...s.stoppedThreads].sort(), [1, 2]);
  const [scope] = await s.scopes();
  assert.equal(scope.variablesReference, 1100);
  assert.equal((await s.variables(scope.variablesReference))[1].value, '1100');
  assert.equal(s.varsCache.size, 1);
  assert.equal((await s.evaluate('a + 1')).result, 'a + 1@11', 'in the selected frame');
  assert.equal(s.varsCache.size, 0, 'a REPL evaluation may change variables');

  await s.step('over');
  assert.equal(s.state, 'running');
  assert.equal(s.frames.length, 0);
  assert.deepEqual(adapter.lastArgs.next, { threadId: 1 });
  await assert.rejects(s.step('over'), /running/);

  adapter.event('output', { category: 'stdout', output: 'hi\n' });
  adapter.event('output', { category: 'telemetry', output: 'secret' });
  adapter.event('exited', { exitCode: 3 });
  adapter.event('terminated', {});
  await s.endedPromise;
  assert.equal(s.exitCode, 3);
  assert.ok(adapter.requests.includes('disconnect'), 'disconnects after terminated');
  assert.ok(adapter.closed);
  const outputs = calls.filter(([n]) => n === 'onOutput').map(([, cat, text]) => [cat, text]);
  assert.deepEqual(outputs, [['stdout', 'hi\n'], ['console', 'Process exited with code 3\n']]);
});

test('a stop that arrives before the step is answered isn\'t lost', async () => {
  const adapter = fakeAdapter({
    initialize: (args, a) => { setTimeout(() => a.event('initialized', {}), 0); return {}; },
    threads: () => ({ threads: [{ id: 1, name: 'main' }] }),
    stackTrace: () => ({ stackFrames: [{ id: 1, name: 'f', line: 1, source: { path: '/a' } }] }),
    // The stopped event goes out before the response.
    next: (args, a) => { a.event('stopped', { reason: 'step', threadId: 1 }); return new Promise((r) => setTimeout(() => r({}), 20)); },
  });
  const stops = [];
  const { ui } = recordingUi({ onStopped: (s, info) => stops.push(info.reason) });
  const s = new DapSession({ adapter: { name: 'x' }, config: { request: 'launch' }, link: adapter.link, ui });
  await s.start();
  adapter.event('stopped', { reason: 'breakpoint', threadId: 1 });
  while (stops.length < 1) await tick();
  await s.step('over');
  while (stops.length < 2) await tick();
  assert.equal(s.state, 'stopped');
  assert.deepEqual(stops, ['breakpoint', 'step']);
});

test('startDebugging asks the ui for a child session', async () => {
  const children = [];
  const adapter = fakeAdapter({
    initialize: (args, a) => { setTimeout(() => a.event('initialized', {}), 0); return {}; },
  });
  const { ui } = recordingUi({ startChild: (s, args) => children.push(args) });
  const s = new DapSession({ adapter: { name: 'js' }, config: { request: 'launch' }, link: adapter.link, ui });
  await s.start();
  const answer = await adapter.conn.request('startDebugging', { request: 'launch', configuration: { __pendingTargetId: 'x' } });
  assert.deepEqual(answer, {});
  await tick();
  assert.deepEqual(children, [{ request: 'launch', configuration: { __pendingTargetId: 'x' } }]);
  // An unknown reverse request is an error response, not a crash.
  await assert.rejects(adapter.conn.request('somethingElse', {}), /Unsupported/);
});

test('shutdown of a launch: terminate if supported, then disconnect', async () => {
  const adapter = fakeAdapter({
    initialize: (args, a) => { setTimeout(() => a.event('initialized', {}), 0); return { supportsTerminateRequest: true }; },
    terminate: (args, a) => { setTimeout(() => a.event('terminated', {}), 0); return {}; },
  });
  const { ui } = recordingUi();
  const s = new DapSession({ adapter: { name: 'x' }, config: { request: 'launch' }, link: adapter.link, ui });
  await s.start();
  await s.shutdown();
  assert.ok(s.ended);
  const tail = adapter.requests.slice(adapter.requests.indexOf('terminate'));
  assert.deepEqual(tail, ['terminate', 'disconnect']);
  assert.equal(adapter.lastArgs.disconnect.terminateDebuggee, true);
});

test('helpers', () => {
  assert.equal(firstUserFrame([]), 0);
  assert.equal(firstUserFrame([{ source: null }, { source: { path: '/a' } }]), 1);
  assert.deepEqual(launchArguments({ name: 'n', adapter: 'a', preLaunchTask: 't', program: 'p' }), { name: 'n', program: 'p' });
});
