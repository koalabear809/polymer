; Svelte (an installed grammar, see src/syntax/grammars.js). Polymer's own injections,
; used instead of the grammar's, which are written for Neovim: there a catch-all rule
; making every <script>/<style> body JavaScript is overridden by later ones, but here
; overlapping injections would all apply. The <script>/<style> rules are HTML's
; (src/grammars/html/injections.scm, listed before this file).

; {expressions}, on:click={...} and {#if ...} conditions are JavaScript.
((svelte_raw_text) @injection.content
  (#set! injection.language "javascript"))
