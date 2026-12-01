// Tree-sitter grammars that aren't bundled, installed on demand into
// ~/.polymer/grammars/<language>/ (treesit-grammars-directory).
//
// The common languages are bundled (src/grammars/). The rest are large (C# is 7 MB) and
// each user needs few of them, so visiting a file whose mode has an installable grammar
// offers to install it (treesit-auto-install), and M-x treesit-install-grammar installs any.
//
// A source names where the grammar (.wasm) and its queries come from:
//   { npm: 'tree-sitter-java', wasm: 'tree-sitter-java.wasm' }
//       the npm package (checked against the registry's sha512): the .wasm and
//       queries/*.scm inside it
//   { github: 'owner/repo', asset: 'tree-sitter-x.wasm' }
//       the latest release's asset (checked against GitHub's sha256), queries from the
//       repository at that release's tag
//   ...plus `queriesNpm: 'pkg'` to take the queries from an npm package of the same version,
//   and `highlights` / `injections` (query sources, as for defineTreesitLanguage) to use
//   instead of the grammar's own.
//
// A query file starting with "; inherits: html" (Neovim's convention) gets the named
// languages' queries put before it, when Polymer has them.
//
// Packages can add more with defineTreesitGrammarSource(name, { modes, ...source }).

import { defvar, getVarOr, defcommand, addHook } from '../core/registry.js';
import { defineKey } from '../core/keymap.js';
import { modeChain } from '../core/modes.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { completingRead } from '../core/helm/helm.js';
import { invoke } from '../core/host.js';
import {
  readTextFile, writeTextFile, makeDirectory, listDirectory, pathInfo, asDirectory, homeDirectory,
} from '../core/files.js';
import { configDirectory } from '../core/loader.js';
import {
  installLog, githubRelease, downloadGithubAsset, downloadNpmPackage, fetchText, askInTurn, replaceDirectory,
} from '../core/installer.js';
import { reportError } from '../core/command-loop.js';
import {
  defineTreesitLanguage, compileTreesitLanguage, removeTreesitLanguage, treesitLanguages,
} from './treesit.js';

defvar('treesit-auto-install', 'ask', { doc: 'What to do when a file\'s language has a tree-sitter grammar that isn\'t installed (it isn\'t bundled, but can be downloaded): "ask" (default; once per language per session), true (install without asking) or false (nothing). M-x treesit-install-grammar installs one any time.' });
defvar('treesit-grammars-directory', null, { doc: 'Directory tree-sitter grammars are installed into (one subdirectory per language). Default: grammars/ in the config directory (~/.polymer/grammars/).' });

const MANIFEST = 'polymer-grammar.json';
const { log, run } = installLog('*treesit install*', 'treesit-install');

export function grammarsDirectory() {
  const custom = getVarOr('treesit-grammars-directory', null, null);
  if (custom) return asDirectory(custom.replace(/\\/g, '/'));
  const config = configDirectory() ?? (homeDirectory() ? `${asDirectory(homeDirectory())}.polymer/` : null);
  if (!config) throw new PolymerError('error', 'No config directory to install grammars into');
  return `${asDirectory(config)}grammars/`;
}

const grammarDirectory = (name) => `${grammarsDirectory()}${name}/`;

// ---------------------------------------------------------------------------
// Sources

const sources = new Map(); // language name -> { name, modes, ...source }

/** Say where the grammar for `name` (used by `modes`) can be installed from. */
export function defineTreesitGrammarSource(name, def) {
  sources.set(name, { name, modes: [], ...def });
  return name;
}

export const treesitGrammarSources = () => [...sources.values()];

const npm = (name, modes, pkg, wasm = `tree-sitter-${name}.wasm`) => defineTreesitGrammarSource(name, { modes, npm: pkg, wasm });
const gh = (name, modes, repo, extra = {}) => defineTreesitGrammarSource(name, { modes, github: repo, asset: `tree-sitter-${name}.wasm`, ...extra });

