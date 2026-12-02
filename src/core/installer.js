// Shared plumbing for installing things from the internet (language servers, tree-sitter
// grammars): running programs with their output logged to a buffer, downloads with curl
// that are checked against published checksums, and asking the user one thing at a time.

import { getBufferCreate } from './buffer.js';
import { setMajorMode } from './modes.js';
import { invoke, createChannel, appInfo } from './host.js';
import { listDirectory, pathInfo, asDirectory, stripSlash, readTextFile } from './files.js';
import { helmActive } from './helm/helm.js';

export const notFoundError = (program, detail) => Object.assign(new Error(`${program} not found${detail ? ` (${detail})` : ''}`), { notFound: true, program });
export const isNotFound = (msg) => /os error 2|not found|cannot find|no such file/i.test(String(msg));

/**
 * Helpers whose output goes to the buffer `bufferName`:
 *   log(text)
 *   run(program, args, { cwd, env })      resolves when it exits successfully
 *   capture(program, args, opts)          { code, stdout, stderr } (output not logged)
 */
export function installLog(bufferName, tag = 'install') {
  let buffer = null;
  function log(text) {
    if (!buffer?.live) {
      buffer = getBufferCreate(bufferName);
      if (buffer.mode !== 'messages-buffer-mode') setMajorMode(buffer, 'messages-buffer-mode');
      buffer.undoEnabled = false;
    }
    // Progress meters redraw with \r: keep only what each line ends up as.
    const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map((l) => l.split('\r').filter(Boolean).at(-1) ?? '').join('\n');
    buffer.append(clean.endsWith('\n') ? clean : `${clean}\n`);
  }

  function run(program, args, { cwd, env } = {}) {
    log(`$ ${[program, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
    return new Promise((resolve, reject) => {
      let tail = '';
      const channel = createChannel((ev) => {
        if (ev.type === 'stdout' || ev.type === 'stderr') {
          log(ev.data.replace(/\n$/, ''));
          tail = (tail + ev.data).slice(-2000);
        } else if (ev.type === 'exit') {
          if (ev.code === 0) resolve();
          // Windows' "python" without Python installed is a Store shortcut that exits 9009.
          else if (ev.code === 9009 || /is not recognized as|was not found; run without arguments/i.test(tail)) reject(notFoundError(program));
          else reject(new Error(`${program} failed (exit code ${ev.code ?? 'signal'}): ${tail.trim().split('\n').slice(-3).join(' ')}`));
        }
      });
      invoke('proc_spawn', { options: { program, args, cwd: cwd ?? null, env: env ?? null, tag }, channel })
        .catch((e) => reject(isNotFound(e?.message ?? e) ? notFoundError(program) : new Error(String(e?.message ?? e))));
    });
  }

  return { log, run, capture };
}

/** Run a program and capture its output: { code, stdout, stderr }. */
export async function capture(program, args, opts = {}) {
  try {
    return await invoke('run_process', { options: { program, args, ...opts } });
  } catch (e) {
    if (isNotFound(e?.message ?? e)) throw notFoundError(program);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Platform

let platformInfo = null;

/** { os: 'windows' | 'macos' | 'linux', arch: 'x86_64' | 'aarch64' | ..., windows } */
export async function platform() {
  if (platformInfo) return platformInfo;
  const info = await appInfo();
  const os = { win32: 'windows', darwin: 'macos' }[info.platform] ?? info.platform ?? 'linux';
  const arch = { arm64: 'aarch64', x64: 'x86_64', amd64: 'x86_64' }[info.arch] ?? info.arch ?? 'x86_64';
  platformInfo = { os, arch, windows: os === 'windows' };
  return platformInfo;
}

/** The platform if it's known yet (platform() has resolved), else null. */
export const platformSync = () => platformInfo;

/**
 * Programs that Windows ships (curl, tar) by full path, so a GNU tar earlier on PATH (Git's)
 * isn't picked up: it can't extract zip files.
 */
export async function systemTool(name) {
  const p = await platform();
  if (!p.windows) return name;
  const full = `C:/Windows/System32/${name}.exe`;
  return (await pathInfo(full)).exists ? full : name;
}

export const exe = (p, name) => (p.windows ? `${name}.exe` : name);

/** First file under `dir` named `name` (breadth-first, a few levels deep). */
export async function findFile(dir, name, depth = 4) {
  let level = [asDirectory(dir)];
  for (let d = 0; d <= depth && level.length; d++) {
    const next = [];
    for (const cur of level) {
      let entries = [];
      try { entries = await listDirectory(cur); } catch { continue; }
      const hit = entries.find((e) => !e.isDir && e.name === name);
      if (hit) return cur + hit.name;
      for (const e of entries) if (e.isDir) next.push(`${cur}${e.name}/`);
    }
    level = next;
  }
  return null;
}

export async function readJson(path) {
  try { return JSON.parse((await readTextFile(path)).text); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Downloads

/** GET `url` as text (curl). */
export async function fetchText(url) {
  const curl = await systemTool('curl');
  const res = await capture(curl, ['-fsSL', '-H', 'User-Agent: Polymer', url]);
  if (res.code !== 0) throw new Error(`Couldn't get ${url}: ${res.stderr.trim() || `curl exit ${res.code}`}`);
  return res.stdout;
}

export const fetchJson = async (url) => JSON.parse(await fetchText(url));

/** The latest release of a GitHub repository (the API's release object). */
export const githubRelease = (repo) => fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);

async function digest(path, algorithm) {
  const bytes = await invoke('read_binary_file', { path });
  return new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
}

const hex = (bytes) => [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('');
const base64 = (bytes) => btoa(String.fromCharCode(...bytes));

/**
 * Download `url` to `file` with `run` (an installLog's), then check it: `sha256` (hex) or
 * `integrity` (an npm "sha512-<base64>" string). A mismatch deletes the file and throws.
 */
export async function downloadVerified(run, log, url, file, { sha256 = null, integrity = null } = {}) {
  log(`Downloading ${url}`);
  await run(await systemTool('curl'), ['-fsSL', '--retry', '2', '-o', file, url]);
  let expected = null;
  let actual = null;
  if (sha256) {
    expected = sha256.toLowerCase();
    actual = hex(await digest(file, 'SHA-256'));
  } else if (integrity?.startsWith('sha512-')) {
    expected = integrity;
    actual = `sha512-${base64(await digest(file, 'SHA-512'))}`;
  }
  if (expected === null) {
    log('(no checksum published for this file)');
    return;
  }
  if (actual !== expected) {
    await invoke('delete_path', { path: file, recursive: false }).catch(() => {});
    throw new Error(`${file.replace(/.*\//, '')}: checksum mismatch (expected ${expected}, got ${actual})`);
  }
  log(`Checksum OK (${sha256 ? `sha256 ${actual}` : `${actual.slice(0, 24)}...`})`);
}

/** Download a GitHub release asset into `dir`, verified when GitHub has its digest. Returns its path. */
export async function downloadGithubAsset(run, log, asset, dir) {
  const file = `${asDirectory(dir)}${asset.name}`;
  const sha256 = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7) : null;
  await downloadVerified(run, log, asset.browser_download_url, file, { sha256 });
  return file;
}

/**
 * Download an npm package (verified against the registry's sha512) and unpack it into
 * `dir`. Resolves to { version, root } where root is the package's directory.
 */
export async function downloadNpmPackage(run, log, pkg, dir, version = 'latest') {
  const meta = await fetchJson(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}/${version}`);
  if (!meta?.dist?.tarball) throw new Error(`npm has no package ${pkg}@${version}`);
  const file = `${asDirectory(dir)}package.tgz`;
  await downloadVerified(run, log, meta.dist.tarball, file, { integrity: meta.dist.integrity });
  await run(await systemTool('tar'), ['-xzf', file, '-C', dir]);
  await invoke('delete_path', { path: file, recursive: false }).catch(() => {});
  return { version: meta.version, root: `${asDirectory(dir)}package/` };
}

/**
 * Install into `dir` with `install()`, keeping what was there until it succeeds: the old
 * directory is moved aside first and put back if `install` throws (an update that fails,
 * offline say, leaves the working install alone).
 */
export async function replaceDirectory(dir, install, { isComplete = async () => true } = {}) {
  const target = stripSlash(dir);
  const backup = `${target}.previous`;
  const exists = async (p) => (await pathInfo(p)).exists;
  if (await exists(backup)) {
    // Left by an update that was interrupted (Polymer quit during it): unless what's in
    // `dir` is a finished install, the backup is the good copy.
    if (await exists(target) && await isComplete(asDirectory(target))) {
      await invoke('delete_path', { path: backup, recursive: true });
    } else {
      if (await exists(target)) await invoke('delete_path', { path: target, recursive: true });
      await invoke('rename_path', { from: backup, to: target });
    }
  }
  const had = await exists(target);
  if (had) await invoke('rename_path', { from: target, to: backup });
  try {
    const result = await install();
    if (had) await invoke('delete_path', { path: backup, recursive: true }).catch(() => {});
    return result;
  } catch (e) {
    if (await exists(target)) await invoke('delete_path', { path: target, recursive: true }).catch(() => {});
    if (had) {
      try {
        await invoke('rename_path', { from: backup, to: target });
      } catch (restore) {
        e.message += `; the previous install couldn't be put back and is in ${backup} (${restore?.message ?? restore})`;
      }
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Asking

let promptChain = Promise.resolve();

/**
 * Run `ask` (which prompts the user) after any other queued question has been answered,
 * so offers made at the same time (a grammar and a language server for a new file) come
 * one after another instead of the second one failing. If the minibuffer is busy with
 * something else when its turn comes, `busy()` is called instead.
 */
export function askInTurn(ask, busy = () => null) {
  const next = promptChain.then(() => (helmActive() ? busy() : ask()));
  promptChain = next.catch(() => {});
  return next;
}
