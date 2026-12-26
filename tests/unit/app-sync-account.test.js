const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TidingsService } = require('../../src/main/app-service');

function createSyncDouble() {
  const calls = { enqueue: [], flush: [], sync: [], imports: [], previews: [], migrations: [], network: [], resume: 0, recover: 0 };
  const accounts = [{
    id: 'account-1', provider: 'freshrss', displayName: 'FreshRSS',
    serverUrl: 'https://rss.example.com/api/greader.php', username: 'reader',
    enabled: true, status: 'ok', lastSyncAt: '', lastErrorCode: '', queuedMutations: 0
  }];
  return {
    calls,
    setNetworkEnabled: (enabled) => { calls.network.push(enabled); },
    recoverIncompleteMigrations: () => { calls.recover += 1; return { recovered: 0, failed: 0, results: [] }; },
    resumePendingMutations: () => { calls.resume += 1; return 0; },
    listAccounts: () => accounts.map((account) => ({ ...account })),
    addAccount: async () => ({ account: { ...accounts[0] } }),
    updateAccount: async (_id, patch) => ({ ...accounts[0], ...patch }),
    removeAccount: async (id) => ({ removed: true, id }),
    syncNow: async (id) => {
      calls.sync.push(id);
      return { ok: true, account: { ...accounts[0] }, pulled: { items: 1, insertedEntries: 0 } };
    },
    enqueue: (accountId, type, payload) => {
      calls.enqueue.push({ accountId, type, payload });
      return { accountId, type, payload };
    },
    enqueueBatch(changes) {
      return changes.map(({ accountId, type, payload }) => this.enqueue(accountId, type, payload));
    },
    flush: async (accountId) => {
      calls.flush.push(accountId);
      return { flushed: 1, pending: 0 };
    },
    importSubscriptions: async (accountId, feeds) => {
      calls.imports.push({ accountId, feeds });
      return {
        total: feeds.length, added: feeds.length, duplicates: 0, abnormal: 0,
        results: feeds.map((feed) => ({
          input: feed.xmlUrl, disposition: 'added',
          feed: { id: `remote-${feeds.indexOf(feed)}`, accountId, ...feed },
          result: { ok: true }
        }))
      };
    },
    previewFeedMigration: async (input) => {
      calls.previews.push(input);
      return { confirmationToken: 'preview-token', summary: { total: input.feedIds.length }, items: [] };
    },
    migrateFeedsToAccount: async (input) => {
      calls.migrations.push(input);
      return { migrationId: 'migration-1', summary: { total: input.feedIds.length, migrated: input.feedIds.length, failed: 0 }, items: [] };
    }
  };
}

test('AppService startup resumes persisted FreshRSS mutations', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-startup-'));
  const syncAccountService = createSyncDouble();
  const service = new TidingsService(dir, {
    syncAccountService,
    BrowserWindow: { getAllWindows: () => [] }
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await service.init();

  assert.equal(syncAccountService.calls.resume, 1);
  assert.equal(syncAccountService.calls.recover, 1);
  assert.deepEqual(syncAccountService.calls.network, [true]);
});


function createService(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-app-'));
  const syncAccountService = createSyncDouble();
  const service = new TidingsService(dir, {
    syncAccountService,
    BrowserWindow: { getAllWindows: () => [] }
  });
  service.store.load();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, service, syncAccountService };
}

function seedRemoteEntry(service) {
  const feed = service.store.upsertFeed({
    accountId: 'account-1', provider: 'freshrss', remoteId: 'feed/1',
    remoteCategoryIds: ['user/-/label/Tech', 'user/-/label/Archive'], category: 'Tech',
    xmlUrl: 'https://example.com/feed.xml', title: 'Remote feed'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'remote-entry-1', accountId: 'account-1', provider: 'freshrss',
    remoteId: 'tag:google.com,2005:reader/item/1', title: 'Remote entry',
    link: 'https://example.com/entry-1', publishedAt: '2026-08-15T00:00:00.000Z'
  }]);
  return { feed, entry: service.data.entries.find((item) => item.id === 'remote-entry-1') };
}

