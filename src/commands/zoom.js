// Buffer zoom, like Emacs's text-scale-mode: each buffer has its own text size.
// Buffers that draw themselves (Markdown views, images, web pages) set
// `buffer.onTextScale(steps)` (0 resets) and are zoomed their own way.

import { defcommand, setLocal, killLocal, addHook, runHooks } from '../core/registry.js';
import { currentBuffer } from '../core/buffer.js';
import { defineKey } from '../core/keymap.js';
import { scheduleRedisplay } from '../core/redisplay.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { isMac } from '../core/clipboard.js';
import { textScale, textScaleAmount, TEXT_SCALE_MIN, TEXT_SCALE_MAX } from '../core/view.js';

/** Zoom `buf` by `steps` (negative: smaller; 0: back to the default size). */
function zoomBuffer(buf, steps) {
  if (buf.onTextScale) return buf.onTextScale(steps);
  if (buf.customRenderer) throw new PolymerError('user-error', "This buffer can't be zoomed");
  if (steps) {
    const amount = Math.max(TEXT_SCALE_MIN, Math.min(TEXT_SCALE_MAX, textScaleAmount(buf) + steps));
    setLocal('text-scale-mode-amount', amount, buf);
  } else {
    killLocal('text-scale-mode-amount', buf);
  }
  runHooks('text-scale-mode-hook', buf);
  scheduleRedisplay();
  message('Text size %d%%', Math.round(textScale(buf) * 100));
}

defcommand('text-scale-increase', { doc: 'Zoom in: make this buffer\'s text larger.' }, () => zoomBuffer(currentBuffer(), 1));
defcommand('text-scale-decrease', { doc: 'Zoom out: make this buffer\'s text smaller.' }, () => zoomBuffer(currentBuffer(), -1));
defcommand('text-scale-reset', { doc: 'Show this buffer\'s text at its default size.' }, () => zoomBuffer(currentBuffer(), 0));

// C-wheel zooms the window's buffer. Trackpads send many small deltas, so they add up to a step.
const WHEEL_STEP_PX = 40;
let wheelPx = 0;
addHook('mouse-wheel-zoom-hook', function textScaleWheel(win, e) {
  if (Math.sign(e.deltaY) !== Math.sign(wheelPx)) wheelPx = 0;
  wheelPx += e.deltaY;
  // A mouse wheel reporting lines rather than pixels is one step per notch.
  if (e.deltaMode === 0 && Math.abs(wheelPx) < WHEEL_STEP_PX) return;
  const steps = wheelPx < 0 ? 1 : -1;
  wheelPx = 0;
  zoomBuffer(win.buffer, steps);
});

const mod = isMac ? 's-' : 'C-';
const zoomKeys = {
  [`${mod}=`]: 'text-scale-increase',
  [`${mod}+`]: 'text-scale-increase',
  [`${mod}-`]: 'text-scale-decrease',
  [`${mod}0`]: 'text-scale-reset',
};
defineKey({ keymaps: 'global' }, zoomKeys);
// Terminals send every other key to the program.
defineKey({ keymaps: 'term-raw-map', states: 'insert' }, zoomKeys);

defineKey({ keymaps: 'global', states: ['normal', 'visual'], prefix: 'SPC' }, {
  't =': 'text-scale-increase',
  't +': 'text-scale-increase',
  't -': 'text-scale-decrease',
  't 0': 'text-scale-reset',
});
