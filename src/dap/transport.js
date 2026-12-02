// Connections to debug adapters, as the `link`s a DapSession opens (see session.js):
//
//   stdioLink     the adapter is a process speaking DAP on stdin/stdout (most of them)
//   serverLink    the adapter is a process that listens on a TCP port and says which
//                 (delve, vscode-js-debug); what it prints after that is program output
//   tcpLink       an adapter already listening somewhere (launch.json's "debugServer")
//
// Processes are tagged 'dap' and connections too, so ones left over from before a reload
// can be cleaned up (killOrphanDebugAdapters).

import { invoke, createChannel, isTauri } from '../core/host.js';
import { isNotFound } from '../core/installer.js';

export const TAG = 'dap';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function spawnError(command, e) {
  const err = new Error(String(e?.message ?? e));
  err.notFound = isNotFound(err.message);
  err.program = command;
  return err;
}

export function stdioLink({ command, args = [], cwd = null, env = null }) {
  const link = {
    describe: () => [command, ...args].join(' '),
    async open(h) {
      let id = null;
      const channel = createChannel((ev) => {
        if (ev.type === 'stdout') h.onData(ev.data);
        else if (ev.type === 'stderr') h.onLog(ev.data.replace(/\n$/, ''));
        else if (ev.type === 'exit') h.onClose(ev.code ? `the adapter exited with code ${ev.code}` : null);
      });
      try {
        id = await invoke('proc_spawn', { options: { program: command, args, cwd, env, tag: TAG }, channel });
      } catch (e) {
        throw spawnError(command, e);
      }
      return {
        procId: id,
        write: (data) => invoke('proc_write', { id, data }),
        close: () => invoke('proc_kill', { id }).catch(() => {}),
      };
    },
    // A child session (startDebugging) gets an adapter process of its own.
    child: () => stdioLink({ command, args, cwd, env }),
  };
  return link;
}

async function connectTcp(host, port, h, { attempts = 1, delay = 200 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(delay);
    let closed = false;
    const channel = createChannel((ev) => {
      if (ev.type === 'data') h.onData(ev.data);
      else if (ev.type === 'close' && !closed) {
        closed = true;
        h.onClose(ev.error ?? null);
      }
    });
    try {
      const id = await invoke('tcp_connect', { host, port, timeoutMs: 5000, tag: TAG, channel });
      return {
        connId: id,
        write: (data) => invoke('tcp_write', { id, data }),
        close: () => { closed = true; return invoke('tcp_close', { id }).catch(() => {}); },
      };
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`Couldn't connect to the debug adapter at ${host}:${port}: ${lastError?.message ?? lastError}`);
}

export function tcpLink({ host = '127.0.0.1', port, attempts = 10 }) {
  return {
    describe: () => `${host}:${port}`,
    open: (h) => connectTcp(host, port, h, { attempts }),
    child: () => tcpLink({ host, port, attempts: 3 }),
  };
}

/**
 * An adapter that listens on a port: start it, wait for `pattern` (host, port) in its
 * output, then connect. Its later output goes to h.onOutput (the debuggee's, for delve).
 */
export function serverLink({ command, args = [], cwd = null, env = null, pattern, readyTimeout = 30000 }) {
  let address = null;
  return {
    describe: () => [command, ...args].join(' '),
    async open(h) {
      let ready = false;
      let seen = '';
      let procId = null;
      let resolveReady;
      let rejectReady;
      const readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      let conn = null;
      const channel = createChannel((ev) => {
        if (ev.type === 'stdout' || ev.type === 'stderr') {
          if (!ready) {
            seen = (seen + ev.data).slice(-8000);
            const m = pattern.exec(seen);
            h.onLog(ev.data.replace(/\n$/, ''));
            if (m) {
              ready = true;
              let host = m[1].replace(/^\[|\]$/g, '');
              if (host === '0.0.0.0' || host === '::' || host === 'localhost') host = '127.0.0.1';
              resolveReady({ host, port: Number(m[2]) });
            }
          } else if (h.onOutput) {
            h.onOutput(ev.type === 'stderr' ? 'stderr' : 'stdout', ev.data);
          } else {
            h.onLog(ev.data.replace(/\n$/, ''));
          }
        } else if (ev.type === 'exit') {
          if (!ready) rejectReady(new Error(`${command} exited (code ${ev.code ?? 'signal'}) before it was ready: ${seen.trim().split('\n').slice(-3).join(' ')}`));
          else h.onClose(ev.code ? `the adapter exited with code ${ev.code}` : null);
        }
      });
      try {
        procId = await invoke('proc_spawn', { options: { program: command, args, cwd, env, tag: TAG }, channel });
      } catch (e) {
        throw spawnError(command, e);
      }
      const kill = () => invoke('proc_kill', { id: procId }).catch(() => {});
      let timer;
      try {
        address = await Promise.race([
          readyPromise,
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${command} didn't say where it listens within ${readyTimeout / 1000}s`)), readyTimeout); }),
        ]).finally(() => clearTimeout(timer));
        conn = await connectTcp(address.host, address.port, h, { attempts: 10, delay: 150 });
      } catch (e) {
        kill();
        throw e;
      }
      return {
        procId,
        write: (data) => conn.write(data),
        close: () => { conn.close(); kill(); },
      };
    },
    // Child sessions (vscode-js-debug's startDebugging) connect to the same server.
    child: () => (address ? tcpLink({ ...address, attempts: 3 }) : null),
  };
}

/** Kill adapters and close connections left over from before a reload (SPC q r). */
export async function killOrphanDebugAdapters(liveProcIds = new Set()) {
  if (!isTauri) return;
  for (const p of (await invoke('proc_list')) ?? []) {
    if (p.tag === TAG && !liveProcIds.has(p.id)) await invoke('proc_kill', { id: p.id }).catch(() => {});
  }
  await invoke('tcp_close_tagged', { tag: TAG }).catch(() => {});
}
