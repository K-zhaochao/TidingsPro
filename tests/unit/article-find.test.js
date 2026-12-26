const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { collect } = require('../../renderer/article-find');

test('find traverses inline elements while preserving block boundaries and skipping hidden UI', (t) => {
  const dom = new JSDOM('<p>Hello <strong>one</strong> <a href="#">two</a>!</p><p>Three</p>' +
    '<button>two</button><span hidden>two</span><p>A<br>B</p>');
  t.after(() => dom.window.close());
  const find = (needle) => collect(dom.window.document.body, needle);
  assert.equal(find('one two').rangeAt(0).toString(), 'one two');
  assert.equal(find('two').length, 1);
  assert.equal(find('!three').length, 0);
  assert.equal(find('AB').length, 0);
  assert.equal(find('two').rangeAt(1), null);
});

test('normalization preserves original Unicode range offsets and tolerates replaced DOM', (t) => {
  const dom = new JSDOM('<p>İstanbul ﬃ 你好 ＵＳＢ e\u0301 world</p>');
  t.after(() => dom.window.close());
  const root = dom.window.document.body;
  for (const [query, source] of [['i', 'İ'], ['ffi', 'ﬃ'], ['你好 usb É', '你好 ＵＳＢ e\u0301'], ['world', 'world']]) {
    assert.equal(collect(root, query).rangeAt(0).toString(), source);
  }
  const old = collect(root, 'world');
  root.replaceChildren();
  assert.equal(old.rangeAt(0), null);
});

test('high-frequency search counts every occurrence without creating a DOM range for every match', (t) => {
  const dom = new JSDOM('<p>' + 'ab'.repeat(150000) + '</p>');
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const original = document.createRange.bind(document);
  let ranges = 0;
  document.createRange = () => { ranges++; return original(); };
  const result = collect(document.body, 'A');
  assert.equal(result.length, 150000);
  assert.equal(ranges, 0);
  assert.equal(result.rangeAt(result.length - 1).startOffset, 299998);
  assert.equal(ranges, 1);
});
