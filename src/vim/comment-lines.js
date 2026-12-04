// Comment syntax per major mode, and the line toggling behind gc / Cmd-/. No imports, so
// it can be tested under node.

const SYNTAX = [
  [['//'], 'js-mode typescript-mode rust-mode go-mode c-mode c++-mode java-mode kotlin-mode scala-mode php-mode csharp-mode fsharp-mode swift-mode zig-mode dart-mode gleam-mode protobuf-mode'],
  [['#'], 'python-mode sh-mode toml-mode yaml-mode makefile-mode ruby-mode elixir-mode nix-mode terraform-mode julia-mode r-mode perl-mode graphql-mode dockerfile-mode cmake-mode'],
  [['--'], 'lua-mode haskell-mode elm-mode sql-mode'],
  [[';;'], 'emacs-lisp-mode clojure-mode'],
  [['%'], 'erlang-mode latex-mode'],
  [['#'], 'org-mode'],
  [['/*', '*/'], 'css-mode'],
  [['<!--', '-->'], 'html-mode markdown-mode'],
  [['(*', '*)'], 'ocaml-mode'],
];

const byMode = new Map();
for (const [[start, end = ''], modes] of SYNTAX) {
  for (const mode of modes.split(' ')) byMode.set(mode, { start, end });
}

/** { start, end } for a major mode, or null. */
export const modeCommentSyntax = (mode) => byMode.get(mode) ?? null;

const indentOf = (line) => /^[ \t]*/.exec(line)[0].length;

/**
 * Toggle comments on `lines`: uncomment if every non-blank line is commented, otherwise
 * comment them all at their smallest indentation. Blank lines are left alone.
 */
export function toggleCommentLines(lines, { start, end = '' }) {
  const code = lines.filter((l) => l.trim());
  if (!code.length) return lines;
  const commented = code.every((l) => {
    const t = l.trim();
    return t.startsWith(start) && t.endsWith(end) && t.length >= start.length + end.length;
  });
  const column = Math.min(...code.map(indentOf));
  return lines.map((line) => {
    if (!line.trim()) return line;
    if (!commented) {
      return `${line.slice(0, column)}${start} ${line.slice(column)}${end ? ` ${end}` : ''}`;
    }
    const indent = indentOf(line);
    let body = line.slice(indent + start.length);
    if (body.startsWith(' ')) body = body.slice(1);
    if (end) body = body.trimEnd().slice(0, -end.length).replace(/ $/, '');
    return line.slice(0, indent) + body;
  });
}
