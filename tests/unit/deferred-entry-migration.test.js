const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');

test('worker-backed migration copies complete private state and restores a streamed backup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-migration-'));
  const seed = new JsonStore(dir);
  seed.load();
  const localFeed = seed.upsertFeed({
    title: 'Local history', xmlUrl: 'https://example.com/feed.xml',
    type: 'pictures', manualType: true, tags: ['saved-tag']
  });
  const remoteFeed = seed.upsertFeed({
    title: 'Remote history', xmlUrl: 'https://example.com/feed.xml',
    accountId: 'account-a', provider: 'freshrss', remoteId: 'feed/a'
  });
  const sourceText = 'Complete private article text 中 ] } , "entries": [ '.repeat(4000);
  const local = {
    id: 'local-article', title: 'Title', link: 'https://example.com/entry#fragment',
    text: sourceText, body: [{ t: 'p', zh: sourceText }], contentHtml: `<p>${sourceText}</p>`,
    fullTextStatus: 'full', fullTextVersion: 2, fullTextFetchedAt: '2026-09-24T00:00:00.000Z',
    aiSummary: 'Private AI summary', translations: { 'zh-CN': { title: '翻译标题' } },
    attachments: { hero: { url: 'https://example.com/image.png' } },
    subtitles: [{ text: 'Caption' }], subtitleStatus: 'ready',
    read: true, starred: true
  };
  seed.upsertEntries(localFeed.id, [local]);
  seed.upsertEntries(remoteFeed.id, [{
    id: 'remote-article', title: 'Title', link: 'https://example.com/entry',
    accountId: 'account-a', provider: 'freshrss', remoteId: 'entry/a',
    contentHtml: '<p>Remote excerpt</p>', read: true
  }, {
    id: 'remote-only', title: 'New remote item', link: 'https://example.com/new',
    accountId: 'account-a', provider: 'freshrss', remoteId: 'entry/b'
  }]);
  const storedLocal = seed.entryStateDb.getEntry(local.id);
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
  assert.equal(store.getData().entries.find((entry) => entry.id === local.id).text, undefined);

  const migration = await store.beginFeedMigrationAsync({
    accountId: 'account-a', feedIds: [localFeed.id],
    preview: { items: [{ disposition: 'upload', xmlUrl: remoteFeed.xmlUrl }] }
  });
  store.updateFeedMigration(migration.id, {
    item: { localFeedId: localFeed.id, status: 'remote-confirmed', remoteFeedId: remoteFeed.id }
  });
  const stats = await store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  });
  assert.equal(stats.matchedEntries, 1);
  assert.equal(await worker.queryEntryPayload(local.id), null);
  const merged = await worker.queryEntryPayload('remote-article');
  assert.equal(merged.text, sourceText);
  assert.deepEqual(merged.body, local.body);
  assert.equal(merged.contentHtml, local.contentHtml);
  assert.equal(merged.aiSummary, local.aiSummary);
  assert.deepEqual(merged.translations, local.translations);
  assert.deepEqual(merged.attachments, local.attachments);
  assert.deepEqual(merged.subtitles, local.subtitles);
  assert.equal(merged.type, 'pictures');
  assert.equal((await worker.queryEntryPayload('remote-only')).type, 'pictures');
  assert.equal(store.getData().entries.find((entry) => entry.id === 'remote-article').text, undefined);

  const restored = await store.restoreFeedMigrationBackupAsync(migration.id, {
    removeUploadedRemoteProjections: true
  });
  assert.equal(restored.status, 'failed');
  assert.equal(store.getData().feeds.some((feed) => feed.id === localFeed.id), true);
  assert.equal(store.getData().feeds.some((feed) => feed.id === remoteFeed.id), false);
  assert.equal(store.getData().entries.find((entry) => entry.id === local.id).text, undefined);
  assert.equal(await worker.queryEntryPayload('remote-article'), null);
  assert.equal(await worker.queryEntryPayload('remote-only'), null);
  const restoredLocal = await worker.queryEntryPayload(local.id);
  assert.deepEqual(Object.keys(restoredLocal).sort(), Object.keys(storedLocal).sort());
  assert.equal(restoredLocal.text, storedLocal.text);
  assert.deepEqual(restoredLocal.body, storedLocal.body);
  assert.equal(restoredLocal.contentHtml, storedLocal.contentHtml);
  assert.equal(restoredLocal.aiSummary, storedLocal.aiSummary);
  assert.deepEqual(restoredLocal.translations, storedLocal.translations);
  assert.deepEqual(restoredLocal.attachments, storedLocal.attachments);
  assert.equal(restoredLocal.read, storedLocal.read);
  assert.equal(restoredLocal.starred, storedLocal.starred);
  assert.equal(fs.statSync(path.join(dir, 'sync-migration-backups', migration.backup.file)).size > 100_000, true);
});