// Each checked to load in the bundled web-tree-sitter with its queries compiling.
npm('java', ['java-mode'], 'tree-sitter-java');
npm('ruby', ['ruby-mode'], 'tree-sitter-ruby');
npm('php', ['php-mode'], 'tree-sitter-php'); // its HTML parts are injected as html
npm('c_sharp', ['csharp-mode'], 'tree-sitter-c-sharp');
npm('scala', ['scala-mode'], 'tree-sitter-scala');
npm('haskell', ['haskell-mode'], 'tree-sitter-haskell');
npm('elixir', ['elixir-mode'], 'tree-sitter-elixir');
npm('julia', ['julia-mode'], 'tree-sitter-julia');
npm('make', ['makefile-mode'], 'tree-sitter-make');
npm('zig', ['zig-mode'], '@tree-sitter-grammars/tree-sitter-zig');
defineTreesitGrammarSource('svelte', {
  modes: ['svelte-mode'],
  npm: '@tree-sitter-grammars/tree-sitter-svelte',
  wasm: 'tree-sitter-svelte.wasm',
  // Its own injections are written for Neovim's precedence rules (see the file).
  injections: ['app:grammars/html/injections.scm', 'app:syntax/queries/svelte-injections.scm'],
});
npm('r', ['r-mode'], '@davisvaughan/tree-sitter-r');
gh('swift', ['swift-mode'], 'alex-pinkus/tree-sitter-swift');
gh('ocaml', ['ocaml-mode'], 'tree-sitter/tree-sitter-ocaml');
gh('kotlin', ['kotlin-mode'], 'fwcd/tree-sitter-kotlin', { queriesNpm: 'tree-sitter-kotlin' });

// ---------------------------------------------------------------------------
// Installed grammars

const manifests = new Map(); // name -> manifest | null

export async function installedGrammar(name) {
  if (manifests.has(name)) return manifests.get(name);
  let m = null;
  try { m = JSON.parse((await readTextFile(`${grammarDirectory(name)}${MANIFEST}`)).text); } catch { /* not installed */ }
  manifests.set(name, m);
  return m;
}

const queryList = (q) => (q ? [].concat(q) : []);

function defineFromManifest(m) {
  defineTreesitLanguage(m.name, { wasm: m.wasm, highlights: queryList(m.highlights), injections: queryList(m.injections), modes: m.modes });
}

/**
 * Sources of the queries a query file inherits ("; inherits: html,css" on its first
 * lines, Neovim's convention), from the languages Polymer has. "html_tags" is HTML.
 */
function inheritedQueries(text, kind) {
  const header = /^(?:;[^\n]*\n)*?;\s*inherits:\s*([^\n]+)/.exec(text);
  if (!header) return [];
  const out = [];
  for (const raw of header[1].split(',')) {
    const name = raw.trim().replace(/^\(|\)$/g, '').replace(/_tags$/, '');
    const lang = treesitLanguages().find((l) => l.name === name);
    if (lang) out.push(...queryList(lang[kind]));
  }
  return out;
}

