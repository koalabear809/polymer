# Polymer

A buffer-centric, Emacs-like environment built on Tauri, with vim keys,
general.el-style keybindings, helm-style completion, and a live, redefinable
JavaScript runtime. See [PLAN.md](PLAN.md) for the design and roadmap.

## Installing

Download the latest build for your system from the
[Releases page](https://github.com/koalabear809/polymer/releases/latest):

| System | File |
|---|---|
| macOS, Apple Silicon (M1 and later) | `Polymer_<version>_aarch64.dmg` |
| macOS, Intel | `Polymer_<version>_x64.dmg` |
| Windows | `Polymer_<version>_x64-setup.exe` (or the `.msi`) |
| Linux | `Polymer_<version>_amd64.AppImage` (`chmod +x` it) or the `.deb` |

The builds aren't code-signed, so the first launch needs one extra step:

- **macOS:** drag Polymer to Applications, then run `xattr -cr /Applications/Polymer.app`
  once in a terminal (or right-click → Open). It's needed once per install.
- **Windows:** in the SmartScreen dialog choose *More info* → *Run anyway*.
- **Linux:** none.

Polymer checks for updates a few seconds after starting and asks before installing; run
`SPC h u` (`M-x check-for-updates`) to check yourself. Maintainers: see
[RELEASING.md](RELEASING.md).

## Running from source

Requires Rust and the Tauri CLI (`cargo install tauri-cli --version "^2" --locked`).

```sh
cd src-tauri
cargo tauri dev
```

The frontend in `src/` is plain ES modules with no build step. `cargo tauri dev`
serves it straight from disk and reloads the window when files change. `SPC q r`
also reloads it from inside the app.

## Configuration

Polymer reads `~/.polymer/` (or `$POLYMER_CONFIG_DIR`):

```
~/.polymer/
  init.js                  evaluated at startup
  packages/<name>/         one directory per package
    package.json           optional: description, version, main, dependencies
    index.js
    data/                  the package's own files (packageDataDir('<name>'))
  var/state.json           recent files and histories (written automatically)
```

- `SPC f i` opens `init.js` (from a template if it doesn't exist; nothing is written until
  you save). `SPC h r r` re-runs it.
- Files run as modules with `module`, `exports`, `require`, `load`, `__filename` and
  `__dirname` in scope, plus every Polymer global. `require` is async:
  `const util = await require('./util.js')` or `await require('my-package')`.
- `await usePackage('name', { init() {}, config(exports) {} })` loads a package use-package
  style; a failing package is reported and the rest of `init.js` keeps going.
- `M-x create-package` scaffolds a package, `SPC h p` lists packages (load, reload, open),
  `SPC h r p` reloads one after editing. `SPC e b` in a file buffer evaluates it as a module.
- Start with `POLYMER_NO_INIT=1` (or `-q`) to skip `init.js`.

Options are variables: set them in `init.js` with `setq('name', value)`. `SPC h v`
(`describe-variable`) lists every option with its documentation and current value; agents
find the same through the MCP tools `list_options` and `describe_option`.

## Syntax (tree-sitter)

Buffers in a language with a bundled grammar get `treesit-mode` (shown as `TS` in the mode
line): incremental parsing and highlighting of the visible lines. Bundled: JavaScript,
TypeScript, TSX, JSON, CSS, HTML, Python, Rust, Go, C, C++, Bash, Lua, TOML, YAML,
Markdown (`src/grammars/`; each loads the first time it's needed). `<script>` and `<style>`
in HTML (and Svelte, Vue, Astro) are highlighted as JavaScript/TypeScript (`lang="ts"`) and CSS.

Grammars for Java, Kotlin, Scala, Ruby, PHP, C#, Swift, Haskell, OCaml, Elixir, Julia, R,
Zig, Make and Svelte aren't bundled (they're large) but can be installed: visiting such a
file asks once whether to (`treesit-auto-install`: `'ask'`, `true` or `false`), and
`SPC h t g` (`M-x treesit-install-grammar`) installs any; `treesit-update-grammar` and
`treesit-uninstall-grammar` too. They're downloaded from npm (checked against the registry's
sha512) or GitHub releases (checked against GitHub's sha256) into `~/.polymer/grammars/`
(`treesit-grammars-directory`); output goes to `*treesit install*`. A package can add one with
`defineTreesitGrammarSource(name, { modes, npm, wasm })` (see `src/syntax/grammars.js`).

- Text objects: `if`/`af` function, `ic`/`ac` class (struct, impl, interface, enum, trait),
  `ia`/`aa` argument or parameter. Motions: `]f` `[f` `]c` `[c`.
- `SPC h t i` shows the node at point, `SPC h t e` the whole tree; `SPC t h` toggles highlighting.
- Add a language from a package:
  ```js
  defineTreesitLanguage('zig', {
    wasm: __dirname + 'tree-sitter-zig.wasm',
    highlights: __dirname + 'highlights.scm',
    injections: __dirname + 'injections.scm', // optional: embedded languages
    modes: ['zig-mode'],
  })
  ```

## Completion

While you type in insert state, completions pop up under the cursor (like Emacs's
company-mode). By default they're words from the buffer, nearest first, and from other
buffers in the same mode.

- `C-n`/`C-p` (or the arrows) move, `RET` inserts, `TAB` inserts the part all candidates
  share (or cycles), `M-1`…`M-9` pick a visible one, `C-g` closes. `C-n` in insert state
  completes on demand. Typed letters filter fuzzily (`completion-match-style`).
- Options: `completion-idle-delay` (ms; `null` turns automatic popups off),
  `completion-minimum-prefix-length`, `completion-tooltip-limit`, `completion-show-doc`,
  `global-completion-mode`; `M-x completion-mode` toggles it per buffer.
- Backends are tried in the order of `completion-backends` (set it buffer-locally in a
  mode's hook). Define your own:
  ```js
  defineCompletionBackend('emoji', {
    prefix: (buf, pos) => /:(w*)$/.exec(buf.getText(buf.lineStart(buf.lineAt(pos)), pos))?.[1] ?? null,
    minPrefix: 0,
    candidates: ({ prefix, signal }) => [{ label: 'smile', insertText: '😄', annotation: 'emoji' }],
    // optional: match ('fuzzy' | 'prefix' | false), doc(cand), insert(cand, ctx), postInsert(cand, ctx)
  })
  addHook('markdown-mode-hook', (b) => setLocal('completion-backends', ['emoji', 'completion-dabbrev'], b))
  ```
  Candidates may be returned as a promise, and as `{ items, incomplete: true }` to be asked
  again as the prefix grows.

## Language servers (LSP)

Visiting a file starts its language server (if it's installed and on your PATH) for the
file's project and turns on `lsp-mode` (`LSP` in the mode line). One server serves every
buffer of its project. Servers are known for ~40 languages: TypeScript/JavaScript
(`typescript-language-server`), Python (`basedpyright`, `pyright`, `pylsp`), Rust
(`rust-analyzer`), Go (`gopls`), C/C++ (`clangd`), Lua, Bash, JSON/CSS/HTML
(`vscode-langservers-extracted`), YAML, TOML (`taplo`), Markdown (`marksman`), Java, Kotlin,
Scala, Ruby, PHP, C#, F#, Swift, Zig, Haskell, OCaml, Elixir, Erlang, Dart, Clojure, Nix,
Terraform, Elm, Svelte, Vue, Astro, Dockerfile, SQL, LaTeX, CMake, Gleam, Julia, R, Perl,
GraphQL and Protobuf. `M-x lsp-describe-servers` lists them with how each installs and
whether it is; the first available one for a mode wins.

Servers that aren't installed can be installed by Polymer into `~/.polymer/servers/<name>/`
(`lsp-servers-directory`). Visiting a file whose server is missing asks once whether to
install it (`lsp-auto-install`: `'ask'`, `true` or `false`); `SPC l w i` (`M-x
lsp-install-server`) installs any, `SPC l w u` (`lsp-update-server`) reinstalls the latest,
`SPC l w x` (`lsp-uninstall-server`) removes one. A server Polymer installed is used in preference to
one on PATH. Installs use npm, pip (a virtualenv), `go install`, `cargo install`, gem,
`dotnet tool`, rustup, or a release download from GitHub (checked against its sha256 when
GitHub publishes one), so the matching tool (Node.js, Python, Go, ...) must be on PATH;
output goes to `*lsp install*`. A few servers can only be installed by hand (jdtls,
sourcekit-lsp, terraform-ls, ...): `lsp-install-server` says how.

- Diagnostics are underlined, with the line's first message at its end; the message at
  point shows in the echo area. `] d` / `[ d` move between them, `SPC l e l` lists them all.
- Completion comes from the server as you type (before the word completion), with
  documentation beside the popup; auto-imports are applied.
- `g d` definition, `g D` declaration, `g r` references, `g I` implementation (`C-o` comes
  back), `K` documentation (again: in `*Help*`); signatures show while typing arguments.
- `SPC l` is the LSP leader (in visual state, format and code actions use the selection):

  | Keys | | Keys | |
  |---|---|---|---|
  | `a` | code actions | `g d` `g D` | definition, declaration |
  | `r` | rename | `g r` `g i` `g t` | references, implementation, type definition |
  | `f` | format | `g s` `g S` | symbols in the file / project |
  | `o` | organize imports | `e l` `e n` `e p` | list / next / previous diagnostic |
  | `h` | documentation | `w s` `w r` `w q` | start / restart / shut down the server |
  | `k` | signature | `w d` `w l` `w a` | session info, server log, all servers |
  | `H` | highlight the symbol's occurrences | `w i` `w u` `w x` | install / update / uninstall a server |
  | `s` `S` | symbols in the file / project | `T d` `T e` `T s` | toggle inline diagnostics, echoed diagnostic, signature help |
  | `d` `R` | definition, references | `T f` `T p` `T a` | toggle format on save, progress, auto start |
  | `n` `p` | next / previous diagnostic | `T m` | toggle `lsp-mode` in this buffer |
  | `l` | start a server here | | |
- Options: `lsp-auto-start`, `lsp-format-on-save`, `lsp-diagnostics-inline`,
  `lsp-diagnostics-inline-severity`, `lsp-diagnostics-echo`, `lsp-signature-help`,
  `lsp-progress` (what servers are busy with, in the echo area), `lsp-server-settings`,
  `lsp-disabled-servers`, `lsp-root-function`, `lsp-log-io`.
- `M-x lsp` in a buffer without a known server asks for the command to run. To add or
  change a server for good:
  ```js
  defineLanguageServer('my-ls', {
    modes: ['my-mode'],
    command: 'my-language-server', args: ['--stdio'],
    rootMarkers: ['my.toml'],        // the project root: nearest directory with one (else git)
    settings: { my: { lint: true } }, // answers workspace/configuration
    install: { npm: ['my-language-server'], bin: 'my-language-server' }, // see src/core/tool-install.js
    priority: 10,                     // beats the built-in ones for the same mode
  })
  setq('lsp-server-settings', { 'rust-analyzer': { 'rust-analyzer': { check: { command: 'clippy' } } } })
  ```

## Debugging (DAP)

`SPC d d` (`M-x dap-debug`) starts debugging: pick a launch configuration from the project's
`.vscode/launch.json`, your own templates, or the templates of the buffer's debug adapters
("Python: current file", "Go: test package", "Node: attach (localhost:9229)", ...). Debug
adapters are known for Python (`debugpy`), JavaScript/TypeScript (`js-debug`, VS Code's),
Go (`delve`), C/C++/Rust/Zig/Swift (`codelldb`, `lldb-dap`, `gdb`), C#/F# (`netcoredbg`)
and PHP (`php-debug`, with Xdebug). `M-x dap-describe-adapters` lists them with how each
installs and whether it is.

Like language servers, adapters that aren't installed can be installed by Polymer, into
`~/.polymer/debug-adapters/<name>/` (`dap-adapters-directory`). Starting a debug session
whose adapter is missing, or setting the first breakpoint in a file whose language has none,
asks whether to install it (`dap-auto-install`: `'ask'`, `true` or `false`). `SPC d a i`
(`M-x dap-install-adapter`) installs any, `SPC d a u` updates and `SPC d a x` removes one.
Installs use pip (debugpy, in a virtualenv), `go install` (delve), or a release download
from GitHub checked against its sha256 (js-debug, delve, CodeLLDB, netcoredbg, php-debug);
js-debug and php-debug run with Node.js. lldb-dap comes with Xcode's command line tools on
macOS, and gdb (14 or later) is installed by hand. Output goes to `*dap install*`.

- Breakpoints: `F9` or `SPC d b b` toggles one on the line, or click the gutter's sign
  column. `SPC d b c` makes it conditional, `SPC d b h` a hit count, `SPC d b l` a log
  point (`{expr}` in the message is filled in), `SPC d b e` disables it; `SPC d b x`
  chooses which exceptions stop. They move with edits and are kept between sessions.
- While debugging: `F5` / `SPC d c` continue (with no session, `F5` starts the last one),
  `F10` / `SPC d n` next, `F11` / `SPC d i` step in, `S-F11` / `SPC d o` step out, `F6` /
  `SPC d p` pause, `S-F5` / `SPC d q` stop, `SPC d R` restart, `SPC d C` run to the cursor.
  (The stepping keys apply only while a session runs; terminals keep their function keys.)
- Where the program stopped is highlighted, with `▶` in the gutter. `SPC d k` / `SPC d j`
  go up and down the stack, `SPC d f` and `SPC d t` choose a frame or thread.
- The debug sidebar (`SPC d u`) shows threads, the call stack, variables (`TAB` opens one,
  `E` sets its value), watches (`SPC d w` or `A` adds one) and breakpoints (`D` removes one).
- `*dap-repl*` (`SPC d r`) has the program's output and a prompt: `RET` evaluates an
  expression in the selected frame (with completion, if the adapter offers it). `SPC d v`
  shows the value of the expression at point (or the selection), `SPC d e` asks for one.
- Programs that want a terminal (`"console": "integratedTerminal"`) get a terminal buffer.
- Options: `dap-auto-show-ui`, `dap-auto-show-repl`, `dap-focus-on-stop`, `dap-sign-column`,
  `dap-debug-templates`, `dap-disabled-adapters`, `dap-request-timeout`.
- launch.json's `${file}`, `${workspaceFolder}`, `${input:...}`, `${command:pickProcess}`
  and the other common variables work, as do `osx`/`linux`/`windows` sections and
  `debugServer` (connect to an adapter you started). `preLaunchTask` isn't run. Your own
  configurations, and adapters:
  ```js
  defineDebugTemplate('Server', { type: 'debugpy', request: 'launch', module: 'myapp', args: ['--dev'], cwd: '${workspaceFolder}' })
  defineDebugAdapter('my-dbg', {
    modes: ['my-mode'], types: ['my'],          // launch configuration types it handles
    command: 'my-debug-adapter', args: [],      // speaks DAP on stdin/stdout
    // server: /listening on (\S+):(\d+)/,     // or: it listens on a port it prints
    install: { github: 'me/my-dbg', asset: { any: /my-dbg\.tar\.gz$/ } },
    templates: [{ name: 'My: current file', request: 'launch', program: '${file}' }],
  })
  ```

## Markdown

Markdown buffers are highlighted with tree-sitter: headings by level, emphasis, code spans,
links, lists and task boxes, quotes and tables, and fenced code in its own language.

`SPC m v` (`markdown-view`) shows the document rendered, for reading: proportional text,
sized headings, tables, images from local files and highlighted code. `SPC m v` or `e`
goes back to the source at the same place. `SPC m p` (`markdown-preview`) shows it beside
the source instead, re-rendering as you type and following the cursor.

In the viewer: `j`/`k` scroll, `C-d`/`C-u` half a page, `gg`/`G` top/bottom, `]]`/`[[`
next/previous heading, `o` jump to a heading, `TAB`/`S-TAB` select a link and `RET`
follows it (or click it: web links open in your browser, Markdown files in the viewer),
`+`/`-`/`0` text size, `q` quit. Options: `markdown-view-font-size`,
`markdown-view-font-family`, `markdown-view-max-width`, `markdown-preview-follow`.

Raw HTML in documents is filtered (no scripts, styles, frames or forms), and remote images
are shown as links (the app only loads local images).

## Web browser

`SPC o w` (`browse`) opens a web page in a window: a URL, a local port (`3000`), or words to
search for. `SPC o p` (`browser-preview`) shows your app's development server beside the
code (again to reload it).

In a browser buffer: `o` go to a URL, `O` in a new buffer, `r` reload, `H`/`L`
back/forward, `j`/`k`, `C-d`/`C-u`, `gg`/`G` scroll, `i` to give the page the whole
keyboard, `ESC` to come back (twice quickly if the page uses `ESC` itself), `y` copy the
URL, `x` open in the system browser, `+`/`-`/`0` zoom, `q` quit. Options: `browser-preview-url`,
`browser-search-url`, `browser-scroll-step`. For one project's server:

```js
setq('browser-preview-url', 'http://localhost:5173');
```

On macOS your keybindings keep working after clicking in a page. While a text field there
has the focus you type into it, `ESC` leaves, and `C-` and `Cmd` chords still reach the
editor (except `Cmd-C`/`X`/`V`/`A`/`Z`). On Windows a clicked page keeps the keyboard
until `ESC`.

Each page is a native webview (WebKit on macOS, WebView2 on Windows) laid over its window,
so any site loads, including ones that refuse to be framed. Pages can't call Polymer's
backend. Limits:

- macOS and Windows only. On Linux, URLs open in the system browser.
- The page is hidden while which-key or a completion popup would overlap it.
- One buffer has one page: if two windows show it, the selected one gets it.
- Links that ask for a new window open in the same one, so sign-in popups may not work.
- No downloads, tabs or `file:` URLs. The web inspector (`M-x browser-devtools`) is only in
  debug builds.

## Terminals

`SPC o t` opens a terminal (your login shell, in the buffer's directory); `SPC o T` in
another window; `SPC b t` lists terminals. Built on `portable-pty` (ConPTY on Windows) and
`alacritty_terminal`, rendered by Polymer's own view.

- Insert state sends every key to the program. `ESC` (or `C-\ C-n`) enters **copy mode**:
  the whole scrollback becomes text for vim motions, `/` search, `v`/`V` and `y`; dragging
  the mouse selects too. `p` pastes into the terminal; `i` or `a` returns to the prompt.
  In full-screen programs (vim, htop, less) `ESC` goes to the program
  (`term-escape-passthrough-in-fullscreen`); `C-\ ESC` always sends `ESC`.
  The mouse wheel scrolls history (or sends arrows in full-screen programs).
- Shells run in the backend, so `SPC q r` (reload) re-attaches to them.
- Options: `term-shell`, `term-shell-args`; hooks: `term-mode-hook`, `term-exit-hook`,
  `term-bell-hook`. Add keys that work while the terminal has focus to `term-raw-map`.

## Perspectives

Named workspaces with their own buffer list and window layout (like perspective.el).
You start in `main`; the mode line shows `[name]` once there are several.

- `SPC TAB TAB` switch (type a new name to create), `SPC TAB n` new, `SPC TAB d` delete
  (also kills buffers only it had), `SPC TAB r` rename, `SPC TAB 1`..`9`, `SPC TAB [` `]`
- `SPC TAB a` / `x` add or remove a buffer. `SPC b b` shows this perspective's buffers
  first and the rest under "Other perspectives".
- `SPC TAB s` / `l` save or load the current perspective; `SPC TAB S` / `L` a whole
  session; `SPC TAB R` loads the session saved automatically on quit. Files go to
  `var/perspectives/`. File buffers keep their path and cursor, terminals their directory
  (a fresh shell starts there), text buffers like `*scratch*` their contents.
- Packages can save their own buffers with `defineBufferSerializer(kind, { serialize, restore })`.

## Git

`SPC g g` opens a magit-style status buffer for the current buffer's repository. It's
plain text, so vim motions and search work; commands act on the line at point.

- `TAB` expand a file's diff (or collapse a section), `RET` open the file at that line
  (or show a commit/stash), `g j` / `g k` (or `C-j` / `C-k`) jump between items
- `s` / `u` / `x` stage, unstage, discard the section, file or **hunk** at point;
  `S` / `U` stage or unstage everything; `g r` refresh; `$` the git process log
- Menus (pause for which-key): `c` commit (`c c`, `c a` amend, `c e` extend),
  `P` push, `F` pull, `f` fetch, `b` branch (`b b` checkout, `b c` create, `b k` delete),
  `l` log, `z` stash (`z z`, `z p`, `z a`, `z k`)
- The commit buffer: `C-c C-c` or `ZZ` commits, `C-c C-k` or `ZQ` cancels
- From any file: `SPC g S` / `SPC g U` stage or unstage it, `SPC g L` its history,
  `SPC g l` the log, `SPC g c` commit, `SPC g b` checkout, `SPC g p` push
- Commit graph (`SPC g G`, or `l g` in status): every branch as coloured lanes with
  merge curves, branch and tag labels, date, author and hash. Uncommitted changes show
  above HEAD. `RET` shows the commit, `a` toggles all branches / HEAD only, `g r` refreshes

## Agents (ACP)

`SPC a a` opens Claude Code for the current project (via
`npx @agentclientprotocol/claude-agent-acp`; needs Node.js and a Claude login: run `claude` in
a terminal and `/login` once). Any ACP agent can be added with `defineAgent`.

- Type after `❯`; `RET` (insert state) or `C-j` adds a newline, and `C-c C-c` (or `RET` in normal state) sends.
  Mention files with `@path`. `C-c C-k` cancels, `C-c m` switches mode (e.g. plan),
  `C-c n` new conversation, `C-c /` slash commands (or type `/` at the start of the input
  to complete them). `RET` on a tool line opens its file.
  The input is ordinary text for vim: `o`/`O` open lines, `dd`, `yy`, `cc`, `p`, `u` and
  motions work on it (the transcript above stays read-only).
- The agent reads files through your buffers (it sees unsaved edits) and writes through
  them too (each edit is one undo step, then saved). Its shell commands run as processes
  whose output shows under the tool call. Permission requests appear as a helm prompt.
- When the agent asks you something (Claude Code's AskUserQuestion, or an MCP server's
  form), the question and its options appear above the `❯`, one question at a time, and
  the prompt becomes the answer in your own words ("Other", or a note to the option you
  pick). `↑`/`↓` (`C-p`/`C-n`) choose, `TAB` checks a box, `M-1`…`M-9` pick by number,
  `RET` goes to the next question and submits after the last, `S-TAB` goes back,
  `C-c C-c` submits now and `C-c C-k` skips. Clicking an option picks it. A message you
  had started comes back afterwards, and the answers are kept in the transcript.
- Replies are shown as formatted Markdown (headings, lists, highlighted code, and styled
  grid tables; `agent-render-markdown` false shows the raw text). Agent buffers use a
  readable proportional font by default while keeping code blocks, inline code, the
  prompt area, tool calls/output, and diffs monospaced. Customize typography in `init.js` with
  `setAgentFont({ family, size, lineHeight, codeFamily, codeSize, codeLineHeight, tableFamily, tableSize, inputFamily, headingFamily })`
  (or `setq('agent-font', ...)`; presets `'prose'`, `'serif'`, and `'mono'` are supported,
  or run `M-x agent-set-font`). Set `setq('agent-table-style', 'box')` (or
  `M-x agent-toggle-table-style`) to switch between the default styled UI grid tables
  (`'ui'`) and classic monospace box-drawing tables (`'box'`). Images the agent sends,
  image tool results and `![](local/file.png)` references are shown inline (remote images
  aren't loaded).
- The header line shows `agent-header-fields`, in order: any of `model`, `effort`, `mode`,
  `tokens`, `context` (context window used / size) and `cost` (the session's total, as the
  agent reports it). E.g. `setq('agent-header-fields', ['model', 'effort', 'context', 'cost'])`.
- Paste an image (a screenshot, say) into the input to send it with your message: it is
  attached as `[image #1]` with a preview above the input; delete that text to drop it.
- From any file: `SPC a f` adds `@file` (and the selected lines) to the agent's input.
- Drag files from your file manager onto the agent's window to add them to the input as
  `@file` mentions (`@"path with spaces"`); images are attached like pasted ones. Files
  dropped on any other window open there (directories in dired).
- Conversations are saved as Markdown in `.polymer/agent/` under the agent's directory
  (`<start time>-<agent>.md`; tool calls with diffs and output, plans). `SPC a t` opens the
  current one, `SPC a T` browses them. Options: `agent-save-transcripts`,
  `agent-transcript-directory`.

## MCP server (agents controlling the editor)

Polymer runs an MCP server on `127.0.0.1` (streamable HTTP, random bearer token). Agents
started with `SPC a a` are connected to it automatically. Tools:

| Tool | |
|---|---|
| `list_buffers`, `get_buffer_text` | open buffers and their text, including unsaved edits |
| `get_editor_state` | current buffer, file, cursor, and the selection |
| `open_file` | show a file (at a line) in another window |
| `show_message` | a message in the echo area |
| `list_commands`, `run_command` | run commands in `mcp-commands` or defined with `{ mcp: true }` |
| `list_options`, `describe_option` | search configuration options: name, value, documentation, how to set |
| `eval_js` | evaluate JavaScript in the editor; asks you each time (`mcp-allow-eval`) |

MCP options (set in `init.js`):

```js
setq('mcp-allow-eval', true)          // eval_js runs without asking ("ask" is the default; false disables it)
setq('mcp-allow-all-commands', true)  // run_command may run any command, not only mcp-commands
setq('mcp-commands', [...getVar('mcp-commands'), 'git-log'])
setq('mcp-server-enabled', false)     // no MCP server at all
```

Add tools with `defineMcpTool(name, { description, inputSchema, handler })`.
`SPC h M` shows the URL and token for connecting other MCP clients.

## Themes

`SPC t t` (`load-theme`) picks a theme, previewing each as you move; the choice is
remembered. Bundled dark themes: Gruvbox Dark (default), Gruvbox Dark Hard, Tokyo Night,
Catppuccin Mocha, Nord, One Dark, Andromeda. Light: Gruvbox Light, Solarized Light,
Catppuccin Latte, One Light, GitHub Light. A theme sets the CSS variables in
`src/style.css` (UI, `--syn-*` syntax colors, `--term-0`..`--term-15`).

Themes are files, one per theme, named after it. Polymer copies the bundled ones into
`~/.polymer/themes/` (`custom-theme-directory`) at startup: all of them the first time,
and later any new in an update (a bundled theme whose file you deleted stays deleted).
Edit them or add your own there; saving a file in that directory reloads the themes
(`theme-reload-on-save`), or run `M-x reload-themes`. A file there replaces the bundled
theme with the same name, and deleting a file removes its theme on the next reload.

```js
// ~/.polymer/themes/my-theme.js
module.exports = {
  label: 'My Theme',
  base: 'gruvbox-dark',                // optional: start from another theme
  ui: { bg: '#1c1c1c', accent: '#7aa2f7' },
  syn: { keyword: '#ff79c6', variable: '#e0e0e0' },
  term: { 0: '#1c1c1c' },              // all 16 colors as an array, or some indexes
  colors: { '--region': '#333' },      // any CSS variable directly
};
```

`SPC h v custom-theme-directory` lists every key. Commands: `find-theme-file` opens a theme's file,
copying a bundled one there first. `install-default-themes` copies back bundled themes
that are missing.

The API: `defineTheme(name, spec)`, `loadTheme(name)`, `getTheme(name)`, `themeList()`,
`currentTheme()`, `themeColor('--bg')`, `loadThemeFile(path)`, `loadThemes()`,
`themeDirectory()`, `installDefaultThemes()`, and `after-load-theme-hook`, which is called
with the theme's name. In `init.js`:

```js
setq('theme', 'andromeda')                  // overrides the remembered choice
defineTheme('my-dark', { base: 'nord', ui: { bg: '#1c1c1c' } })
addHook('after-load-theme-hook', (name) => message('Theme: %s', name))
```

## Windows

Drag the divider between windows to resize them (double-click evens them out), or use
`C-w +` `C-w -` `C-w >` `C-w <` with counts, `C-w _` / `C-w |` to maximize, `C-w =` to
balance (also under `SPC w`).

## Notes

Notes and TODOs are plain Markdown files in `~/.polymer/notes/` (set `notes-directory`,
`~` works), so any other editor can read or change them. Polymer adds capture, an index
and a dashboard; there is no database.

- A **TODO** is any task line (`- [ ] text` / `- [x] text`) in any note. Add `due:2026-12-05`
  to sort and highlight it. The **title** is the first `# heading`; **tags** are `#words`
  or a front-matter line `tags: [a, b]`.
- `SPC n n` captures a line into `inbox.md` under today's `## YYYY-MM-DD` heading,
  `SPC n t` a TODO, `SPC n c` a multi-line note in a buffer (`C-c C-c` or `ZZ` saves it as a
  new note titled by its first line, `C-c C-k` or `ZQ` cancels). If the inbox is open in a
  buffer, the capture goes into that buffer, so unsaved edits are kept.
- `SPC n N` new note, `SPC n f` find one by title, `SPC n j` today's daily note
  (`daily/YYYY-MM-DD.md`), `SPC n i` the inbox.
- `SPC n d` shows the dashboard in a sidebar (right side; `notes-sidebar-side`);
  `SPC n D` opens it as the buffer `*Notes Dashboard*`. It lists the inbox, open TODOs
  by file (overdue first), recent notes and tags. `RET` opens, `x` checks or unchecks the
  task at point, `a` / `t` capture, `n` new note, `/` find, `g r` refreshes, `q` quits.
  It refreshes after changes made in Polymer, but not for edits made by other programs
  (press `g r`).
- Options: `notes-directory`, `notes-inbox-file`, `notes-daily-directory`,
  `notes-sidebar-side`, `notes-sidebar-width`, `notes-dashboard-recent-count`,
  `notes-capture-include-location` (add a link to where you were). From `init.js`:
  `notesDirectory()`, `await scanNotes()`, `await appendToNote(path, text)`.

## Sidebars

A sidebar is a window along the left or right edge of the frame, as tall as the frame,
that only ever shows its own buffer (`delete-other-windows` keeps it). The file tree
(`SPC f t`) is one. Packages make their own, such as dashboards, from a render function.
Polymer handles the buffer, keeps the cursor on the same item across refreshes, and
gives it `sidebar-mode` keys: `RET` (or double-click) acts on the item, `g r` refreshes,
and `q` hides the sidebar.

```js
defineSidebar('projects', {
  side: 'right',                       // or 'left'
  width: 260,                          // px (default: sidebar-width)
  title: 'Projects',                   // the buffer is *Projects*
  render: async () => [                // one item per line; may be async
    { text: 'Projects', face: 'sidebar-heading' },
    ...myProjects().map((p) => ({
      text: `  ${p.name}`,
      key: p.name,                     // keeps the cursor here across refreshes
      col: 2,                          // cursor column on the line
      faces: [{ from: 2, to: 2 + p.name.length, face: 'sidebar-item' }],
      action: () => openProject(p),    // RET / double-click
      data: p,                         // sidebarItemAtPoint().data
    })),
  ],
  mode: 'projects-mode',               // optional: a mode derived from sidebar-mode, for more keys
})
toggleSidebar('projects')              // showSidebar / hideSidebar / focusSidebar
refreshSidebar('projects')             // render again after the data changes
```

`createSidebar(id, buffer, { side, width })` puts a buffer you manage yourself in a
sidebar, and `splitFrame(side, buffer, px)` is the window primitive underneath.

## Layout

```
src/                  frontend (plain JS, no bundler)
  main.js             boot
  core/               registry, keymaps, command loop, buffers, windows, helm, ...
  commands/           built-in commands, help, default key bindings
  vim/                vim layer (motions, operators, text objects, ex, search)
  syntax/             tree-sitter integration
  completion/         in-buffer completion (popup and backends)
  terminal/           terminal buffers (frontend)
  themes/             theme API; builtin/ holds the bundled theme files
  persp/              perspectives
  git/                git interface
  agent/              ACP client and agent buffers
  lsp/                language server client
  dap/                debug adapter client (sessions, breakpoints, the debug sidebar)
  mcp/                the editor's MCP tools
  grammars/           bundled tree-sitter grammars and highlight queries
  vendor/             vendored third-party modules (web-tree-sitter)
src-tauri/            Rust backend (files, processes, terminals, MCP server)
```

## Trying it out

- `SPC` leader key; pause for which-key
- Code buffers: the bracket matching the one at the cursor is highlighted (`show-paren-mode`);
  typing `(` `[` `{` or a quote inserts its partner, typing the partner steps over it, and `DEL`
  in an empty pair deletes both (`electric-pair-mode`). `RET` indents the new line for the code
  above it (one level in after an open bracket, or a `:` in Python; back out after `return`),
  `RET` between brackets puts the closer on its own line, a `}` typed at the start of a line
  lines up with its opener, `TAB` in the indentation moves the line to its column, and `o`/`O`
  indent the same way (`electric-indent-mode`). The indentation width (`indent-width`) follows
  the language's convention, or the file's own indentation (`indent-guess`); `:set sw=2` sets it.
  Toggle each with `SPC t p` (highlighting), `SPC t a` (auto-closing pairs) and `SPC t i`
  (indentation), or set them in `init.js`: `setq('electric-pair-mode', false)`.
- Vim: motions (`w b e ge W B E`, `f t F T ; ,`, `0 ^ $ g_`, `gg G`, `{ }`, `%`, `H M L`),
  operators (`d c y > < = g~ gu gU`) with counts and text objects
  (`iw aw iW aW i" a" i' a' i( a( i[ a[ i{ a{ i< a< ip ap`), `x X s S C D Y p P r ~ J gJ`,
  visual (`v V C-v`, block `I`/`A`), registers (`"a`, `"A`, `"0`-`"9`, `"_`, `"+`), `.` repeat,
  `u`/`C-r` (a whole change undoes at once), macros (`qa` … `q` records, `@a` / `3@a` plays,
  `@@` again, `@:` last ex command, `Q` last recording, `qA` appends; a macro stops at the first
  motion or command that fails, or on `C-g`, and undoes as one change), marks (`m` `` ` `` `'`), `C-o`/`C-i`, `R`, `gi`, `gv`,
  `zz zt zb`, `C-d C-u C-f C-b C-e C-y`
- Comments: `Cmd-/` (`C-/` on Windows and Linux) comments or uncomments the selected lines
  or the current line; `gc` is the vim operator (`gcc`, `gcip`, `3gcc`)
- Search: `/` `?` (incremental), `n` `N` `*` `#`; `Esc` or `:noh` clears highlights
- Ex: `:w :q :wq :x :qa :e file :sp :vs :b name :bd`, `:%s/a/b/g`, `:g/pat/d`, `:%norm A;`, `:%norm @a`,
  `:sort`, `:set ts=2 rnu`, `:reg`, `:marks`, `:js 1 + 2`, `:mode rust`
- `SPC f f` opens **dired** on the current file's directory (cursor on the file); opening any
  directory does too. It's plain text, so all vim motions and `/` search work. `RET` opens
  a file in this window (or moves into a directory), `-` or `DEL` goes up a directory, `m` / `u` /
  `U` mark, `d` flags and `x` deletes flagged, `D` delete, `R` rename/move, `C` copy,
  `o` / `O` new file / directory, `g r` refresh, `g h` hidden files. With a visual
  selection (`V`), `m` `u` `d` `D` `R` `C` act on every selected entry.
- **Images** (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG) open as pictures from find-file,
  dired or `:e`: `+`/`-` zoom, `0` fit, `1` actual size, `r`/`R` rotate, `n`/`p` next or
  previous image in the directory, `h j k l` pan (wheel scrolls, `C-wheel` zooms), `g r`
  reload. Other file types can open their own way with `defineFileHandler`.
- `SPC f d` find file: `RET` opens a file, or a directory in dired; `TAB` enters a
  directory (on a file it shows actions); `C-l` or `DEL` at a `/` goes up;
  `SPC f s` / `Cmd-S` save, `SPC f S` save as, `SPC f r` recent files, `SPC b r` revert
- `M-x` / `SPC :` run a command; `SPC e l` / `SPC e b` evaluate line / buffer as JavaScript
- System clipboard: `y` copies to it (deletes too, unless `vim-clipboard` is false). On
  Windows and Linux, `C-v` pastes in insert state; `C-S-v` pastes in any state and
  `C-S-c` copies a visual selection. On macOS, Cmd-V / Cmd-C.
- `SPC h f` / `SPC h v` / `SPC h k` describe a function / variable / key
- **Zoom** a buffer's text: `Cmd-=` / `Cmd--` / `Cmd-0` on macOS, `C-=` / `C--` / `C-0`
  elsewhere (also in terminals), `C-wheel`, or `SPC t =` / `SPC t -` / `SPC t 0`. Each buffer
  has its own zoom, shown in its mode line; Markdown views, images and web pages zoom too.
  To start every buffer larger: `setDefault('text-scale-mode-amount', 2)`.
- `SPC b R` (`rename-buffer`) renames the current buffer (its file keeps its name)
- `SPC b b` switch buffers; in helm: `C-j`/`C-k` move, `TAB` actions, `C-SPC` mark,
  `C-z` preview, `Esc` for normal state (`j`/`k`, `gg`/`G`), `C-g` quit
- `SPC w v` / `SPC w s` split; `C-w h/j/k/l` move between windows

## License

MIT; see [LICENSE](LICENSE). Bundled third-party code: [THIRD-PARTY.md](THIRD-PARTY.md).
