const test = require('node:test');
const assert = require('node:assert/strict');
const { projectEntry, MAX_ENTRY_PROJECTION_BYTES } = require('../../src/main/entry-projection');
const { JsonStore } = require('../../src/main/store');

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
