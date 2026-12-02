// node --test src/dap/launch.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonc, parseLaunchJson, contextVariables, substitute, platformConfiguration } from './launch.js';

test('JSONC: comments and trailing commas, but not inside strings', () => {
  const text = `{
    // a comment
    "url": "http://x.com/*not a comment*/", /* block */
    "list": [1, 2,],
    "s": "a // b",
  }`;
  assert.deepEqual(parseJsonc(text), { url: 'http://x.com/*not a comment*/', list: [1, 2], s: 'a // b' });
  assert.deepEqual(parseJsonc('{"q": "say \\"hi\\" // x"}'), { q: 'say "hi" // x' });
});

test('launch.json: configurations and inputs', () => {
  const { configurations, inputs } = parseLaunchJson('{"version": "0.2.0", "configurations": [{"name": "A", "type": "python"}, null], "inputs": [{"id": "x"}]}');
  assert.deepEqual(configurations, [{ name: 'A', type: 'python' }]);
  assert.deepEqual(inputs, [{ id: 'x' }]);
});

test('variables from the file and workspace', async () => {
  const ctx = contextVariables({ root: '/p/proj/', file: '/p/proj/src/main.test.py', line: 9, env: { HOME: '/h' } });
  const out = await substitute({
    program: '${file}',
    cwd: '${workspaceFolder}',
    args: ['${relativeFile}', '${fileBasenameNoExtension}', '${fileExtname}', '${relativeFileDirname}', 'line ${lineNumber}', '${env:HOME}/x', '${env:NOPE}'],
    name: '${workspaceFolderBasename}',
    nested: { dir: '${fileDirname}' },
    n: 3,
  }, ctx);
  assert.deepEqual(out, {
    program: '/p/proj/src/main.test.py',
    cwd: '/p/proj',
    args: ['src/main.test.py', 'main.test', '.py', 'src', 'line 10', '/h/x', ''],
    name: 'proj',
    nested: { dir: '/p/proj/src' },
    n: 3,
  });
});

test('interactive variables are asked once each and keep their type', async () => {
  const asked = [];
  const ask = async (kind, arg, input) => {
    asked.push([kind, arg]);
    if (kind === 'pickProcess') return 4242;
    if (kind === 'input') return input.default;
    return `<${arg}>`;
  };
  const ctx = contextVariables({ root: '/p/' });
  const out = await substitute(
    { pid: '${command:pickProcess}', a: '${prompt:Name: }', b: 'x ${prompt:Name: }', c: '${input:mode}', d: '${pickFile:Program: }' },
    ctx,
    { ask, inputs: [{ id: 'mode', type: 'promptString', default: 'fast' }] },
  );
  assert.deepEqual(out, { pid: 4242, a: '<Name: >', b: 'x <Name: >', c: 'fast', d: '<Program: >' });
  assert.deepEqual(asked, [['pickProcess', ''], ['prompt', 'Name: '], ['input', 'mode'], ['pickFile', 'Program: ']]);
});

test('unknown variables and ${file} without a file are errors', async () => {
  const ctx = contextVariables({ root: '/p/' });
  await assert.rejects(substitute('${nope}', ctx), /Unknown variable/);
  await assert.rejects(substitute('${file}', ctx), /needs a buffer visiting a file/);
  await assert.rejects(substitute('${input:x}', ctx, { ask: async () => 1 }), /no input "x"/);
});

test('platform overrides', () => {
  const c = { name: 'A', program: 'a', osx: { program: 'mac' }, windows: { program: 'a.exe' } };
  assert.deepEqual(platformConfiguration(c, 'macos'), { name: 'A', program: 'mac' });
  assert.deepEqual(platformConfiguration(c, 'windows'), { name: 'A', program: 'a.exe' });
  assert.deepEqual(platformConfiguration(c, 'linux'), { name: 'A', program: 'a' });
});
