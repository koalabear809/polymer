; Block structure (tree-sitter-markdown). Inline markup (emphasis, code spans, links) comes
; from the markdown_inline grammar, injected into each (inline) node: see injections.scm.
; Based on the queries in tree-sitter-markdown and nvim-treesitter.

(atx_heading (atx_h1_marker)) @markup.heading.1
(atx_heading (atx_h2_marker)) @markup.heading.2
(atx_heading (atx_h3_marker)) @markup.heading.3
(atx_heading (atx_h4_marker)) @markup.heading.4
(atx_heading (atx_h5_marker)) @markup.heading.5
(atx_heading (atx_h6_marker)) @markup.heading.6
(setext_heading (setext_h1_underline)) @markup.heading.1
(setext_heading (setext_h2_underline)) @markup.heading.2

[
  (atx_h1_marker)
  (atx_h2_marker)
  (atx_h3_marker)
  (atx_h4_marker)
  (atx_h5_marker)
  (atx_h6_marker)
  (setext_h1_underline)
  (setext_h2_underline)
] @markup.heading.marker

(block_quote) @markup.quote
[
  (block_quote_marker)
  (block_continuation)
] @markup.quote.marker

[
  (list_marker_plus)
  (list_marker_minus)
  (list_marker_star)
  (list_marker_dot)
  (list_marker_parenthesis)
] @markup.list

(task_list_marker_unchecked) @markup.list.unchecked
(task_list_marker_checked) @markup.list.checked
(list_item (task_list_marker_checked) (paragraph) @markup.list.done)

(thematic_break) @markup.rule

[
  (indented_code_block)
  (fenced_code_block)
] @markup.codeblock

(fenced_code_block_delimiter) @markup.codeblock.delimiter
(info_string) @markup.codeblock.language

(pipe_table_header (pipe_table_cell) @markup.table.header)
[
  (pipe_table_delimiter_row)
  (pipe_table_align_left)
  (pipe_table_align_right)
] @markup.table.delimiter
(pipe_table_header "|" @markup.table.delimiter)
(pipe_table_row "|" @markup.table.delimiter)
(pipe_table_delimiter_row "|" @markup.table.delimiter)

(link_reference_definition (link_label) @markup.link.label)
(link_destination) @markup.link.url
(link_title) @string

[
  (minus_metadata)
  (plus_metadata)
] @markup.frontmatter

(html_block) @markup.html.block

(backslash_escape) @string.escape
[
  (entity_reference)
  (numeric_character_reference)
] @string.special