test('old v1 migration backup restores deleted history after a worker crash during startup recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-migration-recovery-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ title: 'Historical local feed', xmlUrl: 'https://example.com/old.xml' });
  const body = 'Preserved historical text 中文 [ } , "entries": [ '.repeat(700);
  const entries = Array.from({ length: 32 }, (_, index) => ({
    id: `historical-${index}`, title: `Historical ${index}`,
    link: `https://example.com/old/${index}`,
    text: body, body: [{ t: 'p', zh: body }], contentHtml: `<p>${body}</p>`,
    aiSummary: `Saved AI ${index}`, translations: { en: { title: `Saved ${index}` } }
  }));
  seed.upsertEntries(feed.id, entries);
  const migration = seed.beginFeedMigration({ accountId: 'account-old', feedIds: [feed.id] });
  seed.entryStateDb.removeFeedEntries([feed.id]);
  seed.entryStateDb.advanceRevision();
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
  assert.equal(store.getData().entries.length, 0);

  const restored = await store.restoreFeedMigrationBackupAsync(migration.id, {
    testCrashAfterEntries: 3
  });
  assert.equal(restored.status, 'failed');
  assert.equal(worker.readDiagnostics().workerStartCount >= 2, true);
  assert.equal(store.getData().entries.length, entries.length);
  assert.equal(store.getData().entries.every((entry) => entry.text === undefined), true);
  const complete = await worker.queryEntryPayload(entries[17].id);
  assert.equal(complete.text, body);
  assert.equal(complete.aiSummary, 'Saved AI 17');
  assert.deepEqual(complete.translations, { en: { title: 'Saved 17' } });
  assert.equal(new JsonStore(dir).load().syncMigrations[0].status, 'failed');
});

test('corrupt migration SHA is rejected before deleted history is modified', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-migration-sha-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/corrupt.xml' });
  seed.upsertEntries(feed.id, [{ id: 'lost', title: 'Lost', text: 'Recover me' }]);
  const migration = seed.beginFeedMigration({ accountId: 'account-old', feedIds: [feed.id] });
  seed.entryStateDb.removeFeedEntries([feed.id]);
  seed.entryStateDb.close();
  const file = path.join(dir, 'sync-migration-backups', migration.backup.file);
  fs.appendFileSync(file, '\n');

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
  await assert.rejects(
    store.restoreFeedMigrationBackupAsync(migration.id),
    (error) => error.code === 'SYNC_MIGRATION_BACKUP_CORRUPT'
  );
  assert.equal(await worker.queryEntryPayload('lost'), null);
  assert.equal(store.getFeedMigration(migration.id).status, 'pending');
});

