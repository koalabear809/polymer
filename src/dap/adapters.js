// Debug adapters Polymer knows how to start.
//
// Each major mode lists the adapters that can debug it; the first one that's available
// (installed by Polymer, or on PATH) is used, and if none is, the first installable one is
// offered for install. Add or override one from init.js or a package:
//
//   defineDebugAdapter('my-dbg', {
//     modes: ['my-mode'],                 // major modes it debugs
//     types: ['my'],                      // launch configuration "type"s it handles (launch.json)
//     command: 'my-debug-adapter',        // program on PATH (or a list of names to try)
//     args: ['--stdio'],
//     resolve: ['xcrun', '-f', 'x'],      // or: a command printing the program's path
//     check: ['python3', '-c', 'import x'],  // the PATH program is usable only if this succeeds
//     installed: (manifest) => ({ command, args }),  // how to run the copy Polymer installed
//                                         // (default: manifest.bin with `args`)
//     server: /listening on (\S+):(\d+)/, // the adapter listens on TCP instead of using stdio:
//                                         // this matches its output, giving host and port
//     install: { npm: ['x'], bin: 'x' },  // how to install it (src/core/tool-install.js)
//     templates: [{ name: 'Launch', request: 'launch', program: '${file}' }],
//     prepare: async (config, ctx) => config,  // fill in defaults before launching
//     priority: 0,                        // higher is tried first (built-ins are 0 or less)
//   })
//
// Templates and launch.json configurations may use ${file}, ${workspaceFolder} and the
// other variables in launch.js, plus ${prompt:Question} and ${pickFile:Question}.

import { defvar, getVarOr } from '../core/registry.js';
import { modeChain } from '../core/modes.js';

defvar('dap-disabled-adapters', [], { doc: 'Names of debug adapters never to use (see dap-describe-adapters for the names).' });

const adapters = new Map(); // name -> definition
let order = 0;

export function defineDebugAdapter(name, def) {
  const prev = adapters.get(name);
  adapters.set(name, {
    name,
    modes: [],
    types: [],
    args: [],
    templates: [],
    priority: 0,
    ...def,
    order: prev?.order ?? order++,
  });
  return name;
}

export const debugAdapter = (name) => adapters.get(name) ?? null;
export const debugAdapters = () => [...adapters.values()];

const enabled = (b) => {
  const disabled = new Set(getVarOr('dap-disabled-adapters', [], b) ?? []);
  return (a) => !disabled.has(a.name);
};
const byPriority = (x, y) => y.priority - x.priority || x.order - y.order;

/** Adapters for buffer `b`'s major mode, best first (the most specific mode with any decides). */
export function adaptersForBuffer(b) {
  if (!b) return [];
  for (const mode of modeChain(b.mode)) {
    const list = [...adapters.values()].filter((a) => a.modes.includes(mode.name));
    if (list.length) return list.filter(enabled(b)).sort(byPriority);
  }
  return [];
}

/** Adapters that handle launch configurations of `type`, best first. */
export function adaptersForType(type, b = null) {
  return [...adapters.values()].filter((a) => a.types.includes(type) || a.name === type).filter(enabled(b)).sort(byPriority);
}

// ---------------------------------------------------------------------------
// Built-in adapters

const C_MODES = ['c-mode', 'c++-mode', 'rust-mode', 'zig-mode', 'swift-mode'];

/** The Python to debug with: the project's virtualenv if it has one, else python3 on PATH. */
async function projectPython(ctx) {
  const { pathInfo } = await import('../core/files.js');
  const windows = ctx.platform?.windows;
  for (const dir of ['.venv', 'venv', 'env']) {
    const p = `${ctx.root}${dir}/${windows ? 'Scripts/python.exe' : 'bin/python'}`;
    if ((await pathInfo(p)).exists) return p;
  }
  return windows ? 'python' : 'python3';
}

const program = (name = 'Program to debug: ') => `\${pickFile:${name}}`;

