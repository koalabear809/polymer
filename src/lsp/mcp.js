// Read-only MCP tools backed by Polymer's Language Server Protocol clients.
//
// Tools registered:
//   lsp_diagnostics   compiler/typechecker diagnostics for a file or workspace
//   lsp_definition    definition / declaration / typeDefinition / implementation at a position
//   lsp_references    all references to the symbol at a position
//   lsp_hover         inferred type signature and documentation at a position
//   lsp_symbols       document outline (by path) or workspace symbol search (by query)
//
// When a file's language server is not running yet, it starts on demand. If the server
// isn't installed but Polymer can install it, the user is prompted inline inside the
// calling agent buffer (like a permission prompt) instead of opening a Helm buffer.

import { defineMcpTool, resolveMcpAgentBuffer } from '../mcp/mcp.js';
import { askAgentBufferChoice } from '../agent/agent.js';
import { expandFileName } from '../core/files.js';
import {
  lspDiagnosticsFor,
  lspLocationsFor,
  lspHoverFor,
  lspDocumentSymbolsFor,
  lspWorkspaceSymbolsFor,
} from './lsp.js';

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required });

const DEFINITION_METHODS = {
  definition: 'textDocument/definition',
  declaration: 'textDocument/declaration',
  typeDefinition: 'textDocument/typeDefinition',
  type_definition: 'textDocument/typeDefinition',
  implementation: 'textDocument/implementation',
};

const COLD_START_NOTE = 'Language server was just started and may still be indexing; re-run if results look incomplete.';

/** Build the in-buffer install prompt options for a missing language server. */
export function lspInstallChoiceSpec(agentLabel, candidate, { mode, installLabel } = {}) {
  const via = installLabel || 'Polymer installer';
  return {
    title: 'Install LSP server',
    prompt: `${agentLabel} wants to use ${candidate.name} (${mode || 'this file'}), which is not installed yet.\nInstall via ${via}?`,
    options: [
      { value: 'install', label: `Install ${candidate.name}`, description: via },
      { value: 'no', label: 'Not now', description: 'Skip this request' },
      { value: 'never', label: "Don't ask again this session", description: 'Skip for this session' },
    ],
    kind: 'lsp-install',
    notifyMessage: `%s wants to install ${candidate.name} in %s`,
    waitingLabel: `Waiting to install ${candidate.name}`,
    summaryLabel: `LSP install (${candidate.name})`,
    cancelText: `Cancelled LSP install: ${candidate.name}`,
  };
}

function resolveContext(context, path) {
  const provisionalAgent = resolveMcpAgentBuffer(context, path);
  const cwd = provisionalAgent?.agent?.cwd ?? null;
  const fullPath = path ? expandFileName(path, cwd || undefined) : null;
  const agentBuf = resolveMcpAgentBuffer(context, fullPath ?? path);
  const promptInstall = agentBuf
    ? async (candidate, info) => {
        const spec = lspInstallChoiceSpec(agentBuf.agent.label, candidate, info);
        return (await askAgentBufferChoice(agentBuf, spec)) ?? 'no';
      }
    : async () => 'no';
  return { cwd: agentBuf?.agent?.cwd ?? cwd, promptInstall };
}

function withColdStartNote(res) {
  if (!res?.coldStarted) return res;
  return { ...res, note: COLD_START_NOTE };
}

defineMcpTool('lsp_diagnostics', {
  description: 'Get language server diagnostics (errors, warnings, info, hints) for a file or across active LSP servers. Prefer this after edits to check compiler/type errors quickly without a full build. Starts the file\'s LSP server automatically when `path` is provided.',
  inputSchema: schema({
    path: str('File path (absolute, or relative to the agent workspace). Starts the LSP server on demand. Omit to return diagnostics across all active LSP servers.'),
    severity: str('Maximum severity to include: "error", "warning", "info", or "hint" (default: all).'),
    limit: int('Maximum number of diagnostics to return (default: 100).'),
  }),
  handler: async ({ path, severity, limit }, context) => {
    const { cwd, promptInstall } = resolveContext(context, path);
    return withColdStartNote(await lspDiagnosticsFor({ path, cwd, severity, limit, promptInstall }));
  },
});