test('AppService exposes only sync account metadata and removes account-bound local data on disconnect', async (t) => {
  const { service } = createService(t);
  const { feed } = seedRemoteEntry(service);
  service.data.settings.sync.accounts = [{
    id: 'account-1', credentials: { auth: 'must-not-render' }, serverUrl: 'https://rss.example.com'
  }];

  const masked = service.maskSettings(service.data.settings);
  assert.equal(masked.sync.accounts.length, 1);
  assert.equal(Object.hasOwn(masked.sync.accounts[0], 'credentials'), false);
  assert.doesNotMatch(JSON.stringify(masked), /must-not-render/);

  let durableDeletes = 0;
  const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
  service.store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };
  const removed = await service.removeSyncAccount('account-1');
  assert.equal(removed.removedFeeds, 1);
  assert.equal(durableDeletes, 1);
  assert.equal(service.data.feeds.some((item) => item.id === feed.id), false);
  assert.equal(service.data.entries.some((item) => item.feedId === feed.id), false);
});

test('AppService strips renderer-supplied account ids, sessions, and unknown fields', async (t) => {
  const { service, syncAccountService } = createService(t);
  let addedInput;
  let updatedPatch;
  syncAccountService.addAccount = async (input) => {
    addedInput = input;
    return { account: { id: 'generated', ...input } };
  };
  syncAccountService.updateAccount = async (_id, patch) => {
    updatedPatch = patch;
    return { id: 'account-1', ...patch };
  };

  await service.addSyncAccount({
    id: 'attacker-chosen', provider: 'freshrss', displayName: 'Safe', serverUrl: 'https://rss.example.com',
    username: 'reader', password: 'password', credentials: { auth: 'forged' }, status: 'ok'
  });
  await service.updateSyncAccount('account-1', {
    displayName: 'Updated', apiPassword: '', credentials: { auth: 'forged' }, lastSyncAt: 'forged'
  });

  assert.equal(Object.hasOwn(addedInput, 'id'), false);
  assert.equal(Object.hasOwn(addedInput, 'credentials'), false);
  assert.equal(Object.hasOwn(addedInput, 'status'), false);
  assert.deepEqual(updatedPatch, { displayName: 'Updated' });
});

test('AppService materializes FreshRSS HTML into visible reader content', (t) => {
  const { service } = createService(t);
  const { entry } = seedRemoteEntry(service);
  service.store.updateEntries([entry.id], {
    contentHtml: '<p>Visible FreshRSS body</p><p>Second paragraph</p>',
    text: 'Visible FreshRSS body Second paragraph',
    body: []
  });

  const content = service.toContent(service.data.entries.find((item) => item.id === entry.id));

  assert.equal(content.body.length >= 2, true);
  assert.match(content.body.map((block) => block.zh || block.html || '').join(' '), /Visible FreshRSS body/);
});

test('AppService never locally extracts authoritative FreshRSS content', async (t) => {
  const { service } = createService(t);
  const feed = service.store.upsertFeed({
    id: 'remote-authoritative-feed',
    title: 'Private X feed',
    xmlUrl: 'https://rss.example.com/private-x.xml',
    accountId: 'account-1',
    provider: 'freshrss',
    remoteId: 'feed/private-x'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'remote-authoritative-entry',
    accountId: 'account-1',
    provider: 'freshrss',
    remoteId: 'item/private-x',
    title: 'Private post',
    link: 'https://x.example/private/post',
    contentHtml: '<p>FreshRSS-only body</p>',
    text: 'FreshRSS-only body',
    body: []
  }]);
  let extractorCalls = 0;
  service.articleExtractor = { run: async () => { extractorCalls += 1; throw new Error('must not run'); } };

  const updated = await service.enrichEntry('remote-authoritative-entry', { force: true, attachments: false });

  assert.equal(extractorCalls, 0);
  assert.equal(updated.contentHtml, '<p>FreshRSS-only body</p>');
  assert.equal(service.getEntryDetail(updated.id).needsFullTextFetch, false);
});

test('account-scoped queries choose the remote canonical copy instead of a richer Local copy', (t) => {
  const { service } = createService(t);
  const localFeed = service.store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/local.xml' });
  const remoteFeed = service.store.upsertFeed({
    title: 'Remote', xmlUrl: 'https://example.com/remote.xml', accountId: 'account-1', provider: 'freshrss', remoteId: 'feed/remote'
  });
  service.store.upsertEntries(localFeed.id, [{
    id: 'local-copy', title: 'Same post', link: 'https://example.com/post', text: 'Local extracted body',
    contentHtml: '<p>Local extracted body</p>', fullTextStatus: 'full', body: []
  }]);
  service.store.upsertEntries(remoteFeed.id, [{
    id: 'remote-copy', accountId: 'account-1', provider: 'freshrss', remoteId: 'item/remote',
    title: 'Same post', link: 'https://example.com/post', text: 'FreshRSS body', contentHtml: '<p>FreshRSS body</p>', body: []
  }]);

  const result = service.queryEntries({ view: 'articles', feedIds: [remoteFeed.id] });

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'remote-copy');
  assert.match(service.getEntryDetail(result.items[0].id).rawHtml, /FreshRSS body/);
});