defineDebugAdapter('debugpy', {
  modes: ['python-mode'],
  types: ['debugpy', 'python'],
  command: 'python3',
  args: ['-m', 'debugpy.adapter'],
  check: ['python3', '-c', 'import debugpy'],
  installed: (m) => ({ command: m.bin, args: ['-m', 'debugpy.adapter'] }),
  install: { pip: ['debugpy'], bin: 'python' },
  templates: [
    { name: 'Python: current file', request: 'launch', program: '${file}', cwd: '${workspaceFolder}' },
    { name: 'Python: module', request: 'launch', module: '${prompt:Module: }', cwd: '${workspaceFolder}' },
    { name: 'Python: pytest current file', request: 'launch', module: 'pytest', args: ['${file}'], cwd: '${workspaceFolder}' },
    { name: 'Python: attach (localhost:5678)', request: 'attach', connect: { host: '127.0.0.1', port: 5678 } },
  ],
  async prepare(config, ctx) {
    config.type = 'debugpy';
    config.console ??= 'internalConsole';
    config.justMyCode ??= true;
    if (config.request !== 'attach' && !config.python && !config.pythonPath) {
      const python = await projectPython(ctx).catch(() => null);
      if (python) config.python = python;
    }
    return config;
  },
});

const JS_TYPES = { node: 'pwa-node', chrome: 'pwa-chrome', msedge: 'pwa-msedge', 'pwa-node': 'pwa-node', 'pwa-chrome': 'pwa-chrome', 'pwa-msedge': 'pwa-msedge', 'node-terminal': 'node-terminal', 'pwa-extensionHost': 'pwa-extensionHost' };

defineDebugAdapter('js-debug', {
  modes: ['js-mode', 'typescript-mode', 'svelte-mode', 'vue-mode', 'astro-mode'],
  types: Object.keys(JS_TYPES),
  installed: (m) => ({ command: 'node', args: [m.bin, '0', '127.0.0.1'] }),
  server: /listening at (.+):(\d+)\s*$/m,
  install: { github: 'microsoft/vscode-js-debug', asset: { any: /^js-debug-dap-v.*\.tar\.gz$/ }, binFile: 'dapDebugServer.js' },
  templates: [
    { name: 'Node: current file', type: 'pwa-node', request: 'launch', program: '${file}', cwd: '${workspaceFolder}' },
    { name: 'Node: npm script', type: 'pwa-node', request: 'launch', runtimeExecutable: 'npm', runtimeArgs: ['run', '${prompt:npm script: }'], cwd: '${workspaceFolder}' },
    { name: 'Node: attach (localhost:9229)', type: 'pwa-node', request: 'attach', port: 9229 },
    { name: 'Chrome: launch localhost:3000', type: 'pwa-chrome', request: 'launch', url: 'http://localhost:3000', webRoot: '${workspaceFolder}' },
  ],
  prepare(config) {
    config.type = JS_TYPES[config.type] ?? 'pwa-node';
    if (config.type === 'pwa-node') {
      config.console ??= 'internalConsole';
      // Don't step into Node's own code.
      config.skipFiles ??= ['<node_internals>/**'];
    }
    return config;
  },
});

defineDebugAdapter('delve', {
  modes: ['go-mode'],
  types: ['go', 'delve'],
  command: 'dlv',
  args: ['dap', '--listen=127.0.0.1:0'],
  server: /DAP server listening at:?\s*(\S+):(\d+)/,
  install: [
    { go: 'github.com/go-delve/delve/cmd/dlv@latest', bin: 'dlv' },
    {
      github: 'go-delve/delve',
      asset: {
        'macos-aarch64': /darwin_arm64\.tar\.gz$/, 'macos-x86_64': /darwin_amd64\.tar\.gz$/,
        'linux-x86_64': /linux_amd64\.tar\.gz$/, 'linux-aarch64': /linux_arm64\.tar\.gz$/, 'windows-x86_64': /windows_amd64\.zip$/,
      },
      bin: 'dlv',
    },
  ],
  templates: [
    { name: 'Go: package', request: 'launch', mode: 'debug', program: '${fileDirname}', cwd: '${fileDirname}' },
    { name: 'Go: current file', request: 'launch', mode: 'debug', program: '${file}', cwd: '${fileDirname}' },
    { name: 'Go: test package', request: 'launch', mode: 'test', program: '${fileDirname}', cwd: '${fileDirname}' },
    { name: 'Go: attach to process', request: 'attach', mode: 'local', processId: '${prompt:Process id: }' },
  ],
  prepare(config) {
    config.type = 'go';
    if (typeof config.processId === 'string' && /^\d+$/.test(config.processId)) config.processId = Number(config.processId);
    return config;
  },
});

