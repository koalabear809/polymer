// Turning what was typed at the URL prompt into an address.

import { PolymerError } from '../core/errors.js';

// Hosts that are this machine or a private network: development servers, which speak http.
const LOCAL_HOST = /^(localhost|[\w-]+\.local|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|0\.0\.0\.0|\[::1?\])$/i;

/**
 * The URL for `input`: a URL as it is, "3000" or ":3000/path" a local port, a host name
 * (with or without a port and path) over https (http for local ones), and anything else
 * a search with `searchUrl`, where %s is the query.
 */
export function normalizeUrl(input, searchUrl) {
  const text = String(input ?? '').trim();
  if (!text) throw new PolymerError('user-error', 'No URL');
  if (/^(https?:\/\/|about:|data:)/i.test(text)) return text;
  const port = /^:?(\d{2,5})(\/\S*)?$/.exec(text);
  if (port) return `http://localhost:${port[1]}${port[2] ?? ''}`;
  if (!/\s/.test(text)) {
    const m = /^(\[[\da-f:]+\]|[^/?#:@]+)(:\d+)?([/?#].*)?$/i.exec(text);
    if (m) {
      const [, host, portPart, rest = ''] = m;
      if (LOCAL_HOST.test(host)) {
        return `http://${host === '0.0.0.0' ? 'localhost' : host}${portPart ?? ''}${rest}`;
      }
      if (portPart) return `https://${text}`;
      if (/^[^.]+(\.[^.]+)*\.[a-z]{2,}$/i.test(host) || /^\d+(\.\d+){3}$/.test(host)) return `https://${text}`;
    }
    // Another scheme (file:, javascript:, ...) isn't something to search for.
    const scheme = /^([a-z][a-z\d+.-]+):/i.exec(text);
    if (scheme) throw new PolymerError('user-error', `Can't browse ${scheme[1]}: URLs`);
  }
  return searchUrl.replace('%s', () => encodeURIComponent(text));
}
