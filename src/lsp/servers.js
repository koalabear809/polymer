// Language servers Polymer knows how to start.
//
// Each major mode lists the servers that can handle it, best first; the first one that's
// installed (on PATH) is used. Add or override one from init.js or a package:
//
//   defineLanguageServer('my-ls', {
//     modes: ['my-mode'],                 // major modes it serves
//     command: 'my-language-server',      // program (on PATH, or a full path)
//     args: ['--stdio'],
//     rootMarkers: ['my.toml', '.git'],   // files marking the project root ("*" globs allowed)
//     languageId: 'my',                   // or (buffer) => id; default: the mode name without "-mode"
//     initializationOptions: {},          // sent with initialize
//     settings: {},                       // answers workspace/configuration (by section)
//     env: {},                            // extra environment variables
//     install: { npm: ['my-ls'], bin: 'my-language-server' },  // how to install it (install.js)
//     priority: 0,                        // higher is tried first (built-ins are 0)
//     requireRootMarker: false,           // true: only for files under one of the rootMarkers
//   })
//
// Set `lsp-disabled-servers` to skip servers by name.

import { defvar, getVarOr } from '../core/registry.js';
import { modeChain } from '../core/modes.js';
import { extension } from '../core/files.js';

defvar('lsp-disabled-servers', [], { doc: 'Names of language servers never to start (see lsp-describe-servers for the names).' });

const servers = new Map(); // name -> definition
let order = 0;

export function defineLanguageServer(name, def) {
  const prev = servers.get(name);
  servers.set(name, {
    name,
    modes: [],
    args: [],
    rootMarkers: [],
    priority: 0,
    ...def,
    order: prev?.order ?? order++,
  });
  return name;
}

export const languageServer = (name) => servers.get(name) ?? null;
export const languageServers = () => [...servers.values()];

/**
 * Servers that handle buffer `b`'s major mode, best first. The most specific mode in the
 * chain that has any servers decides (a svelte-mode buffer doesn't get the HTML server).
 */
export function serversForBuffer(b) {
  const disabled = new Set(getVarOr('lsp-disabled-servers', [], b) ?? []);
  for (const mode of modeChain(b.mode)) {
    const list = [...servers.values()].filter((s) => s.modes.includes(mode.name));
    if (list.length) {
      return list
        .filter((s) => !disabled.has(s.name))
        .sort((x, y) => y.priority - x.priority || x.order - y.order);
    }
  }
  return [];
}

// LSP language identifiers for modes whose name isn't the identifier.
const LANGUAGE_IDS = {
  'js-mode': 'javascript',
  'c++-mode': 'cpp',
  'sh-mode': 'shellscript',
  'csharp-mode': 'csharp',
  'fsharp-mode': 'fsharp',
  'emacs-lisp-mode': 'elisp',
  'latex-mode': 'latex',
  'r-mode': 'r',
};

/** The languageId to open `b` with for `server`. */
export function languageIdFor(server, b) {
  const id = typeof server.languageId === 'function' ? server.languageId(b) : server.languageId;
  if (id) return id;
  return LANGUAGE_IDS[b.mode] ?? b.mode.replace(/-mode$/, '');
}

const byExtension = (map, fallback) => (b) => map[extension(b.file ?? '').toLowerCase()] ?? fallback;

// ---------------------------------------------------------------------------
// Built-in definitions. Commands are the servers' usual names when installed the
// standard way (npm -g, pip, rustup, go install, brew, ...).

const builtin = (name, modes, command, args, rootMarkers, extra = {}) => defineLanguageServer(name, { modes, command, args, rootMarkers, ...extra });

