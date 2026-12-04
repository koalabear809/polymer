// Keyboard macros: q{register} records, q stops, @{register} plays, @@ plays the last one
// again, @: repeats the last ex command and Q replays the last recording.
//
// A macro is the keys typed, kept in a register as text (see macro-keys.js). What is typed
// into a prompt (/, :) is recorded as the line entered; other pickers (M-x, find file)
// ask again when the macro runs. Playing stops at the first command that fails (so 100@a
// stops at the end of the buffer), or on C-g.

import { defcommand, addHook, getVarOr, setq } from '../core/registry.js';
import { readChar, keyText, thisCommandKeysString, executeKeys, feedKeys, replayingKeys } from '../core/command-loop.js';
import { currentBuffer } from '../core/buffer.js';
import { message } from '../core/echo.js';
import { PolymerError } from '../core/errors.js';
import { scheduleRedisplay } from '../core/redisplay.js';
import { getRegister, setRegister } from './registers.js';
import { prefix } from './core.js';
import { executeEx } from './ex.js';
import { encodeMacro, decodeMacro } from './macro-keys.js';

const userError = (msg) => new PolymerError('user-error', msg);

let recording = null; // { register, items }
let lastRecorded = null;
let lastPlayed = null;

/** The register being recorded into, or null. */
export const recordingMacro = () => recording?.register ?? null;

addHook('user-input-hook', function vimMacroInput(item) {
  recording?.items.push(item);
});

addHook('read-string-hook', function vimMacroLine(value, initial) {
  if (!recording || replayingKeys()) return;
  if (value === null) { recording.items.push('ESC'); return; }
  let text = value;
  if (value.startsWith(initial)) text = value.slice(initial.length);
  else recording.items.push('C-u');
  if (text) recording.items.push({ text });
  recording.items.push('RET');
});

addHook('completion-after-insert-hook', function vimMacroCompletion({ buffer, deleted, text }) {
  if (!recording || replayingKeys() || buffer !== currentBuffer()) return;
  for (let i = 0; i < deleted; i++) recording.items.push('DEL');
  if (text) recording.items.push({ text });
});

/** A register's keys: those recorded, or read from its text if it was yanked or edited. */
const keysOf = (value) => value.keys ?? decodeMacro(value.text);

async function stopRecording() {
  const { register, items } = recording;
  recording = null;
  // The keys that ran this command aren't part of the macro.
  if (!replayingKeys()) items.splice(items.length - thisCommandKeysString().split(' ').filter(Boolean).length);
  const name = register.toLowerCase();
  const previous = register !== name ? await getRegister(name) : null; // qA appends
  const keys = previous ? [...keysOf(previous), ...items] : items;
  setRegister(name, { text: encodeMacro(keys), type: 'char', keys });
  lastRecorded = name;
  message('Recorded @%s', name);
  scheduleRedisplay();
}

defcommand('vim-record-macro', { doc: 'Record a macro into a register (q{a-z}; A-Z appends); q again stops.' }, async () => {
  if (recording) return stopRecording();
  const register = keyText(await readChar('q'));
  if (!/^[a-zA-Z0-9"]$/.test(register)) throw userError(`Invalid macro register: ${register}`);
  recording = { register, items: [] };
  message('Recording @%s', register);
  scheduleRedisplay();
});

async function playRegister(name, times) {
  if (name === ':') {
    const last = await getRegister(':');
    if (!last) throw userError('No previous ex command');
    lastPlayed = name;
    for (let i = 0; i < times; i++) await executeEx(last.text);
    return;
  }
  if (!/^[a-zA-Z0-9".\-+*]$/.test(name)) throw userError(`Invalid macro register: ${name}`);
  const value = await getRegister(name);
  if (!value?.text) throw userError(`Register ${name} is empty`);
  lastPlayed = name.toLowerCase();
  prefix.count = null;
  prefix.register = null;
  const keys = keysOf(value);
  // Inside a replay the keys simply come next; otherwise run them.
  if (!feedKeys(keys, times)) await executeKeys(keys, { times, macro: true });
}

defcommand('vim-execute-macro', { doc: 'Play the macro in a register [count] times (@{register}; @@ again, @: last ex command).' }, async () => {
  const times = prefix.count ?? 1;
  let name = keyText(await readChar('@'));
  if (name === '@') {
    if (!lastPlayed) throw userError('No previously used register');
    name = lastPlayed;
  }
  return playRegister(name, times);
});

defcommand('vim-replay-last-macro', { doc: 'Play the last recorded macro [count] times (Q).' }, () => {
  if (!lastRecorded) throw userError('No recorded macro');
  return playRegister(lastRecorded, prefix.count ?? 1);
});

function macroModeLine(win, buf) {
  return recording && buf === currentBuffer() ? `recording @${recording.register}` : '';
}
setq('mode-line-segments', [...getVarOr('mode-line-segments', [], null).filter((f) => f.name !== 'macroModeLine'), macroModeLine], null);