/** Register every installed grammar (at startup, before files are visited). */
export async function initInstalledGrammars() {
  let entries = [];
  try { entries = await listDirectory(grammarsDirectory()); } catch { return 0; }
  let n = 0;
  for (const e of entries) {
    if (!e.isDir || e.name.endsWith('.previous')) continue; // an interrupted update's backup
    const m = await installedGrammar(e.name);
    if (!m || m.name !== e.name) continue;
    try { defineFromManifest(m); n++; } catch (err) { reportError(err); }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Queries written for Neovim use Lua patterns (#lua-match?), which web-tree-sitter doesn't
// know: unknown predicates don't filter anything, so their patterns would match too much.
// They become #match? with the pattern translated to a regular expression.

// Lua's character classes as regexp set contents; %A, %S, ... are their complements.
const LUA_CLASSES = {
  a: 'A-Za-z', c: '\\x00-\\x1f\\x7f', d: '0-9', g: '!-~', l: 'a-z', p: '!-/:-@\\[-`{-~',
  s: ' \\t\\n\\r\\f\\v', u: 'A-Z', w: 'A-Za-z0-9', x: '0-9A-Fa-f',
};

/**
 * A Lua pattern as a JavaScript regexp source, or null when it has no equivalent (%b, %f,
 * or a complement class inside a set).
 */
export function luaPatternToRegex(p) {
  let out = '';
  let inSet = false;
  let setStart = false;   // just after "[" or "[^": a "]" here is a literal
  let repeatable = false; // whether a quantifier may follow what was last written
  let afterSetClass = false; // in a set, just after a %class: a "-" there is a literal
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '%' && i + 1 < p.length) {
      const n = p[++i];
      if (n === 'b' || n === 'f') return null;
      const cls = LUA_CLASSES[n.toLowerCase()];
      const negated = n !== n.toLowerCase();
      if (cls && inSet) {
        if (negated) return null;
        out += cls;
        afterSetClass = true;
      } else if (cls) {
        out += `[${negated ? '^' : ''}${cls}]`;
      } else if (/[1-9]/.test(n) && !inSet) {
        out += `\\${n}`; // a backreference to a capture
      } else {
        out += /[A-Za-z0-9]/.test(n) ? n : `\\${n}`;
        afterSetClass = false;
      }
      repeatable = !inSet;
      setStart = false;
      continue;
    }
    if (inSet) {
      if (c === '^' && setStart && p[i - 1] === '[') { out += '^'; continue; }
      if (c === ']' && !setStart) { out += ']'; inSet = false; repeatable = true; continue; }
      setStart = false;
      // "[%s-_]": in Lua a range needs single characters on both sides.
      if (c === '-' && (afterSetClass || p[i + 1] === '%')) { out += '\\-'; continue; }
      afterSetClass = false;
      out += '\\[]'.includes(c) ? `\\${c}` : c;
      continue;
    }
    // Lua's "." matches any character, newlines included.
    if (c === '.') { out += '[\\s\\S]'; repeatable = true; continue; }
    if (c === '[') { out += '['; inSet = true; setStart = true; continue; }
    if (c === '-') {
      // Lua's lazy "-" after something repeatable; otherwise (at the start, after "^", "("
      // or ")") a plain dash.
      out += repeatable ? '*?' : '-';
      repeatable = !repeatable;
      continue;
    }
    if ('*+?'.includes(c)) { out += repeatable ? c : `\\${c}`; repeatable = false; continue; }
    // Anchors only at the ends; elsewhere they're plain characters in Lua.
    if (c === '^') { out += i === 0 ? '^' : '\\^'; repeatable = i !== 0; continue; }
    if (c === '$') { out += i === p.length - 1 ? '$' : '\\$'; repeatable = i !== p.length - 1; continue; }
    if (c === '(' || c === ')') { out += c; repeatable = false; continue; } // captures take no quantifier
    // Plain in Lua, special in a regexp.
    if ('\\|{}/'.includes(c)) { out += `\\${c}`; repeatable = true; continue; }
    out += c;
    repeatable = true;
  }
  return inSet ? null : out;
}

export function translateQuery(source) {
  return source.replace(/\(#(not-)?lua-match\?\s+(@[\w.]+)\s+"((?:[^"\\]|\\.)*)"\s*\)/g, (whole, not, capture, literal) => {
    const regex = luaPatternToRegex(literal.replace(/\\(["\\])/g, '$1'));
    if (regex === null) return whole; // no equivalent: left as is (it won't filter)
    return `(#${not ?? ''}match? ${capture} "${regex.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`;
  });
}

// ---------------------------------------------------------------------------
// Installing

const installing = new Map();

/** Install (or reinstall) the grammar `name`. Resolves with its manifest. */
export function installGrammar(name) {
  if (installing.has(name)) return installing.get(name);
  const job = installInternal(name).finally(() => installing.delete(name));
  installing.set(name, job);
  return job;
}

async function installInternal(name) {
  const src = sources.get(name);
  if (!src) throw new PolymerError('user-error', `No tree-sitter grammar source is known for ${name}`);
  const dir = grammarDirectory(name);
  log(`\n;; Installing the ${name} grammar into ${dir} (${new Date().toLocaleString()})`);
  message('Installing the %s tree-sitter grammar... (see *treesit install*)', name);
  manifests.delete(name);
  try {
    // A previous install stays until this one works. (While it downloads, a language not
    // loaded yet can't load from it: its files are set aside.)
    const manifest = await replaceDirectory(dir, async () => {
      await makeDirectory(dir);
      return downloadGrammar(src, dir);
    }, { isComplete: async (d) => (await pathInfo(`${d}${MANIFEST}`)).exists });
    manifests.set(name, manifest);
    defineFromManifest(manifest); // buffers in its modes start using it
    log(`;; Installed the ${name} grammar ${manifest.version ?? ''}`);
    message('Installed the %s tree-sitter grammar%s', name, manifest.version ? ` ${manifest.version}` : '');
    return manifest;
  } catch (e) {
    manifests.delete(name); // re-read: the old one may be back
    log(`;; ${e.message}`);
    throw new PolymerError('error', `Installing the ${name} grammar failed: ${e.message} (see *treesit install*)`);
  }
}

/** Download a grammar and its queries into `dir`, check they load. Resolves to its manifest. */
async function downloadGrammar(src, dir) {
  let wasm;
  let version;
  let queryText;
  // Query files in an unpacked npm package (null for one it doesn't have).
  const packageQueries = (pkg) => async (file) => {
    const p = `${pkg.root}queries/${file}`;
    return (await pathInfo(p)).exists ? (await readTextFile(p)).text : null;
  };
  if (src.npm) {
    const pkg = await downloadNpmPackage(run, log, src.npm, dir);
    version = pkg.version;
    wasm = `${pkg.root}${src.wasm}`;
    queryText = packageQueries(pkg);
  } else {
    const release = await githubRelease(src.github);
    version = release.tag_name;
    const asset = release.assets?.find((a) => a.name === src.asset);
    if (!asset) throw new Error(`${src.github} ${version} has no ${src.asset}`);
    wasm = await downloadGithubAsset(run, log, asset, dir);
    if (src.queriesNpm) {
      queryText = packageQueries(await downloadNpmPackage(run, log, src.queriesNpm, dir, version.replace(/^v/, '')));
    } else {
      queryText = async (file) => {
        const url = `https://raw.githubusercontent.com/${src.github}/${version}/queries/${file}`;
        try { return await fetchText(url); } catch { return null; }
      };
    }
  }
  if (!(await pathInfo(wasm)).exists) throw new Error(`The download has no ${wasm.replace(/.*\//, '')}`);
  const manifest = { name: src.name, version, modes: src.modes, wasm, highlights: null, injections: null, installedAt: new Date().toISOString() };
  for (const kind of ['highlights', 'injections']) {
    if (src[kind]) {
      manifest[kind] = [].concat(src[kind]);
      continue;
    }
    const text = await queryText(`${kind}.scm`);
    if (text === null) continue;
    const path = `${dir}${kind}.scm`;
    await writeTextFile(path, translateQuery(text), false);
    manifest[kind] = [...inheritedQueries(text, kind), path];
  }
  if (!manifest.highlights?.length) throw new Error('The grammar comes without highlighting queries');
  // It must load in this web-tree-sitter, with its queries compiling, before it's used.
  const check = await compileTreesitLanguage({ wasm: manifest.wasm, highlights: queryList(manifest.highlights), injections: queryList(manifest.injections) });
  check.query?.delete();
  check.injections?.delete();
  check.language?.delete?.();
  await writeTextFile(`${dir}${MANIFEST}`, `${JSON.stringify(manifest, null, 2)}\n`, false);
  return manifest;
}

export async function uninstallGrammar(name) {
  const dir = grammarDirectory(name);
  if ((await pathInfo(dir)).exists) await invoke('delete_path', { path: dir, recursive: true });
  manifests.set(name, null);
  removeTreesitLanguage(name);
}

// ---------------------------------------------------------------------------
// Offering to install

/** The grammar source for a buffer's mode that would beat the language it has now, if any. */
function sourceFor(b) {
  const defined = treesitLanguages();
  for (const mode of modeChain(b.mode)) {
    // A defined language for this mode (bundled or installed) wins; nothing to offer.
    if (defined.some((l) => l.modes.includes(mode.name))) return null;
    const src = [...sources.values()].find((s) => s.modes.includes(mode.name));
    if (src) return src;
  }
  return null;
}

const offered = new Set();

async function maybeOffer(b) {
  if (!b?.live || !b.file || b.binary || b.customRenderer) return;
  if (!getVarOr('treesit-font-lock', true, b)) return;
  const auto = getVarOr('treesit-auto-install', 'ask', b);
  if (!auto) return;
  const src = sourceFor(b);
  if (!src || offered.has(src.name) || installing.has(src.name)) return;
  if (await installedGrammar(src.name)) return; // (defined at startup; or its load failed)
  offered.add(src.name);
  let answer = auto === true ? 'install' : null;
  if (!answer) {
    answer = await askInTurn(async () => {
      try {
        return await completingRead(`Install the tree-sitter grammar for ${src.name} (syntax highlighting)? `, [
          { label: `Install the ${src.name} grammar`, value: 'install' },
          { label: 'Not now', value: 'no' },
        ]);
      } catch {
        return 'no';
      }
    }, () => {
      message('A tree-sitter grammar for %s can be installed: M-x treesit-install-grammar', src.name);
      return 'no';
    });
  }
  if (answer === 'install') await installGrammar(src.name).catch(reportError);
}

addHook('after-change-major-mode-hook', function treesitOfferGrammar(b) {
  maybeOffer(b).catch(reportError);
});

// ---------------------------------------------------------------------------
// Commands

async function chooseGrammar(prompt, names) {
  const cands = [];
  for (const name of names) {
    const s = sources.get(name);
    const m = await installedGrammar(name);
    const via = s.npm ? `npm ${s.npm}` : `GitHub ${s.github}`;
    cands.push({ label: name, value: name, annotation: `${s.modes.join(' ')}  ${via}${m ? `  [installed${m.version ? ` ${m.version}` : ''}]` : ''}` });
  }
  if (!cands.length) throw new PolymerError('user-error', 'No grammars to choose from');
  return completingRead(prompt, cands);
}

async function installedNames() {
  const out = [];
  for (const name of sources.keys()) if (await installedGrammar(name)) out.push(name);
  return out;
}

defcommand('treesit-install-grammar', { doc: 'Install a tree-sitter grammar that isn\'t bundled (syntax highlighting for its language), into treesit-grammars-directory.' }, async () => {
  const name = await chooseGrammar('Install grammar: ', [...sources.keys()].sort());
  await installGrammar(name);
});

defcommand('treesit-update-grammar', { doc: 'Reinstall an installed tree-sitter grammar at its latest version.' }, async () => {
  const names = await installedNames();
  if (!names.length) throw new PolymerError('user-error', 'No grammars are installed (M-x treesit-install-grammar)');
  await installGrammar(await chooseGrammar('Update grammar: ', names));
});

defcommand('treesit-uninstall-grammar', { doc: 'Delete an installed tree-sitter grammar.' }, async () => {
  const names = await installedNames();
  if (!names.length) throw new PolymerError('user-error', 'No grammars are installed');
  const name = await chooseGrammar('Uninstall grammar: ', names);
  await uninstallGrammar(name);
  offered.add(name); // don't offer it straight back
  message('Uninstalled the %s grammar', name);
});

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  'h t g': 'treesit-install-grammar',
});

/** The grammar that would be offered for buffer `b`, if any. */
export const grammarSourceForBuffer = sourceFor;
