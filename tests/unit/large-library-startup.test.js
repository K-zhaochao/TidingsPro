const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { EntryStateDb } = require('../../src/main/entry-state-db');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');
const { JsonStore } = require('../../src/main/store');
const { TidingsService } = require('../../src/main/app-service');

function fixture(id, content) {
  return {
    id,
    feedId: 'feed-a',
    title: `Article ${id}`,
    link: `https://example.com/${id}`,
    publishedAt: '2026-09-24T10:00:00.000Z',
    type: 'articles',
    text: content,
    body: [{ t: 'p', zh: content }],
    contentHtml: `<article>${content}</article>`,
    summary: 'A short feed summary',
    aiSummary: `AI summary for ${id}`,
    translations: { English: { title: `Translated ${id}`, paragraphs: ['Translated paragraph'] } },
    read: false,
    starred: false
  };
}

function withDatabase(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-large-library-startup-'));
  const db = new EntryStateDb(dir);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

test('startup summaries leave long article payloads on disk and retrieve them on demand', (t) => {
  const db = withDatabase(t);
  const longText = 'Long source paragraph. '.repeat(25_000);
  const source = [fixture('long-a', longText), fixture('long-b', longText)];
  db.upsertEntries(source);

  const summaries = db.loadEntries([], { lightweight: true });
  assert.deepEqual(summaries.map((entry) => entry.id), ['long-a', 'long-b']);
  assert.equal(summaries.every((entry) => entry.__tidingsDeferredPayload === true), true);
  assert.ok(
    Buffer.byteLength(JSON.stringify(summaries)) * 10 < Buffer.byteLength(JSON.stringify(source)),
    'startup must not transfer the long article payload to Main'
  );
  assert.deepEqual(db.getEntry('long-a'), source[0]);
  assert.deepEqual(db.getEntry('long-b'), source[1]);
});

test('writing a startup summary preserves original article and generated content', (t) => {
  const db = withDatabase(t);
  const source = fixture('preserve', 'Original article that must survive a read-state write.');
  db.upsertEntries([source]);

  const summary = db.loadEntries([], { lightweight: true })[0];
  db.upsertEntries([{ ...summary, read: true, starred: true }]);

  assert.deepEqual(db.getEntry(source.id), { ...source, read: true, starred: true });
  assert.equal(db.db.prepare('SELECT is_read, is_starred FROM entries WHERE id = ?').get(source.id).is_read, 1);
  assert.equal(db.db.prepare('SELECT is_starred FROM entries WHERE id = ?').get(source.id).is_starred, 1);
});

test('replacing startup summaries preserves full payloads of retained entries', (t) => {
  const db = withDatabase(t);
  const retained = fixture('retained', 'Original body survives a scoped replacement.');
  const removed = fixture('removed', 'This entry is deliberately removed.');
  db.upsertEntries([retained, removed]);

  const summary = db.loadEntries([], { lightweight: true }).find((entry) => entry.id === retained.id);
  db.replaceEntries([{ ...summary, title: 'Updated title', read: true }]);

  assert.deepEqual(db.getEntry(retained.id), { ...retained, title: 'Updated title', read: true });
  assert.equal(db.getEntry(removed.id), null);
});

test('failed summary replacement rolls back and a later replacement still succeeds', (t) => {
  const db = withDatabase(t);
  const original = fixture('original', 'Retain this after the failed transaction.');
  db.upsertEntries([original]);

  assert.throws(
    () => db.replaceEntries([{ id: 'missing', feedId: 'feed-a', __tidingsDeferredPayload: true }]),
    (error) => error?.code === 'ENTRY_DEFERRED_PAYLOAD_MISSING'
  );
  assert.deepEqual(db.getEntry(original.id), original);

  const replacement = fixture('replacement', 'A later transaction must still work.');
  db.replaceEntries([replacement]);
  assert.equal(db.getEntry(original.id), null);
  assert.deepEqual(db.getEntry(replacement.id), replacement);
});

test('a pre-upgrade SQLite schema keeps its article payload during lightweight migration', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-large-library-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = fixture('old-schema', 'Historical source text must survive schema migration.');
  source.starred = true;
  const legacy = new DatabaseSync(path.join(dir, 'tidings-entries.sqlite3'));
  legacy.exec(`
    CREATE TABLE entries (
      id TEXT PRIMARY KEY,
      feed_id TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'articles',
      published_at TEXT NOT NULL DEFAULT '',
      is_read INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL
    )
  `);
  legacy.prepare('INSERT INTO entries(id, feed_id, type, published_at, is_read, payload) VALUES (?, ?, ?, ?, ?, ?)')
    .run(source.id, source.feedId, source.type, source.publishedAt, 0, JSON.stringify(source));
  legacy.close();

  const db = new EntryStateDb(dir);
  t.after(() => db.close());
  const summary = db.loadEntries([], { lightweight: true })[0];
  assert.equal(summary.__tidingsDeferredPayload, true);
  assert.equal(summary.starred, true);
  assert.equal(summary.text, undefined);
  db.upsertEntries([{ ...summary, read: true }]);
  assert.deepEqual(db.getEntry(source.id), { ...source, read: true });
});