test('account-scoped empty queries and bulk read actions never fall through to other accounts', (t) => {
  const { service } = createService(t);
  const { entry: remoteEntry } = seedRemoteEntry(service);
  const localFeed = service.store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/local-only.xml' });
  service.store.upsertEntries(localFeed.id, [{
    id: 'local-only-entry', title: 'Local only', link: 'https://example.com/local-only', read: false
  }]);

  assert.equal(service.queryEntries({ view: 'articles', accountId: 'account-with-no-feeds' }).total, 0);
  assert.deepEqual(service.queryEntries({ view: 'articles', accountId: '' }).items.map((item) => item.id), ['local-only-entry']);

  service.markQueryRead({ view: 'articles', accountId: 'account-1' }, true);

  assert.equal(service.data.entries.find((entry) => entry.id === remoteEntry.id).read, true);
  assert.equal(service.data.entries.find((entry) => entry.id === 'local-only-entry').read, false);
});

test('AppService persists remote read and star mutations before changing local entry state', async (t) => {
  const { service, syncAccountService } = createService(t);
  const { entry } = seedRemoteEntry(service);

  service.markRead(entry.id, true);
  service.toggleStar(entry.id);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(syncAccountService.calls.enqueue, [
    {
      accountId: 'account-1', type: 'entry.read',
      payload: { remoteId: 'tag:google.com,2005:reader/item/1', read: true }
    },
    {
      accountId: 'account-1', type: 'entry.star',
      payload: { remoteId: 'tag:google.com,2005:reader/item/1', starred: true }
    }
  ]);
  assert.equal(service.data.entries.find((item) => item.id === entry.id).read, true);
  assert.equal(service.data.entries.find((item) => item.id === entry.id).starred, true);
  assert.deepEqual(syncAccountService.calls.flush, ['account-1', 'account-1']);
});


test('canonical duplicates never propagate Local state into a FreshRSS account', async (t) => {
  const { service, syncAccountService } = createService(t);
  const { entry: remoteEntry } = seedRemoteEntry(service);
  const localFeed = service.store.upsertFeed({
    title: 'Local duplicate', xmlUrl: 'https://local.example.com/duplicate.xml', category: 'Local'
  });
  service.store.upsertEntries(localFeed.id, [{
    id: 'local-duplicate-entry', feedId: localFeed.id, title: remoteEntry.title,
    link: remoteEntry.link, publishedAt: remoteEntry.publishedAt, read: false, starred: false
  }]);

  service.markRead('local-duplicate-entry', true);
  service.toggleStar('local-duplicate-entry');
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(syncAccountService.calls.enqueue, []);
  assert.equal(service.data.entries.find((item) => item.id === 'local-duplicate-entry').read, true);
  assert.equal(service.data.entries.find((item) => item.id === 'local-duplicate-entry').starred, true);
  assert.equal(service.data.entries.find((item) => item.id === remoteEntry.id).read, false);
  assert.equal(service.data.entries.find((item) => item.id === remoteEntry.id).starred, false);
});

