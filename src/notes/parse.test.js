// node --test src/notes/parse.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseNote, toggleTaskLine, planAppend, appendText, slugify, noteName, dateString,
} from './parse.js';

test('title: first level-1 heading, else the file name', () => {
  assert.equal(parseNote('intro\n## Sub\n# Main\n# Other', '/n/x.md').title, 'Main');
  assert.equal(parseNote('no heading', '/n/sub/my-note.md').title, 'my-note');
  assert.equal(parseNote('---\ntitle: "From FM"\n---\n# H', '/n/a.md').title, 'From FM');
});

test('headings with level and line', () => {
  const { headings } = parseNote('# A\ntext\n### B ##\n');
  assert.deepEqual(headings, [{ line: 0, level: 1, text: 'A' }, { line: 2, level: 3, text: 'B' }]);
});

test('tasks: open, done, nested, ordered, due dates', () => {
  const text = [
    '- [ ] write docs',
    '  * [x] nested done',
    '1. [X] ordered',
    '- [ ] pay bill due:2026-12-05 soon',
    '- not a task',
    '- [] not a task either',
  ].join('\n');
  assert.deepEqual(parseNote(text).tasks, [
    { line: 0, done: false, text: 'write docs', due: null },
    { line: 1, done: true, text: 'nested done', due: null },
    { line: 2, done: true, text: 'ordered', due: null },
    { line: 3, done: false, text: 'pay bill soon', due: '2026-12-05' },
  ]);
});

test('tags: inline words and front matter, not headings, code or URLs', () => {
  const text = [
    '---',
    'tags: [Work, "ideas"]',
    '---',
    '# Title #heading-tag',
    'some #Project and (#paren) text',
    'see http://x.com/#frag and `#code` and #123',
  ].join('\n');
  assert.deepEqual(parseNote(text).tags, ['heading-tag', 'ideas', 'paren', 'project', 'work']);
});

test('fenced code blocks are skipped', () => {
  const text = '- [ ] real\n```js\n- [ ] fake #nottag\n# not heading\n```\n~~~\n- [ ] also fake\n~~~\n- [x] after';
  const n = parseNote(text, '/a.md');
  assert.deepEqual(n.tasks.map((t) => t.text), ['real', 'after']);
  assert.deepEqual(n.tags, []);
  assert.equal(n.title, 'a');
});

test('toggleTaskLine', () => {
  assert.equal(toggleTaskLine('- [ ] a'), '- [x] a');
  assert.equal(toggleTaskLine('  * [x] b [ ] c'), '  * [ ] b [ ] c');
  assert.equal(toggleTaskLine('3. [X] c'), '3. [ ] c');
  assert.equal(toggleTaskLine('- plain'), null);
  assert.equal(toggleTaskLine('text [ ] here'), null);
});

test('planAppend: at the end without a heading', () => {
  assert.equal(appendText('', '- a'), '- a\n');
  assert.equal(appendText('x', '- a'), 'x\n- a\n');
  assert.equal(appendText('x\n', '- a'), 'x\n- a\n');
});

test('planAppend: under an existing heading', () => {
  const text = '# Inbox\n\n## 2026-11-30\n\n- old\n\n## 2026-12-01\n\n- one\n\n## 2026-12-02\n- later\n';
  assert.equal(
    appendText(text, '- two', { underHeading: '## 2026-12-01' }),
    '# Inbox\n\n## 2026-11-30\n\n- old\n\n## 2026-12-01\n\n- one\n- two\n\n## 2026-12-02\n- later\n',
  );
  // The last section, without a final newline.
  assert.equal(appendText('## d\n\n- one', '- two', { underHeading: '## d' }), '## d\n\n- one\n- two\n');
  // An empty section.
  assert.equal(appendText('## d\n\n## e\n', '- x', { underHeading: '## d' }), '## d\n\n- x\n\n## e\n');
  assert.equal(appendText('## d', '- x', { underHeading: '## d' }), '## d\n\n- x\n');
});

test('planAppend: a missing heading is added at the end', () => {
  assert.equal(appendText('', '- a', { underHeading: '## d' }), '## d\n\n- a\n');
  assert.equal(appendText('# Inbox\n', '- a', { underHeading: '## d' }), '# Inbox\n\n## d\n\n- a\n');
  assert.equal(appendText('# Inbox\n\n', '- a', { underHeading: '## d' }), '# Inbox\n\n## d\n\n- a\n');
  assert.equal(appendText('# Inbox', '- a', { underHeading: '## d' }), '# Inbox\n\n## d\n\n- a\n');
});

test('planAppend: a heading inside a code fence does not count', () => {
  const text = '```\n## d\n```\n';
  assert.equal(appendText(text, '- a', { underHeading: '## d' }), '```\n## d\n```\n\n## d\n\n- a\n');
});

test('planAppend returns an insertion point', () => {
  const { at, insert } = planAppend('## d\n\n- one\n\n## e\n', '- two', { underHeading: '## d' });
  assert.equal(at, 12);
  assert.equal(insert, '- two\n');
});

test('slugify, noteName, dateString', () => {
  assert.equal(slugify('My Big Idea!'), 'my-big-idea');
  assert.equal(slugify('Café déjà vu'), 'cafe-deja-vu');
  assert.equal(slugify('!!!'), 'note');
  assert.equal(noteName('/a/b/daily/2026-12-01.md'), '2026-12-01');
  assert.equal(dateString(new Date(2026, 11, 1)), '2026-12-01');
});
