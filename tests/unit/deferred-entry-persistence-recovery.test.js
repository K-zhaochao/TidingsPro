const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');

test('a failed first insert is replayed before repairing deferred entries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-insert-repair-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ title: 'Recovery', xmlUrl: 'https://example.com/recovery.xml' });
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

  const apply = worker.applyEntryCommands.bind(worker);
  let failOnce = true;
  worker.applyEntryCommands = (commands, options) => {
    if (failOnce && commands.some((command) => command.method === 'upsertEntries')) {
      failOnce = false;
      return Promise.reject(Object.assign(new Error('transient write failure'), { code: 'EIO' }));
    }
    return apply(commands, options);
  };

  const fullText = 'A newly inserted article must survive the first write failure.';
  store.upsertEntries(feed.id, [{
    id: 'new-entry', title: 'New article', link: 'https://example.com/new-entry',
    text: fullText, body: [{ t: 'p', zh: fullText }]
  }]);
  assert.equal(store.getData().entries[0].text, undefined);
  await assert.rejects(store.flushEntryPersistence(), { code: 'EIO' });
  const persisted = await worker.queryEntryPayload('new-entry');
  assert.equal(persisted.text, fullText);
  assert.deepEqual(persisted.body, [{ t: 'p', zh: fullText }]);
  assert.equal(store.entryPersistence.failedCommands.length, 0);
});

