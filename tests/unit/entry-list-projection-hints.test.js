const test = require('node:test');
const assert = require('node:assert/strict');
const { entryListProjectionHints } = require('../../src/main/entry-query-shared');

test('plain multilingual summaries keep their excerpt and short-content classification', () => {
  const summary = '  中文、English、日本語、العربية\n\t与 emoji 🚀  ';
  const hints = entryListProjectionHints({
    type: 'articles', summary, text: '短正文', body: [{ t: 'p', zh: '短正文' }]
  });
  assert.deepEqual(hints, {
    bodyExpected: true,
    listExcerpt: '中文、English、日本語、العربية 与 emoji 🚀',
    listHasSubstantialContent: false
  });
});

test('HTML summaries still decode entities and strip markup', () => {
  const hints = entryListProjectionHints({
    type: 'articles',
    summary: '<p>Apple &amp; 测试&nbsp;<strong>日本語</strong> العربية</p>',
    text: 'Short body'
  });
  assert.equal(hints.listExcerpt, 'Apple & 测试 日本語 العربية');
  assert.equal(hints.listHasSubstantialContent, false);
});

test('substantial content threshold still uses readable length across text and blocks', () => {
  const short = entryListProjectionHints({ text: '文'.repeat(499) });
  const exact = entryListProjectionHints({ text: '文'.repeat(500) });
  const split = entryListProjectionHints({
    body: [{ t: 'p', zh: '文'.repeat(250) }, { t: 'p', zh: '文'.repeat(250) }]
  });
  const markupOnly = entryListProjectionHints({
    body: [{ t: 'p', html: `<span data-note="${'x'.repeat(600)}">short</span>` }]
  });
  const alreadyFull = entryListProjectionHints({ text: '文'.repeat(500), fullTextStatus: 'full' });
  assert.equal(short.listHasSubstantialContent, false);
  assert.equal(exact.listHasSubstantialContent, true);
  assert.equal(split.listHasSubstantialContent, true);
  assert.equal(markupOnly.listHasSubstantialContent, false);
  assert.equal(alreadyFull.listHasSubstantialContent, false);
});
