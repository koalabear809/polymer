// Helpers for the LSP client: URIs, positions, snippets and markup.

// ---------------------------------------------------------------------------
// URIs. Polymer paths use forward slashes ("C:/x/y.rs" on Windows).

const isWindowsPath = (p) => /^[A-Za-z]:\//.test(p);

export function pathToUri(path) {
  let p = path.replace(/\\/g, '/');
  const drive = isWindowsPath(p) ? `/${p[0].toUpperCase()}:` : '';
  if (drive) p = p.slice(2);
  // Encode each segment like VS Code does (but leave the drive's colon alone).
  const encoded = p.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
  return `file://${drive}${encoded}`;
}

/** File path for a file: URI, or null for other schemes. */
export function uriToPath(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return null;
  let p = decodeURIComponent(uri.replace(/^file:\/\/(localhost)?/i, ''));
  if (/^\/[A-Za-z]:/.test(p)) p = p[1].toUpperCase() + p.slice(2); // "/c:/x" -> "C:/x"
  return p;
}

/**
 * A file: URI as Polymer writes it (pathToUri), however the server spelled it
 * ("file:///c%3A/x" and "file:///C:/x" are the same file). Other URIs are left alone.
 */
export function normalizeUri(uri) {
  const path = uriToPath(uri);
  return path ? pathToUri(path) : uri;
}

/** Whether two paths name the same file (case-insensitively on Windows drives). */
export function samePath(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return isWindowsPath(a) && a.toLowerCase() === b.toLowerCase();
}

export function basenameOf(dir) {
  const s = dir.replace(/\/+$/, '');
  return s.slice(s.lastIndexOf('/') + 1) || s;
}

// ---------------------------------------------------------------------------
// Positions. LSP counts columns in UTF-16 code units, like JS strings and buffers.

export const toLsp = (b, offset) => {
  const { line, col } = b.posAt(offset);
  return { line, character: col };
};

export const fromLsp = (b, pos) => b.offsetAt(pos.line, pos.character);

export const rangeToLsp = (b, from, to) => ({ start: toLsp(b, from), end: toLsp(b, to) });

/** Offsets [from, to] of an LSP range in `b`. */
export const rangeFromLsp = (b, range) => [fromLsp(b, range.start), fromLsp(b, range.end)];

// ---------------------------------------------------------------------------
// Snippets (LSP snippet syntax). Without a snippet engine they expand to plain text:
// placeholders keep their default text, and the cursor goes to the first tab stop.

/** { text, cursor }: cursor is an offset into text, or null (the end). */
export function expandSnippet(s) {
  let i = 0;
  const stops = new Map(); // tab stop number -> offset in the text
  const mark = (n, at) => { if (!stops.has(n)) stops.set(n, at); };
  // Parse until endChar (or the end); `base` is where this part starts in the text.
  function parse(base, endChar) {
    let out = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && i + 1 < s.length && '$}\\,|'.includes(s[i + 1])) { out += s[i + 1]; i += 2; continue; }
      if (endChar && c === endChar) return out;
      if (c !== '$') { out += c; i++; continue; }
      const rest = s.slice(i, i + 64);
      let m;
      if ((m = /^\$(\d+)/.exec(rest))) { i += m[0].length; mark(Number(m[1]), base + out.length); continue; }
      if ((m = /^\$[A-Za-z_]\w*/.exec(rest))) { i += m[0].length; continue; } // variables expand to nothing
      if ((m = /^\$\{(\d+|[A-Za-z_]\w*)/.exec(rest))) {
        i += m[0].length;
        const at = base + out.length;
        let inner = '';
        if (s[i] === ':') {
          i++;
          inner = parse(at, '}');
        } else if (s[i] === '|') {
          // A choice: its first option.
          const end = s.indexOf('|}', i + 1);
          inner = s.slice(i + 1, end < 0 ? s.length : end).split(',')[0];
          i = end < 0 ? s.length : end + 1;
        } else if (s[i] === '/') {
          while (i < s.length && s[i] !== '}') i++; // a transform: ignored
        }
        if (s[i] === '}') i++;
        if (/^\d+$/.test(m[1])) mark(Number(m[1]), at);
        out += inner;
        continue;
      }
      out += c;
      i++;
    }
    return out;
  }
  const text = parse(0, null);
  const first = [...stops.keys()].filter((n) => n > 0).sort((a, b) => a - b)[0];
  const cursor = first !== undefined ? stops.get(first) : (stops.get(0) ?? null);
  return { text, cursor };
}

// ---------------------------------------------------------------------------
// Markup (hover, documentation)

/** Plain text for MarkupContent | MarkedString | MarkedString[] | string. */
export function markupToText(content) {
  if (!content) return '';
  if (Array.isArray(content)) return content.map(markupToText).filter(Boolean).join('\n\n');
  if (typeof content === 'string') return cleanMarkdown(content);
  if (content.kind === 'plaintext') return content.value ?? '';
  if (content.kind === 'markdown') return cleanMarkdown(content.value ?? '');
  if (content.language !== undefined) return content.value ?? ''; // MarkedString with a language
  return String(content.value ?? '');
}

/** Markdown made readable as plain text: no code fences, escapes or HTML. */
function cleanMarkdown(md) {
  return md
    .replace(/\r\n/g, '\n')
    .replace(/^```[^\n]*\n?/gm, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\\([\\`*_{}[\]()#+\-.!<>|])/g, '$1')
    .replace(/^\s*---+\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// Kinds

export const COMPLETION_KINDS = [
  null, 'text', 'method', 'function', 'constructor', 'field', 'variable', 'class', 'interface', 'module',
  'property', 'unit', 'value', 'enum', 'keyword', 'snippet', 'color', 'file', 'reference', 'folder',
  'enummember', 'constant', 'struct', 'event', 'operator', 'typeparameter',
];

export const SYMBOL_KINDS = [
  null, 'File', 'Module', 'Namespace', 'Package', 'Class', 'Method', 'Property', 'Field', 'Constructor',
  'Enum', 'Interface', 'Function', 'Variable', 'Constant', 'String', 'Number', 'Boolean', 'Array',
  'Object', 'Key', 'Null', 'EnumMember', 'Struct', 'Event', 'Operator', 'TypeParameter',
];

export const SEVERITIES = [null, 'error', 'warning', 'info', 'hint'];
