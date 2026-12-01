; Each paragraph/heading's text is parsed with the inline grammar; fenced code with the
; language named after the fence; front matter as YAML/TOML; HTML blocks as HTML.

((inline) @injection.content
  (#set! injection.language "markdown_inline"))

(fenced_code_block
  (info_string
    (language) @injection.language)
  (code_fence_content) @injection.content)

((html_block) @injection.content
  (#set! injection.language "html"))

((minus_metadata) @injection.content
  (#set! injection.language "yaml"))

((plus_metadata) @injection.content
  (#set! injection.language "toml"))
