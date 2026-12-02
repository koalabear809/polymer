// Installing tools (language servers, debug adapters) into a directory of their own under
// ~/.polymer/. The kinds of tool share this: each makes an installer with
// createToolInstaller and gives its definitions an `install` recipe.
//
// A definition's `install` is a recipe, or a list of alternatives tried in order (the next
// one is tried when the tool the previous one needs isn't installed):
//
//   { npm: ['pkg', 'other@5'], bin: 'cmd' }     npm install --prefix <dir>        (Node.js)
//   { pip: ['pkg'], bin: 'cmd' }                a virtualenv in <dir>             (Python)
//   { go: 'module/path@latest', bin: 'cmd' }    go install with GOBIN=<dir>/bin   (Go)
//   { cargo: 'crate', bin: 'cmd' }              cargo install --root <dir>        (Rust)
//   { gem: ['pkg'], bin: 'cmd' }                gem install --install-dir <dir>   (Ruby)
//   { dotnet: 'pkg', bin: 'cmd' }               dotnet tool install --tool-path   (.NET)
//   { github: 'owner/repo', asset: { 'linux-x86_64': /re/, macos: /re/, any: /re/ },
//     bin: 'cmd', binFile: { windows: 'x.bat', unix: 'x.sh' }, executables: ['dir/'] }
//                                               a release download (.zip, .vsix, .tar.gz,
//                                               .gz or a bare program), checked against its
//                                               sha256 digest when GitHub has one;
//                                               `executables` are made executable (unix)
//   { command: [['tool', 'arg', ...], ...], label, resolve: ['tool', 'which', 'x'],
//     resolveDir: false }                       run commands; `resolve` prints the program
//                                               (or with resolveDir, its directory)
//   { manual: 'instructions' }                  can't be installed automatically
//
// Any recipe can have `os: ['macos', 'linux']` to apply only there.
//
// Each installed tool has <dir>/<manifest>: { name, method, version, bin, env }.

import { getVarOr } from './registry.js';
import { invoke } from './host.js';
import { message } from './echo.js';
import { PolymerError } from './errors.js';
import {
  readTextFile, writeTextFile, makeDirectory, pathInfo, asDirectory, homeDirectory, basename,
} from './files.js';
import { configDirectory } from './loader.js';
import {
  installLog, capture, platform, platformSync, systemTool, exe, findFile, readJson, githubRelease, downloadGithubAsset,
  notFoundError, replaceDirectory,
} from './installer.js';

const METHODS = ['npm', 'pip', 'go', 'cargo', 'gem', 'dotnet', 'github', 'command', 'manual'];
const methodOf = (recipe) => METHODS.find((m) => recipe[m] !== undefined) ?? null;

/** Recipes of `def` that apply on this system (all of them until the platform is known). */
function alternatives(def) {
  const p = platformSync();
  return [].concat(def?.install ?? []).filter((r) => r && (!r.os || !p || [].concat(r.os).includes(p.os)));
}

const TOOL_HINTS = { npm: 'npm (Node.js)', go: 'Go', cargo: 'cargo (Rust)', gem: 'gem (Ruby)', dotnet: 'the .NET SDK', python: 'Python 3', py: 'Python 3', rustup: 'rustup', curl: 'curl', tar: 'tar', unzip: 'unzip', xcrun: 'Xcode\'s command line tools' };
const toolHint = (program) => TOOL_HINTS[basename(program).replace(/\.exe$/, '')] ?? program;
const npmPackageName = (spec) => spec.replace(/^(@?[^@]+)@.*$/, '$1');

/**
 * An installer for one kind of tool:
 *   what           'language server', 'debug adapter' (for messages)
 *   directoryVar   variable naming the install directory (null: <config>/<subdirectory>/)
 *   subdirectory   'servers', 'debug-adapters'
 *   manifest       file name of the manifest in each tool's directory
 *   logBuffer      buffer for the output of installs
 *   tag            process tag for the install commands
 */
