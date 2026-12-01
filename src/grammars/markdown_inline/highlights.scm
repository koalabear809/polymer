; Inline markup (tree-sitter-markdown-inline), injected into markdown's (inline) nodes.
; Based on the queries in tree-sitter-markdown and nvim-treesitter.

(emphasis) @markup.italic
(strong_emphasis) @markup.strong
(strikethrough) @markup.strikethrough

(code_span) @markup.raw
(code_span_delimiter) @markup.raw.delimiter

[
  (link_text)
  (image_description)
] @markup.link.label

(link_label) @markup.link.label

[
  (link_destination)
  (uri_autolink)
  (email_autolink)
] @markup.link.url

(link_title) @string

[
  (emphasis_delimiter)
] @markup.delimiter

(image
  [
    "!"
    "["
    "]"
    "("
    ")"
  ] @markup.link.delimiter)

(inline_link
  [
    "["
    "]"
    "("
    ")"
  ] @markup.link.delimiter)

(full_reference_link
  [
    "["
    "]"
  ] @markup.link.delimiter)

(collapsed_reference_link
  [
    "["
    "]"
  ] @markup.link.delimiter)

(shortcut_link
  [
    "["
    "]"
  ] @markup.link.delimiter)

(html_tag) @markup.html

[
  (backslash_escape)
  (hard_line_break)
] @string.escape

[
  (entity_reference)
  (numeric_character_reference)
] @string.special