test('migration rollback retains a local article added after the worker reconciles', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-migration-late-local-'));
  const seed = new JsonStore(dir);
  seed.load();
  const localFeed = seed.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/late.xml' });
  const remoteFeed = seed.upsertFeed({
    title: 'Remote', xmlUrl: localFeed.xmlUrl,
    accountId: 'account-late', provider: 'freshrss', remoteId: 'feed/late'
  });
  seed.upsertEntries(localFeed.id, [{
    id: 'old-local', title: 'Old', link: 'https://example.com/old', text: 'Keep old history'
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
  const migration = await store.beginFeedMigrationAsync({
    accountId: 'account-late', feedIds: [localFeed.id],
    preview: { items: [{ disposition: 'upload', xmlUrl: remoteFeed.xmlUrl }] }
  });
  store.updateFeedMigration(migration.id, {
    item: { localFeedId: localFeed.id, status: 'remote-confirmed', remoteFeedId: remoteFeed.id }
  });
  const originalRead = store.readMigrationFeedProjection.bind(store);
  let inserted = false;
  store.readMigrationFeedProjection = async (...args) => {
    const result = await originalRead(...args);
    if (!inserted) {
      inserted = true;
      store.upsertEntries(localFeed.id, [{
        id: 'late-local', title: 'Late', link: 'https://example.com/late',
        text: 'Not present in the migration backup'
      }]);
    }
    return result;
  };
  await assert.rejects(store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  }), (error) => error.code === 'ENTRY_SNAPSHOT_STALE');
  assert.equal(store.getData().entries.some((entry) => entry.id === 'late-local'), true);
  await store.flushEntryPersistence();
  assert.equal((await worker.queryEntryPayload('late-local')).text, 'Not present in the migration backup');

  await store.restoreFeedMigrationBackupAsync(migration.id, { removeUploadedRemoteProjections: true });
  assert.equal((await worker.queryEntryPayload('old-local')).text, 'Keep old history');
  assert.equal((await worker.queryEntryPayload('late-local')).text, 'Not present in the migration backup');
  assert.equal(store.getData().entries.some((entry) => entry.id === 'late-local'), true);

  const reopened = new JsonStore(dir, { deferEntryStateDb: true });
  reopened.loadMetadata();
  const restart = await worker.loadEntries([], { lightweight: true });
  await reopened.installLoadedEntries(restart.entries, restart);
  assert.equal(reopened.getData().entries.some((entry) => entry.id === 'late-local'), true);
  assert.equal((await worker.queryEntryPayload('late-local')).text, 'Not present in the migration backup');
  clearTimeout(reopened.cacheEnforcementTimer);
});

