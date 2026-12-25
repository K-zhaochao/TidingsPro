const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');

test('feed migration retains an article state change made after its projected snapshot', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-migration-race-'));
  const seed = new JsonStore(dir);
  seed.load();
  const localFeed = seed.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/feed.xml' });
  const remoteFeed = seed.upsertFeed({
    title: 'Remote', xmlUrl: 'https://example.com/feed.xml',
    accountId: 'account-a', provider: 'freshrss', remoteId: 'feed/a'
  });
  seed.upsertEntries(localFeed.id, [{
    id: 'local-entry', title: 'Entry', link: 'https://example.com/entry', text: 'Local article'
  }]);
  seed.upsertEntries(remoteFeed.id, [{
    id: 'remote-entry', title: 'Entry', link: 'https://example.com/entry',
    accountId: 'account-a', provider: 'freshrss', remoteId: 'entry/a', starred: false
  }]);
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
  const migration = await store.beginFeedMigrationAsync({ accountId: 'account-a', feedIds: [localFeed.id] });
  store.updateFeedMigration(migration.id, {
    item: { localFeedId: localFeed.id, status: 'remote-confirmed', remoteFeedId: remoteFeed.id }
  });

  const readProjection = store.readMigrationFeedProjection.bind(store);
  store.readMigrationFeedProjection = async (...args) => {
    const snapshot = await readProjection(...args);
    store.updateEntry('remote-entry', { starred: true });
    await store.flushEntryPersistence();
    return snapshot;
  };
  await store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  });

  assert.equal(store.getData().entries.find((entry) => entry.id === 'remote-entry').starred, true);
  assert.equal((await worker.queryEntryPayload('remote-entry')).starred, true);
});

test('migration backup safely rejects a local article change made while the streamed file is finalized', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-migration-backup-race-'));
  const seed = new JsonStore(dir);
  seed.load();
  const localFeed = seed.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/feed.xml' });
  seed.upsertEntries(localFeed.id, [{
    id: 'local-entry', title: 'Entry', link: 'https://example.com/entry',
    text: 'Preserved full article', starred: false
  }]);
  seed.entryStateDb.close();

  const worker = new EntryQueryWorker(dir);
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  const rename = fs.promises.rename;
  t.after(async () => {
    fs.promises.rename = rename;
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  const loaded = await worker.loadEntries([], { lightweight: true });
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  await store.installLoadedEntries(loaded.entries, loaded);

  fs.promises.rename = async (from, to) => {
    if (to.startsWith(path.join(dir, 'sync-migration-backups'))) {
      store.updateEntry('local-entry', { starred: true });
      await store.flushEntryPersistence();
    }
    return rename(from, to);
  };
  await assert.rejects(
    store.beginFeedMigrationAsync({ accountId: 'account-a', feedIds: [localFeed.id] }),
    (error) => error.code === 'ENTRY_SNAPSHOT_STALE'
  );
  fs.promises.rename = rename;
  assert.equal((await worker.queryEntryPayload('local-entry')).starred, true);
  assert.equal(store.getData().entries.find((entry) => entry.id === 'local-entry').starred, true);
  assert.equal(store.getData().syncMigrations.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sync-migration-backups')), []);
});
