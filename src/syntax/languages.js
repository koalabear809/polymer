// Bundled tree-sitter languages (src/grammars). Each loads the first time it's needed.

import { defineTreesitLanguage } from './treesit.js';

const bundled = (name, modes, extra = {}) => defineTreesitLanguage(name, {
  wasm: `app:grammars/${name}/${name}.wasm`,
  highlights: `app:grammars/${name}/highlights.scm`,
  modes,
  ...extra,
});

bundled('javascript', ['js-mode']);
bundled('typescript', ['typescript-mode']);
bundled('tsx', ['typescript-mode'], { filePattern: /\.tsx$/ });
bundled('json', ['json-mode']);
bundled('css', ['css-mode']);
// <script> and <style> contents are JavaScript/TypeScript and CSS.
bundled('html', ['html-mode'], { injections: 'app:grammars/html/injections.scm' });
bundled('python', ['python-mode']);
bundled('rust', ['rust-mode']);
bundled('go', ['go-mode']);
bundled('c', ['c-mode']);
bundled('cpp', ['c++-mode']);
bundled('bash', ['sh-mode']);
bundled('lua', ['lua-mode']);
bundled('toml', ['toml-mode']);
bundled('yaml', ['yaml-mode']);
// Markdown is two grammars: the block structure, with each paragraph's inline markup (and
// each fenced code block's language) injected into it.
bundled('markdown', ['markdown-mode'], { injections: 'app:grammars/markdown/injections.scm', stackFaces: true });
bundled('markdown_inline', [], { stackFaces: true });