test('bulk feed moves write once, retag matching entries in one batch and ignore duplicate IDs', (t) => {
  const { service, syncAccountService } = createService(t);
  const { feed, entry } = seedRemoteEntry(service);
  const local = service.store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/local', category: 'Tech' });
  const other = service.store.upsertFeed({ title: 'Other', xmlUrl: 'https://example.com/other', category: 'Tech' });
  service.store.upsertEntries(local.id, [{ id: 'local', title: 'Local article', type: 'articles' }]);
  service.store.upsertEntries(other.id, [{ id: 'other', title: 'Other article', type: 'articles' }]);
  const writes = t.mock.method(service.store, 'writeNow');
  const persistence = service.store.entryPersistenceTarget();
  const upserts = persistence ? t.mock.method(persistence, 'upsertEntries') : null;
  assert.deepEqual(service.moveFeeds([local.id, feed.id, local.id], { type: 'pictures' }), {
    updatedFeeds: 2, updatedEntries: 2
  });
  assert.equal(writes.mock.callCount(), 1);
  if (upserts) assert.equal(upserts.mock.callCount(), 1);
  assert.equal(entry.type, 'pictures');
  assert.equal(feed.manualType, true);
  assert.equal(local.manualType, true);
  assert.equal(service.data.entries.find((item) => item.id === 'other').type, 'articles');
  assert.equal(service.data.entries.find((item) => item.id === 'local').type, 'pictures');
  assert.deepEqual(syncAccountService.calls.enqueue, []);
  assert.throws(() => service.moveFeeds([local.id, 'removed'], { type: 'articles' }), { code: 'FEED_NOT_FOUND' });
  assert.throws(() => service.moveFeeds([local.id], { type: 'all' }), { code: 'CATEGORY_VIEW_INVALID' });
  assert.throws(() => service.moveFeeds([local.id], { category: ' ' }), { code: 'CATEGORY_NAME_REQUIRED' });
  assert.equal(local.type, 'pictures');
  assert.equal(writes.mock.callCount(), 1);
});