async function prepareConcurrentMigration(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-migration-race-'));
  const seed = new JsonStore(dir);
  seed.load();
  const localFeed = seed.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/race.xml' });
  const remoteFeed = seed.upsertFeed({
    title: 'Remote', xmlUrl: localFeed.xmlUrl,
    accountId: 'account-race', provider: 'freshrss', remoteId: 'feed/race'
  });
  seed.upsertEntries(localFeed.id, [{
    id: 'old-local', title: 'Old', link: 'https://example.com/old', text: 'before'
  }]);
  seed.upsertEntries(remoteFeed.id, [{
    id: 'old-remote', title: 'Old', link: 'https://example.com/old',
    accountId: 'account-race', provider: 'freshrss', remoteId: 'entry/old'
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
  const migration = await store.beginFeedMigrationAsync({
    accountId: 'account-race', feedIds: [localFeed.id],
    preview: { items: [{ disposition: 'upload', xmlUrl: remoteFeed.xmlUrl }] }
  });
  store.updateFeedMigration(migration.id, {
    item: { localFeedId: localFeed.id, status: 'remote-confirmed', remoteFeedId: remoteFeed.id }
  });
  return { dir, localFeed, remoteFeed, worker, store, migration };
}

test('migration preserves an existing local article refreshed in place during remote readback', async (t) => {
  const { localFeed, remoteFeed, worker, store, migration } = await prepareConcurrentMigration(t);
  const originalRead = store.readMigrationFeedProjection.bind(store);
  let refreshed = false;
  store.readMigrationFeedProjection = async (...args) => {
    const result = await originalRead(...args);
    if (!refreshed) {
      refreshed = true;
      store.upsertEntries(localFeed.id, [{
        id: 'old-local', title: 'Old', link: 'https://example.com/old',
        text: 'after', contentHtml: '<p>after</p>'
      }]);
    }
    return result;
  };
  await assert.rejects(store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  }), (error) => error.code === 'ENTRY_SNAPSHOT_STALE');
  await store.restoreFeedMigrationBackupAsync(migration.id, { removeUploadedRemoteProjections: true });
  assert.equal((await worker.queryEntryPayload('old-local')).text, 'after');
  assert.equal((await worker.queryEntryPayload('old-local')).contentHtml, '<p>after</p>');
  assert.equal(store.getData().feeds.some((feed) => feed.id === localFeed.id), true);
});

test('migration rejects a late local insert during commit and leaves no orphan after restart', async (t) => {
  const { dir, localFeed, remoteFeed, worker, store, migration } = await prepareConcurrentMigration(t);
  const originalApply = worker.applyEntryCommands.bind(worker);
  let rejected = false;
  worker.applyEntryCommands = async (commands, options) => {
    const result = await originalApply(commands, options);
    if (commands.some((command) => command.method === 'removeFeedEntries')) {
      assert.throws(() => store.upsertEntries(localFeed.id, [{
        id: 'post-delete', title: 'Late', link: 'https://example.com/post-delete',
        text: 'Created after SQLite deletion'
      }]), (error) => error.code === 'ENTRY_MIGRATION_BUSY');
      rejected = true;
    }
    return result;
  };
  await store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  });
  assert.equal(rejected, true);
  assert.equal(await worker.queryEntryPayload('post-delete'), null);
  assert.equal(store.getData().feeds.some((feed) => feed.id === localFeed.id), false);
  assert.throws(() => store.upsertEntries(localFeed.id, [{ id: 'post-delete' }]),
    (error) => error.code === 'ENTRY_MIGRATION_BUSY');
  const reopened = new JsonStore(dir, { deferEntryStateDb: true });
  reopened.loadMetadata();
  const loaded = await worker.loadEntries([], { lightweight: true });
  await reopened.installLoadedEntries(loaded.entries, loaded);
  assert.equal(reopened.getData().entries.some((entry) => entry.id === 'post-delete'), false);
  clearTimeout(reopened.cacheEnforcementTimer);
});

test('migration rejects an existing local refresh during commit before it mutates Main', async (t) => {
  const { localFeed, remoteFeed, worker, store, migration } = await prepareConcurrentMigration(t);
  const originalApply = worker.applyEntryCommands.bind(worker);
  let rejected = false;
  worker.applyEntryCommands = async (commands, options) => {
    const result = await originalApply(commands, options);
    if (commands.some((command) => command.method === 'removeFeedEntries')) {
      assert.throws(() => store.upsertEntries(localFeed.id, [{
        id: 'old-local', title: 'Old', link: 'https://example.com/old',
        text: 'after deletion', contentHtml: '<p>after deletion</p>'
      }]), (error) => error.code === 'ENTRY_MIGRATION_BUSY');
      rejected = true;
    }
    return result;
  };
  await store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  });
  assert.equal(rejected, true);
  assert.equal((await worker.queryEntryPayload('old-remote')).text, undefined);
  assert.equal(store.getData().entries.some((entry) => entry.id === 'old-local'), false);
});

