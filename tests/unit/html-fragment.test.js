const test = require('node:test');
const assert = require('node:assert/strict');
const { articleRoot } = require('../../src/main/html-fragment');

test('loading the reader and formatting a text excerpt need no HTML window', () => {
  require('../../src/main/app-service');
  const { plainTextExcerptFromHtml } = require('../../src/main/feed-service');
  assert.equal(plainTextExcerptFromHtml('<p>News &amp; events</p>'), 'News & events');
  assert.equal(require.cache[require.resolve('jsdom')], undefined);
});

test('article fragments are inert and do not share nodes or link state', () => {
  const a = articleRoot('<base href="https://example.org"><p id="first">First</p>');
  const b = articleRoot('<a href="/next">Next</a><script>throw Error()</script>');
  assert.equal(b.ownerDocument.defaultView, null);
  assert.equal(b.querySelector('#first'), null);
  assert.equal(b.querySelector('a').getAttribute('href'), '/next');
  assert.equal(a.querySelector('p').textContent, 'First');
});