test('recovery replays successful writes after a failure in their original order', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-write-order-'));
  const worker = new EntryQueryWorker(dir);
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  t.after(async () => {
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  const feed = store.upsertFeed({ title: 'Order', xmlUrl: 'https://example.com/order.xml' });
  const entry = (text) => ({
    id: 'ordered-entry', title: 'Ordered article', link: 'https://example.com/ordered',
    text, body: [{ t: 'p', zh: text }]
  });
  store.upsertEntries(feed.id, [entry('V0')]);
  await store.flushEntryPersistence();

  const apply = worker.applyEntryCommands.bind(worker);
  let failV1 = true;
  worker.applyEntryCommands = (commands, options) => {
    if (failV1 && commands.some((command) => command.method === 'upsertEntries'
        && command.args[0].some((item) => item.text === 'V1'))) {
      failV1 = false;
      return Promise.reject(Object.assign(new Error('first update failed'), { code: 'EIO' }));
    }
    return apply(commands, options);
  };
  store.upsertEntries(feed.id, [entry('V1')]);
  store.upsertEntries(feed.id, [entry('V2')]);
  await Promise.allSettled([...store.entryPersistence.pending]);
  assert.equal((await worker.queryEntryPayload('ordered-entry')).text, 'V2');
  assert.throws(() => store.upsertEntries(feed.id, [entry('V3')]), { code: 'EIO' });
  await assert.rejects(store.flushEntryPersistence(), { code: 'EIO' });
  assert.equal((await worker.queryEntryPayload('ordered-entry')).text, 'V2');
});

test('restart repair replays a failed new article before replacing projections', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-restart-repair-'));
  const worker = new EntryQueryWorker(dir);
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  t.after(async () => {
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  const feed = store.upsertFeed({ title: 'Restart', xmlUrl: 'https://example.com/restart.xml' });
  const apply = worker.applyEntryCommands.bind(worker);
  let failOnce = true;
  worker.applyEntryCommands = (commands, options) => {
    if (failOnce && commands.some((command) => command.method === 'upsertEntries')) {
      failOnce = false;
      return Promise.reject(Object.assign(new Error('worker exited'), { code: 'WORKER_EXITED' }));
    }
    return apply(commands, options);
  };
  store.upsertEntries(feed.id, [{ id: 'restart-entry', title: 'Restart article',
    link: 'https://example.com/restart-entry', text: 'Complete article after worker restart' }]);
  await Promise.allSettled([...store.entryPersistence.pending]);
  await store.repairEntryPersistenceAfterRestart();
  assert.equal((await worker.queryEntryPayload('restart-entry')).text,
    'Complete article after worker restart');
});

test('failed writer rejects entry mutations before changing the Main mirror', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-write-block-'));
  const worker = new EntryQueryWorker(dir);
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  t.after(async () => {
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  const feed = store.upsertFeed({ title: 'Blocked', xmlUrl: 'https://example.com/blocked.xml' });
  store.upsertEntries(feed.id, [{ id: 'existing', title: 'Original',
    link: 'https://example.com/existing', text: 'Original body' }]);
  await store.flushEntryPersistence();
  const before = JSON.stringify(store.getData());
  const revision = store.canonicalEntryRevision;
  const failure = Object.assign(new Error('writer failed'), { code: 'EIO' });
  store.entryPersistence.failure = failure;
  const blocked = [
    () => store.upsertEntries(feed.id, [{ id: 'new', title: 'New' }]),
    () => store.upsertEntriesBatch(new Map([[feed.id, [{ id: 'new', title: 'New' }]]])),
    () => store.updateEntry('existing', { starred: true }),
    () => store.updateEntries(['existing'], { title: 'Changed' }),
    () => store.updateEntriesRead(['existing'], true),
    () => store.updateFeed(feed.id, { type: 'videos' }),
    () => store.updateCategory(feed.categoryId, { type: 'videos' }),
    () => store.removeCategory(feed.categoryId, { feedAction: 'unsubscribe-all' }),
    () => store.removeFeed(feed.id),
    () => store.removeFeeds([feed.id]),
    () => store.removeSyncAccountData('sync-example'),
    () => store.replaceData(structuredClone(store.getData())),
    () => store.persistEntriesById(['existing'])
  ];
  for (const mutate of blocked) assert.throws(mutate, (error) => error === failure);
  const largeText = 'x'.repeat(128 * 1024);
  for (let index = 0; index < 2_000; index += 1) {
    assert.throws(() => store.upsertEntries(feed.id, [{ id: `blocked-${index}`, text: largeText }]),
      (error) => error === failure);
  }
  assert.equal(store.entryPersistence.pending.size, 0);
  assert.equal(store.entryPersistence.failedCommands.length, 0);
  await assert.rejects(store.persistEntriesByIdAsync(['existing']), (error) => error === failure);
  assert.equal(JSON.stringify(store.getData()), before);
  assert.equal(store.canonicalEntryRevision, revision);
});

test('delayed refresh persistence repairs new full articles when an earlier write failed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-refresh-repair-'));
  const worker = new EntryQueryWorker(dir);
  const store = new JsonStore(dir, { deferEntryStateDb: true, cacheEnforcementDelayMs: 60_000 });
  t.after(async () => {
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  const feed = store.upsertFeed({ title: 'Delayed', xmlUrl: 'https://example.com/delayed.xml' });
  store.upsertEntries(feed.id, [{ id: 'old', title: 'Old', link: 'https://example.com/old', text: 'Old' }]);
  await store.flushEntryPersistence();

  const pendingIds = new Set();
  const fullText = 'Full text awaiting the refresh batch commit';
  store.upsertEntries(feed.id, [{ id: 'new', title: 'New', link: 'https://example.com/new',
    text: fullText, body: [{ t: 'p', zh: fullText }] }], { persistenceEntryIds: pendingIds });
  assert.equal(store.getData().entries.find((entry) => entry.id === 'new').text, fullText);

  const apply = worker.applyEntryCommands.bind(worker);
  let failOnce = true;
  worker.applyEntryCommands = (commands, options) => {
    if (failOnce && commands.some((command) => command.method === 'upsertEntries')) {
      failOnce = false;
      return Promise.reject(Object.assign(new Error('prior write failed'), { code: 'EIO' }));
    }
    return apply(commands, options);
  };
  store.updateEntry('old', { starred: true });
  await Promise.allSettled([...store.entryPersistence.pending]);
  await assert.rejects(store.persistEntriesByIdAsync(pendingIds), { code: 'EIO' });
  const persisted = await worker.queryEntryPayload('new');
  assert.equal(persisted.text, fullText);
  assert.deepEqual(persisted.body, [{ t: 'p', zh: fullText }]);
});