defineDebugAdapter('codelldb', {
  modes: C_MODES,
  types: ['lldb', 'codelldb'],
  command: 'codelldb',
  install: {
    github: 'vadimcn/codelldb',
    asset: {
      'macos-aarch64': /^codelldb-darwin-arm64\.vsix$/, 'macos-x86_64': /^codelldb-darwin-x64\.vsix$/,
      'linux-x86_64': /^codelldb-linux-x64\.vsix$/, 'linux-aarch64': /^codelldb-linux-arm64\.vsix$/, 'windows-x86_64': /^codelldb-win32-x64\.vsix$/,
    },
    bin: 'codelldb',
    executables: ['extension/adapter/', 'extension/lldb/bin/'],
  },
  priority: 1, // when installed, before lldb-dap
  templates: [
    { name: 'LLDB: launch a program', request: 'launch', program: program(), args: [], cwd: '${workspaceFolder}' },
    { name: 'LLDB: attach to process', request: 'attach', pid: '${prompt:Process id: }' },
  ],
  prepare(config) {
    config.type = 'lldb';
    if (typeof config.pid === 'string' && /^\d+$/.test(config.pid)) config.pid = Number(config.pid);
    return config;
  },
});

defineDebugAdapter('lldb-dap', {
  modes: C_MODES,
  types: ['lldb-dap', 'lldb-vscode'],
  command: ['lldb-dap', 'lldb-vscode'],
  resolve: ['xcrun', '-f', 'lldb-dap'], // macOS: it comes with Xcode's command line tools
  install: [
    { os: ['macos'], manual: 'install Xcode\'s command line tools (xcode-select --install), which include lldb-dap' },
    { manual: 'install LLVM\'s lldb, which includes lldb-dap (e.g. apt install lldb, or the LLVM release)' },
  ],
  templates: [
    { name: 'LLDB: launch a program', request: 'launch', program: program(), args: [], cwd: '${workspaceFolder}' },
    { name: 'LLDB: attach to process', request: 'attach', pid: '${prompt:Process id: }' },
  ],
  prepare(config) {
    config.type = 'lldb-dap';
    if (typeof config.pid === 'string' && /^\d+$/.test(config.pid)) config.pid = Number(config.pid);
    return config;
  },
});

defineDebugAdapter('gdb', {
  modes: C_MODES,
  types: ['gdb'],
  command: 'gdb',
  args: ['--interpreter=dap'],
  install: { manual: 'install GDB 14 or later, built with Python (e.g. apt install gdb, brew install gdb)' },
  priority: -1,
  templates: [
    { name: 'GDB: launch a program', request: 'launch', program: program(), args: [], cwd: '${workspaceFolder}', stopAtBeginningOfMainSubprogram: false },
    { name: 'GDB: attach to process', request: 'attach', pid: '${prompt:Process id: }' },
  ],
  prepare(config) {
    config.type = 'gdb';
    if (typeof config.pid === 'string' && /^\d+$/.test(config.pid)) config.pid = Number(config.pid);
    return config;
  },
});

defineDebugAdapter('netcoredbg', {
  modes: ['csharp-mode', 'fsharp-mode'],
  types: ['coreclr', 'netcoredbg'],
  command: 'netcoredbg',
  args: ['--interpreter=vscode'],
  install: {
    github: 'Samsung/netcoredbg',
    asset: {
      'macos-aarch64': /osx-arm64\.zip$/, 'linux-x86_64': /linux-amd64\.tar\.gz$/, 'linux-aarch64': /linux-arm64\.tar\.gz$/, 'windows-x86_64': /win64\.zip$/,
    },
    bin: 'netcoredbg',
  },
  templates: [
    { name: '.NET: launch a .dll', request: 'launch', program: program('Assembly to debug (.dll): '), args: [], cwd: '${workspaceFolder}', stopAtEntry: false },
    { name: '.NET: attach to process', request: 'attach', processId: '${prompt:Process id: }' },
  ],
  prepare(config) {
    config.type = 'coreclr';
    if (typeof config.processId === 'string' && /^\d+$/.test(config.processId)) config.processId = Number(config.processId);
    return config;
  },
});

defineDebugAdapter('php-debug', {
  modes: ['php-mode'],
  types: ['php'],
  installed: (m) => ({ command: 'node', args: [m.bin] }),
  install: { github: 'xdebug/vscode-php-debug', asset: { any: /^php-debug-.*\.vsix$/ }, binFile: 'phpDebug.js' },
  templates: [
    { name: 'PHP: listen for Xdebug', request: 'launch', port: 9003 },
    { name: 'PHP: current script', request: 'launch', program: '${file}', cwd: '${fileDirname}', port: 0 },
  ],
  prepare(config) {
    config.type = 'php';
    return config;
  },
});
