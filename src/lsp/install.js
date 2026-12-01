// Installing language servers into ~/.polymer/servers/<name>/.
//
// A server definition's `install` is a recipe, or a list of alternatives tried in order
// (the next one is tried when the tool the previous one needs isn't installed):
//
//   { npm: ['pkg', 'other@5'], bin: 'cmd' }     npm install --prefix <dir>        (Node.js)
//   { pip: ['pkg'], bin: 'cmd' }                a virtualenv in <dir>             (Python)
//   { go: 'module/path@latest', bin: 'cmd' }    go install with GOBIN=<dir>/bin   (Go)
//   { cargo: 'crate', bin: 'cmd' }              cargo install --root <dir>        (Rust)
//   { gem: ['pkg'], bin: 'cmd' }                gem install --install-dir <dir>   (Ruby)
//   { dotnet: 'pkg', bin: 'cmd' }               dotnet tool install --tool-path   (.NET)
//   { github: 'owner/repo', asset: { 'linux-x86_64': /re/, macos: /re/, any: /re/ },
//     bin: 'cmd', binFile: { windows: 'x.bat', unix: 'x.sh' } }
//                                               a release download (checked against its
//                                               sha256 digest when GitHub has one)
//   { command: [['tool', 'arg', ...], ...], label, resolve: ['tool', 'which', 'x'],
//     resolveDir: false }                       run commands; `resolve` prints the program
//                                               (or with resolveDir, its directory)
//   { manual: 'instructions' }                  can't be installed automatically
//
// Each installed server has <dir>/polymer-server.json: { name, method, version, bin, env }.
// An installed server is used in preference to one on PATH.

import { defvar, getVarOr } from '../core/registry.js';
import { invoke } from '../core/host.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import {
  readTextFile, writeTextFile, makeDirectory, pathInfo, asDirectory, homeDirectory, basename,
} from '../core/files.js';
import { configDirectory } from '../core/loader.js';
import {
  installLog, capture, platform, systemTool, exe, findFile, readJson, githubRelease, downloadGithubAsset, notFoundError,
  replaceDirectory,
} from '../core/installer.js';

defvar('lsp-auto-install', 'ask', { doc: 'What to do when a file\'s language server isn\'t installed but Polymer can install it: "ask" (default), true (install without asking) or false (only say so). M-x lsp-install-server installs one any time.' });
defvar('lsp-servers-directory', null, { doc: 'Directory language servers are installed into (one subdirectory per server). Default: servers/ in the config directory (~/.polymer/servers/).' });

const MANIFEST = 'polymer-server.json';

export function serversDirectory() {
  const custom = getVarOr('lsp-servers-directory', null, null);
  if (custom) return asDirectory(custom.replace(/\\/g, '/'));
  const config = configDirectory() ?? (homeDirectory() ? `${asDirectory(homeDirectory())}.polymer/` : null);
  if (!config) throw new PolymerError('error', 'No config directory to install language servers into');
  return `${asDirectory(config)}servers/`;
}

export const serverDirectory = (name) => `${serversDirectory()}${name}/`;

// ---------------------------------------------------------------------------
// Recipes

const alternatives = (server) => [].concat(server?.install ?? []).filter(Boolean);
const METHODS = ['npm', 'pip', 'go', 'cargo', 'gem', 'dotnet', 'github', 'command', 'manual'];
const methodOf = (recipe) => METHODS.find((m) => recipe[m] !== undefined) ?? null;

/** Whether `server` can be installed automatically (some recipe isn't manual). */
export const installable = (server) => alternatives(server).some((r) => methodOf(r) && methodOf(r) !== 'manual');

/** Instructions for a server that has to be installed by hand, or null. */
export const manualInstructions = (server) => alternatives(server).find((r) => r.manual)?.manual ?? null;

/** How a server would be installed, e.g. "npm" or "rustup, or a download from GitHub". */
export function installLabel(server) {
  const labels = alternatives(server).map((r) => {
    const m = methodOf(r);
    if (m === 'github') return 'download from GitHub';
    if (m === 'command') return r.label ?? r.command[0][0];
    if (m === 'go' || m === 'cargo') return `${m} install`;
    if (m === 'dotnet') return 'dotnet tool';
    return m;
  }).filter((l) => l && l !== 'manual');
  return labels.join(', or ');
}

// ---------------------------------------------------------------------------
// Installed servers

const manifests = new Map(); // name -> manifest | null

/** The install manifest of `name` ({ bin, env, version, ... }), or null if not installed. */
export async function installedServer(name) {
  if (manifests.has(name)) return manifests.get(name);
  let m = null;
  try {
    m = JSON.parse((await readTextFile(`${serverDirectory(name)}${MANIFEST}`)).text);
  } catch { /* not installed */ }
  manifests.set(name, m);
  return m;
}