test('worker-backed startup keeps full text through read, star and feed refresh writes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-large-library-roundtrip-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ title: 'Round trip', xmlUrl: 'https://example.com/feed.xml' });
  seed.upsertEntries(feed.id, [fixture('worker-roundtrip', 'The original source body stays on disk.')]);
  const source = seed.entryStateDb.getEntry('worker-roundtrip');
  seed.entryStateDb.close();

  const worker = new EntryQueryWorker(dir);
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  t.after(async () => {
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  const loaded = await worker.loadEntries([], { lightweight: true });
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  await store.installLoadedEntries(loaded.entries, loaded);
  assert.equal(store.getData().entries[0].__tidingsDeferredPayload, true);

  store.updateEntry(source.id, { read: true, starred: true });
  await store.flushEntryPersistence();
  const afterStateUpdate = await worker.queryEntryPayload(source.id);
  assert.deepEqual(afterStateUpdate, { ...source, read: true, starred: true });

  store.upsertEntries(feed.id, [{ ...source, title: 'Refreshed title', summary: 'Updated feed summary',
    text: '', body: [], contentHtml: '', aiSummary: '', translations: {} }]);
  await store.flushEntryPersistence();
  const afterRefresh = await worker.queryEntryPayload(source.id);
  assert.equal(afterRefresh.title, 'Refreshed title');
  assert.equal(afterRefresh.summary, 'Updated feed summary');
  assert.equal(afterRefresh.text, source.text);
  assert.deepEqual(afterRefresh.body, source.body);
  assert.equal(afterRefresh.contentHtml, source.contentHtml);
  assert.equal(afterRefresh.aiSummary, source.aiSummary);
  assert.deepEqual(afterRefresh.translations, source.translations);
  assert.equal(afterRefresh.read, true);
  assert.equal(afterRefresh.starred, true);
});

test('reader detail fetches the complete article while startup keeps only its summary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-large-library-reader-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ title: 'Reader', xmlUrl: 'https://example.com/reader.xml' });
  seed.upsertEntries(feed.id, [fixture('reader-detail', 'Article body visible in the reader.')]);
  seed.entryStateDb.close();

  const worker = new EntryQueryWorker(dir);
  const service = new TidingsService(dir, { entryQueryWorker: worker, useEntryStorageWorker: true });
  t.after(async () => {
    service.beginShutdown();
    clearTimeout(service.store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await service.init();
  const summary = service.data.entries.find((entry) => entry.id === 'reader-detail');
  assert.equal(summary.__tidingsDeferredPayload, true);
  assert.equal(summary.body, undefined);

  const detail = await service.getEntryDetail('reader-detail');
  assert.equal(detail.body[0].zh, 'Article body visible in the reader.');
  assert.equal(detail.ai, 'AI summary for reader-detail');
  assert.match(detail.rawHtml, /Article body visible in the reader/);
});

test('lightweight startup retries a crashed result transfer without losing or duplicating articles', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-large-library-restart-'));
  const db = new EntryStateDb(dir);
  const content = 'Source text after restart. '.repeat(500);
  const entries = Array.from({ length: 130 }, (_, index) => fixture(`restart-${index}`, content));
  db.upsertEntries(entries);
  db.close();

  const worker = new EntryQueryWorker(dir);
  t.after(async () => {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const first = await worker.loadEntries([], { lightweight: true, testCrashAfterResultFrames: 1 });
  assert.equal(first.entries.length, entries.length);
  assert.equal(new Set(first.entries.map((entry) => entry.id)).size, entries.length);
  assert.equal(first.entries.every((entry) => entry.__tidingsDeferredPayload === true), true);
  assert.equal(worker.readDiagnostics().attempts.loadEntries, 2);
  assert.deepEqual(await worker.queryEntryPayload('restart-129'), entries[129]);

  const repeated = await worker.loadEntries([], { lightweight: true });
  assert.equal(repeated.entries.length, entries.length);
  assert.equal(new Set(repeated.entries.map((entry) => entry.id)).size, entries.length);
});

test('worker startup matches SQL projections, ordering and recovery across bounded and oversized rows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-projection-parity-'));
  const db = new EntryStateDb(dir);
  const worker = new EntryQueryWorker(dir);
  t.after(async () => {
    await worker.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const entries = [
    fixture('b', 'Plain text '.repeat(450)),
    fixture('a', '短文'.repeat(60)),
    fixture('c', '🌏'.repeat(1600)),
    fixture('zero', 'a\0b'),
    { ...fixture('html', ''), contentHtml: '<p>hello</p>', summary: '<b>summary</b>' },
    { ...fixture('metadata', 'Hi'), extra: 'a'.repeat(17_000) },
    { ...fixture('earlier', 'Hi'), publishedAt: '2026-03-01' },
    { ...fixture('media', 'Hi'), type: 'videos', media: [{ url: 'https://example.com/video.mp4' }] },
    { ...fixture('empty', ''), contentHtml: '', body: [], summary: null },
    fixture('long', 'z'.repeat(150_000)),
    fixture('x'.repeat(2100), 'oversized identity')
  ];
  db.upsertEntries(entries);
  const expected = db.loadEntries([], { lightweight: true });
  db.db.prepare("INSERT INTO entries(id, payload) VALUES ('broken', 'invalid')").run();
  const result = await worker.loadEntries([], { lightweight: true });
  assert.deepEqual(result.entries, expected);
  assert.equal(result.quarantinedEntries, 1);
  assert.equal(result.skippedOversizedEntries, 1);
  assert.equal((await worker.queryEntryPayload('long')).text, entries[9].text);
});