test('migration rejects local read and star writes during commit', async (t) => {
  const { localFeed, remoteFeed, worker, store, migration } = await prepareConcurrentMigration(t);
  const originalApply = worker.applyEntryCommands.bind(worker);
  let rejected = 0;
  worker.applyEntryCommands = async (commands, options) => {
    const result = await originalApply(commands, options);
    if (commands.some((command) => command.method === 'removeFeedEntries')) {
      for (const change of [
        () => store.updateEntry('old-local', { starred: true }),
        () => store.updateEntries(['old-local'], { starred: true }),
        () => store.updateEntriesRead(['old-local'], true)
      ]) {
        assert.throws(change, (error) => error.code === 'ENTRY_MIGRATION_BUSY');
        rejected += 1;
      }
    }
    return result;
  };
  await store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  });
  assert.equal(rejected, 3);
  assert.equal(store.migrationEntryWriteBlocked, false);
  assert.equal((await worker.queryEntryPayload('old-remote')).starred, false);
  assert.equal(store.getData().entries.some((entry) => entry.feedId === localFeed.id), false);
});

test('a crash after SQLite deletion leaves an active backup that restores on restart', async (t) => {
  const { dir, localFeed, remoteFeed, worker, store, migration } = await prepareConcurrentMigration(t);
  const originalApply = worker.applyEntryCommands.bind(worker);
  worker.applyEntryCommands = async (commands, options) => {
    const result = await originalApply(commands, options);
    if (commands.some((command) => command.method === 'removeFeedEntries')) {
      const error = new Error('Simulated crash before metadata commit');
      error.code = 'EIO';
      throw error;
    }
    return result;
  };
  await assert.rejects(store.reconcileFeedMigrationAsync({
    migrationId: migration.id, localFeedId: localFeed.id, remoteFeedId: remoteFeed.id
  }), (error) => error.code === 'EIO');
  assert.equal(store.migrationEntryWriteBlocked, false);
  assert.equal(await worker.queryEntryPayload('old-local'), null);
  const reopened = new JsonStore(dir, { deferEntryStateDb: true });
  const metadata = reopened.loadMetadata();
  assert.equal(metadata.feeds.some((feed) => feed.id === localFeed.id), true);
  assert.equal(metadata.syncMigrations[0].status, 'remote-confirmed');
  const loaded = await worker.loadEntries([], { lightweight: true });
  reopened.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  await reopened.installLoadedEntries(loaded.entries, loaded);
  await reopened.restoreFeedMigrationBackupAsync(migration.id, { removeUploadedRemoteProjections: true });
  assert.equal((await worker.queryEntryPayload('old-local')).text, 'before');
  assert.equal(reopened.getData().feeds.some((feed) => feed.id === localFeed.id), true);
  clearTimeout(reopened.cacheEnforcementTimer);
});

test('startup retains orphan rows of every feed in a partially reconciled migration until recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-migration-orphan-'));
  const seed = new JsonStore(dir);
  seed.load();
  const first = seed.upsertFeed({ title: 'First', xmlUrl: 'https://example.com/first.xml' });
  const second = seed.upsertFeed({ title: 'Second', xmlUrl: 'https://example.com/second.xml' });
  seed.upsertEntries(first.id, [{ id: 'first-article', text: 'First full article' }]);
  seed.upsertEntries(second.id, [{ id: 'second-article', text: 'Second full article' }]);
  const migration = seed.beginFeedMigration({
    accountId: 'account-partial', feedIds: [first.id, second.id]
  });
  const journal = seed.getData().syncMigrations.find((item) => item.id === migration.id);
  journal.items[0].status = 'reconciled';
  journal.items[1].status = 'local-bound';
  journal.status = 'local-bound';
  seed.getData().feeds = seed.getData().feeds.filter((feed) => feed.id !== first.id);
  seed.writeNow();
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
  assert.equal(store.getData().entries.some((entry) => entry.id === 'first-article'), true);
  assert.equal((await worker.queryEntryPayload('first-article')).text, 'First full article');
  await store.restoreFeedMigrationBackupAsync(migration.id);
  assert.equal(store.getData().feeds.some((feed) => feed.id === first.id), true);
  assert.equal((await worker.queryEntryPayload('first-article')).text, 'First full article');
  assert.equal((await worker.queryEntryPayload('second-article')).text, 'Second full article');
});