export function forgetInstalled(name) { manifests.delete(name); }

const { log, run } = installLog('*lsp install*', 'lsp-install');

// ---------------------------------------------------------------------------
// Methods. Each returns { bin, version, env? }.

const npmPackageName = (spec) => spec.replace(/^(@?[^@]+)@.*$/, '$1');

const methods = {
  async npm(r, dir, server) {
    const p = await platform();
    const packages = [].concat(r.npm);
    await run('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--loglevel', 'error', ...packages]);
    const bin = `${dir}node_modules/.bin/${r.bin ?? server.command}${p.windows ? '.cmd' : ''}`;
    const pkg = await readJson(`${dir}node_modules/${npmPackageName(packages[0])}/package.json`);
    return { bin, version: pkg?.version ?? null };
  },

  async pip(r, dir, server) {
    const p = await platform();
    const venv = `${dir}venv`;
    let created = false;
    for (const python of p.windows ? ['py', 'python', 'python3'] : ['python3', 'python']) {
      try {
        await run(python, ['-m', 'venv', venv]);
        created = true;
        break;
      } catch (e) {
        if (!e.notFound) throw e;
      }
    }
    if (!created) throw notFoundError('python', 'install Python 3');
    const scripts = p.windows ? `${venv}/Scripts/` : `${venv}/bin/`;
    await run(`${scripts}${exe(p, 'python')}`, ['-m', 'pip', 'install', '--upgrade', '--disable-pip-version-check', ...[].concat(r.pip)]);
    return { bin: `${scripts}${exe(p, r.bin ?? server.command)}`, version: null };
  },

  async go(r, dir, server) {
    const p = await platform();
    await run('go', ['install', r.go], { env: { GOBIN: `${dir}bin` } });
    return { bin: `${dir}bin/${exe(p, r.bin ?? server.command)}`, version: r.go.split('@')[1] ?? null };
  },

  async cargo(r, dir, server) {
    const p = await platform();
    await run('cargo', ['install', '--root', dir, r.cargo]);
    return { bin: `${dir}bin/${exe(p, r.bin ?? server.command)}`, version: null };
  },

  async gem(r, dir, server) {
    const p = await platform();
    const gems = `${dir}gems`;
    await run('gem', ['install', '--no-document', '--install-dir', gems, ...[].concat(r.gem)]);
    return { bin: `${gems}/bin/${r.bin ?? server.command}${p.windows ? '.bat' : ''}`, version: null, env: { GEM_HOME: gems, GEM_PATH: gems } };
  },

  async dotnet(r, dir, server) {
    const p = await platform();
    await run('dotnet', ['tool', 'install', '--tool-path', dir, r.dotnet]);
    return { bin: `${dir}${exe(p, r.bin ?? server.command)}`, version: null };
  },

  async command(r, dir, server) {
    const p = await platform();
    for (const [program, ...args] of r.command) await run(program, args);
    let bin = r.bin ?? server.command; // on PATH
    if (r.resolve) {
      const [program, ...args] = r.resolve;
      const out = await capture(program, args);
      const line = out.code === 0 ? out.stdout.trim().split('\n')[0].trim().replace(/\\/g, '/') : '';
      if (line) bin = r.resolveDir ? `${asDirectory(line)}${exe(p, r.bin ?? server.command)}` : line;
    }
    return { bin, version: null };
  },

  async github(r, dir, server) {
    const p = await platform();
    const release = await githubRelease(r.github);
    const pattern = r.asset[`${p.os}-${p.arch}`] ?? r.asset[p.os] ?? r.asset.any;
    const asset = pattern && release.assets?.find((a) => pattern.test(a.name));
    if (!asset) throw new Error(`${r.github} ${release.tag_name} has no build for ${p.os} ${p.arch}`);
    const file = await downloadGithubAsset(run, log, asset, dir);
    const binName = (typeof r.binFile === 'object' ? r.binFile[p.windows ? 'windows' : 'unix'] : r.binFile) ?? exe(p, r.bin ?? server.command);
    let bin;
    if (/\.zip$/i.test(asset.name)) {
      if (p.os === 'linux') await run('unzip', ['-q', '-o', file, '-d', dir]);
      else await run(await systemTool('tar'), ['-xf', file, '-C', dir]);
    } else if (/\.(tar\.gz|tgz|tar\.xz|tar\.bz2)$/i.test(asset.name)) {
      await run(await systemTool('tar'), ['-xf', file, '-C', dir]);
    } else if (/\.gz$/i.test(asset.name)) {
      if (p.windows) throw new Error(`Can't decompress ${asset.name} on Windows`);
      await makeDirectory(`${dir}bin`);
      bin = `${dir}bin/${binName}`;
      await run('sh', ['-c', 'gzip -dc "$1" > "$2"', 'sh', file, bin]);
    } else {
      // A bare executable.
      await makeDirectory(`${dir}bin`);
      bin = `${dir}bin/${binName}`;
      await invoke('rename_path', { from: file, to: bin });
    }
    if ((await pathInfo(file)).exists) await invoke('delete_path', { path: file, recursive: false }).catch(() => {});
    bin ??= await findFile(dir, binName);
    if (!bin) throw new Error(`${binName} isn't in ${asset.name}`);
    if (!p.windows) await run('chmod', ['+x', bin]);
    return { bin, version: release.tag_name ?? null };
  },
};

