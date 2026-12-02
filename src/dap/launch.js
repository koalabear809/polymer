// Launch configurations: reading .vscode/launch.json and filling in ${...} variables.
// (No editor imports: this file is tested under Node.)
//
// Variables, as in VS Code: ${workspaceFolder} ${workspaceFolderBasename} ${file}
// ${fileBasename} ${fileBasenameNoExtension} ${fileDirname} ${fileExtname}
// ${relativeFile} ${relativeFileDirname} ${lineNumber} ${selectedText} ${cwd}
// ${userHome} ${pathSeparator} ${env:NAME} ${input:id} (launch.json "inputs"), and
// ${command:pickProcess}. Polymer adds ${prompt:Question} and ${pickFile:Question}.

/** JSON with comments and trailing commas (launch.json, tasks.json) parsed. */
export function parseJsonc(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // A string: copied as is.
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // Trailing commas: a comma followed only by whitespace before } or ].
  out = out.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(out.replace(/^﻿/, ''));
}

/** The configurations of a launch.json text, with its inputs: { configurations, inputs, compounds }. */
export function parseLaunchJson(text) {
  const data = parseJsonc(text);
  return {
    configurations: Array.isArray(data?.configurations) ? data.configurations.filter((c) => c && typeof c === 'object') : [],
    inputs: Array.isArray(data?.inputs) ? data.inputs : [],
    compounds: Array.isArray(data?.compounds) ? data.compounds : [],
  };
}

const stripSlash = (p) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);
const base = (p) => stripSlash(p).replace(/.*\//, '');
const dir = (p) => stripSlash(p).replace(/\/[^/]*$/, '') || '/';

/**
 * The plain variables for a context: { root, file, line, selection, cwd, home, env }.
 * (Paths with forward slashes; root and cwd may end with a slash.)
 */
export function contextVariables({ root, file, line, selection, cwd, home, env = {}, windows = false }) {
  const ws = root ? stripSlash(root) : (file ? dir(file) : (cwd ? stripSlash(cwd) : ''));
  const vars = {
    workspaceFolder: ws,
    workspaceRoot: ws,
    workspaceFolderBasename: ws ? base(ws) : '',
    cwd: cwd ? stripSlash(cwd) : ws,
    userHome: home ? stripSlash(home) : '',
    pathSeparator: windows ? '\\' : '/',
    lineNumber: line !== undefined && line !== null ? String(line + 1) : '',
    selectedText: selection ?? '',
  };
  if (file) {
    const name = base(file);
    const dot = name.lastIndexOf('.');
    Object.assign(vars, {
      file,
      fileBasename: name,
      fileBasenameNoExtension: dot > 0 ? name.slice(0, dot) : name,
      fileExtname: dot > 0 ? name.slice(dot) : '',
      fileDirname: dir(file),
      fileWorkspaceFolder: ws,
      relativeFile: ws && file.startsWith(`${ws}/`) ? file.slice(ws.length + 1) : file,
      relativeFileDirname: ws && dir(file).startsWith(ws) ? dir(file).slice(ws.length + 1) : dir(file),
    });
  }
  return { vars, env };
}

const VAR = /\$\{([^}]+)\}/g;
const FILE_VARIABLES = new Set(['file', 'fileBasename', 'fileBasenameNoExtension', 'fileExtname', 'fileDirname', 'fileWorkspaceFolder', 'relativeFile', 'relativeFileDirname']);

/**
 * `value` (any JSON) with ${...} variables replaced. `ask(kind, arg, input)` answers the
 * interactive ones: kind 'prompt' | 'pickFile' | 'pickProcess' | 'input' (input: the
 * launch.json input with that id). Each distinct question is asked once. Unknown variables
 * are an error.
 */
export async function substitute(value, { vars, env }, { ask, inputs = [] } = {}) {
  const answers = new Map();
  const answer = async (key, fn) => {
    if (!answers.has(key)) answers.set(key, await fn());
    return answers.get(key);
  };
  async function one(name) {
    if (name in vars) return vars[name];
    if (FILE_VARIABLES.has(name)) throw new Error(`\${${name}} needs a buffer visiting a file`);
    const [kind, ...rest] = name.split(':');
    const arg = rest.join(':');
    if (kind === 'env') return env[arg] ?? '';
    if (kind === 'prompt' || kind === 'pickFile') return answer(name, () => ask(kind, arg));
    if (name === 'command:pickProcess' || name === 'command:PickProcess' || name === 'command:pickMyProcess') return answer(name, () => ask('pickProcess', ''));
    if (kind === 'input') {
      const input = inputs.find((x) => x?.id === arg);
      if (!input) throw new Error(`launch.json has no input "${arg}"`);
      return answer(name, () => ask('input', arg, input));
    }
    throw new Error(`Unknown variable \${${name}}`);
  }
  async function walk(v) {
    if (typeof v === 'string') {
      const names = [...v.matchAll(VAR)].map((m) => m[1]);
      if (!names.length) return v;
      // A string that is just one variable keeps the answer's type (a number for a pid).
      if (names.length === 1 && v === `\${${names[0]}}`) return one(names[0]);
      let out = v;
      for (const name of names) out = out.replace(`\${${name}}`, String(await one(name)));
      return out;
    }
    if (Array.isArray(v)) {
      const out = [];
      for (const x of v) out.push(await walk(x));
      return out;
    }
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = await walk(x);
      return out;
    }
    return v;
  }
  return walk(value);
}

/**
 * A launch.json configuration with the parts for this platform merged in ("osx", "linux",
 * "windows" hold overrides).
 */
export function platformConfiguration(config, os) {
  const key = { macos: 'osx', linux: 'linux', windows: 'windows' }[os];
  const { osx, linux, windows, ...rest } = config;
  const over = { osx, linux, windows }[key];
  return over && typeof over === 'object' ? { ...rest, ...over } : rest;
}