export function createToolInstaller({ what, directoryVar, subdirectory, manifest: MANIFEST, logBuffer, tag }) {
  function toolsDirectory() {
    const custom = directoryVar ? getVarOr(directoryVar, null, null) : null;
    if (custom) return asDirectory(custom.replace(/\\/g, '/'));
    const config = configDirectory() ?? (homeDirectory() ? `${asDirectory(homeDirectory())}.polymer/` : null);
    if (!config) throw new PolymerError('error', `No config directory to install ${what}s into`);
    return `${asDirectory(config)}${subdirectory}/`;
  }

  const toolDirectory = (name) => `${toolsDirectory()}${name}/`;

  /** Whether `def` can be installed automatically (some recipe isn't manual). */
  const installable = (def) => alternatives(def).some((r) => methodOf(r) && methodOf(r) !== 'manual');

  /** Instructions for a tool that has to be installed by hand, or null. */
  const manualInstructions = (def) => alternatives(def).find((r) => r.manual)?.manual ?? null;

  /** How a tool would be installed, e.g. "npm" or "rustup, or a download from GitHub". */
  function installLabel(def) {
    const labels = alternatives(def).map((r) => {
      const m = methodOf(r);
      if (m === 'github') return 'download from GitHub';
      if (m === 'command') return r.label ?? r.command[0]?.[0] ?? r.resolve?.[0];
      if (m === 'go' || m === 'cargo') return `${m} install`;
      if (m === 'dotnet') return 'dotnet tool';
      return m;
    }).filter((l) => l && l !== 'manual');
    return labels.join(', or ');
  }

  // -------------------------------------------------------------------------
  // Installed tools

  const manifests = new Map(); // name -> manifest | null

  /** The install manifest of `name` ({ bin, env, version, ... }), or null if not installed. */
  async function installedTool(name) {
    if (manifests.has(name)) return manifests.get(name);
    let m = null;
    try {
      m = JSON.parse((await readTextFile(`${toolDirectory(name)}${MANIFEST}`)).text);
    } catch { /* not installed */ }
    manifests.set(name, m);
    return m;
  }

  const forgetInstalled = (name) => { manifests.delete(name); };

  const { log, run } = installLog(logBuffer, tag);

  // -------------------------------------------------------------------------
  // Methods. Each returns { bin, version, env? }.

  const methods = {
    async npm(r, dir, def) {
      const p = await platform();
      const packages = [].concat(r.npm);
      await run('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--loglevel', 'error', ...packages]);
      const bin = `${dir}node_modules/.bin/${r.bin ?? def.command}${p.windows ? '.cmd' : ''}`;
      const pkg = await readJson(`${dir}node_modules/${npmPackageName(packages[0])}/package.json`);
      return { bin, version: pkg?.version ?? null };
    },

    async pip(r, dir, def) {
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
      let version = null;
      const pkg = npmPackageName([].concat(r.pip)[0]).replace(/[<>=!~].*$/, '');
      const show = await capture(`${scripts}${exe(p, 'python')}`, ['-m', 'pip', 'show', '--disable-pip-version-check', pkg]).catch(() => null);
      if (show?.code === 0) version = /^Version:\s*(\S+)/m.exec(show.stdout)?.[1] ?? null;
      return { bin: `${scripts}${exe(p, r.bin ?? def.command)}`, version };
    },

    async go(r, dir, def) {
      const p = await platform();
      await run('go', ['install', r.go], { env: { GOBIN: `${dir}bin` } });
      return { bin: `${dir}bin/${exe(p, r.bin ?? def.command)}`, version: r.go.split('@')[1] ?? null };
    },

    async cargo(r, dir, def) {
      const p = await platform();
      await run('cargo', ['install', '--root', dir, r.cargo]);
      return { bin: `${dir}bin/${exe(p, r.bin ?? def.command)}`, version: null };
    },

    async gem(r, dir, def) {
      const p = await platform();
      const gems = `${dir}gems`;
      await run('gem', ['install', '--no-document', '--install-dir', gems, ...[].concat(r.gem)]);
      return { bin: `${gems}/bin/${r.bin ?? def.command}${p.windows ? '.bat' : ''}`, version: null, env: { GEM_HOME: gems, GEM_PATH: gems } };
    },

    async dotnet(r, dir, def) {
      const p = await platform();
      await run('dotnet', ['tool', 'install', '--tool-path', dir, r.dotnet]);
      return { bin: `${dir}${exe(p, r.bin ?? def.command)}`, version: null };
    },

    async command(r, dir, def) {
      const p = await platform();
      for (const [program, ...args] of r.command ?? []) await run(program, args);
      let bin = r.bin ?? def.command; // on PATH
      if (r.resolve) {
        const [program, ...args] = r.resolve;
        const out = await capture(program, args);
        const line = out.code === 0 ? out.stdout.trim().split('\n')[0].trim().replace(/\\/g, '/') : '';
        if (line) bin = r.resolveDir ? `${asDirectory(line)}${exe(p, r.bin ?? def.command)}` : line;
        else if (!(r.command ?? []).length) throw new Error(`${r.resolve.join(' ')} found nothing${out.stderr ? `: ${out.stderr.trim()}` : ''}`);
      }
      return { bin, version: null };
    },

    async github(r, dir, def) {
      const p = await platform();
      const release = await githubRelease(r.github);
      const pattern = r.asset[`${p.os}-${p.arch}`] ?? r.asset[p.os] ?? r.asset.any;
      const asset = pattern && release.assets?.find((a) => pattern.test(a.name));
      if (!asset) throw new Error(`${r.github} ${release.tag_name} has no build for ${p.os} ${p.arch}`);
      const file = await downloadGithubAsset(run, log, asset, dir);
      const binName = (typeof r.binFile === 'object' ? r.binFile[p.windows ? 'windows' : 'unix'] : r.binFile) ?? exe(p, r.bin ?? def.command);
      let bin;
      if (/\.(zip|vsix)$/i.test(asset.name)) {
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
      if (!p.windows) {
        await run('chmod', ['+x', bin]);
        // Zip files often lose the executable bit of the programs the tool runs itself.
        for (const x of [].concat(r.executables ?? [])) {
          if ((await pathInfo(`${dir}${x}`)).exists) await run('chmod', ['-R', 'a+x', `${dir}${x}`]);
        }
      }
      return { bin, version: release.tag_name ?? null };
    },
  };

  // -------------------------------------------------------------------------
  // Installing

  const installing = new Map(); // name -> promise

  const installInProgress = (name) => installing.has(name);

  /** Install (or reinstall) `def`. Resolves with its manifest. */
  function installTool(def) {
    if (installing.has(def.name)) return installing.get(def.name);
    const job = installInternal(def).finally(() => installing.delete(def.name));
    installing.set(def.name, job);
    return job;
  }

  async function installInternal(def) {
    await platform(); // (recipes are filtered by it)
    const recipes = alternatives(def).filter((r) => methodOf(r) && methodOf(r) !== 'manual');
    if (!recipes.length) {
      const manual = manualInstructions(def);
      throw new PolymerError('user-error', manual ? `${def.name} can't be installed automatically: ${manual}` : `No way to install ${def.name} is known`);
    }
    const dir = toolDirectory(def.name);
    log(`\n;; Installing ${def.name} into ${dir} (${new Date().toLocaleString()})`);
    message('Installing %s (%s)... see %s', def.name, installLabel(def), logBuffer);
    forgetInstalled(def.name);
    try {
      // A previous install stays until this one works.
      return await replaceDirectory(dir, () => installRecipes(def, recipes, dir), {
        isComplete: async (d) => (await pathInfo(`${d}${MANIFEST}`)).exists,
      });
    } finally {
      forgetInstalled(def.name); // re-read: the new manifest, or the old one put back
    }
  }

  async function installRecipes(def, recipes, dir) {
    const missingTools = [];
    for (const [i, r] of recipes.entries()) {
      const method = methodOf(r);
      // A clean directory for each attempt.
      if ((await pathInfo(dir)).exists) await invoke('delete_path', { path: dir, recursive: true });
      await makeDirectory(dir);
      try {
        const res = await methods[method](r, dir, def);
        if (res.bin.includes('/') && !(await pathInfo(res.bin)).exists) throw new Error(`Installed, but ${res.bin} isn't there`);
        const manifest = { name: def.name, method, version: res.version, bin: res.bin, env: res.env ?? null, installedAt: new Date().toISOString() };
        await writeTextFile(`${dir}${MANIFEST}`, `${JSON.stringify(manifest, null, 2)}\n`, false);
        log(`;; Installed ${def.name}${res.version ? ` ${res.version}` : ''}: ${res.bin}`);
        message('Installed %s%s', def.name, res.version ? ` ${res.version}` : '');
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
          throw new PolymerError('error', `Can't install ${def.name}: it needs ${[...new Set(missingTools.map(toolHint))].join(' or ')}`);
        }
        // Another way may still work (no build for this system on GitHub, say).
        if (i < recipes.length - 1) {
          log(';; Trying the next way of installing it');
          continue;
        }
        throw new PolymerError('error', `Installing ${def.name} failed: ${e.message} (see ${logBuffer})`);
      }
    }
    return null;
  }

  /** Remove an installed tool. */
  async function uninstallTool(name) {
    const dir = toolDirectory(name);
    if ((await pathInfo(dir)).exists) await invoke('delete_path', { path: dir, recursive: true });
    manifests.set(name, null);
  }

  return {
    toolsDirectory, toolDirectory, installable, manualInstructions, installLabel,
    installedTool, forgetInstalled, installInProgress, installTool, uninstallTool,
  };
}
