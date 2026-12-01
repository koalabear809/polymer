// JSON-RPC 2.0 with LSP framing: each message is "Content-Length: N\r\n\r\n" followed by
// N bytes of UTF-8 JSON. The message handling itself is the ACP connection's.

import { JsonRpcConnection } from '../agent/jsonrpc.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const INITIAL_SIZE = 64 * 1024;

export class LspConnection extends JsonRpcConnection {
  constructor(send, handlers = {}) {
    super(send, handlers);
    this.buf = new Uint8Array(INITIAL_SIZE); // received bytes not yet handled: buf[0, len)
    this.len = 0;
  }

  append(bytes) {
    if (this.len + bytes.length > this.buf.length) {
      let cap = this.buf.length;
      while (cap < this.len + bytes.length) cap *= 2;
      const grown = new Uint8Array(cap);
      grown.set(this.buf.subarray(0, this.len));
      this.buf = grown;
    }
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  /** Feed raw stdout (a string; the backend splits it only at UTF-8 boundaries). */
  feed(chunk) {
    this.append(encoder.encode(chunk));
    // Messages are read from `pos` on; what's handled is dropped once, at the end (a chunk
    // can hold thousands of small messages).
    let pos = 0;
    const bodies = [];
    for (;;) {
      const data = this.buf.subarray(pos, this.len);
      const end = headerEnd(data);
      if (end < 0) {
        // No header in the first 4K: output that isn't LSP (a banner, say). Drop it up to
        // the next "Content-Length" (messages may follow it), or all but the tail, which
        // may be the start of one.
        if (data.length > 4096) {
          const next = indexOfHeader(data, 1);
          const drop = next > 0 ? next : data.length - 32;
          this.handlers.onInvalid?.(decoder.decode(data.subarray(0, drop)));
          pos += drop;
          continue;
        }
        break;
      }
      const header = decoder.decode(data.subarray(0, end));
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        // Not a header (a server printing junk to stdout): drop up to the separator.
        this.handlers.onInvalid?.(header);
        pos += end + 4;
        continue;
      }
      const len = Number(m[1]);
      if (data.length < end + 4 + len) break;
      bodies.push(decoder.decode(data.subarray(end + 4, end + 4 + len)));
      pos += end + 4 + len;
    }
    if (pos) {
      this.buf.copyWithin(0, pos, this.len);
      this.len -= pos;
      // Don't hold on to the space a huge message needed.
      if (this.buf.length > INITIAL_SIZE * 16 && this.len <= INITIAL_SIZE) {
        const small = new Uint8Array(INITIAL_SIZE);
        small.set(this.buf.subarray(0, this.len));
        this.buf = small;
      }
    }
    for (const body of bodies) if (body.trim()) this.handleLine(body);
  }

  write(msg) {
    const body = JSON.stringify({ jsonrpc: '2.0', ...msg });
    return Promise.resolve(this.send(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`));
  }

  /**
   * A request that is cancelled ($/cancelRequest) when `signal` aborts. The promise then
   * rejects with an AbortError.
   */
  requestWithSignal(method, params, signal) {
    if (!signal) return this.request(method, params);
    if (signal.aborted) return Promise.reject(abortError());
    const id = this.nextId; // the id request() is about to use
    const p = this.request(method, params);
    const onAbort = () => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      this.notify('$/cancelRequest', { id }).catch(() => {});
      pending.reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return p.finally(() => signal.removeEventListener('abort', onAbort));
  }
}

function abortError() {
  const e = new Error('Request cancelled');
  e.name = 'AbortError';
  return e;
}

const HEADER = encoder.encode('content-length');

/** Index of "Content-Length" (any case) in `bytes` at or after `from`, or -1. */
function indexOfHeader(bytes, from = 0) {
  outer: for (let i = from; i + HEADER.length <= bytes.length; i++) {
    for (let j = 0; j < HEADER.length; j++) {
      const b = bytes[i + j];
      if ((b >= 0x41 && b <= 0x5a ? b | 0x20 : b) !== HEADER[j]) continue outer; // A-Z as a-z
    }
    return i;
  }
  return -1;
}

/** Index of "\r\n\r\n" in `bytes`, or -1. Headers are short, so only the start is searched. */
function headerEnd(bytes) {
  const n = Math.min(bytes.length, 4096);
  for (let i = 0; i + 3 < n; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}
