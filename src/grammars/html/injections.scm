; Languages inside HTML (and the modes derived from html-mode: Svelte, Vue, Astro).

; <script lang="ts"> (Svelte, Vue) and the like: the language the attribute names.
((script_element
  (start_tag
    (attribute
      (attribute_name) @_attr
      (quoted_attribute_value (attribute_value) @injection.language)))
  (raw_text) @injection.content)
  (#eq? @_attr "lang"))

; Any other <script> is JavaScript (type="module" included).
((script_element
  (start_tag) @_start
  (raw_text) @injection.content)
  (#not-match? @_start "lang[ \t]*=")
  (#set! injection.language "javascript"))

((style_element
  (raw_text) @injection.content)
  (#set! injection.language "css"))