// ---------------------------------------------------------------------------
// Installing

const installing = new Map(); // name -> promise

export const installInProgress = (name) => installing.has(name);

/** Install (or reinstall) `server`. Resolves with its manifest. */
export function installServer(server) {
  if (installing.has(server.name)) return installing.get(server.name);
  const job = installInternal(server).finally(() => installing.delete(server.name));
  installing.set(server.name, job);
  return job;
}

async function installInternal(server) {
  const recipes = alternatives(server).filter((r) => methodOf(r) && methodOf(r) !== 'manual');
  if (!recipes.length) {
    const manual = manualInstructions(server);
    throw new PolymerError('user-error', manual ? `${server.name} can't be installed automatically: ${manual}` : `No way to install ${server.name} is known`);
  }
  const dir = serverDirectory(server.name);
  log(`\n;; Installing ${server.name} into ${dir} (${new Date().toLocaleString()})`);
  message('Installing %s (%s)... see *lsp install*', server.name, installLabel(server));
  forgetInstalled(server.name);
  try {
    // A previous install stays until this one works.
    return await replaceDirectory(dir, () => installRecipes(server, recipes, dir), {
      isComplete: async (d) => (await pathInfo(`${d}${MANIFEST}`)).exists,
    });
  } finally {
    forgetInstalled(server.name); // re-read: the new manifest, or the old one put back
  }
}

async function installRecipes(server, recipes, dir) {
  const missingTools = [];
  for (const [i, r] of recipes.entries()) {
    const method = methodOf(r);
    // A clean directory for each attempt.
    if ((await pathInfo(dir)).exists) await invoke('delete_path', { path: dir, recursive: true });
    await makeDirectory(dir);
    try {
      const res = await methods[method](r, dir, server);
      if (res.bin.includes('/') && !(await pathInfo(res.bin)).exists) throw new Error(`Installed, but ${res.bin} isn't there`);
      const manifest = { name: server.name, method, version: res.version, bin: res.bin, env: res.env ?? null, installedAt: new Date().toISOString() };
      await writeTextFile(`${dir}${MANIFEST}`, `${JSON.stringify(manifest, null, 2)}\n`, false);
      log(`;; Installed ${server.name}${res.version ? ` ${res.version}` : ''}: ${res.bin}`);
      message('Installed %s%s', server.name, res.version ? ` ${res.version}` : '');
      return manifest;
    } catch (e) {
      await invoke('delete_path', { path: dir, recursive: true }).catch(() => {});
      log(`;; ${e.message}`);
      if (e.notFound && i < recipes.length - 1) {
        missingTools.push(e.program);
        log(';; Trying the next way of installing it');
        continue;
      }
      if (e.notFound) {
        missingTools.push(e.program);
        throw new PolymerError('error', `Can't install ${server.name}: it needs ${[...new Set(missingTools.map(toolHint))].join(' or ')}`);
      }
      throw new PolymerError('error', `Installing ${server.name} failed: ${e.message} (see *lsp install*)`);
    }
  }
  return null;
}

const TOOL_HINTS = { npm: 'npm (Node.js)', go: 'Go', cargo: 'cargo (Rust)', gem: 'gem (Ruby)', dotnet: 'the .NET SDK', python: 'Python 3', py: 'Python 3', rustup: 'rustup', curl: 'curl', tar: 'tar', unzip: 'unzip' };
const toolHint = (program) => TOOL_HINTS[basename(program).replace(/\.exe$/, '')] ?? program;

/** Remove an installed server. */
export async function uninstallServer(name) {
  const dir = serverDirectory(name);
  if ((await pathInfo(dir)).exists) await invoke('delete_path', { path: dir, recursive: true });
  manifests.set(name, null);
}
