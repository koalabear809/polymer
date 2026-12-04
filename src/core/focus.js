// Keyboard focus target for buffers (the hidden input element). Kept separate to avoid
// import cycles between windows and input handling.

let target = null;

export function setFocusTarget(el) { target = el; }

export function focusInput() {
  if (target && document.activeElement !== target) target.focus({ preventScroll: true });
}

// Views whose text the mouse selects natively (buffer.selectableText, e.g. the Markdown
// viewer) keep focus off the input while a selection is being made or is showing:
// focusing the input would clear it.
let selecting = false;

export function setSelectingText(on) { selecting = on; }

/** True while the user is selecting text in a view, or has text selected there. */
export function textSelectionActive() {
  if (selecting) return true;
  const s = document.getSelection?.();
  return !!s && !s.isCollapsed && !target?.contains(s.anchorNode);
}