const JS_ROOTS = ['tsconfig.json', 'jsconfig.json', 'package.json'];
builtin('typescript-language-server', ['js-mode', 'typescript-mode'], 'typescript-language-server', ['--stdio'], JS_ROOTS, {
  languageId: byExtension({ ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact', jsx: 'javascriptreact' }, 'javascript'),
});
builtin('deno', ['js-mode', 'typescript-mode'], 'deno', ['lsp'], ['deno.json', 'deno.jsonc'], {
  priority: -1, // only when typescript-language-server isn't installed,
  requireRootMarker: true, // and only in Deno projects
  languageId: byExtension({ ts: 'typescript', tsx: 'typescriptreact', jsx: 'javascriptreact' }, 'javascript'),
  initializationOptions: { enable: true, lint: true },
});

const PY_ROOTS = ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', 'pyrightconfig.json'];
builtin('basedpyright', ['python-mode'], 'basedpyright-langserver', ['--stdio'], PY_ROOTS);
builtin('pyright', ['python-mode'], 'pyright-langserver', ['--stdio'], PY_ROOTS);
builtin('pylsp', ['python-mode'], 'pylsp', [], PY_ROOTS);
builtin('jedi-language-server', ['python-mode'], 'jedi-language-server', [], PY_ROOTS);

builtin('rust-analyzer', ['rust-mode'], 'rust-analyzer', [], ['Cargo.toml', 'rust-project.json']);
builtin('gopls', ['go-mode'], 'gopls', [], ['go.work', 'go.mod']);
builtin('clangd', ['c-mode', 'c++-mode'], 'clangd', [], ['compile_commands.json', 'compile_flags.txt', '.clangd', 'CMakeLists.txt', 'meson.build', 'Makefile']);
builtin('lua-language-server', ['lua-mode'], 'lua-language-server', [], ['.luarc.json', '.luarc.jsonc', '.stylua.toml', 'stylua.toml']);
builtin('bash-language-server', ['sh-mode'], 'bash-language-server', ['start'], []);

builtin('vscode-json-language-server', ['json-mode'], 'vscode-json-language-server', ['--stdio'], ['package.json'], {
  languageId: byExtension({ jsonc: 'jsonc' }, 'json'),
  initializationOptions: { provideFormatter: true },
});
builtin('vscode-css-language-server', ['css-mode'], 'vscode-css-language-server', ['--stdio'], ['package.json'], {
  languageId: byExtension({ scss: 'scss', less: 'less' }, 'css'),
  initializationOptions: { provideFormatter: true },
});
builtin('vscode-html-language-server', ['html-mode'], 'vscode-html-language-server', ['--stdio'], ['package.json'], {
  initializationOptions: { provideFormatter: true },
});
builtin('yaml-language-server', ['yaml-mode'], 'yaml-language-server', ['--stdio'], []);
builtin('taplo', ['toml-mode'], 'taplo', ['lsp', 'stdio'], ['.taplo.toml', 'taplo.toml']);
builtin('marksman', ['markdown-mode'], 'marksman', ['server'], ['.marksman.toml']);

builtin('jdtls', ['java-mode'], 'jdtls', [], ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', '.project']);
builtin('kotlin-language-server', ['kotlin-mode'], 'kotlin-language-server', [], ['settings.gradle', 'settings.gradle.kts', 'build.gradle', 'build.gradle.kts', 'pom.xml']);
builtin('metals', ['scala-mode'], 'metals', [], ['build.sbt', 'build.sc', 'build.mill', '.scala-build']);
builtin('ruby-lsp', ['ruby-mode'], 'ruby-lsp', [], ['Gemfile']);
builtin('solargraph', ['ruby-mode'], 'solargraph', ['stdio'], ['Gemfile', '.solargraph.yml']);
builtin('intelephense', ['php-mode'], 'intelephense', ['--stdio'], ['composer.json']);
builtin('phpactor', ['php-mode'], 'phpactor', ['language-server'], ['composer.json', '.phpactor.json']);
builtin('csharp-ls', ['csharp-mode'], 'csharp-ls', [], ['*.sln', '*.csproj']);
builtin('omnisharp', ['csharp-mode'], 'OmniSharp', ['-lsp'], ['*.sln', '*.csproj']);
builtin('fsautocomplete', ['fsharp-mode'], 'fsautocomplete', [], ['*.sln', '*.fsproj']);
builtin('sourcekit-lsp', ['swift-mode'], 'sourcekit-lsp', [], ['Package.swift', '*.xcodeproj']);
builtin('zls', ['zig-mode'], 'zls', [], ['build.zig', 'build.zig.zon']);
builtin('haskell-language-server', ['haskell-mode'], 'haskell-language-server-wrapper', ['--lsp'], ['hie.yaml', 'stack.yaml', 'cabal.project', '*.cabal', 'package.yaml']);
builtin('ocamllsp', ['ocaml-mode'], 'ocamllsp', [], ['dune-project', 'dune-workspace', '*.opam']);
builtin('elixir-ls', ['elixir-mode'], 'elixir-ls', [], ['mix.exs']);
builtin('lexical', ['elixir-mode'], 'lexical', [], ['mix.exs']);
builtin('elp', ['erlang-mode'], 'elp', ['server'], ['rebar.config', 'erlang.mk']);
builtin('erlang_ls', ['erlang-mode'], 'erlang_ls', [], ['rebar.config', 'erlang.mk']);
builtin('dart', ['dart-mode'], 'dart', ['language-server', '--protocol=lsp'], ['pubspec.yaml']);
builtin('clojure-lsp', ['clojure-mode'], 'clojure-lsp', [], ['deps.edn', 'project.clj', 'shadow-cljs.edn', 'bb.edn', 'build.boot']);
builtin('nil', ['nix-mode'], 'nil', [], ['flake.nix']);
builtin('nixd', ['nix-mode'], 'nixd', [], ['flake.nix']);
builtin('terraform-ls', ['terraform-mode'], 'terraform-ls', ['serve'], ['.terraform', '*.tf']);
builtin('elm-language-server', ['elm-mode'], 'elm-language-server', [], ['elm.json']);
builtin('svelte-language-server', ['svelte-mode'], 'svelteserver', ['--stdio'], ['svelte.config.js', 'package.json']);
builtin('vue-language-server', ['vue-mode'], 'vue-language-server', ['--stdio'], ['package.json'], {
  initializationOptions: { vue: { hybridMode: false } },
});
builtin('astro-ls', ['astro-mode'], 'astro-ls', ['--stdio'], ['astro.config.mjs', 'package.json']);
builtin('dockerfile-language-server', ['dockerfile-mode'], 'docker-langserver', ['--stdio'], []);
builtin('sqls', ['sql-mode'], 'sqls', [], ['config.yml']);
builtin('texlab', ['latex-mode'], 'texlab', [], ['.latexmkrc', 'latexmkrc', 'Tectonic.toml']);
builtin('cmake-language-server', ['cmake-mode'], 'cmake-language-server', [], ['CMakePresets.json', 'build']);
builtin('gleam', ['gleam-mode'], 'gleam', ['lsp'], ['gleam.toml']);
builtin('julia', ['julia-mode'], 'julia', ['--startup-file=no', '--history-file=no', '-e', 'using LanguageServer; runserver()'], ['Project.toml', 'JuliaProject.toml']);
builtin('r-languageserver', ['r-mode'], 'R', ['--no-echo', '-e', 'languageserver::run()'], ['DESCRIPTION', '.Rproj.user']);
builtin('perlnavigator', ['perl-mode'], 'perlnavigator', ['--stdio'], []);
builtin('graphql-lsp', ['graphql-mode'], 'graphql-lsp', ['server', '-m', 'stream'], ['.graphqlrc', '.graphqlrc.yml', 'graphql.config.js']);
builtin('protols', ['protobuf-mode'], 'protols', [], ['buf.yaml']);

// ---------------------------------------------------------------------------
// How to install them (see install.js; M-x lsp-install-server).

const npm = (packages, bin) => ({ npm: [].concat(packages), bin });
const pip = (packages, bin) => ({ pip: [].concat(packages), bin });
const go = (module, bin) => ({ go: module, bin });
const gem = (packages, bin) => ({ gem: [].concat(packages), bin });
const dotnet = (pkg, bin) => ({ dotnet: pkg, bin });
const cargo = (crate, bin) => ({ cargo: crate, bin });
const gh = (repo, asset, bin, extra = {}) => ({ github: repo, asset, bin, ...extra });
const cmd = (label, command, extra = {}) => ({ label, command, ...extra });
const manual = (text) => ({ manual: text });

const RECIPES = {
  // typescript@5 alongside: TypeScript 7 (the native port) has no tsserver.js, which the
  // server needs; it falls back to this one when the project's TypeScript can't be used.
  'typescript-language-server': npm(['typescript-language-server', 'typescript@5'], 'typescript-language-server'),
  deno: manual('install Deno: https://deno.com'),
  basedpyright: [npm('basedpyright', 'basedpyright-langserver'), pip('basedpyright', 'basedpyright-langserver')],
  pyright: npm('pyright', 'pyright-langserver'),
  pylsp: pip('python-lsp-server', 'pylsp'),
  'jedi-language-server': pip('jedi-language-server', 'jedi-language-server'),
  'rust-analyzer': [
    // rustup's copy matches the installed toolchain.
    cmd('rustup', [['rustup', 'component', 'add', 'rust-analyzer']], { resolve: ['rustup', 'which', 'rust-analyzer'] }),
    gh('rust-lang/rust-analyzer', {
      'windows-x86_64': /^rust-analyzer-x86_64-pc-windows-msvc\.zip$/, 'windows-aarch64': /^rust-analyzer-aarch64-pc-windows-msvc\.zip$/,
      'macos-x86_64': /^rust-analyzer-x86_64-apple-darwin\.gz$/, 'macos-aarch64': /^rust-analyzer-aarch64-apple-darwin\.gz$/,
      'linux-x86_64': /^rust-analyzer-x86_64-unknown-linux-gnu\.gz$/, 'linux-aarch64': /^rust-analyzer-aarch64-unknown-linux-gnu\.gz$/,
    }, 'rust-analyzer'),
  ],
  gopls: go('golang.org/x/tools/gopls@latest', 'gopls'),
  clangd: gh('clangd/clangd', { windows: /^clangd-windows-[\d.]+\.zip$/, macos: /^clangd-mac-[\d.]+\.zip$/, linux: /^clangd-linux-[\d.]+\.zip$/ }, 'clangd'),
  'lua-language-server': gh('LuaLS/lua-language-server', {
    'windows-x86_64': /-win32-x64\.zip$/, 'macos-x86_64': /-darwin-x64\.tar\.gz$/, 'macos-aarch64': /-darwin-arm64\.tar\.gz$/,
    'linux-x86_64': /-linux-x64\.tar\.gz$/, 'linux-aarch64': /-linux-arm64\.tar\.gz$/,
  }, 'lua-language-server'),
  'bash-language-server': npm('bash-language-server', 'bash-language-server'),
  'vscode-json-language-server': npm('vscode-langservers-extracted', 'vscode-json-language-server'),
  'vscode-css-language-server': npm('vscode-langservers-extracted', 'vscode-css-language-server'),
  'vscode-html-language-server': npm('vscode-langservers-extracted', 'vscode-html-language-server'),
  'yaml-language-server': npm('yaml-language-server', 'yaml-language-server'),
  taplo: gh('tamasfe/taplo', {
    'windows-x86_64': /^taplo-windows-x86_64\.zip$/, 'windows-aarch64': /^taplo-windows-aarch64\.zip$/,
    'macos-x86_64': /^taplo-darwin-x86_64\.gz$/, 'macos-aarch64': /^taplo-darwin-aarch64\.gz$/,
    'linux-x86_64': /^taplo-linux-x86_64\.gz$/, 'linux-aarch64': /^taplo-linux-aarch64\.gz$/,
  }, 'taplo'),
  marksman: gh('artempyanykh/marksman', { windows: /^marksman\.exe$/, macos: /^marksman-macos$/, 'linux-x86_64': /^marksman-linux-x64$/, 'linux-aarch64': /^marksman-linux-arm64$/ }, 'marksman'),
  jdtls: manual('install Eclipse JDT LS (needs Java 21+): "brew install jdtls", or download it from https://download.eclipse.org/jdtls/snapshots/ and put its bin/ on PATH'),
  'kotlin-language-server': gh('fwcd/kotlin-language-server', { any: /^server\.zip$/ }, 'kotlin-language-server', { binFile: { windows: 'kotlin-language-server.bat', unix: 'kotlin-language-server' } }),
  metals: cmd('coursier', [['cs', 'install', 'metals']]),
  'ruby-lsp': gem('ruby-lsp', 'ruby-lsp'),
  solargraph: gem('solargraph', 'solargraph'),
  intelephense: npm('intelephense', 'intelephense'),
  phpactor: manual('install Phpactor: https://phpactor.readthedocs.io/en/master/usage/standalone.html'),
  'csharp-ls': dotnet('csharp-ls', 'csharp-ls'),
  omnisharp: manual('download OmniSharp from https://github.com/OmniSharp/omnisharp-roslyn/releases and put it on PATH'),
  fsautocomplete: dotnet('fsautocomplete', 'fsautocomplete'),
  'sourcekit-lsp': manual('sourcekit-lsp comes with Xcode and the Swift toolchain (https://swift.org/install)'),
  zls: gh('zigtools/zls', {
    'windows-x86_64': /^zls-x86_64-windows\.zip$/, 'windows-aarch64': /^zls-aarch64-windows\.zip$/,
    'macos-x86_64': /^zls-x86_64-macos\.tar\.xz$/, 'macos-aarch64': /^zls-aarch64-macos\.tar\.xz$/,
    'linux-x86_64': /^zls-x86_64-linux\.tar\.xz$/, 'linux-aarch64': /^zls-aarch64-linux\.tar\.xz$/,
  }, 'zls'),
  'haskell-language-server': cmd('ghcup', [['ghcup', 'install', 'hls']], { resolve: ['ghcup', 'whereis', 'bindir'], resolveDir: true }),
  ocamllsp: cmd('opam', [['opam', 'install', '-y', 'ocaml-lsp-server']], { resolve: ['opam', 'var', 'bin'], resolveDir: true }),
  'elixir-ls': gh('elixir-lsp/elixir-ls', { any: /^elixir-ls-v[\d.]+\.zip$/ }, 'elixir-ls', { binFile: { windows: 'language_server.bat', unix: 'language_server.sh' } }),
  lexical: manual('install Lexical: https://github.com/lexical-lsp/lexical'),
  elp: manual('download ELP for your OTP version from https://github.com/WhatsApp/erlang-language-platform/releases'),
  erlang_ls: manual('install erlang_ls: https://erlang-ls.github.io'),
  dart: manual('the Dart language server comes with the Dart and Flutter SDKs'),
  'clojure-lsp': gh('clojure-lsp/clojure-lsp', {
    'windows-x86_64': /native-windows-amd64\.zip$/, 'macos-x86_64': /native-macos-amd64\.zip$/, 'macos-aarch64': /native-macos-aarch64\.zip$/,
    'linux-x86_64': /native-linux-amd64\.zip$/, 'linux-aarch64': /native-linux-aarch64\.zip$/,
  }, 'clojure-lsp'),
  nil: cmd('nix', [['nix', 'profile', 'install', 'nixpkgs#nil']]),
  nixd: cmd('nix', [['nix', 'profile', 'install', 'nixpkgs#nixd']]),
  'terraform-ls': manual('install terraform-ls: "brew install hashicorp/tap/terraform-ls", or download it from https://releases.hashicorp.com/terraform-ls/'),
  'elm-language-server': npm('@elm-tooling/elm-language-server', 'elm-language-server'),
  'svelte-language-server': npm(['svelte-language-server', 'typescript@5'], 'svelteserver'),
  'vue-language-server': npm(['@vue/language-server', 'typescript@5'], 'vue-language-server'),
  'astro-ls': npm(['@astrojs/language-server', 'typescript@5'], 'astro-ls'),
  'dockerfile-language-server': npm('dockerfile-language-server-nodejs', 'docker-langserver'),
  sqls: go('github.com/sqls-server/sqls@latest', 'sqls'),
  texlab: gh('latex-lsp/texlab', {
    'windows-x86_64': /^texlab-x86_64-windows\.zip$/, 'windows-aarch64': /^texlab-aarch64-windows\.zip$/,
    'macos-x86_64': /^texlab-x86_64-macos\.tar\.gz$/, 'macos-aarch64': /^texlab-aarch64-macos\.tar\.gz$/,
    'linux-x86_64': /^texlab-x86_64-linux\.tar\.gz$/, 'linux-aarch64': /^texlab-aarch64-linux\.tar\.gz$/,
  }, 'texlab'),
  'cmake-language-server': pip('cmake-language-server', 'cmake-language-server'),
  gleam: manual('the Gleam language server comes with Gleam (https://gleam.run)'),
  julia: cmd('julia', [['julia', '-e', 'using Pkg; Pkg.add("LanguageServer")']]),
  'r-languageserver': cmd('R', [['R', '--no-echo', '-e', 'install.packages("languageserver", repos = "https://cloud.r-project.org")']]),
  perlnavigator: npm('perlnavigator-server', 'perlnavigator'),
  'graphql-lsp': npm('graphql-language-service-cli', 'graphql-lsp'),
  protols: cargo('protols', 'protols'),
};

for (const [name, recipe] of Object.entries(RECIPES)) {
  const s = servers.get(name);
  if (s && s.install === undefined) s.install = recipe;
}