test('single and bulk category moves reuse scoped labels without renaming remote siblings', async (t) => {
  const { service, syncAccountService } = createService(t);
  const { feed } = seedRemoteEntry(service);
  const original = service.data.categories.find((item) => item.id === feed.categoryId);
  const sibling = (index) => service.store.upsertFeed({
    accountId: 'account-1', provider: 'freshrss', remoteId: `feed/${index}`,
    remoteCategoryIds: [original.remoteId], category: original.name,
    xmlUrl: `https://example.com/feed-${index}.xml`, title: `Sibling ${index}`
  });
  const first = sibling(2);
  const second = sibling(3);
  const other = sibling(4);
  const local = service.store.upsertCategory('News');
  const target = service.store.upsertCategory('News', {
    accountId: 'account-1', provider: 'freshrss', remoteId: 'user/-/label/News'
  });
  service.updateFeed(feed.id, { category: 'News' });
  assert.equal(feed.categoryId, target.id);
  assert.notEqual(feed.categoryId, local.id);
  assert.equal(original.name, 'Tech');
  await new Promise((resolve) => setImmediate(resolve));
  syncAccountService.calls.flush.length = 0;
  const enqueueBatch = t.mock.method(syncAccountService, 'enqueueBatch');
  const writes = t.mock.method(service.store, 'writeNow');
  service.moveFeeds([first.id, second.id, first.id, feed.id], { category: 'News' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(enqueueBatch.mock.callCount(), 1);
  const changes = enqueueBatch.mock.calls[0].arguments[0];
  assert.equal(changes.length, 2);
  for (const change of changes) {
    assert.equal(change.payload.categoryId, 'News');
    assert.deepEqual(change.payload.removeCategoryIds, ['user/-/label/Tech']);
  }
  assert.deepEqual(syncAccountService.calls.flush, ['account-1']);
  assert.equal(first.categoryId, target.id);
  assert.equal(second.categoryId, target.id);
  assert.equal(other.categoryId, original.id);
  assert.equal(original.name, 'Tech');
  assert.equal(service.data.categories.filter((item) => item.name === 'News').length, 2);
});

test('a rejected batch leaves local and remote subscriptions and categories untouched', (t) => {
  const { service, syncAccountService } = createService(t);
  const { feed } = seedRemoteEntry(service);
  const local = service.store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/local', category: 'Tech' });
  const before = structuredClone(service.data.categories);
  const originalIds = [local.categoryId, feed.categoryId];
  syncAccountService.enqueueBatch = () => { throw Object.assign(new Error('Full'), { code: 'SYNC_QUEUE_FULL' }); };
  assert.throws(() => service.moveFeeds([local.id, feed.id], { category: 'More' }), { code: 'SYNC_QUEUE_FULL' });
  assert.deepEqual([local.categoryId, feed.categoryId], originalIds);
  assert.deepEqual(service.data.categories, before);
  assert.deepEqual(syncAccountService.calls.flush, []);
  service.store.migrationEntryWriteBlocked = true;
  assert.throws(() => service.moveFeeds([feed.id, local.id], { type: 'x' }), { code: 'ENTRY_MIGRATION_BUSY' });
  assert.notEqual(feed.type, 'x');
  assert.notEqual(local.type, 'x');
});

test('AppService routes remote subscription edits, removal and refresh through the sync account', async (t) => {
  const { service, syncAccountService } = createService(t);
  const { feed } = seedRemoteEntry(service);

  service.updateFeed(feed.id, { title: 'Renamed remote feed', category: 'News' });
  const refreshed = await service.refreshAll({ fetchIcon: false });
  await service.removeFeed(feed.id);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(syncAccountService.calls.enqueue[0], {
    accountId: 'account-1',
    type: 'subscription.update',
    payload: {
      remoteId: 'feed/1', title: 'Renamed remote feed',
      categoryId: 'News', removeCategoryIds: ['user/-/label/Tech', 'user/-/label/Archive']
    }
  });
  assert.deepEqual(syncAccountService.calls.enqueue[1], {
    accountId: 'account-1', type: 'subscription.remove', payload: { remoteId: 'feed/1' }
  });
  assert.equal(syncAccountService.calls.sync.includes('account-1'), true);
  assert.equal(refreshed.some((result) => result.remote && result.accountId === 'account-1' && result.ok), true);
});

test('AppService refreshes an explicitly scoped FreshRSS account even with no projected feeds', async (t) => {
  const { service, syncAccountService } = createService(t);

  const refreshed = await service.refreshAll({
    feedIds: [],
    accountIds: ['account-1'],
    fetchIcon: false,
    source: 'manual'
  });

  assert.deepEqual(syncAccountService.calls.sync, ['account-1']);
  assert.deepEqual(refreshed, [{
    ok: true,
    remote: true,
    accountId: 'account-1',
    count: 1,
    inserted: 0
  }]);
});

test('scheduled refresh syncs each enabled FreshRSS account once per stable interval', async (t) => {
  const { service, syncAccountService } = createService(t);
  const intervalMs = service.data.settings.general.refreshIntervalMinutes * 60 * 1000;

  await service.refreshAll({ source: 'scheduled', fetchIcon: false });
  assert.deepEqual(syncAccountService.calls.sync, ['account-1']);

  syncAccountService.calls.sync.length = 0;
  const account = syncAccountService.listAccounts()[0];
  account.lastSyncAt = new Date().toISOString();
  syncAccountService.listAccounts = () => [{ ...account }];
  await service.refreshAll({ source: 'scheduled', fetchIcon: false });
  assert.deepEqual(syncAccountService.calls.sync, []);
  assert.ok(intervalMs >= 5 * 60 * 1000);
});

test('automatic remote refresh waits for foreground idle while manual sync stays immediate', async (t) => {
  const { service, syncAccountService } = createService(t);
  let foregroundWaits = 0;
  const syncEvents = [];
  service.waitForForegroundIdle = async () => { foregroundWaits += 1; };
  syncAccountService.syncNow = async (accountId, options = {}) => {
    syncEvents.push({
      source: options.source || 'manual',
      foregroundWaits
    });
    return {
      ok: true,
      account: syncAccountService.listAccounts()[0],
      pulled: { items: 0, insertedEntries: 0 },
      accountId
    };
  };

  foregroundWaits = 0;
  await service.refreshAll({ source: 'startup', fetchIcon: false });
  assert.deepEqual(syncEvents.at(-1), { source: 'startup', foregroundWaits: 1 });

  foregroundWaits = 0;
  await service.refreshAll({ source: 'scheduled', fetchIcon: false });
  assert.deepEqual(syncEvents.at(-1), { source: 'scheduled', foregroundWaits: 1 });

  foregroundWaits = 0;
  await service.syncAccountNow('account-1', { source: 'manual' });
  assert.deepEqual(syncEvents.at(-1), { source: 'manual', foregroundWaits: 0 });
  assert.equal(foregroundWaits, 0);
});

test('AppService remote apply yields to the event loop before its atomic store batch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-app-yield-'));
  const service = new TidingsService(dir, { BrowserWindow: { getAllWindows: () => [] } });
  service.store.load();
  t.after(() => {
    service.beginShutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const account = {
    id: 'account-yield', provider: 'freshrss', displayName: 'Yield',
    serverUrl: 'https://rss.example.com/api/greader.php', username: 'reader',
    enabled: true, credentials: { auth: 'auth' }
  };
  service.store.upsertSyncAccount(account);
  service.syncAccountService.registerProvider('freshrss', () => ({
    pull: async () => ({
      subscriptions: [{ id: 'feed/yield', url: 'https://example.com/yield.xml', title: 'Yield feed' }],
      categories: [],
      items: Array.from({ length: 500 }, (_, index) => ({
        id: `item/yield-${index}`, subscriptionId: 'feed/yield', title: `Yield ${index}`,
        url: `https://example.com/yield/${index}`, content: { content: `<p>${index}</p>` }
      }))
    })
  }));
  service.waitForForegroundIdle = async () => {
    throw new Error('manual sync must not wait for foreground idle');
  };
  let eventLoopAdvanced = false;
  let appliedAfterYield = false;
  const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
  service.store.withDurableEntryDelete = async (apply) => {
    appliedAfterYield = eventLoopAdvanced;
    return withDurableEntryDelete(apply);
  };
  setImmediate(() => { eventLoopAdvanced = true; });

  const result = await service.syncAccountNow(account.id, { source: 'manual' });

  assert.equal(appliedAfterYield, true);
  assert.equal(result.pulled.items, 500);
  assert.equal(service.data.entries.length, 500);
});

test('remote add preserves the server title and category and always closes progress', async (t) => {
  const { service, syncAccountService } = createService(t);
  const progress = [];
  const url = 'https://example.com/new.xml';
  syncAccountService.syncNow = async (accountId) => {
    const feed = service.store.upsertFeed({
      accountId, provider: 'freshrss', remoteId: 'feed/new',
      xmlUrl: url, title: 'Natural server title', category: 'Server category'
    });
    return { ok: true, account: syncAccountService.listAccounts()[0], pulled: { items: 0, insertedEntries: 0 }, feed };
  };

  const result = await service.addFeeds({ text: url, accountId: 'account-1' }, {
    onProgress: (event) => progress.push(event)
  });

  assert.deepEqual(syncAccountService.calls.enqueue[0], {
    accountId: 'account-1', type: 'subscription.add',
    payload: { url, title: '', categoryId: '' }
  });
  assert.equal(result.added, 1);
  assert.deepEqual(progress.map((event) => event.phase), ['start', 'item-start', 'item-done', 'done']);
  assert.equal(result.results[0].feed.title, 'Natural server title');
});

test('remote add failure becomes a completed abnormal progress result', async (t) => {
  const { service, syncAccountService } = createService(t);
  const progress = [];
  syncAccountService.syncNow = async () => { throw Object.assign(new Error('offline'), { code: 'SYNC_NETWORK_ERROR' }); };

  const result = await service.addFeeds({ text: 'https://example.com/fail.xml', accountId: 'account-1' }, {
    onProgress: (event) => progress.push(event)
  });

  assert.equal(result.abnormal, 1);
  assert.equal(result.results[0].result.errorCode, 'SYNC_NETWORK_ERROR');
  assert.deepEqual(progress.map((event) => event.phase), ['start', 'item-start', 'item-done', 'done']);
});

test('remote batch add keeps the selected FreshRSS account and imports every target remotely', async (t) => {
  const { service, syncAccountService } = createService(t);
  const progress = [];

  const result = await service.addFeeds({
    text: 'https://example.com/one.xml\nhttps://example.com/two.xml',
    accountId: 'account-1',
    category: 'News'
  }, { onProgress: (event) => progress.push(event) });

  assert.equal(result.added, 2);
  assert.deepEqual(syncAccountService.calls.imports, [{
    accountId: 'account-1',
    feeds: [
      { xmlUrl: 'https://example.com/one.xml', title: 'https://example.com/one.xml', category: 'News' },
      { xmlUrl: 'https://example.com/two.xml', title: 'https://example.com/two.xml', category: 'News' }
    ]
  }]);
  assert.deepEqual(progress.map((event) => event.phase), ['start', 'item-start', 'item-start', 'item-done', 'item-done', 'done']);
});

test('AppService delegates migration preview and confirmed migration without exposing remote identity patches', async (t) => {
  const { service, syncAccountService } = createService(t);
  const local = service.store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/local.xml' });

  const preview = await service.previewFeedMigration({ feedIds: [local.id], targetAccountId: 'account-1' });
  const migrated = await service.migrateFeedsToSyncAccount({
    feedIds: [local.id], targetAccountId: 'account-1', confirmationToken: preview.confirmationToken,
    provider: 'forged', remoteId: 'forged'
  });

  assert.equal(migrated.summary.migrated, 1);
  assert.deepEqual(syncAccountService.calls.previews, [{ feedIds: [local.id], targetAccountId: 'account-1' }]);
  assert.deepEqual(syncAccountService.calls.migrations, [{
    feedIds: [local.id], targetAccountId: 'account-1', confirmationToken: 'preview-token'
  }]);
});

test('remote OPML is accepted only after FreshRSS confirms or reconciles the import', async (t) => {
  const { dir, service, syncAccountService } = createService(t);
  const opmlPath = path.join(dir, 'remote.opml');
  fs.writeFileSync(opmlPath, `<?xml version="1.0"?><opml version="2.0"><body>
    <outline type="rss" text="Remote" xmlUrl="https://example.com/remote.xml"/>
  </body></opml>`);
  let completeImport;
  syncAccountService.importSubscriptions = () => new Promise((resolve) => { completeImport = resolve; });
  const accepted = [];

  const pending = service.importOpmlAndRefresh(opmlPath, {
    targetAccountId: 'account-1',
    onAccepted: (event) => accepted.push(event)
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accepted.length, 0);

  completeImport({
    total: 1, added: 1, duplicates: 0, abnormal: 0,
    results: [{ input: 'https://example.com/remote.xml', disposition: 'added', result: { ok: true } }]
  });
  const result = await pending;

  assert.equal(result.added, 1);
  assert.deepEqual(accepted, [{
    phase: 'accepted', added: 1, duplicates: 0, abnormal: 0, refreshTotal: 1
  }]);
});

test('Local OPML import remains an independent account scope when FreshRSS already has the same URL', (t) => {
  const { dir, service } = createService(t);
  seedRemoteEntry(service);
  const opmlPath = path.join(dir, 'same-url.opml');
  fs.writeFileSync(opmlPath, `<?xml version="1.0"?><opml version="2.0"><body>
    <outline type="rss" text="Local copy" xmlUrl="https://example.com/feed.xml"/>
  </body></opml>`);

  const result = service.importOpml(opmlPath);

  assert.equal(result.imported, 1);
  assert.equal(service.data.feeds.filter((feed) => feed.xmlUrl === 'https://example.com/feed.xml').length, 2);
  assert.equal(service.data.feeds.some((feed) => feed.xmlUrl === 'https://example.com/feed.xml' && !feed.accountId), true);
});

test('remote OPML maps failed and repeated rows back to their original positions', async (t) => {
  const { dir, service, syncAccountService } = createService(t);
  const file = path.join(dir, 'mixed.opml');
  const urls = ['bad', 'https://example.net/feed', 'broken', 'https://example.net/feed'];
  fs.writeFileSync(file, '<opml><body>' + urls.map((url) => `<outline xmlUrl="${url}"/>`).join('') + '</body></opml>');
  syncAccountService.importSubscriptions = async (_, feeds) => {
    assert.equal(feeds.length, 2);
    return {
      added: 1, duplicates: 1, abnormal: 0,
      results: [
        { index: 0, input: urls[1], disposition: 'added' },
        { index: 1, input: urls[3], disposition: 'duplicate', duplicateOf: 0 }
      ]
    };
  };
  const result = await service.importOpmlAndRefresh(file, { targetAccountId: 'account-1' });
  assert.equal(result.total, 4);
  assert.equal(result.abnormal, 2);
  assert.deepEqual(result.results.map((item) => item.index), [0, 1, 2, 3]);
  assert.deepEqual(result.results.map((item) => item.input), urls);
  assert.equal(result.results[3].duplicateOf, 1);
});

test('incomplete OPML leaves local and remote subscriptions untouched', async (t) => {
  const { dir, service, syncAccountService } = createService(t);
  const file = path.join(dir, 'partial.opml');
  fs.writeFileSync(file, '<opml><body><outline xmlUrl="https://example.net/feed"/>');
  const original = service.addFeed({ xmlUrl: 'https://example.net/existing' });
  for (const targetAccountId of ['', 'account-1']) {
    await assert.rejects(service.importOpmlAndRefresh(file, { targetAccountId }), { code: 'OPML_INVALID' });
  }
  assert.deepEqual(service.data.feeds, [original]);
  assert.deepEqual(syncAccountService.calls.imports, []);
});
