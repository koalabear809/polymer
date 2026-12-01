// Major modes for common file types. Phase 2 adds tree-sitter highlighting to these.

import { defineMajorMode } from '../core/modes.js';
import { setq, getVarOr } from '../core/registry.js';

defineMajorMode('prog-mode', { doc: 'Parent mode for programming languages.' });
defineMajorMode('text-mode', { doc: 'Parent mode for prose.' });

const LANGUAGES = [
  // [mode, parent, lighter, file-name regexps]
  ['js-mode', 'prog-mode', 'JS', [/\.(m|c)?jsx?$/]],
  ['typescript-mode', 'prog-mode', 'TS', [/\.(m|c)?tsx?$/]],
  ['json-mode', 'prog-mode', 'JSON', [/\.json$/, /\.jsonc$/, /^\.(babel|eslint|prettier)rc$/]],
  ['css-mode', 'prog-mode', 'CSS', [/\.css$/, /\.(scss|less)$/]],
  ['html-mode', 'prog-mode', 'HTML', [/\.html?$/]],
  ['rust-mode', 'prog-mode', 'Rust', [/\.rs$/]],
  ['python-mode', 'prog-mode', 'Python', [/\.py$/, /\.pyi$/]],
  ['go-mode', 'prog-mode', 'Go', [/\.go$/]],
  ['c-mode', 'prog-mode', 'C', [/\.[ch]$/]],
  ['c++-mode', 'prog-mode', 'C++', [/\.(cc|cpp|cxx|hh|hpp|hxx)$/]],
  ['sh-mode', 'prog-mode', 'Sh', [/\.(sh|bash|zsh|fish)$/, /^\.(bash|zsh)rc$/, /^\.(bash_)?profile$/]],
  ['toml-mode', 'prog-mode', 'TOML', [/\.toml$/, /^Cargo\.lock$/]],
  ['yaml-mode', 'prog-mode', 'YAML', [/\.ya?ml$/]],
  ['lua-mode', 'prog-mode', 'Lua', [/\.lua$/]],
  ['emacs-lisp-mode', 'prog-mode', 'ELisp', [/\.el$/]],
  ['makefile-mode', 'prog-mode', 'Make', [/^(GNU)?[Mm]akefile$/, /\.mk$/]],
  ['markdown-mode', 'text-mode', 'Markdown', [/\.(md|markdown)$/]],
  ['org-mode', 'text-mode', 'Org', [/\.org$/]],
  // Languages without highlighting yet; their modes let language servers attach (src/lsp).
  ['java-mode', 'prog-mode', 'Java', [/\.java$/]],
  ['kotlin-mode', 'prog-mode', 'Kotlin', [/\.kts?$/]],
  ['scala-mode', 'prog-mode', 'Scala', [/\.(scala|sc|sbt|mill)$/]],
  ['ruby-mode', 'prog-mode', 'Ruby', [/\.(rb|rake|gemspec|ru)$/, /^(Gemfile|Rakefile|Guardfile)$/]],
  ['php-mode', 'prog-mode', 'PHP', [/\.php$/]],
  ['csharp-mode', 'prog-mode', 'C#', [/\.(cs|csx)$/]],
  ['fsharp-mode', 'prog-mode', 'F#', [/\.(fs|fsi|fsx)$/]],
  ['swift-mode', 'prog-mode', 'Swift', [/\.swift$/]],
  ['zig-mode', 'prog-mode', 'Zig', [/\.(zig|zon)$/]],
  ['haskell-mode', 'prog-mode', 'Haskell', [/\.(hs|lhs)$/]],
  ['ocaml-mode', 'prog-mode', 'OCaml', [/\.mli?$/]],
  ['elixir-mode', 'prog-mode', 'Elixir', [/\.(ex|exs|heex)$/]],
  ['erlang-mode', 'prog-mode', 'Erlang', [/\.(erl|hrl)$/, /^rebar\.config$/]],
  ['dart-mode', 'prog-mode', 'Dart', [/\.dart$/]],
  ['clojure-mode', 'prog-mode', 'Clojure', [/\.(clj|cljs|cljc|edn|bb)$/]],
  ['nix-mode', 'prog-mode', 'Nix', [/\.nix$/]],
  ['terraform-mode', 'prog-mode', 'Terraform', [/\.(tf|tfvars)$/]],
  ['elm-mode', 'prog-mode', 'Elm', [/\.elm$/]],
  ['gleam-mode', 'prog-mode', 'Gleam', [/\.gleam$/]],
  ['julia-mode', 'prog-mode', 'Julia', [/\.jl$/]],
  ['r-mode', 'prog-mode', 'R', [/\.[rR]$/]],
  ['perl-mode', 'prog-mode', 'Perl', [/\.(pl|pm|t)$/]],
  ['sql-mode', 'prog-mode', 'SQL', [/\.sql$/]],
  ['graphql-mode', 'prog-mode', 'GraphQL', [/\.(graphql|gql)$/]],
  ['protobuf-mode', 'prog-mode', 'Proto', [/\.proto$/]],
  ['dockerfile-mode', 'prog-mode', 'Dockerfile', [/^(Dockerfile|Containerfile)(\..*)?$/, /\.dockerfile$/i]],
  ['cmake-mode', 'prog-mode', 'CMake', [/^CMakeLists\.txt$/, /\.cmake$/]],
  ['svelte-mode', 'html-mode', 'Svelte', [/\.svelte$/]],
  ['vue-mode', 'html-mode', 'Vue', [/\.vue$/]],
  ['astro-mode', 'html-mode', 'Astro', [/\.astro$/]],
  ['latex-mode', 'text-mode', 'LaTeX', [/\.(tex|sty|cls|bib)$/]],
];

const alist = [...getVarOr('auto-mode-alist', [], null)];
for (const [mode, parent, lighter, patterns] of LANGUAGES) {
  defineMajorMode(mode, { parent, lighter, doc: `Major mode for ${lighter} files.` });
  for (const re of patterns) alist.push([re, mode]);
}
alist.push([/\.(txt|text|log)$/, 'text-mode']);
setq('auto-mode-alist', alist, null);

// *scratch* holds JavaScript you can evaluate (like lisp-interaction-mode).
defineMajorMode('scratch-mode', { parent: 'js-mode', lighter: 'JS Scratch', doc: 'Mode for *scratch*: write JavaScript and evaluate it with SPC e b / SPC e l.' });
