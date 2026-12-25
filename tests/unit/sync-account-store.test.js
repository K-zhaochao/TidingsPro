const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_SETTINGS } = require('../../src/main/defaults');
const { buildConfigPackage, mergeConfigPackage, sanitizeSyncSettings } = require('../../src/main/config-package');
const { SecretCodec, ENCRYPTED_KEY } = require('../../src/main/secret-codec');
const { JsonStore, MAX_SYNC_MUTATIONS, normalizeSyncAccount, stableId } = require('../../src/main/store');

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`secured:${value}`, 'utf8'),
    decryptString: (value) => value.toString('utf8').replace(/^secured:/, '')
  };
}

function account(overrides = {}) {
  return {
    id: 'sync:freshrss:home',
    provider: 'freshrss',
    displayName: 'Home FreshRSS',
    serverUrl: 'https://user:url-password@rss.example/api/?access_token=url-secret&format=json',
    username: 'reader',
    enabled: true,
    status: 'idle',
    lastSyncAt: '',
    lastErrorCode: '',
    credentials: {
      password: 'api-password-secret',
      sessionToken: 'session-token-secret'
    },
    ...overrides
  };
}

test('defaults and legacy settings normalize to an empty sync account list', () => {
  assert.deepEqual(DEFAULT_SETTINGS.sync.accounts, []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-defaults-'));
  try {
    const store = new JsonStore(dir);
    const data = store.load();
    assert.deepEqual(data.settings.sync.accounts, []);
    assert.deepEqual(data.syncMutationQueue, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migrates the legacy lastSyncedAt account field to lastSyncAt', () => {
  const normalized = normalizeSyncAccount(account({
    lastSyncAt: undefined,
    lastSyncedAt: '2026-08-15T08:00:00.000Z'
  }));
  assert.equal(normalized.lastSyncAt, '2026-08-15T08:00:00.000Z');
  assert.equal(normalized.lastSyncedAt, undefined);
});

test('persists the exclusive remote display preference as safe account metadata', () => {
  assert.equal(normalizeSyncAccount(account({ showOnlyThisAccount: true })).showOnlyThisAccount, true);
  assert.equal(normalizeSyncAccount(account({ showOnlyThisAccount: false })).showOnlyThisAccount, false);
});

test('persists encrypted sync credentials while keeping runtime credentials available to main', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-secret-'));
  try {
    const safeStorage = fakeSafeStorage();
    const store = new JsonStore(dir, { secretCodec: new SecretCodec(safeStorage) });
    store.load();
    const saved = store.upsertSyncAccount(account());

    assert.equal(saved.serverUrl, 'https://rss.example/api/?format=json');
    assert.equal(saved.credentials.password, 'api-password-secret');
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
    assert.equal(typeof disk.settings.sync.accounts[0].credentials[ENCRYPTED_KEY], 'string');
    assert.doesNotMatch(JSON.stringify(disk), /api-password-secret|session-token-secret|url-password|url-secret/);

    const reloaded = new JsonStore(dir, { secretCodec: new SecretCodec(safeStorage) }).load();
    assert.deepEqual(reloaded.settings.sync.accounts[0].credentials, {
      password: 'api-password-secret',
      sessionToken: 'session-token-secret'
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('never writes new sync credentials when secure storage is unavailable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-session-secret-'));
  try {
    const store = new JsonStore(dir, {
      secretCodec: new SecretCodec({ isEncryptionAvailable: () => false })
    });
    store.load();
    store.upsertSyncAccount(account());

    assert.equal(store.getData().settings.sync.accounts[0].credentials.password, 'api-password-secret');
    assert.equal(store.credentialStorageStatus(), 'session');
    const raw = fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8');
    assert.doesNotMatch(raw, /api-password-secret|session-token-secret/);
    assert.deepEqual(JSON.parse(raw).settings.sync.accounts[0].credentials, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preserves existing encrypted sync credentials across unrelated saves while secure storage is locked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-locked-secret-'));
  let available = true;
  const safeStorage = fakeSafeStorage();
  safeStorage.isEncryptionAvailable = () => available;
  try {
    const writer = new JsonStore(dir, { secretCodec: new SecretCodec(safeStorage) });
    writer.load();
    writer.upsertSyncAccount(account());
    const before = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));

    available = false;
    const locked = new JsonStore(dir, { secretCodec: new SecretCodec(safeStorage) });
    assert.deepEqual(locked.load().settings.sync.accounts[0].credentials, {});
    locked.updateSettings({ general: { language: 'en-US' } });
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
    assert.deepEqual(after.settings.sync.accounts[0].credentials, before.settings.sync.accounts[0].credentials);

    available = true;
    const recovered = new JsonStore(dir, { secretCodec: new SecretCodec(safeStorage) }).load();
    assert.equal(recovered.settings.sync.accounts[0].credentials.password, 'api-password-secret');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings projection keeps safe metadata while config packages exclude all sync accounts and runtime state', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.sync.accounts = [account()];
  const data = {
    settings,
    categories: [],
    feeds: [],
    syncMutationQueue: [{
      idempotencyKey: 'read:entry-1',
      accountId: 'sync:freshrss:home',
      payload: { token: 'queue-secret' }
    }]
  };

  const projected = sanitizeSyncSettings(settings.sync);
  const pkg = buildConfigPackage(data, { includeSecrets: true });
  const projectedJson = JSON.stringify(projected);
  const packageJson = JSON.stringify(pkg);
  assert.match(projectedJson, /Home FreshRSS/);
  assert.doesNotMatch(projectedJson, /credentials|api-password-secret|session-token-secret|url-password|url-secret/);
  assert.doesNotMatch(packageJson, /Home FreshRSS|credentials|api-password-secret|session-token-secret|url-password|url-secret/);
  assert.doesNotMatch(packageJson, /runtime-only-error|queue-secret|syncMutationQueue/);
  assert.equal(projected.accounts[0].status, 'idle');
  assert.equal(projected.accounts[0].lastSyncAt, '');
  assert.equal(pkg.settings.sync, undefined);
});

test('config import preserves the complete local sync account state', () => {
  const local = {
    settings: structuredClone(DEFAULT_SETTINGS),
    categories: [],
    feeds: []
  };
  local.settings.sync.accounts = [account()];
  const remote = structuredClone(local);
  remote.settings.sync.accounts = [account({
    id: 'sync:freshrss:other',
    displayName: 'Remote account must not import',
    credentials: { password: 'remote-password-must-not-export' }
  })];
  const pkg = buildConfigPackage(remote, { includeSecrets: true });

  mergeConfigPackage(local, pkg, { importSecrets: true });

  assert.equal(local.settings.sync.accounts.length, 1);
  assert.equal(local.settings.sync.accounts[0].displayName, 'Home FreshRSS');
  assert.equal(local.settings.sync.accounts[0].credentials.password, 'api-password-secret');
});

test('persists remote feed and entry identities across reloads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-identity-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({
      title: 'Remote feed',
      xmlUrl: 'https://example.com/feed.xml',
      accountId: 'sync:freshrss:home',
      provider: 'freshrss',
      remoteId: 'feed/42',
      remoteCategoryIds: ['user/-/label/Tech']
    });
    store.upsertEntries(feed.id, [{
      id: 'entry-1',
      title: 'Remote entry',
      link: 'https://example.com/entry/1',
      accountId: 'sync:freshrss:home',
      provider: 'freshrss',
      remoteId: 'tag:google.com,2005:reader/item/0000000000000042',
      publishedAt: '2026-08-15T00:00:00.000Z'
    }]);

    const data = new JsonStore(dir).load();
    assert.deepEqual(data.feeds[0].remoteCategoryIds, ['user/-/label/Tech']);
    assert.equal(data.feeds[0].remoteId, 'feed/42');
    assert.equal(data.entries[0].accountId, 'sync:freshrss:home');
    assert.equal(data.entries[0].remoteId, 'tag:google.com,2005:reader/item/0000000000000042');

    const updatedFeed = store.upsertFeed({
      title: 'Remote feed moved',
      xmlUrl: 'https://example.com/new-feed.xml',
      accountId: 'sync:freshrss:home',
      provider: 'freshrss',
      remoteId: 'feed/42'
    });
    assert.equal(updatedFeed.id, feed.id);
    assert.equal(store.getData().feeds.length, 1);

    store.upsertEntries(feed.id, [{
      id: 'entry-new-local-id',
      title: 'Remote entry renamed',
      link: 'https://example.com/entry/new-link',
      accountId: 'sync:freshrss:home',
      provider: 'freshrss',
      remoteId: 'tag:google.com,2005:reader/item/0000000000000042',
      publishedAt: '2026-08-15T00:00:00.000Z'
    }]);
    assert.equal(store.getData().entries.length, 1);
    assert.equal(store.getData().entries[0].id, 'entry-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mutation queue is idempotent, bounded, retryable and persistent without dropping work', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-queue-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    store.enqueueSyncMutation({
      idempotencyKey: 'read:entry-1',
      accountId: 'account-1',
      type: 'set-read',
      resourceType: 'entry',
      resourceId: 'entry-1',
      remoteId: 'remote-1',
      payload: { read: true, password: 'must-not-reach-queue-disk' },
      nextAttemptAt: '2026-08-15T00:00:00.000Z'
    });
    store.failSyncMutation('read:entry-1', {
      nextAttemptAt: '2026-08-15T01:00:00.000Z',
      lastErrorCode: 'NETWORK_TIMEOUT'
    });
    store.enqueueSyncMutation({
      idempotencyKey: 'read:entry-1',
      accountId: 'account-1',
      type: 'set-read',
      payload: { read: false },
      nextAttemptAt: '2026-08-15T02:00:00.000Z'
    });
    assert.equal(store.getData().syncMutationQueue.length, 1);
    assert.equal(store.getData().syncMutationQueue[0].attempts, 0);
    assert.equal(store.getData().syncMutationQueue[0].lastErrorCode, '');
    assert.deepEqual(store.getData().syncMutationQueue[0].payload, { read: false });
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'), /must-not-reach-queue-disk/);

    store.getData().syncMutationQueue = [];
    for (let index = 0; index < MAX_SYNC_MUTATIONS; index += 1) {
      store.getData().syncMutationQueue.push({
        idempotencyKey: `star:${index}`,
        accountId: 'account-1',
        type: 'set-starred',
        payload: { starred: true },
        createdAt: new Date(Date.UTC(2026, 7, 15, 3, 0, index)).toISOString()
      });
    }
    assert.throws(
      () => store.enqueueSyncMutation({ idempotencyKey: 'overflow', accountId: 'account-1', type: 'set-read' }),
      (error) => error.code === 'SYNC_QUEUE_FULL'
    );
    assert.equal(store.getData().syncMutationQueue.length, MAX_SYNC_MUTATIONS);
    assert.doesNotThrow(() => store.enqueueSyncMutation({
      idempotencyKey: 'star:0',
      accountId: 'account-1',
      type: 'set-starred',
      payload: { starred: false }
    }));
    assert.equal(store.getData().syncMutationQueue.length, MAX_SYNC_MUTATIONS);
    store.save();

    const reloaded = new JsonStore(dir).load();
    assert.equal(reloaded.syncMutationQueue.length, MAX_SYNC_MUTATIONS);
    assert.equal(reloaded.syncMutationQueue.some((item) => item.idempotencyKey === 'star:0'), true);
    assert.equal(reloaded.syncMutationQueue.some((item) => item.idempotencyKey === `star:${MAX_SYNC_MUTATIONS - 1}`), true);
    assert.equal(reloaded.syncMutationQueue.every((item) => Number.isInteger(item.attempts)), true);

    const due = new JsonStore(dir);
    due.load();
    assert.equal(due.dueSyncMutations({ now: '2026-08-16T00:00:00.000Z', limit: 10 }).length, 10);
    const firstKey = due.getData().syncMutationQueue[0].idempotencyKey;
    assert.equal(due.completeSyncMutation(firstKey), true);
    assert.equal(due.getData().syncMutationQueue.some((item) => item.idempotencyKey === firstKey), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('schema 7 scopes legacy categories independently for Local and each sync account', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-category-scope-'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'tidings-data.json'), JSON.stringify({
      schemaVersion: 6,
      settings: structuredClone(DEFAULT_SETTINGS),
      categories: [{ id: 'legacy-tech', name: 'Tech', order: 0 }],
      feeds: [
        { id: 'local', categoryId: 'legacy-tech', title: 'Local', xmlUrl: 'https://local.example/feed.xml' },
        {
          id: 'remote-a', categoryId: 'legacy-tech', title: 'Remote A', xmlUrl: 'https://a.example/feed.xml',
          accountId: 'account-a', provider: 'freshrss', remoteId: 'feed/a', remoteCategoryIds: ['user/-/label/Tech']
        },
        {
          id: 'remote-b', categoryId: 'legacy-tech', title: 'Remote B', xmlUrl: 'https://b.example/feed.xml',
          accountId: 'account-b', provider: 'freshrss', remoteId: 'feed/b', remoteCategoryIds: ['user/-/label/Tech']
        }
      ],
      entries: []
    }), { mode: 0o600 });

    const data = new JsonStore(dir).load();
    assert.equal(data.schemaVersion, 8);
    const categories = data.feeds.map((feed) => data.categories.find((category) => category.id === feed.categoryId));
    assert.deepEqual(categories.map((category) => category.name), ['Tech', 'Tech', 'Tech']);
    assert.deepEqual(categories.map((category) => category.accountId), ['', 'account-a', 'account-b']);
    assert.equal(new Set(categories.map((category) => category.id)).size, 3);
    assert.equal(categories[0].id, stableId('cat:Tech'));

    const store = new JsonStore(dir);
    store.load();
    const local = store.upsertCategory('Same');
    const remoteA = store.upsertCategory('Same', { accountId: 'account-a', provider: 'freshrss', remoteId: 'label/a' });
    const remoteB = store.upsertCategory('Same', { accountId: 'account-b', provider: 'freshrss', remoteId: 'label/a' });
    assert.equal(new Set([local.id, remoteA.id, remoteB.id]).size, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ordinary feed updates cannot rewrite remote ownership fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-feed-ownership-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({
      title: 'Remote',
      xmlUrl: 'https://example.com/feed.xml',
      accountId: 'account-a',
      provider: 'freshrss',
      remoteId: 'feed/a',
      remoteCategoryIds: ['label/a'],
      category: 'A'
    });
    store.updateFeed(feed.id, {
      title: 'Renamed',
      accountId: 'attacker',
      provider: 'other',
      remoteId: 'feed/forged',
      remoteCategoryIds: ['label/forged']
    });
    assert.deepEqual(
      [feed.accountId, feed.provider, feed.remoteId, feed.remoteCategoryIds],
      ['account-a', 'freshrss', 'feed/a', ['label/a']]
    );

    store.updateRemoteFeedProjection(feed.id, {
      accountId: 'account-a',
      provider: 'freshrss',
      remoteId: 'feed/a',
      remoteCategoryIds: ['label/b'],
      category: 'B'
    });
    assert.deepEqual(feed.remoteCategoryIds, ['label/b']);
    assert.equal(store.getData().categories.find((category) => category.id === feed.categoryId).accountId, 'account-a');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('feed migration journal survives restart and reconciliation keeps only matching private article state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-feed-migration-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const local = store.upsertFeed({
      title: 'Local feed',
      xmlUrl: 'https://example.com/feed.xml',
      category: 'Tech',
      type: 'pictures',
      manualType: true,
      tags: ['local-tag']
    });
    store.upsertEntries(local.id, [
      {
        id: 'local-match', title: 'Local title', link: 'https://example.com/articles/1#reader',
        publishedAt: '2026-08-18T00:00:00.000Z', read: true, starred: true,
        aiSummary: 'local-ai', translations: { 'zh-CN': '本地翻译' },
        contentHtml: '<p>cached full text</p>', text: 'cached full text', body: ['cached full text'],
        fullTextStatus: 'full', fullTextVersion: 2, fullTextFetchedAt: '2026-08-18T01:00:00.000Z',
        attachments: { hero: 'cached' }, subtitles: ['cached subtitle'], subtitleStatus: 'ready'
      },
      {
        id: 'local-history-only', title: 'Expired history', link: 'https://example.com/articles/expired',
        publishedAt: '2025-01-01T00:00:00.000Z', aiSummary: 'must leave active inventory'
      }
    ]);
    const remote = store.upsertFeed({
      title: 'Remote feed',
      xmlUrl: 'https://example.com/feed.xml',
      accountId: 'account-a', provider: 'freshrss', remoteId: 'feed/a',
      remoteCategoryIds: ['label/Tech'], category: 'Tech'
    });
    store.upsertEntries(remote.id, [{
      id: 'remote-match', title: 'Remote title', link: 'https://example.com/articles/1',
      accountId: 'account-a', provider: 'freshrss', remoteId: 'entry/a',
      publishedAt: '2026-08-18T00:00:00.000Z', read: false, starred: false,
      contentHtml: '<p>remote</p>'
    }]);

    const migration = store.beginFeedMigration({
      id: 'migration:test',
      accountId: 'account-a',
      provider: 'freshrss',
      feedIds: [local.id],
      preview: { newSubscriptions: 1 }
    });
    assert.equal(migration.status, 'pending');
    assert.equal(migration.backup.feedCount, 1);
    assert.equal(migration.backup.entryCount, 2);
    assert.equal(fs.statSync(path.join(dir, 'sync-migration-backups', migration.backup.file)).mode & 0o777, 0o600);
    assert.throws(() => store.beginFeedMigration({
      accountId: 'account-a', provider: 'freshrss', feedIds: [local.id]
    }), (error) => error.code === 'SYNC_MIGRATION_INVALID');
    store.updateFeedMigration(migration.id, {
      item: { localFeedId: local.id, status: 'remote-confirmed', remoteFeedId: remote.id }
    });

    const reloadedStore = new JsonStore(dir);
    const reloaded = reloadedStore.load();
    assert.equal(reloaded.syncMigrations[0].status, 'remote-confirmed');
    assert.equal(reloadedStore.readFeedMigrationBackup(migration.id).entries.length, 2);
    reloadedStore.updateFeedMigration(migration.id, {
      item: { localFeedId: local.id, status: 'local-bound', remoteFeedId: remote.id }
    });
    assert.equal(reloadedStore.getFeedMigration(migration.id).status, 'local-bound');
    const result = reloadedStore.reconcileFeedMigration({
      migrationId: migration.id,
      localFeedId: local.id,
      remoteFeedId: remote.id
    });
    assert.deepEqual(
      { matched: result.matchedEntries, removed: result.removedLocalHistory, status: result.status },
      { matched: 1, removed: 1, status: 'reconciled' }
    );
    assert.equal(reloadedStore.getData().feeds.some((feed) => feed.id === local.id), false);
    const surviving = reloadedStore.getData().entries.filter((entry) => entry.feedId === remote.id);
    assert.equal(surviving.length, 1);
    assert.equal(surviving[0].aiSummary, 'local-ai');
    assert.deepEqual(surviving[0].translations, { 'zh-CN': '本地翻译' });
    assert.equal(surviving[0].fullTextStatus, 'full');
    assert.deepEqual(surviving[0].attachments, { hero: 'cached' });
    assert.equal(surviving[0].read, false);
    assert.equal(surviving[0].starred, false);
    assert.equal(reloadedStore.getData().feeds.find((feed) => feed.id === remote.id).type, 'pictures');
    assert.deepEqual(reloadedStore.getData().feeds.find((feed) => feed.id === remote.id).tags, ['local-tag']);

    const restored = reloadedStore.restoreFeedMigrationBackup(migration.id);
    assert.equal(restored.status, 'failed');
    assert.equal(reloadedStore.getData().feeds.some((feed) => feed.id === local.id), true);
    assert.equal(reloadedStore.getData().entries.filter((entry) => entry.feedId === local.id).length, 2);
    assert.equal(new JsonStore(dir).load().syncMigrations[0].errorCode, 'SYNC_MIGRATION_RESTORED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('feed reconciliation restores memory, SQLite and journal when the local merge fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-feed-migration-rollback-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const local = store.upsertFeed({ title: 'Local', xmlUrl: 'https://rollback.example/feed.xml' });
    store.upsertEntries(local.id, [{ id: 'local-entry', title: 'One', link: 'https://rollback.example/1' }]);
    const remote = store.upsertFeed({
      title: 'Remote', xmlUrl: 'https://rollback.example/feed.xml', accountId: 'account-a',
      provider: 'freshrss', remoteId: 'feed/a'
    });
    store.upsertEntries(remote.id, [{
      id: 'remote-entry', title: 'One', link: 'https://rollback.example/1',
      accountId: 'account-a', provider: 'freshrss', remoteId: 'entry/a'
    }]);
    const migration = store.beginFeedMigration({ accountId: 'account-a', feedIds: [local.id] });
    store.updateFeedMigration(migration.id, {
      item: { localFeedId: local.id, status: 'remote-confirmed', remoteFeedId: remote.id }
    });
    const originalUpsert = store.entryStateDb.upsertEntries.bind(store.entryStateDb);
    let failOnce = true;
    store.entryStateDb.upsertEntries = (entries) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('injected entry merge failure');
      }
      return originalUpsert(entries);
    };

    assert.throws(
      () => store.reconcileFeedMigration({ migrationId: migration.id, localFeedId: local.id, remoteFeedId: remote.id }),
      /injected entry merge failure/
    );
    assert.equal(store.getData().feeds.some((feed) => feed.id === local.id), true);
    assert.equal(store.getData().entries.some((entry) => entry.id === 'local-entry'), true);
    assert.equal(store.getFeedMigration(migration.id).status, 'remote-confirmed');
    const reloaded = new JsonStore(dir).load();
    assert.equal(reloaded.feeds.some((feed) => feed.id === local.id), true);
    assert.equal(reloaded.entries.some((entry) => entry.id === 'local-entry'), true);
    assert.equal(reloaded.syncMigrations[0].status, 'remote-confirmed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
