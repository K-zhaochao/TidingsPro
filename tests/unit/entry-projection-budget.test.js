const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projectEntry, MAX_ENTRY_PROJECTION_BYTES } = require('../../src/main/entry-projection');
const { LIGHTWEIGHT_ENTRY_COLUMNS } = require('../../src/main/entry-lightweight-projection');
const { EntryStateDb } = require('../../src/main/entry-state-db');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');
const { JsonStore } = require('../../src/main/store');

test('oversized combined identities never escape the projection byte budget', () => {
  const entry = {
    id: 'i'.repeat(1500), feedId: 'f'.repeat(1500),
    accountId: 'a'.repeat(1500), remoteId: 'r'.repeat(1500),
    media: [{ url: 'https://example.com/' + 'x'.repeat(100_000) }]
  };
  assert.throws(() => projectEntry(entry), { code: 'ENTRY_PROJECTION_IDENTITY_TOO_LARGE' });
  const ordinary = projectEntry({ id: 'entry-1', feedId: 'feed-1', media: entry.media });
  assert.equal(Buffer.byteLength(JSON.stringify(ordinary)) <= MAX_ENTRY_PROJECTION_BYTES, true);
});

test('an unfamiliar huge field stays in SQLite before JavaScript parses a startup row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-projection-unknown-field-'));
  const db = new EntryStateDb(dir);
  try {
    const opaqueMetadata = 'x'.repeat(4 * 1024 * 1024);
    db.upsertEntries([{
      id: 'huge-extra', feedId: 'feed-a', type: 'articles', title: 'A normal title',
      text: 'Original article', opaqueMetadata
    }]);
    const projectedRow = db.db.prepare(`SELECT ${LIGHTWEIGHT_ENTRY_COLUMNS} FROM entries WHERE id = ?`)
      .get('huge-extra');
    assert.equal(Buffer.byteLength(projectedRow.projected_payload) < 16 * 1024, true);
    const projection = db.loadEntries([], { lightweight: true })[0];
    assert.equal(projection.title, 'A normal title');
    assert.equal(projection.opaqueMetadata, undefined);
    assert.equal(Buffer.byteLength(JSON.stringify(projection)) <= MAX_ENTRY_PROJECTION_BYTES, true);
    assert.equal(db.getEntry('huge-extra').opaqueMetadata, opaqueMetadata);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a skipped combined identity survives replacement and worker reopening until its feed is removed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-projection-skipped-repair-'));
  const source = {
    id: 'i'.repeat(1400), accountId: 'a'.repeat(1400), remoteId: 'r'.repeat(1400),
    feedId: 'feed-a', type: 'articles', title: 'Historical article', text: 'Do not lose this'
  };
  const hugeId = { id: 'j'.repeat(3000), feedId: 'feed-a', text: 'Also preserve this' };
  let db;
  try {
    db = new EntryStateDb(dir);
    db.upsertEntries([source, hugeId]);
    assert.deepEqual(db.loadEntries([], { lightweight: true }), []);
    assert.equal(db.lastLoadRecovery.skippedOversizedEntries, 2);
    db.replaceEntries([]);
    assert.equal(db.getEntry(source.id).text, source.text);
    assert.equal(db.getEntry(hugeId.id).text, hugeId.text);
    db.close();

    db = new EntryStateDb(dir);
    db.replaceEntries([]);
    assert.equal(db.getEntry(source.id).text, source.text);
    assert.equal(db.getEntry(hugeId.id).text, hugeId.text);
    db.removeFeedEntries([source.feedId]);
    assert.equal(db.getEntry(source.id), null);
    assert.equal(db.getEntry(hugeId.id), null);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a previously skipped row becomes replaceable after its identity shrinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-projection-skip-recovery-'));
  const db = new EntryStateDb(dir);
  try {
    const source = { id: 'i'.repeat(1400), accountId: 'a'.repeat(1400),
      remoteId: 'r'.repeat(1400), feedId: 'feed-a', text: 'Original text' };
    db.upsertEntries([source]);
    assert.equal(db.loadEntries([], { lightweight: true }).length, 0);
    db.upsertEntries([{ ...source, accountId: 'account-a', remoteId: 'remote-a' }]);
    assert.equal(db.loadEntries([], { lightweight: true }).length, 1);
    db.replaceEntries([]);
    assert.equal(db.getEntry(source.id), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deferred Store repair never deletes a row skipped by the startup projection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-projection-worker-repair-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ title: 'Skipped row', xmlUrl: 'https://example.com/skipped.xml' });
  const source = {
    id: 'i'.repeat(1400), accountId: 'a'.repeat(1400), remoteId: 'r'.repeat(1400),
    feedId: feed.id, type: 'articles', text: 'Preserve this full article'
  };
  seed.entryStateDb.upsertEntries([source]);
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
  assert.equal(loaded.skippedOversizedEntries, 1);
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  await store.installLoadedEntries(loaded.entries, loaded);
  store.queueEntryPersistenceRepair();
  await store.flushEntryPersistence();
  assert.equal((await worker.queryEntryPayload(source.id)).text, source.text);
  await store.repairEntryPersistenceAfterRestart();
  assert.equal((await worker.queryEntryPayload(source.id)).text, source.text);
});

test('shutdown cache flush reports a worker failure after background handling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-cache-flush-failure-'));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  const failure = Object.assign(new Error('cache worker failed'), { code: 'CACHE_WORKER_FAILED' });
  try {
    store.loadMetadata();
    store.entryPersistence = {
      worker: { enforceCacheLimit: async () => { throw failure; } },
      flush: async () => {}
    };
    store.startWorkerCacheEnforcementTask();
    await assert.rejects(store.flushCacheEnforcement(), (error) => error === failure);
    await assert.rejects(store.flushCacheEnforcement(), (error) => error === failure);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