defineMcpTool('lsp_definition', {
  description: 'Find the semantic definition (or declaration, typeDefinition, implementation) of a symbol using the language server — prefer over grep for overloaded/common names, imports, or traits/interfaces. Starts the LSP server automatically. Pass `symbol` (with optional `line`) instead of counting `column` characters.',
  inputSchema: schema({
    path: str('File path (absolute, or relative to the agent workspace).'),
    line: int('1-based line number (optional if `symbol` is given; searched ±5 lines if slightly off).'),
    symbol: str('Exact identifier name on/near `line` (recommended instead of `column`).'),
    column: int('1-based column number (optional when `symbol` is provided).'),
    kind: str('Lookup kind: "definition" (default), "declaration", "typeDefinition", or "implementation".'),
    limit: int('Maximum number of locations to return (default: 50).'),
  }, ['path']),
  handler: async ({ path, line, column, symbol, kind = 'definition', limit }, context) => {
    const method = DEFINITION_METHODS[kind];
    if (!method) throw new Error(`Unknown kind "${kind}". Expected one of: definition, declaration, typeDefinition, implementation.`);
    const { cwd, promptInstall } = resolveContext(context, path);
    return withColdStartNote(await lspLocationsFor(path, line, column, method, { cwd, symbol, promptInstall, limit }));
  },
});

defineMcpTool('lsp_references', {
  description: 'Find all semantic references/call sites of a symbol across the project using the language server — prefer over grep to avoid false positives on common names. Starts the LSP server automatically. Pass `symbol` (with optional `line`) instead of counting `column` characters.',
  inputSchema: schema({
    path: str('File path (absolute, or relative to the agent workspace).'),
    line: int('1-based line number (optional if `symbol` is given; searched ±5 lines if slightly off).'),
    symbol: str('Exact identifier name on/near `line` (recommended instead of `column`).'),
    column: int('1-based column number (optional when `symbol` is provided).'),
    includeDeclaration: bool('Include the symbol\'s own declaration (default: true).'),
    limit: int('Maximum number of references to return (default: 50).'),
  }, ['path']),
  handler: async ({ path, line, column, symbol, includeDeclaration = true, limit }, context) => {
    const { cwd, promptInstall } = resolveContext(context, path);
    return withColdStartNote(await lspLocationsFor(path, line, column, 'textDocument/references', {
      cwd,
      symbol,
      promptInstall,
      extra: { context: { includeDeclaration: includeDeclaration !== false } },
      limit,
    }));
  },
});

defineMcpTool('lsp_hover', {
  description: 'Get inferred type signature and documentation for a symbol via the language server without manually tracing imports/generics. Starts the LSP server automatically. Pass `symbol` (with optional `line`) instead of counting `column` characters.',
  inputSchema: schema({
    path: str('File path (absolute, or relative to the agent workspace).'),
    line: int('1-based line number (optional if `symbol` is given; searched ±5 lines if slightly off).'),
    symbol: str('Exact identifier name on/near `line` (recommended instead of `column`).'),
    column: int('1-based column number (optional when `symbol` is provided).'),
  }, ['path']),
  handler: async ({ path, line, column, symbol }, context) => {
    const { cwd, promptInstall } = resolveContext(context, path);
    return withColdStartNote(await lspHoverFor(path, line, column, { cwd, symbol, promptInstall }));
  },
});

defineMcpTool('lsp_symbols', {
  description: 'Get a compact symbol outline of a file (when `path` is given without `query` — prefer before reading a large file) or search symbols across the whole workspace (when `query` is given; pass `path` to any source file in the project if no LSP server is running yet).',
  inputSchema: schema({
    path: str('File path for document outline, or a project file path to start the right language server for a workspace query.'),
    query: str('Workspace symbol search query. Omit to get the document symbol outline of `path`.'),
    limit: int('Maximum number of symbols to return (default: 200 for document outline, 50 for workspace search).'),
  }),
  handler: async ({ path, query, limit }, context) => {
    const { cwd, promptInstall } = resolveContext(context, path);
    if (query !== undefined && query !== null && String(query) !== '') {
      return withColdStartNote(await lspWorkspaceSymbolsFor(String(query), { path, cwd, promptInstall, limit }));
    }
    if (!path) throw new Error('Provide `path` for document symbols or `query` for workspace symbols.');
    return withColdStartNote(await lspDocumentSymbolsFor(path, { cwd, promptInstall, limit }));
  },
});
