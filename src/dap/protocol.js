// The Debug Adapter Protocol's wire format: messages framed like LSP's
// ("Content-Length: N\r\n\r\n" + N bytes of UTF-8 JSON), but not JSON-RPC:
//
//   { seq, type: 'request', command, arguments }
//   { seq, type: 'response', request_seq, success, command, message?, body? }
//   { seq, type: 'event', event, body? }
//
// Adapters send requests too ("reverse requests": runInTerminal, startDebugging).

import { LspConnection } from '../lsp/transport.js';

const encoder = new TextEncoder();

export class DapError extends Error {
  constructor(command, message, body) {
    super(message);
    this.command = command;
    this.body = body ?? null;
  }
}

/** The text of a failed response: its error's format string filled in, else its message. */
export function responseErrorText(msg) {
  const err = msg.body?.error;
  if (err?.format) {
    return err.format.replace(/\{(\w+)\}/g, (m, k) => (err.variables && k in err.variables ? err.variables[k] : m));
  }
  return msg.message || `${msg.command} failed`;
}

/**
 * handlers: { onEvent(event, body), onRequest(command, args) -> body | Promise,
 *             onInvalid(text) }
 * send(text) writes framed bytes to the adapter.
 */
export class DapConnection extends LspConnection {
  constructor(send, handlers = {}) {
    super(send, handlers);
    this.seq = 1;
  }

  handleLine(body) {
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      this.handlers.onInvalid?.(body);
      return;
    }
    if (msg.type === 'response') {
      const p = this.pending.get(msg.request_seq);
      if (!p) return;
      this.pending.delete(msg.request_seq);
      if (msg.success) p.resolve(msg.body ?? {});
      else p.reject(new DapError(msg.command, responseErrorText(msg), msg.body));
    } else if (msg.type === 'event') {
      try { this.handlers.onEvent?.(msg.event, msg.body ?? {}); } catch (e) { console.error(`DAP ${msg.event} handler:`, e); }
    } else if (msg.type === 'request') {
      this.respond(msg);
    } else {
      this.handlers.onInvalid?.(body);
    }
  }

  async respond(msg) {
    let body;
    try {
      if (!this.handlers.onRequest) throw new Error(`Unsupported request: ${msg.command}`);
      body = await this.handlers.onRequest(msg.command, msg.arguments ?? {});
    } catch (e) {
      await this.write({ type: 'response', request_seq: msg.seq, command: msg.command, success: false, message: e?.message ?? String(e) }).catch(() => {});
      return;
    }
    await this.write({ type: 'response', request_seq: msg.seq, command: msg.command, success: true, body: body ?? {} }).catch(() => {});
  }

  write(msg) {
    const body = JSON.stringify({ seq: this.seq++, ...msg });
    return Promise.resolve(this.send(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`));
  }

  /** Send a request; resolves with the response's body, rejects with a DapError. */
  request(command, args, { timeout = null } = {}) {
    if (this.closed) return Promise.reject(new DapError(command, 'The debug adapter isn\'t connected'));
    const seq = this.seq;
    const promise = new Promise((resolve, reject) => this.pending.set(seq, { resolve, reject, method: command }));
    this.write({ type: 'request', command, ...(args !== undefined ? { arguments: args } : {}) }).catch((e) => {
      const p = this.pending.get(seq);
      this.pending.delete(seq);
      p?.reject(e);
    });
    if (!timeout) return promise;
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          this.pending.delete(seq);
          reject(new DapError(command, `No answer to ${command} in ${Math.round(timeout / 1000)}s`));
        }, timeout);
      }),
    ]).finally(() => clearTimeout(timer));
  }
}
