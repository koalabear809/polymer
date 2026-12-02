// Installing language servers into ~/.polymer/servers/<name>/.
//
// A server definition's `install` is a recipe, or a list of alternatives; the recipes are
// described in src/core/tool-install.js. Each installed server has
// <dir>/polymer-server.json: { name, method, version, bin, env }. An installed server is
// used in preference to one on PATH.

import { defvar } from '../core/registry.js';
import { createToolInstaller } from '../core/tool-install.js';

defvar('lsp-auto-install', 'ask', { doc: 'What to do when a file\'s language server isn\'t installed but Polymer can install it: "ask" (default), true (install without asking) or false (only say so). M-x lsp-install-server installs one any time.' });
defvar('lsp-servers-directory', null, { doc: 'Directory language servers are installed into (one subdirectory per server). Default: servers/ in the config directory (~/.polymer/servers/).' });

const installer = createToolInstaller({
  what: 'language server',
  directoryVar: 'lsp-servers-directory',
  subdirectory: 'servers',
  manifest: 'polymer-server.json',
  logBuffer: '*lsp install*',
  tag: 'lsp-install',
});

export const serversDirectory = installer.toolsDirectory;
export const serverDirectory = installer.toolDirectory;
export const installable = installer.installable;
export const manualInstructions = installer.manualInstructions;
export const installLabel = installer.installLabel;
export const installedServer = installer.installedTool;
export const forgetInstalled = installer.forgetInstalled;
export const installInProgress = installer.installInProgress;
export const installServer = installer.installTool;
export const uninstallServer = installer.uninstallTool;
