const test = require('node:test');
const assert = require('node:assert/strict');
const { projectEntry, entryMetadata, DEFERRED_ENTRY_FIELDS, MAX_ENTRY_PROJECTION_BYTES } = require('../../src/main/entry-projection');
const { JsonStore } = require('../../src/main/store');
const { entryListProjectionHints, textExcerpt } = require('../../src/main/entry-query-shared');

test('metadata copies exclude exactly the deferred payload fields and leave their source intact', () => {
  const metadata = { id: 'id', title: 'Title', custom: { property: true }, ['__proto__']: 'own field' };
  const deferred = Object.fromEntries(DEFERRED_ENTRY_FIELDS.map((key) => [key, ['payload']]));
  const source = { ...metadata, ...deferred };
  assert.deepEqual(entryMetadata(source), metadata);
  assert.deepEqual(source, { ...metadata, ...deferred });
  assert.deepEqual(projectEntry(source), projectEntry({ ...source }, null, { inPlace: true }));
});

test('short excerpts normalize complete words even across long whitespace runs', () => {
  const space = '\n \u00a0\t\u3000'.repeat(2000);
  const items = [
    '', space, '标题' + space, space + '小镇' + space + '湿地',
    'x'.repeat(140) + space, 'x'.repeat(140) + space + 'end',
    'a '.repeat(10000), '你好\n世界\t'.repeat(10000)
  ];
  for (const text of items) {
    const clean = text.replace(/\s+/g, ' ').trim();
    const expected = clean.length > 140 ? clean.slice(0, 139) + '…' : clean;
    assert.equal(textExcerpt(text), expected);
    assert.equal(entryListProjectionHints({ text, fullTextStatus: 'full' }).listExcerpt, expected);
  }
  assert.equal(textExcerpt('文字', 0), '');
  assert.equal(textExcerpt('文字', NaN), '文字');
});

test('feed and reading-list previews never split an emoji at the truncation boundary', () => {
  const feed = require('../../src/main/feed-service');
  for (const len of [80, 140]) {
    const title = '中'.repeat(len - 2);
    const text = title + '🌿' + '文'.repeat(10000);
    assert.equal(feed.textExcerpt(text, len), title + '…');
    assert.equal(textExcerpt(text, len + 1), title + '🌿…');
  }
  const summary = '中'.repeat(138) + '🌿' + '文'.repeat(10000);
  assert.equal(projectEntry({ id: 'one', summary }).listExcerpt, '中'.repeat(138) + '…');
});

test('in-place projection keeps the same bounded hints as the default projection', () => {
  const entry = {
    id: 'entry-1', feedId: 'feed-1', type: 'articles', title: 'Article',
    link: 'https://example.com/article', summary: '<p>A useful excerpt.</p>',
    text: 'A useful excerpt. This is the article body.',
    contentHtml: '<p>A useful excerpt. This is the article body.</p>',
    body: [{ t: 'p', zh: 'A useful excerpt. This is the article body.' }],
    imageUrl: 'https://example.com/image.png',
    aiSummary: 'Saved summary', translations: { en: { title: 'Translation' } }
  };
  const source = structuredClone(entry);
  const expected = projectEntry(entry);
  assert.deepEqual(entry, source);

  const actual = projectEntry(entry, null, { inPlace: true });
  assert.equal(actual, entry);
  assert.deepEqual(actual, expected);
  assert.match(actual.listExcerpt, /A useful excerpt/);
  assert.equal(actual.__tidingsHasContent, true);
  assert.equal(actual.body, undefined);
  assert.equal(actual.aiSummary, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(actual)) <= MAX_ENTRY_PROJECTION_BYTES);
});

test('store compaction preserves the minimal fallback and leaves oversized identities intact on failure', () => {
  const store = { entryPersistence: { worker: { queryEntryPayload() {} } } };
  const entry = {
    id: 'entry-2', feedId: 'feed-2', title: 'Article', text: 'Body',
    opaqueMetadata: 'x'.repeat(32 * 1024)
  };
  const expected = projectEntry(entry);
  JsonStore.prototype.compactPersistedEntries.call(store, [entry]);
  assert.deepEqual(entry, expected);
  assert.equal(entry.opaqueMetadata, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= MAX_ENTRY_PROJECTION_BYTES);

  const oversized = {
    id: 'i'.repeat(1500), feedId: 'f'.repeat(1500),
    accountId: 'a'.repeat(1500), remoteId: 'r'.repeat(1500), text: 'Durable text'
  };
  const original = structuredClone(oversized);
  assert.throws(() => JsonStore.prototype.compactPersistedEntries.call(store, [oversized]), {
    code: 'ENTRY_PROJECTION_IDENTITY_TOO_LARGE'
  });
  assert.deepEqual(oversized, original);
});
