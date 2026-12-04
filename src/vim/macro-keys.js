// Macros are kept in registers as text, so they can be pasted, edited and yanked back:
// printable keys as themselves, the others in Vim notation (<esc>, <cr>, <C-w>).

// Name in <...> -> key.
const NAMES = {
  esc: 'ESC', cr: 'RET', enter: 'RET', ret: 'RET', return: 'RET', tab: 'TAB',
  bs: 'DEL', backspace: 'DEL', space: 'SPC', lt: '<', gt: '>',
  del: '<delete>', delete: '<delete>', insert: '<insert>',
  up: '<up>', down: '<down>', left: '<left>', right: '<right>',
  home: '<home>', end: '<end>', pageup: '<prior>', pagedown: '<next>', prior: '<prior>', next: '<next>',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `<f${i + 1}>`])),
};

// Key -> the name written for it (the first one listed above).
const WRITTEN = {};
for (const [name, key] of Object.entries(NAMES)) WRITTEN[key] ??= name;

const TOKEN = /^<((?:[CMsS]-)*)([^<>\s]+)>/;

/** The key a <...> token at the start of `s` stands for: { key, length }, or null. */
function tokenAt(s) {
  const m = TOKEN.exec(s);
  if (!m) return null;
  const [all, mods, name] = m;
  let key = NAMES[name.toLowerCase()];
  // A single character is a token only with a modifier: <C-w>, but "<a>" is three keys.
  if (!key && mods && [...name].length === 1) key = /C-/.test(mods) && !/S-/.test(mods) ? name.toLowerCase() : name;
  return key ? { key: mods + key, length: all.length } : null;
}

function charKey(c) {
  if (c === ' ') return 'SPC';
  if (c === '\n' || c === '\r') return 'RET';
  if (c === '\t') return 'TAB';
  if (c === '\x1b') return 'ESC';
  if (c === '\b' || c === '\x7f') return 'DEL';
  if (c >= '\x01' && c <= '\x1a') return `C-${String.fromCharCode(c.charCodeAt(0) + 96)}`;
  return c;
}

/** Register text -> keys for executeKeys. */
export function decodeMacro(text) {
  const s = text.replace(/\r\n/g, '\n');
  const keys = [];
  for (let i = 0; i < s.length;) {
    const token = s[i] === '<' ? tokenAt(s.slice(i)) : null;
    if (token) {
      keys.push(token.key);
      i += token.length;
    } else {
      const c = String.fromCodePoint(s.codePointAt(i));
      keys.push(charKey(c));
      i += c.length;
    }
  }
  return keys;
}

function encodeKey(key) {
  if (key === 'SPC' || key === 'S-SPC') return ' ';
  const [, mods, base] = /^((?:[CMsS]-)*)(.+)$/s.exec(key);
  if (!mods && [...base].length === 1) return base;
  const name = WRITTEN[base] ?? base;
  return `<${mods}${name}>`;
}

/** Keys (strings or { text }) -> register text. */
export function encodeMacro(items) {
  const pieces = items.flatMap((item) => (typeof item === 'string'
    ? [encodeKey(item)]
    : [...item.text].map((c) => encodeKey(charKey(c)))));
  // Back to front: a typed "<" is written <lt> only where it would read as a token.
  let out = '';
  for (let i = pieces.length - 1; i >= 0; i--) {
    const piece = pieces[i] === '<' && tokenAt(`<${out}`) ? '<lt>' : pieces[i];
    out = piece + out;
  }
  return out;
}
