// node --test src/browser/url.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl } from './url.js';

const url = (s) => normalizeUrl(s, 'https://search.test/?q=%s');

test('URLs are kept as they are', () => {
  assert.equal(url('https://example.com/a?b#c'), 'https://example.com/a?b#c');
  assert.equal(url('  http://localhost:3000 '), 'http://localhost:3000');
  assert.equal(url('about:blank'), 'about:blank');
});

test('development servers', () => {
  assert.equal(url('3000'), 'http://localhost:3000');
  assert.equal(url(':5173/admin'), 'http://localhost:5173/admin');
  assert.equal(url('localhost:8080/x'), 'http://localhost:8080/x');
  assert.equal(url('0.0.0.0:8000'), 'http://localhost:8000');
  assert.equal(url('127.0.0.1'), 'http://127.0.0.1');
  assert.equal(url('192.168.1.20:3000'), 'http://192.168.1.20:3000');
  assert.equal(url('[::1]:3000'), 'http://[::1]:3000');
  assert.equal(url('mymac.local:3000'), 'http://mymac.local:3000');
});

test('host names get https', () => {
  assert.equal(url('example.com'), 'https://example.com');
  assert.equal(url('docs.rs/tauri/latest'), 'https://docs.rs/tauri/latest');
  assert.equal(url('devbox:9000'), 'https://devbox:9000');
});

test('anything else is a search', () => {
  assert.equal(url('tauri webview'), 'https://search.test/?q=tauri%20webview');
  assert.equal(url('polymer'), 'https://search.test/?q=polymer');
  assert.equal(url('a $& b'), 'https://search.test/?q=a%20%24%26%20b');
});

test('other schemes are refused', () => {
  assert.throws(() => url('file:///etc/passwd'), /file: URLs/);
  assert.throws(() => url('javascript:alert(1)'), /javascript: URLs/);
  assert.throws(() => url(''), /No URL/);
});
