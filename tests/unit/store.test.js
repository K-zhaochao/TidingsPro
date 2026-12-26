const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DatabaseSync } = require('node:sqlite');
const { JsonStore, stableId, enforceCacheLimit, estimateCacheBytes, ensureSettingsShape } = require('../../src/main/store');
const { EntryStateDb } = require('../../src/main/entry-state-db');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');

test('persists settings, feeds, read and starred state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-'));
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({ general: { hideRead: true }, appearance: { theme: 'dark' } });
  const feed = store.upsertFeed({
    category: '测试',
    title: 'Example',
    xmlUrl: 'https://example.com/rss.xml'
  });
  store.upsertEntries(feed.id, [{
    id: 'entry-1',
    title: 'Hello',
    type: 'articles',
    publishedAt: '2026-06-30T00:00:00.000Z',
    body: []
  }]);
  store.updateEntry('entry-1', { read: true, starred: true });

  const reloaded = new JsonStore(dir);
  const data = reloaded.load();
  assert.equal(data.settings.general.hideRead, true);
  assert.equal(data.settings.general.performanceMode, 'low');
  assert.equal(data.settings.appearance.theme, 'dark');
  assert.equal(data.settings.appearance.readerProgressMode, 'auto');
  assert.equal(data.settings.appearance.unreadDisplayMode, 'compact');
  assert.equal(data.settings.data.radarHistoryLimit, 50);
  assert.equal(data.settings.data.cacheLimitMb, 800);
  assert.equal(data.settings.brief.retentionDays, 0);
  assert.equal(data.settings.brief.maxUnread, 400);
  assert.equal(data.feeds.some((item) => item.id === feed.id), true);
  const entry = data.entries.find((item) => item.id === 'entry-1');
  assert.equal(entry.read, true);
  assert.equal(entry.starred, true);
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
  assert.deepEqual(json.entries, []);
  assert.equal(fs.existsSync(path.join(dir, 'tidings-entries.sqlite3')), true);
});

test('normalizes unread display mode to the compact default', () => {
  const settings = {
    general: {},
    appearance: { unreadDisplayMode: 'unsupported' }
  };

  ensureSettingsShape(settings);
  assert.equal(settings.appearance.unreadDisplayMode, 'compact');

  settings.appearance.unreadDisplayMode = 'exact';
  ensureSettingsShape(settings);
  assert.equal(settings.appearance.unreadDisplayMode, 'exact');

  settings.appearance.unreadDisplayMode = 'dot';
  ensureSettingsShape(settings);
  assert.equal(settings.appearance.unreadDisplayMode, 'dot');
});

test('normalizes refresh intervals before persistence and preserves the effective value after restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-refresh-interval-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    store.updateSettings({ general: { refreshIntervalMinutes: 1 } });
    assert.equal(store.getData().settings.general.refreshIntervalMinutes, 5);

    const reloaded = new JsonStore(dir);
    assert.equal(reloaded.load().settings.general.refreshIntervalMinutes, 5);
    reloaded.updateSettings({ general: { refreshIntervalMinutes: Number.POSITIVE_INFINITY } });
    assert.equal(reloaded.getData().settings.general.refreshIntervalMinutes, 30);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('load migrates an invalid persisted refresh interval and replans due times', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-refresh-interval-migration-'));
  try {
    const seed = new JsonStore(dir);
    const data = seed.load();
    const feed = seed.upsertFeed({ title: 'Legacy schedule', xmlUrl: 'https://example.com/legacy.xml' });
    feed.lastFetchedAt = '2026-08-24T08:00:00.000Z';
    feed.nextRefreshAt = '2026-08-24T09:00:00.000Z';
    data.settings.general.refreshIntervalMinutes = 0;
    seed.save({ immediate: true });

    const migrated = new JsonStore(dir);
    const loaded = migrated.load();
    const migratedFeed = loaded.feeds.find((item) => item.id === feed.id);
    assert.equal(loaded.settings.general.refreshIntervalMinutes, 5);
    assert.ok(Date.parse(migratedFeed.nextRefreshAt) - Date.parse(migratedFeed.lastFetchedAt) <= 5 * 60 * 1000);
    assert.equal(JSON.parse(fs.readFileSync(migrated.file, 'utf8')).settings.general.refreshIntervalMinutes, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replaceData reschedules local feeds and remote accounts when an imported interval changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-imported-refresh-interval-'));
  try {
    const store = new JsonStore(dir);
    const data = store.load();
    const feed = store.upsertFeed({ title: 'Imported schedule', xmlUrl: 'https://example.com/imported.xml' });
    feed.lastFetchedAt = '2026-08-24T08:00:00.000Z';
    feed.nextRefreshAt = '2026-08-25T08:00:00.000Z';
    store.upsertSyncAccount({
      id: 'sync:imported', provider: 'freshrss', displayName: 'Imported remote',
      serverUrl: 'https://rss.example.com/', username: 'reader', enabled: true,
      lastSyncAt: '2026-08-24T08:05:00.000Z', nextSyncAt: '2026-08-25T08:05:00.000Z'
    });
    const replacement = structuredClone(data);
    replacement.settings.general.refreshIntervalMinutes = 5;

    store.replaceData(replacement);

    const replacedFeed = store.getData().feeds.find((item) => item.id === feed.id);
    const account = store.getData().settings.sync.accounts.find((item) => item.id === 'sync:imported');
    assert.ok(Date.parse(replacedFeed.nextRefreshAt) - Date.parse(replacedFeed.lastFetchedAt) <= 5 * 60 * 1000);
    assert.ok(Date.parse(account.nextSyncAt) - Date.parse(account.lastSyncAt) <= 5 * 60 * 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reports cache enforcement timer failures instead of throwing them from the event loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-background-error-'));
  const failures = [];
  const store = new JsonStore(dir, {
    cacheEnforcementDelayMs: 1,
    onBackgroundError: (error, context) => failures.push({ error, context })
  });
  try {
    store.load();
    store.startCacheEnforcementTask = () => {
      const error = new Error('disk full');
      error.code = 'ENOSPC';
      throw error;
    };
    store.scheduleCacheEnforcement();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].error.code, 'ENOSPC');
    assert.equal(failures[0].context.phase, 'cache-enforcement');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizes reader progress appearance mode for old and invalid settings', () => {
  assert.equal(ensureSettingsShape({ appearance: {} }).appearance.readerProgressMode, 'auto');
  assert.equal(ensureSettingsShape({ appearance: { readerProgressMode: 'compact' } }).appearance.readerProgressMode, 'compact');
  assert.equal(ensureSettingsShape({ appearance: { readerProgressMode: 'full' } }).appearance.readerProgressMode, 'full');
  assert.equal(ensureSettingsShape({ appearance: { readerProgressMode: 'oversized' } }).appearance.readerProgressMode, 'auto');
});

test('defaults theme to system and normalizes unsupported theme preferences', () => {
  assert.equal(ensureSettingsShape({}).appearance.theme, 'system');
  assert.equal(ensureSettingsShape({ appearance: { theme: 'system' } }).appearance.theme, 'system');
  assert.equal(ensureSettingsShape({ appearance: { theme: 'light' } }).appearance.theme, 'light');
  assert.equal(ensureSettingsShape({ appearance: { theme: 'dark' } }).appearance.theme, 'dark');
  assert.equal(ensureSettingsShape({ appearance: { theme: 'sepia' } }).appearance.theme, 'system');
});

test('normalizes Dock unread display mode and removes the legacy duplicate toggle', () => {
  assert.equal(ensureSettingsShape({}).appearance.unreadDisplayMode, 'compact');
  assert.equal(ensureSettingsShape({ appearance: {} }).appearance.unreadDisplayMode, 'compact');
  assert.equal(ensureSettingsShape({ appearance: { unreadDisplayMode: null } }).appearance.unreadDisplayMode, 'compact');
  assert.equal(ensureSettingsShape({ appearance: { unreadDisplayMode: 'exact' } }).appearance.unreadDisplayMode, 'exact');
  assert.equal(ensureSettingsShape({ appearance: { unreadDisplayMode: 'dot' } }).appearance.unreadDisplayMode, 'dot');
  assert.equal(ensureSettingsShape({ appearance: { unreadDisplayMode: 'large' } }).appearance.unreadDisplayMode, 'compact');
  assert.equal(Object.hasOwn(ensureSettingsShape({ appearance: { showUnreadCount: false } }).appearance, 'showUnreadCount'), false);
});

test('normalizes refresh performance mode for old and invalid settings', () => {
  assert.equal(ensureSettingsShape({ general: {} }).general.performanceMode, 'low');
  assert.equal(ensureSettingsShape({ general: { performanceMode: 'low' } }).general.performanceMode, 'low');
  assert.equal(ensureSettingsShape({ general: { performanceMode: 'balanced' } }).general.performanceMode, 'balanced');
  assert.equal(ensureSettingsShape({ general: { performanceMode: 'performance' } }).general.performanceMode, 'performance');
  assert.equal(ensureSettingsShape({ general: { performanceMode: 'turbo' } }).general.performanceMode, 'low');
});

test('defaults and normalizes the category display mode', () => {
  assert.equal(ensureSettingsShape({ general: {} }).general.categoryDisplayMode, 'collapsed');
  assert.equal(ensureSettingsShape({ general: { categoryDisplayMode: 'expanded' } }).general.categoryDisplayMode, 'expanded');
  assert.equal(ensureSettingsShape({ general: { categoryDisplayMode: 'invalid' } }).general.categoryDisplayMode, 'collapsed');
});

test('repairs a previously persisted mojibake entry by its unique article link', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-charset-repair-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ category: '财经', title: '����Ͷ��', xmlUrl: 'http://example.com/finance/rss.xml' });
  store.upsertEntries(feed.id, [{
    id: 'corrupted-entry',
    title: '���֧������',
    link: 'http://example.com/article/1',
    text: '�������',
    contentHtml: '<p>�������</p>',
    body: [{ t: 'p', zh: '�������' }],
    publishedAt: '2026-08-12T00:00:00.000Z',
    type: 'articles'
  }]);
  store.updateEntry('corrupted-entry', { read: true, starred: true });

  const result = store.upsertEntries(feed.id, [{
    id: 'newly-decoded-id',
    title: '快捷支付发力',
    link: 'http://example.com/article/1',
    text: '经济观察网记者报道',
    contentHtml: '<p>经济观察网记者报道</p>',
    body: [{ t: 'p', zh: '经济观察网记者报道' }],
    publishedAt: '2026-08-12T00:00:00.000Z',
    type: 'articles'
  }]);

  assert.equal(result.inserted, 0);
  assert.equal(store.getData().entries.length, 1);
  assert.equal(store.getData().entries[0].id, 'corrupted-entry');
  assert.equal(store.getData().entries[0].title, '快捷支付发力');
  assert.equal(store.getData().entries[0].text, '经济观察网记者报道');
  assert.equal(store.getData().entries[0].read, true);
  assert.equal(store.getData().entries[0].starred, true);
});

test('migrates legacy AI endpoint credentials out of memory, primary data and backup', () => {
  const scenarios = [
    {
      ai: {
        provider: 'openai-compatible',
        endpoint: 'https://legacy-user:legacy-pass@top.example/v1?accessToken=legacy-top-secret&region=cn&max_tokens=1024',
        model: 'legacy-model',
        providers: []
      },
      expected: [
        'https://top.example/v1?region=cn&max_tokens=1024',
        'https://top.example/v1?region=cn&max_tokens=1024'
      ]
    },
    {
      ai: {
        activeProviderId: 'provider:legacy-api-key',
        providers: [
          {
            id: 'provider:legacy-api-key',
            provider: 'openai-compatible',
            endpoint: 'https://api.example/v1?api_key=legacy-api-key-secret&region=us',
            model: 'model'
          },
          {
            id: 'provider:legacy-session',
            provider: 'openai-compatible',
            endpoint: 'https://session.example/v1?sessionToken=legacy-session-secret&max_tokens=2048',
            model: 'model'
          }
        ]
      },
      expected: [
        'https://api.example/v1?region=us',
        'https://api.example/v1?region=us',
        'https://session.example/v1?max_tokens=2048'
      ]
    }
  ];

  for (const scenario of scenarios) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-endpoint-credential-migration-'));
    try {
      const seed = new JsonStore(dir);
      const legacy = seed.load();
      legacy.settings.ai = { ...legacy.settings.ai, ...scenario.ai };
      fs.writeFileSync(seed.file, JSON.stringify(legacy), { mode: 0o600 });

      const migrated = new JsonStore(dir).load();
      assert.equal(migrated.settings.ai.endpoint, scenario.expected[0]);
      assert.deepEqual(migrated.settings.ai.providers.map((provider) => provider.endpoint), scenario.expected.slice(1));

      for (const candidate of ['tidings-data.json', 'tidings-data.backup.json']) {
        const raw = fs.readFileSync(path.join(dir, candidate), 'utf8');
        assert.doesNotMatch(raw, /legacy-(?:user|pass|top-secret|api-key-secret|session-secret)/);
        assert.equal(fs.statSync(path.join(dir, candidate)).mode & 0o777, 0o600);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('migrates legacy JSON entries into SQLite without duplicating them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-sqlite-migration-'));
  const seed = new JsonStore(dir);
  seed.load();
  const legacy = seed.getData();
  legacy.entries = [{ id: 'legacy-entry', feedId: 'legacy-feed', title: 'Legacy', type: 'articles', read: false, body: [] }];
  fs.writeFileSync(path.join(dir, 'tidings-data.json'), JSON.stringify(legacy));
  seed.entryStateDb.db.close();
  fs.rmSync(path.join(dir, 'tidings-entries.sqlite3'), { force: true });
  fs.rmSync(path.join(dir, 'tidings-entries.sqlite3-shm'), { force: true });
  fs.rmSync(path.join(dir, 'tidings-entries.sqlite3-wal'), { force: true });

  const migrated = new JsonStore(dir).load();
  assert.deepEqual(migrated.entries.map((entry) => entry.id), ['legacy-entry']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8')).entries, []);
  assert.deepEqual(new JsonStore(dir).load().entries.map((entry) => entry.id), ['legacy-entry']);
});

test('streams entry payloads during legacy load and quarantines bad rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-streamed-load-'));
  const entryDb = new EntryStateDb(dir);
  const prepare = entryDb.db.prepare.bind(entryDb.db);
  let streamedLoads = 0;
  entryDb.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!/SELECT id, feed_id, type, published_at, is_read, payload\s+FROM entries\s+ORDER BY published_at DESC, id/.test(sql)) return statement;
    return {
      iterate: () => {
        streamedLoads += 1;
        return statement.iterate();
      },
      all: () => assert.fail('loadEntries must not materialize every payload row')
    };
  };

  try {
    const legacyEntries = ['valid', 'malformed', 'wrong-id'].map((id) => ({
      id, feedId: 'feed-a', type: 'articles', publishedAt: '2026-08-24T10:00:00.000Z', body: []
    }));
    assert.deepEqual(entryDb.loadEntries(legacyEntries).map((entry) => entry.id), ['malformed', 'valid', 'wrong-id']);
    prepare('UPDATE entries SET payload = ? WHERE id = ?').run('{bad-json', 'malformed');
    prepare('UPDATE entries SET payload = ? WHERE id = ?').run('{"id":"other"}', 'wrong-id');

    assert.deepEqual(entryDb.loadEntries(legacyEntries).map((entry) => entry.id), ['valid']);
    assert.equal(entryDb.lastLoadRecovery.quarantinedEntries, 2);
    assert.deepEqual(prepare('SELECT original_id, payload FROM corrupt_entries ORDER BY original_id').all().map((row) => ({ ...row })), [
      { original_id: 'malformed', payload: '{bad-json' },
      { original_id: 'wrong-id', payload: '{"id":"other"}' }
    ]);
    assert.deepEqual(entryDb.loadEntries().map((entry) => entry.id), ['valid']);
    assert.equal(entryDb.lastLoadRecovery.quarantinedEntries, 0);
    assert.equal(streamedLoads, 3);
  } finally {
    entryDb.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrades a legacy SQLite entries schema before creating query indexes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-legacy-entry-schema-'));
  const file = path.join(dir, 'tidings-entries.sqlite3');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE entries (
      id TEXT PRIMARY KEY,
      feed_id TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'articles',
      published_at TEXT NOT NULL DEFAULT '',
      is_read INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL
    );
  `);
  db.exec(`
    INSERT INTO entries(id, feed_id, type, published_at, is_read, payload)
    VALUES (
      'legacy-entry',
      'feed-a',
      'articles',
      '2026-08-24T10:00:00.000Z',
      0,
      '{"id":"legacy-entry","feedId":"feed-a","type":"articles","publishedAt":"2026-08-24T10:00:00.000Z","updatedAt":"2026-08-24T10:00:00.000Z","accountId":"account-a","read":false,"body":[]}'
    );
  `);
  db.close();

  const entryDb = new EntryStateDb(dir);
  const columns = entryDb.db.prepare('PRAGMA table_info(entries)').all().map((row) => row.name);
  assert.equal(columns.includes('account_id'), true);
  assert.equal(columns.includes('timeline_at'), true);
  assert.equal(columns.includes('cache_bytes'), true);
  const row = entryDb.db.prepare('SELECT account_id, timeline_at FROM entries WHERE id = ?').get('legacy-entry');
  assert.equal(row.account_id, 'account-a');
  assert.equal(row.timeline_at, '2026-08-24T10:00:00.000Z');
  const indexes = entryDb.db.prepare('PRAGMA index_list(entries)').all().map((row) => row.name);
  assert.equal(indexes.includes('idx_entries_timeline_id'), true);
  assert.equal(indexes.includes('idx_entries_account_timeline_id'), true);
  entryDb.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('backs up corrupt JSON and recovers SQLite entries without destroying the source file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-corrupt-json-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ category: '恢复', title: 'Recovery', xmlUrl: 'https://example.com/recovery.xml' });
  seed.upsertEntries(feed.id, [{ id: 'recover-entry', title: 'Recover me', body: [] }]);
  new JsonStore(dir).load();
  const corrupt = '{"schemaVersion":3,"settings":';
  fs.writeFileSync(path.join(dir, 'tidings-data.json'), corrupt);

  const recoveredStore = new JsonStore(dir);
  const recovered = recoveredStore.load();
  const backups = fs.readdirSync(dir).filter((name) => /^tidings-data\.corrupt-.*\.json$/.test(name));

  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), corrupt);
  assert.equal(fs.statSync(path.join(dir, backups[0])).mode & 0o777, 0o600);
  assert.deepEqual(recovered.entries.map((entry) => entry.id), ['recover-entry']);
  assert.equal(recovered.feeds.some((item) => item.id === feed.id), true);
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8')));
  assert.equal(recoveredStore.lastLoadRecovery.corruptJsonBackup, path.join(dir, backups[0]));
  assert.equal(recoveredStore.lastLoadRecovery.restoredFromJsonBackup, true);
});

test('quarantines malformed SQLite payloads while preserving their raw bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-corrupt-entry-'));
  const seed = new JsonStore(dir);
  seed.load();
  const feed = seed.upsertFeed({ category: '恢复', title: 'Recovery', xmlUrl: 'https://example.com/sqlite-recovery.xml' });
  seed.upsertEntries(feed.id, [
    { id: 'valid-entry', title: 'Valid', body: [] },
    { id: 'corrupt-entry', title: 'Corrupt', body: [] }
  ]);
  seed.entryStateDb.db.prepare('UPDATE entries SET payload = ? WHERE id = ?').run('{bad-json', 'corrupt-entry');

  const recoveredStore = new JsonStore(dir);
  const recovered = recoveredStore.load();
  const quarantine = recoveredStore.entryStateDb.db.prepare(`
    SELECT original_id, payload, error FROM corrupt_entries WHERE original_id = ?
  `).get('corrupt-entry');

  assert.deepEqual(recovered.entries.map((entry) => entry.id), ['valid-entry']);
  assert.equal(quarantine.original_id, 'corrupt-entry');
  assert.equal(quarantine.payload, '{bad-json');
  assert.match(quarantine.error, /JSON|position|property|Expected/i);
  assert.equal(recoveredStore.entryStateDb.db.prepare('SELECT COUNT(*) AS count FROM entries WHERE id = ?').get('corrupt-entry').count, 0);
  assert.equal(recoveredStore.lastLoadRecovery.quarantinedEntries, 1);
});

test('replaceData updates JSON and SQLite together and restores SQLite when JSON persistence fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-replace-data-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ category: '替换', title: 'Replace', xmlUrl: 'https://example.com/replace.xml' });
  store.upsertEntries(feed.id, [
    { id: 'keep-entry', title: 'Keep', body: [] },
    { id: 'remove-entry', title: 'Remove', body: [] }
  ]);

  const replacement = structuredClone(store.getData());
  replacement.entries = replacement.entries.filter((entry) => entry.id === 'keep-entry');
  store.replaceData(replacement);
  assert.deepEqual(new JsonStore(dir).load().entries.map((entry) => entry.id), ['keep-entry']);

  const previous = store.getData();
  const failingReplacement = structuredClone(previous);
  failingReplacement.entries = [{ id: 'new-entry', feedId: feed.id, title: 'New', body: [] }];
  const originalWriteNow = store.writeNow.bind(store);
  store.writeNow = () => { throw new Error('simulated JSON write failure'); };
  assert.throws(() => store.replaceData(failingReplacement), /simulated JSON write failure/);
  store.writeNow = originalWriteNow;

  assert.equal(store.getData(), previous);
  const persistedIds = store.entryStateDb.db.prepare('SELECT id FROM entries ORDER BY id').all().map((row) => row.id);
  assert.deepEqual(persistedIds, ['keep-entry']);
});

test('keeps inferred publication times stable across refresh upserts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-inferred-date-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ category: '日期', title: 'No Date', xmlUrl: 'https://example.com/no-date.xml' });
  store.upsertEntries(feed.id, [{
    id: 'no-date-entry', title: 'No date', publishedAt: '2026-07-17T01:00:00.000Z', updatedAt: '2026-07-17T01:00:00.000Z',
    publishedAtInferred: true, updatedAtInferred: true, body: []
  }]);
  store.upsertEntries(feed.id, [{
    id: 'no-date-entry', title: 'No date', publishedAt: '2026-07-17T02:00:00.000Z', updatedAt: '2026-07-17T02:00:00.000Z',
    publishedAtInferred: true, updatedAtInferred: true, body: []
  }]);

  const entry = store.getData().entries.find((item) => item.id === 'no-date-entry');
  assert.equal(entry.publishedAt, '2026-07-17T01:00:00.000Z');
  assert.equal(entry.updatedAt, '2026-07-17T01:00:00.000Z');
});

test('updates many read states with one save', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-batch-read-'));
  const store = new JsonStore(dir);
  store.load();
  const feedA = store.upsertFeed({
    category: '批量',
    title: 'Batch A',
    xmlUrl: 'https://example.com/batch-a.xml'
  });
  const feedB = store.upsertFeed({
    category: '批量',
    title: 'Batch B',
    xmlUrl: 'https://example.com/batch-b.xml'
  });
  const entriesA = Array.from({ length: 1200 }, (_, index) => ({
    id: `batch-a-${index}`,
    title: `Batch A ${index}`,
    type: 'articles',
    body: [],
    read: false
  }));
  const entriesB = Array.from({ length: 800 }, (_, index) => ({
    id: `batch-b-${index}`,
    title: `Batch B ${index}`,
    type: 'articles',
    body: [],
    read: false
  }));
  store.upsertEntries(feedA.id, entriesA);
  store.upsertEntries(feedB.id, entriesB);

  const originalSave = store.save.bind(store);
  let saveCount = 0;
  store.save = () => {
    saveCount += 1;
    return originalSave();
  };
  const ids = [...entriesA, ...entriesB].map((entry) => entry.id);
  const result = store.updateEntriesRead(ids, true);

  assert.equal(result.updated, 2000);
  assert.equal(saveCount, 1);
  assert.equal(store.getData().feeds.find((item) => item.id === feedA.id).unreadCount, 0);
  assert.equal(store.getData().feeds.find((item) => item.id === feedB.id).unreadCount, 0);
  assert.equal(store.getData().entries.every((entry) => entry.read), true);

  const second = store.updateEntriesRead(ids, true);
  assert.equal(second.updated, 0);
  assert.equal(saveCount, 1);
});

test('upsertEntriesBatch applies remote state once and persists final entries in one command', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-remote-batch-'));
  const store = new JsonStore(dir);
  store.load();
  const feedA = store.upsertFeed({
    accountId: 'account-1', provider: 'freshrss', remoteId: 'feed/a',
    title: 'Remote A', xmlUrl: 'https://example.com/remote-a.xml'
  });
  const feedB = store.upsertFeed({
    accountId: 'account-1', provider: 'freshrss', remoteId: 'feed/b',
    title: 'Remote B', xmlUrl: 'https://example.com/remote-b.xml'
  });
  store.upsertEntries(feedA.id, [{
    id: 'remote-existing', accountId: 'account-1', remoteId: 'item/existing',
    title: 'Before', body: [], read: false, starred: false
  }]);
  const previousEntry = store.getData().entries.find((entry) => entry.id === 'remote-existing');
  const batches = [];
  store.attachEntryPersistence(new EntryPersistenceAdapter({
    applyEntryCommands: async (commands) => { batches.push(commands); },
    flush: async () => {}
  }));
  const revision = store.canonicalEntryRevision;

  await store.withDurableEntryDelete(() => store.upsertEntriesBatch(new Map([
    [feedA.id, [{
      id: 'remote-existing', accountId: 'account-1', remoteId: 'item/existing',
      title: 'After', body: [], read: false, starred: false
    }]],
    [feedB.id, [{
      id: 'remote-new', accountId: 'account-1', remoteId: 'item/new',
      title: 'New', body: [], read: false, starred: false
    }]]
  ]), {
    accountId: 'account-1',
    stateByRemoteId: new Map([
      ['item/existing', { read: true, starred: true }],
      ['item/new', { read: false, starred: true }]
    ])
  }));

  assert.equal(store.canonicalEntryRevision, revision + 1);
  assert.deepEqual(store.getData().entries.map(({ id, title, read, starred }) => ({ id, title, read, starred })), [
    { id: 'remote-existing', title: 'After', read: true, starred: true },
    { id: 'remote-new', title: 'New', read: false, starred: true }
  ]);
  assert.notStrictEqual(store.getData().entries[0], previousEntry);
  assert.deepEqual(
    { title: previousEntry.title, read: previousEntry.read, starred: previousEntry.starred },
    { title: 'Before', read: false, starred: false }
  );
  assert.deepEqual([feedA.itemCount, feedA.unreadCount], [1, 0]);
  assert.deepEqual([feedB.itemCount, feedB.unreadCount], [1, 1]);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].filter((command) => command.method === 'upsertEntries').length, 1);
  assert.equal(batches[0][0].args[0].length, 2);
});

test('marks entries older than the initial unread window as read only on first fetch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-initial-window-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ category: '首次抓取', title: 'Window Feed', xmlUrl: 'https://example.com/window.xml' });
  const cutoff = Date.parse('2026-07-03T00:00:00.000Z');
  const result = store.upsertEntries(feed.id, [{
    id: 'initial-old', title: 'Old', publishedAt: '2026-07-02T23:59:59.000Z', body: []
  }, {
    id: 'initial-recent', title: 'Recent', publishedAt: '2026-07-03T00:00:00.000Z', body: []
  }], { initialReadCutoff: cutoff });

  assert.deepEqual(result, { inserted: 2, autoRead: 1 });
  assert.equal(store.getData().entries.find((entry) => entry.id === 'initial-old').read, true);
  assert.equal(store.getData().entries.find((entry) => entry.id === 'initial-recent').read, false);

  store.upsertEntries(feed.id, [{
    id: 'later-old', title: 'Later old item', publishedAt: '2026-01-01T00:00:00.000Z', body: []
  }]);
  assert.equal(store.getData().entries.find((entry) => entry.id === 'later-old').read, false);
});

test('starts with no subscriptions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-empty-shell-'));
  const data = new JsonStore(dir).load();
  assert.deepEqual(data.categories, []);
  assert.deepEqual(data.feeds, []);
  assert.deepEqual(data.entries, []);
  assert.deepEqual(data.settings.about, { version: '1.1.4' });
  assert.equal(data.settings.general.initialUnreadWindowDays, 7);
  assert.equal(data.settings.export, undefined);
  assert.deepEqual(data.settings.integrations.obsidian, { enabled: true, path: '', aiDescription: false });
  assert.deepEqual(data.settings.ai.providers, []);
  assert.equal(data.settings.ai.activeProviderId, '');
  assert.equal(data.settings.data.cacheLimitMb, 800);
  assert.deepEqual(data.settings.toolbar.articleMore.slice(-3), ['exportPdf', 'exportMarkdown', 'exportObsidian']);
});

test('migrates legacy refreshRetryAt into nextRefreshAt and persists serverRetryAt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-refresh-schedule-migration-'));
  const legacyRetryAt = '2026-08-24T10:10:00.000Z';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tidings-data.json'), JSON.stringify({
    schemaVersion: 7,
    settings: {},
    categories: [],
    feeds: [{
      id: 'legacy-feed', title: 'Legacy', text: 'Legacy',
      xmlUrl: 'https://example.com/legacy.xml', refreshRetryAt: legacyRetryAt,
      serverRetryAt: '2026-08-24T10:20:00.000Z'
    }],
    entries: []
  }));

  const store = new JsonStore(dir);
  const loaded = store.load();
  assert.equal(loaded.feeds[0].nextRefreshAt, legacyRetryAt);
  assert.equal(loaded.feeds[0].refreshRetryAt, '');
  assert.equal(loaded.feeds[0].serverRetryAt, '2026-08-24T10:20:00.000Z');
});

test('records failed feed attempts without replacing the last successful fetch time', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-feed-attempt-time-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ title: 'Attempt time', xmlUrl: 'https://example.com/attempt.xml' });
  feed.lastFetchedAt = '2026-08-24T08:00:00.000Z';

  store.setFeedError(feed.id, 'rate limited', {
    code: 'HTTP_ERROR',
    at: '2026-08-24T10:00:00.000Z'
  });

  assert.equal(feed.lastFetchedAt, '2026-08-24T08:00:00.000Z');
  assert.equal(feed.lastAttemptAt, '2026-08-24T10:00:00.000Z');
  const reloaded = new JsonStore(dir).load();
  assert.equal(reloaded.feeds[0].lastFetchedAt, '2026-08-24T08:00:00.000Z');
  assert.equal(reloaded.feeds[0].lastAttemptAt, '2026-08-24T10:00:00.000Z');
});

test('migrates the legacy Obsidian export path into Third-party Integrations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-obsidian-migration-'));
  const file = path.join(dir, 'tidings-data.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    settings: {
      export: {
        obsidianPath: '/home/reader/Vault',
        defaultPath: '/home/reader/Exports',
        defaultFormat: 'markdown',
        askPathOnExport: false
      }
    },
    categories: [], feeds: [], entries: [], smokeReports: [], briefs: []
  }));

  const data = new JsonStore(dir).load();
  assert.equal(data.settings.export, undefined);
  assert.deepEqual(data.settings.integrations.obsidian, {
    enabled: true,
    path: '/home/reader/Vault',
    aiDescription: false
  });
});

test('enables Obsidian once for existing settings and preserves later opt-out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-obsidian-enabled-default-'));
  const file = path.join(dir, 'tidings-data.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    settings: { integrations: { obsidian: { enabled: false, path: '', aiDescription: false } } },
    categories: [], feeds: [], entries: [], smokeReports: [], briefs: []
  }));

  const store = new JsonStore(dir);
  const migrated = store.load();
  assert.equal(migrated.schemaVersion, 8);
  assert.equal(migrated.settings.integrations.obsidian.enabled, true);

  store.updateSettings({ integrations: { obsidian: { enabled: false } } });
  const reloaded = new JsonStore(dir).load();
  assert.equal(reloaded.settings.integrations.obsidian.enabled, false);
});

test('removes only the duplicated built-in provider and migrates export/cache defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-provider-default-migration-'));
  const file = path.join(dir, 'tidings-data.json');
  const shared = {
    provider: 'openai-compatible',
    enabled: true,
    endpoint: 'https://api.example.invalid/v1',
    apiKey: 'test-key',
    model: 'fixture-test',
    temperature: 0.2,
    providerOptions: {}
  };
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 2,
    settings: {
      ai: {
        provider: 'openai-compatible', endpoint: shared.endpoint, apiKey: shared.apiKey, model: shared.model,
        activeProviderId: 'provider:default',
        providers: [
          { id: 'provider:default', name: '默认 OpenAI 兼容协议', ...shared },
          { id: 'provider:user', name: 'Example', ...shared }
        ],
        sceneProviders: { summary: 'provider:default', translate: 'provider:default', chat: 'provider:default', brief: 'provider:default' }
      },
      data: { cacheLimitMb: 500 },
      toolbar: {
        articleQuick: ['translate', 'exportMarkdown'],
        articleMore: ['markRead', 'exportObsidian', 'exportPdf']
      }
    },
    categories: [], feeds: [], entries: [], smokeReports: [], briefs: []
  }));

  const data = new JsonStore(dir).load();
  assert.equal(data.schemaVersion, 8);
  assert.deepEqual(data.settings.ai.providers.map((provider) => provider.id), ['provider:user']);
  assert.equal(data.settings.ai.activeProviderId, 'provider:user');
  assert.deepEqual(Object.values(data.settings.ai.sceneProviders), ['provider:user', 'provider:user', 'provider:user', 'provider:user']);
  assert.equal(data.settings.data.cacheLimitMb, 800);
  assert.equal(data.settings.toolbar.articleQuick.includes('exportMarkdown'), false);
  assert.deepEqual(data.settings.toolbar.articleMore.slice(-3), ['exportPdf', 'exportMarkdown', 'exportObsidian']);
});

test('migrates the old Temperature default and persists newly configured values', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-temperature-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'tidings-data.json'), JSON.stringify({
    schemaVersion: 7,
    settings: { ai: { providers: [
      { id: 'implicit', temperature: 0.2 },
      { id: 'zero', temperature: 0 },
      { id: 'tuned', temperature: 0.6 },
      { id: 'missing' }
    ] } }
  }));

  const store = new JsonStore(dir);
  const data = store.load();
  assert.equal(data.schemaVersion, 8);
  assert.deepEqual(data.settings.ai.providers.map((provider) => provider.temperature), [null, 0, 0.6, null]);

  const [implicit, zero, tuned, missing] = data.settings.ai.providers;
  store.updateSettings({ ai: { providers: [
    { ...implicit, temperature: 0.2 },
    { ...zero, temperature: null },
    tuned,
    missing
  ] } });
  const reloaded = new JsonStore(dir).load();
  assert.deepEqual(reloaded.settings.ai.providers.map((provider) => provider.temperature), [0.2, null, 0.6, null]);
});

test('preserves a uniquely configured legacy default provider', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-provider-default-preserve-'));
  fs.writeFileSync(path.join(dir, 'tidings-data.json'), JSON.stringify({
    schemaVersion: 2,
    settings: {
      ai: {
        provider: 'openai-compatible',
        endpoint: 'https://unique.example.com/v1',
        apiKey: 'unique-key',
        model: 'unique-model',
        activeProviderId: 'provider:default',
        providers: [{
          id: 'provider:default',
          name: '历史配置',
          provider: 'openai-compatible',
          enabled: true,
          endpoint: 'https://unique.example.com/v1',
          apiKey: 'unique-key',
          model: 'unique-model',
          temperature: 0.2,
          providerOptions: {}
        }]
      }
    },
    categories: [], feeds: [], entries: [], smokeReports: [], briefs: []
  }));

  const data = new JsonStore(dir).load();
  assert.deepEqual(data.settings.ai.providers.map((provider) => provider.id), ['provider:default']);
  assert.equal(data.settings.ai.activeProviderId, 'provider:default');
  assert.equal(data.settings.ai.providers[0].endpoint, 'https://unique.example.com/v1');
});

test('preserves blank AI provider names for user-defined aliases', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-provider-name-'));
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({
    ai: {
      providers: [{
        id: 'provider:test',
        name: '',
        provider: 'openai-compatible',
        endpoint: '',
        apiKey: '',
        model: ''
      }],
      activeProviderId: 'provider:test'
    }
  });
  assert.equal(store.getData().settings.ai.providers[0].name, '');
});

test('stores insecure HTTP confirmations locally and replaces pruned origins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-http-consent-'));
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({ privacy: { aiInsecureHttpConsents: {
    'http://one.example': { version: 1, acceptedAt: '2026-08-21T00:00:00.000Z' },
    'http://two.example': { version: 1, acceptedAt: '2026-08-21T00:00:00.000Z' }
  } } });
  store.updateSettings({ privacy: { aiInsecureHttpConsents: {
    'http://two.example': { version: 1, acceptedAt: '2026-08-21T00:00:00.000Z' }
  } } });
  assert.deepEqual(Object.keys(store.getData().settings.privacy.aiInsecureHttpConsents), ['http://two.example']);
});


test('strips unknown about fields while preserving user subscriptions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-unknown-about-'));
  const file = path.join(dir, 'tidings-data.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-07-03T00:00:00.000Z',
    updatedAt: '2026-07-03T00:00:00.000Z',
    settings: {
      about: {
        version: '1.0.0',
        unknownFlag: true,
        extraField: 'sample'
      }
    },
    categories: [{ id: stableId('cat:自定义'), name: '自定义', order: 0 }],
    feeds: [{
      id: stableId('feed:https://example.com/custom.xml'),
      categoryId: stableId('cat:自定义'),
      title: 'Custom Feed',
      text: 'Custom Feed',
      xmlUrl: 'https://example.com/custom.xml',
      htmlUrl: '',
      status: 'idle',
      error: '',
      type: 'articles',
      unreadCount: 0,
      itemCount: 0,
      lastFetchedAt: ''
    }],
    entries: [],
    smokeReports: [],
    briefs: []
  }, null, 2));

  const data = new JsonStore(dir).load();
  assert.deepEqual(data.settings.about, { version: '1.0.0' });
  assert.equal(data.feeds.length, 1);
  assert.equal(data.feeds[0].title, 'Custom Feed');
});

test('migrates legacy reading-mode shortcut to Cmd Enter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-shortcut-'));
  const file = path.join(dir, 'tidings-data.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-07-03T00:00:00.000Z',
    updatedAt: '2026-07-03T00:00:00.000Z',
    settings: {
      shortcuts: {
        readingMode: 'r',
        search: '/'
      }
    },
    categories: [],
    feeds: [],
    entries: [],
    smokeReports: [],
    briefs: []
  }, null, 2));

  const data = new JsonStore(dir).load();
  assert.equal(data.settings.shortcuts.readingMode, 'Cmd/Ctrl+Enter');
  assert.equal(data.settings.shortcuts.search, '/');
});

test('migrates the legacy default favorite shortcut without replacing custom choices', () => {
  for (const [name, star, expected] of [
    ['default', 's', 'Mod+D'],
    ['custom', 'Mod+Shift+X', 'Mod+Shift+X']
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-store-star-shortcut-${name}-`));
    fs.writeFileSync(path.join(dir, 'tidings-data.json'), JSON.stringify({
      schemaVersion: 5,
      settings: { shortcuts: { star } },
      categories: [], feeds: [], entries: [], smokeReports: [], briefs: []
    }, null, 2));

    const data = new JsonStore(dir).load();
    assert.equal(data.schemaVersion, 8);
    assert.equal(data.settings.shortcuts.star, expected);
  }
});

test('rejects malformed and conflicting shortcut settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-shortcut-validation-'));
  const store = new JsonStore(dir);
  store.load();
  const settings = store.updateSettings({
    shortcuts: {
      next: 'Mod+Shift+J',
      previous: 'Mod+Shift+J',
      star: 'Mod+'
    }
  });
  assert.equal(settings.shortcuts.next, 'j / ArrowDown');
  assert.equal(settings.shortcuts.previous, 'k / ArrowUp');
  assert.equal(settings.shortcuts.star, 'Mod+D');
});

test('normalizes brief settings and applies retention plus same-day replace policy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-briefs-'));
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({
    brief: {
      focusTopics: 'AI 编程，开源',
      mutedTopics: ['招聘'],
      maxUnread: 500,
      retentionDays: 7,
      sameDayMode: 'replaceLatest'
    }
  });

  const settings = store.getData().settings.brief;
  assert.deepEqual(settings.focusTopics, ['AI 编程', '开源']);
  assert.deepEqual(settings.mutedTopics, ['招聘']);
  assert.equal(settings.maxUnread, 500);

  store.saveBrief({
    id: 'old-brief',
    title: 'Old',
    view: 'articles',
    dateKey: '2026-01-01',
    markdown: '',
    references: [],
    createdAt: '2026-01-01T00:00:00.000Z'
  });
  store.saveBrief({
    id: 'today-1',
    title: 'Today 1',
    view: 'articles',
    dateKey: '2099-01-01',
    markdown: '',
    references: [],
    createdAt: '2099-01-01T01:00:00.000Z'
  });
  store.saveBrief({
    id: 'today-2',
    title: 'Today 2',
    view: 'articles',
    dateKey: '2099-01-01',
    markdown: '',
    references: [],
    createdAt: '2099-01-01T02:00:00.000Z'
  });

  const briefs = store.getData().briefs;
  assert.equal(briefs.some((brief) => brief.id === 'old-brief'), false);
  assert.equal(briefs.filter((brief) => brief.view === 'articles' && brief.dateKey === '2099-01-01').length, 1);
  assert.equal(briefs[0].id, 'today-2');
});

test('migrates the previously unused daily Radar time to the 09:00 schedule', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-radar-schedule-migration-'));
  fs.writeFileSync(path.join(dir, 'tidings-data.json'), JSON.stringify({
    schemaVersion: 3,
    settings: { brief: { dailyTime: '08:30' } },
    categories: [], feeds: [], entries: [], smokeReports: [], briefs: []
  }));

  const data = new JsonStore(dir).load();
    assert.equal(data.schemaVersion, 8);
  assert.equal(data.settings.brief.autoGenerateEnabled, true);
  assert.equal(data.settings.brief.dailyTime, '09:00');
  assert.equal(data.settings.brief.dailyTime, ensureSettingsShape({ brief: { dailyTime: '27:99' } }).brief.dailyTime);
});

test('applies configurable AI radar history limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-radar-limit-'));
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({
    brief: { retentionDays: 0 },
    data: { radarHistoryLimit: 3 }
  });
  for (let index = 0; index < 5; index += 1) {
    store.saveBrief({
      id: `radar-${index}`,
      title: `Radar ${index}`,
      view: 'articles',
      dateKey: '2099-01-01',
      markdown: '',
      references: [],
      createdAt: `2099-01-01T0${index}:00:00.000Z`
    });
  }
  assert.deepEqual(store.getData().briefs.map((brief) => brief.id), ['radar-4', 'radar-3', 'radar-2']);

  store.updateSettings({ data: { radarHistoryLimit: 999 } });
  assert.equal(store.getData().settings.data.radarHistoryLimit, 500);
});

test('enforces application cache limit by clearing oldest cached payloads', () => {
  const data = {
    settings: { data: { cacheLimitMb: 50 } },
    smokeReports: [{ status: 'old' }],
    entries: [
      {
        id: 'old-cache',
        publishedAt: '2026-01-01T00:00:00.000Z',
        fullTextFetchedAt: '2026-01-01T00:00:00.000Z',
        fullTextStatus: 'full',
        contentHtml: 'x'.repeat(52 * 1024 * 1024),
        aiSummary: 'summary',
        translations: { English: { paragraphs: ['body'] } },
        subtitles: [{ text: 'subtitle' }],
        read: true,
        starred: true
      },
      {
        id: 'new-cache',
        publishedAt: '2026-02-01T00:00:00.000Z',
        fullTextFetchedAt: '2026-02-01T00:00:00.000Z',
        fullTextStatus: 'full',
        contentHtml: 'fresh'
      }
    ]
  };
  const result = enforceCacheLimit(data);
  assert.equal(result.entries, 1);
  assert.equal(data.entries[0].contentHtml, '');
  assert.equal(data.entries[0].read, true);
  assert.equal(data.entries[0].starred, true);
  assert.equal(data.entries[1].contentHtml, 'fresh');
  assert.equal(data.smokeReports.length, 0);
  assert.ok(estimateCacheBytes(data) <= 50 * 1024 * 1024);
});

test('enforces a 10k-entry cache limit with one byte scan and below the 50ms main-loop gate', () => {
  const payload = 'x'.repeat(6 * 1024);
  let contentReads = 0;
  const entries = Array.from({ length: 10_000 }, (_, index) => {
    let contentHtml = payload;
    const entry = {
      id: `cache-${index}`,
      feedId: `feed-${index % 300}`,
      publishedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString()
    };
    Object.defineProperty(entry, 'contentHtml', {
      configurable: true,
      enumerable: true,
      get() { contentReads += 1; return contentHtml; },
      set(value) { contentHtml = value; }
    });
    return entry;
  });
  const data = {
    settings: { data: { cacheLimitMb: 50 } },
    smokeReports: [],
    entries
  };

  const startedAt = performance.now();
  const result = enforceCacheLimit(data);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(contentReads, entries.length);
  assert.equal(result.clearedEntries.length, result.entries);
  assert.ok(result.entries > 0 && result.entries < entries.length);
  assert.ok(result.bytesAfter <= result.limit);
  assert.ok(elapsedMs < 50, JSON.stringify({ elapsedMs, entries: entries.length }));
});

test('cache enforcement persists only cleared entries through the deferred prepared lane', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-cache-persistence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  store.getData().settings.data.cacheLimitMb = 50;
  store.getData().entries = Array.from({ length: 2_000 }, (_, index) => ({
    id: `cache-${index}`,
    feedId: `feed-${index % 300}`,
    publishedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
    contentHtml: 'x'.repeat(30 * 1024),
    body: []
  }));
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  store.attachEntryPersistence(adapter);
  let metadataWrites = 0;
  store.writeNow = () => { metadataWrites += 1; };

  const result = store.enforceCacheLimitNow();
  const firstCleared = result.clearedEntries[0];
  firstCleared.contentHtml = 'refreshed before deferred dispatch';

  assert.equal(batches.length, 0);
  assert.equal(metadataWrites, 1);
  await adapter.flush();
  const persisted = batches.flatMap((batch) => batch
    .filter((command) => command.method === 'upsertEntries')
    .flatMap((command) => command.args[0]));
  assert.equal(persisted.length, result.entries);
  assert.deepEqual(persisted.map((entry) => entry.id), result.clearedEntries.map((entry) => entry.id));
  assert.ok(persisted.length < store.getData().entries.length);
  assert.equal(persisted.every((entry) => entry.contentHtml === ''), true);
  assert.equal(firstCleared.contentHtml, 'refreshed before deferred dispatch');
});

test('scheduled cache enforcement chunks 143MiB across sub-50ms turns and coalesces reschedules', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-cache-scheduled-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const createEntries = () => Array.from({ length: 7_500 }, (_, index) => ({
    id: `cache-${index}`,
    feedId: `feed-${index % 300}`,
    publishedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
    contentHtml: 'x'.repeat(20_000),
    body: []
  }));
  const expectedData = {
    settings: { data: { cacheLimitMb: 50 } },
    smokeReports: [{ status: 'old' }],
    entries: createEntries()
  };
  const expected = enforceCacheLimit(expectedData);
  const store = new JsonStore(dir, { deferEntryStateDb: true, cacheEnforcementDelayMs: 1 });
  store.loadMetadata();
  store.getData().settings.data.cacheLimitMb = 50;
  store.getData().smokeReports = [{ status: 'old' }];
  store.getData().entries = createEntries();
  const persistedIds = [];
  let workerFlushes = 0;
  store.attachEntryPersistence(new EntryPersistenceAdapter({
    async applyEntryCommands(commands) {
      persistedIds.push(...commands.flatMap((command) => command.args[0]).map((entry) => entry.id));
    },
    async flush() { workerFlushes += 1; }
  }));
  store.writeNow = () => {};
  let starts = 0;
  let overlaps = 0;
  const nativeStart = store.startCacheEnforcementTask.bind(store);
  store.startCacheEnforcementTask = () => {
    const active = store.getCacheEnforcementTask();
    if (active) overlaps += 1;
    const task = nativeStart();
    if (!active) starts += 1;
    return task;
  };
  let monitorActive = true;
  let previousTurn = performance.now();
  let maxTurnMs = 0;
  const monitor = new Promise((resolve) => {
    const tick = () => {
      const now = performance.now();
      maxTurnMs = Math.max(maxTurnMs, now - previousTurn);
      previousTurn = now;
      if (monitorActive) setImmediate(tick);
      else resolve();
    };
    setImmediate(tick);
  });
  try {
    const firstTask = store.startCacheEnforcementTask();
    store.scheduleCacheEnforcement();
    store.scheduleCacheEnforcement();
    assert.equal(store.getCacheEnforcementTask(), firstTask);
    await firstTask;
    for (let attempt = 0; starts < 2 && attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(starts, 2);
    await store.getCacheEnforcementTask();
  } finally {
    monitorActive = false;
    await monitor;
  }

  assert.equal(starts, 2);
  assert.equal(overlaps, 0);
  assert.equal(store.hasPendingCacheEnforcement(), false);
  assert.ok(maxTurnMs < 50, JSON.stringify({ maxTurnMs }));
  assert.equal(workerFlushes, 1);
  assert.deepEqual(persistedIds, expected.clearedEntries.map((entry) => entry.id));
  assert.equal(store.getData().smokeReports.length, expectedData.smokeReports.length);
  assert.equal(estimateCacheBytes(store.getData()), estimateCacheBytes(expectedData));
});

test('scheduled cache enforcement keeps every turn below 50ms for a 300k-entry cache', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-cache-turn-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = 'x'.repeat(180);
  let seed = 0x12345678;
  const entries = Array.from({ length: 300_000 }, (_, index) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return {
      id: `cache-${index}`,
      publishedAt: (seed >>> 0) + 1,
      contentHtml: payload
    };
  });
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  store.getData().settings.data.cacheLimitMb = 50;
  store.getData().entries = entries;
  let persistedEntries = 0;
  store.attachEntryPersistence({
    upsertEntries() {},
    upsertPreparedEntries(batch) { persistedEntries += batch.length; },
    async flush() {}
  });
  store.writeNow = () => {};

  let monitorActive = true;
  let previousTurn = performance.now();
  let maxTurnMs = 0;
  const monitor = new Promise((resolve) => {
    const tick = () => {
      const now = performance.now();
      maxTurnMs = Math.max(maxTurnMs, now - previousTurn);
      previousTurn = now;
      if (monitorActive) setImmediate(tick);
      else resolve();
    };
    setImmediate(tick);
  });
  let result;
  try {
    result = await store.startCacheEnforcementTask();
  } finally {
    monitorActive = false;
    await monitor;
  }

  assert.ok(result.entries > 0);
  assert.equal(persistedEntries, result.entries);
  assert.ok(result.bytesAfter <= result.limit);
  assert.ok(maxTurnMs < 50, JSON.stringify({ maxTurnMs, entries: entries.length }));
});

test('scheduled cache enforcement matches synchronous stable oldest-first eviction', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-cache-stable-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = 'x'.repeat(1024 * 1024);
  const createEntries = () => Array.from({ length: 80 }, (_, index) => ({
    id: `same-time-${index}`,
    publishedAt: '2026-01-01T00:00:00.000Z',
    contentHtml: payload
  }));
  const expectedData = {
    settings: { data: { cacheLimitMb: 50 } },
    smokeReports: [{ status: 'old' }],
    entries: createEntries()
  };
  const expected = enforceCacheLimit(expectedData);
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  store.getData().settings.data.cacheLimitMb = 50;
  store.getData().smokeReports = [{ status: 'old' }];
  store.getData().entries = createEntries();
  const persistedIds = [];
  store.attachEntryPersistence({
    upsertEntries() {},
    upsertPreparedEntries(batch) { persistedIds.push(...batch.map((entry) => entry.id)); },
    async flush() {}
  });
  store.writeNow = () => {};

  const result = await store.startCacheEnforcementTask();
  const clearedIds = result.clearedEntries.map((entry) => entry.id);

  assert.deepEqual(
    { ...result, clearedEntries: clearedIds },
    { ...expected, clearedEntries: expected.clearedEntries.map((entry) => entry.id) }
  );
  assert.deepEqual(clearedIds, expectedData.entries.slice(0, result.entries).map((entry) => entry.id));
  assert.deepEqual(persistedIds, clearedIds);
  assert.deepEqual(
    store.getData().entries.map((entry) => entry.contentHtml),
    expectedData.entries.map((entry) => entry.contentHtml)
  );
  assert.deepEqual(store.getData().smokeReports, expectedData.smokeReports);
});

test('rescheduling cache enforcement cancels stale candidates before a replacement entry can be cleared', { timeout: 10_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-cache-stale-generation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true, cacheEnforcementDelayMs: 1 });
  store.loadMetadata();
  store.getData().settings.data.cacheLimitMb = 50;
  store.getData().entries = Array.from({ length: 7_500 }, (_, index) => ({
    id: `cache-${index}`,
    feedId: 'feed-a',
    publishedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
    contentHtml: 'x'.repeat(20_000),
    body: []
  }));
  const batches = [];
  const firstWrite = Promise.withResolvers();
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) {
      batches.push(commands);
      firstWrite.resolve();
    },
    async flush() {}
  });
  store.attachEntryPersistence(adapter);
  store.writeNow = () => {};

  store.scheduleCacheEnforcement();
  // Wait for eviction itself. The number of turns depends on payload size.
  store.cacheEnforcementTimer.ref();
  await firstWrite.promise;
  assert.ok(batches.length > 0);
  const staleTask = store.getCacheEnforcementTask();
  const staleEntry = store.getData().entries.at(-1);
  const replacement = store.updateEntry(staleEntry.id, { contentHtml: 'fresh replacement' });
  assert.equal(store.cacheEnforcementState.cancelled, true);
  await staleTask;
  assert.equal(replacement.contentHtml, 'fresh replacement');
  assert.equal(store.getData().entries.at(-1), replacement);

  const rerunTimer = store.cacheEnforcementTimer;
  assert.ok(rerunTimer);
  clearTimeout(rerunTimer);
  store.cacheEnforcementTimer = null;
  await store.startCacheEnforcementTask();
  await adapter.flush();
  const persistedVersions = batches.flatMap((batch) => batch
    .flatMap((command) => command.args[0])
    .filter((entry) => entry.id === replacement.id)
    .map((entry) => entry.contentHtml));
  assert.deepEqual(persistedVersions, ['fresh replacement']);
  assert.ok(batches.findIndex((batch) => batch.some((command) => command.args[0]
    .some((entry) => entry.contentHtml === ''))) < batches.findIndex((batch) => batch.some((command) => command.args[0]
    .some((entry) => entry.id === replacement.id))));
});

test('single-feed merge reuses its supplied index without rescanning a 10k-entry library', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-single-feed-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  const data = store.getData();
  data.feeds = Array.from({ length: 300 }, (_, index) => ({
    id: `feed-${index}`,
    title: `Feed ${index}`,
    type: 'articles',
    manualType: false
  }));
  data.entries = Array.from({ length: 10_000 }, (_, index) => ({
    id: `entry-${index}`,
    feedId: `feed-${index % 300}`,
    title: `Entry ${index}`,
    link: `https://example.com/${index}`,
    accountId: index === 642 ? 'account-a' : '',
    remoteId: index === 642 ? 'remote-642' : '',
    read: index % 3 === 0,
    body: []
  }));
  const feedId = 'feed-42';
  const feedEntries = data.entries.filter((entry) => entry.feedId === feedId);
  const existingById = new Map(feedEntries.map((entry) => [entry.id, entry]));
  const initialUnread = feedEntries.filter((entry) => !entry.read).length;
  const byId = existingById.get('entry-42');
  const byIdentity = existingById.get('entry-342');
  const byRemote = existingById.get('entry-642');
  const nativeFilter = data.entries.filter.bind(data.entries);
  let libraryFilterCalls = 0;
  data.entries.filter = (...args) => {
    libraryFilterCalls += 1;
    return nativeFilter(...args);
  };
  store.save = () => {};
  store.scheduleCacheEnforcement = () => {};

  const startedAt = performance.now();
  const result = store.upsertEntries(feedId, [{
    id: byId.id, title: 'Updated by id', link: byId.link, body: []
  }, {
    id: 'replacement-id', title: byIdentity.title, link: byIdentity.link, body: [{ t: 'p', zh: 'replacement' }]
  }, {
    id: 'replacement-remote-id', accountId: byRemote.accountId, remoteId: byRemote.remoteId,
    title: 'Updated remote', link: byRemote.link, body: []
  }, {
    id: 'brand-new', title: 'Brand new', link: 'https://example.com/new', body: []
  }], { existingById });
  const elapsedMs = performance.now() - startedAt;
  const feed = data.feeds.find((item) => item.id === feedId);

  assert.equal(libraryFilterCalls, 0);
  assert.equal(result.inserted, 1);
  assert.equal(data.entries.length, 10_001);
  assert.equal(data.entries.some((entry) => entry.id === 'replacement-id'), false);
  assert.equal(data.entries.some((entry) => entry.id === 'replacement-remote-id'), false);
  assert.equal(feed.itemCount, feedEntries.length + 1);
  assert.equal(feed.unreadCount, initialUnread + 1);
  assert.ok(elapsedMs < 50, JSON.stringify({ elapsedMs, totalEntries: data.entries.length }));
});

test('single-feed merge can enqueue an immutable prepared persistence snapshot without cloning it twice', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-prepared-feed-upsert-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  const feed = store.upsertFeed({ title: 'Prepared', xmlUrl: 'https://example.com/prepared.xml' });
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  let preparedCalls = 0;
  let regularCalls = 0;
  const upsertPreparedEntries = adapter.upsertPreparedEntries.bind(adapter);
  const upsertEntries = adapter.upsertEntries.bind(adapter);
  adapter.upsertPreparedEntries = (entries) => {
    preparedCalls += 1;
    return upsertPreparedEntries(entries);
  };
  adapter.upsertEntries = (entries) => {
    regularCalls += 1;
    return upsertEntries(entries);
  };
  store.attachEntryPersistence(adapter);

  store.upsertEntries(feed.id, [{ id: 'prepared-entry', title: 'Captured', body: [] }], {
    preparedPersistence: true
  });
  store.getData().entries[0].title = 'Mutated after enqueue';
  await adapter.flush();

  assert.equal(preparedCalls, 1);
  assert.equal(regularCalls, 0);
  assert.equal(batches[0][0].args[0][0].title, 'Captured');
});

test('single-feed prepared persistence falls back for synchronous storage adapters', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-prepared-feed-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  const feed = store.upsertFeed({ title: 'Fallback', xmlUrl: 'https://example.com/fallback.xml' });
  let persisted = [];
  store.entryPersistence = {
    upsertEntries(entries) { persisted = structuredClone(entries); },
    async flush() {}
  };

  store.upsertEntries(feed.id, [{ id: 'fallback-entry', title: 'Fallback entry', body: [] }], {
    preparedPersistence: true
  });

  assert.deepEqual(persisted.map((entry) => entry.id), ['fallback-entry']);
});

test('persists collected refresh ids from the current mirror in one command', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-refresh-collected-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  const feed = store.upsertFeed({ title: 'Collected', xmlUrl: 'https://example.com/collected.xml' });
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  store.attachEntryPersistence(adapter);
  const persistenceEntryIds = new Set();

  store.upsertEntries(feed.id, [{
    id: 'collected-entry', title: 'Refresh snapshot', read: false, body: []
  }], { persistenceEntryIds });
  store.updateEntriesRead(['collected-entry'], true);
  await store.persistEntriesByIdAsync(persistenceEntryIds);
  await adapter.flush();

  assert.equal(batches.length, 2);
  assert.equal(batches[0][0].args[0][0].read, true);
  assert.equal(batches[1][0].args[0][0].read, true);
});

test('retries a chunked refresh snapshot when a foreground entry update changes the revision', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-refresh-snapshot-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  const feed = store.upsertFeed({ title: 'Snapshot race', xmlUrl: 'https://example.com/snapshot-race.xml' });
  const entries = Array.from({ length: 64 }, (_, index) => ({
    id: `snapshot-race-${index}`,
    title: `Entry ${index}`,
    read: false,
    body: [{ t: 'p', zh: `Body ${index}` }]
  }));
  store.upsertEntries(feed.id, entries);
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  store.attachEntryPersistence(adapter);
  setImmediate(() => store.updateEntriesRead(['snapshot-race-0'], true));

  await store.persistEntriesByIdAsync(new Set(entries.map((entry) => entry.id)), { chunkSize: 1 });
  await adapter.flush();

  const refreshBatch = batches.find((commands) => commands[0]?.args?.[0]?.length === entries.length);
  assert.ok(refreshBatch);
  assert.equal(refreshBatch[0].args[0].find((entry) => entry.id === 'snapshot-race-0').read, true);
});

test('single-feed refresh rebases a long-lived index after a foreground read update', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-refresh-read-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  const feed = store.upsertFeed({ title: 'Race', xmlUrl: 'https://example.com/race.xml' });
  store.upsertEntries(feed.id, [{
    id: 'race-entry', title: 'Before', link: 'https://example.com/race-entry', read: false, body: []
  }]);
  const refreshIndex = new Map([[
    'race-entry', store.getData().entries.find((entry) => entry.id === 'race-entry')
  ]]);
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  store.attachEntryPersistence(adapter);
  store.updateEntriesRead(['race-entry'], true);
  store.upsertEntries(feed.id, [{
    id: 'race-entry', title: 'After', link: 'https://example.com/race-entry', read: false, body: []
  }], { existingById: refreshIndex });
  await adapter.flush();

  const current = store.getData().entries.find((entry) => entry.id === 'race-entry');
  assert.equal(current.title, 'After');
  assert.equal(current.read, true);
  assert.equal(feed.itemCount, 1);
  assert.equal(feed.unreadCount, 0);
  const persisted = batches.flatMap((batch) => batch.flatMap((command) => command.args[0]));
  assert.equal(persisted.at(-1).title, 'After');
  assert.equal(persisted.at(-1).read, true);
});

test('keeps fetched full text when a feed refresh returns a shorter summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-fulltext-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({
    category: '测试',
    title: 'Example',
    xmlUrl: 'https://example.com/rss.xml'
  });
  store.upsertEntries(feed.id, [{
    id: 'entry-1',
    title: 'Full',
    type: 'articles',
    publishedAt: '2026-06-30T00:00:00.000Z',
    fullTextStatus: 'full',
    fullTextVersion: 2,
    text: '完整正文尾部',
    body: [{ t: 'p', zh: '完整正文尾部' }]
  }]);
  store.upsertEntries(feed.id, [{
    id: 'entry-1',
    title: 'Feed Summary',
    type: 'articles',
    publishedAt: '2026-06-30T00:00:00.000Z',
    fullTextStatus: 'feed',
    text: '摘要',
    body: [{ t: 'p', zh: '摘要' }]
  }]);

  const entry = store.getData().entries.find((item) => item.id === 'entry-1');
  assert.equal(entry.fullTextStatus, 'full');
  assert.equal(entry.fullTextVersion, 2);
  assert.equal(entry.text, '完整正文尾部');
  assert.equal(entry.body[0].zh, '完整正文尾部');
});

test('keeps fetched forum comments when a feed refresh returns only a summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-forum-comments-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({
    category: '论坛',
    title: 'V2EX',
    xmlUrl: 'https://www.v2ex.com/feed/tab/tech.xml',
    type: 'x'
  });
  store.upsertEntries(feed.id, [{
    id: 'entry-1',
    title: 'Forum',
    type: 'x',
    publishedAt: '2026-07-02T00:00:00.000Z',
    fullTextStatus: 'error',
    attachments: {
      forumComments: {
        status: 'ok',
        version: 1,
        comments: [{ floor: 1, author: 'alice', body: [{ t: 'p', zh: '第一条回复' }] }]
      }
    },
    text: '摘要',
    body: [{ t: 'p', zh: '摘要' }]
  }]);
  store.upsertEntries(feed.id, [{
    id: 'entry-1',
    title: 'Forum summary',
    type: 'x',
    publishedAt: '2026-07-02T00:00:00.000Z',
    fullTextStatus: 'feed',
    text: '新摘要',
    body: [{ t: 'p', zh: '新摘要' }]
  }]);

  const entry = store.getData().entries.find((item) => item.id === 'entry-1');
  assert.equal(entry.attachments.forumComments.status, 'ok');
  assert.equal(entry.attachments.forumComments.comments[0].body[0].zh, '第一条回复');
});

test('keeps manually assigned feed view across future entry upserts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-manual-type-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({
    category: '测试',
    title: 'Manual View',
    xmlUrl: 'https://example.com/manual.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'manual-1',
    title: 'Article',
    type: 'articles',
    body: []
  }]);
  store.updateFeed(feed.id, { type: 'pictures' });
  store.upsertEntries(feed.id, [{
    id: 'manual-2',
    title: 'Auto video should be retagged',
    type: 'videos',
    body: []
  }]);

  const data = store.getData();
  const updatedFeed = data.feeds.find((item) => item.id === feed.id);
  assert.equal(updatedFeed.type, 'pictures');
  assert.equal(updatedFeed.manualType, true);
  assert.deepEqual(data.entries.filter((entry) => entry.feedId === feed.id).map((entry) => entry.type).sort(), ['pictures', 'pictures']);
});

test('classifies homogeneous audio, video, and picture feeds from their parsed entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-media-type-'));
  const store = new JsonStore(dir);
  store.load();
  const audioFeed = store.upsertFeed({
    category: '默认分类',
    title: 'Podcast without a media hint in its URL',
    xmlUrl: 'https://example.com/feed/opaque-id'
  });
  store.upsertEntries(audioFeed.id, [1, 2].map((index) => ({
    id: `audio-entry-${index}`,
    title: `Episode ${index}`,
    type: 'audio',
    audioUrl: `https://cdn.example.com/episode-${index}.m4a`,
    body: []
  })));
  const videoFeed = store.upsertFeed({
    category: '默认分类',
    title: 'Media channel',
    xmlUrl: 'https://example.com/feed/channel-id'
  });
  store.upsertEntries(videoFeed.id, [1, 2].map((index) => ({
    id: `video-entry-${index}`,
    title: `Episode video ${index}`,
    type: 'videos',
    videoUrl: `https://cdn.example.com/episode-${index}.mp4`,
    body: []
  })));
  const pictureFeed = store.upsertFeed({
    category: '默认分类',
    title: 'Photo journal',
    xmlUrl: 'https://example.com/feed/photo-id'
  });
  store.upsertEntries(pictureFeed.id, [{
    id: 'picture-entry',
    title: 'Photo',
    type: 'pictures',
    imageUrl: 'https://cdn.example.com/photo.jpg',
    body: []
  }]);

  assert.equal(store.getData().feeds.find((feed) => feed.id === audioFeed.id).type, 'audio');
  assert.equal(store.getData().feeds.find((feed) => feed.id === videoFeed.id).type, 'videos');
  assert.equal(store.getData().feeds.find((feed) => feed.id === pictureFeed.id).type, 'pictures');

  const reloaded = new JsonStore(dir);
  reloaded.load();
  assert.equal(reloaded.getData().feeds.find((feed) => feed.id === audioFeed.id).type, 'audio');
  assert.equal(reloaded.getData().feeds.find((feed) => feed.id === videoFeed.id).type, 'videos');
  assert.equal(reloaded.getData().feeds.find((feed) => feed.id === pictureFeed.id).type, 'pictures');
});

test('classifies recent feeds when at least 80 percent of entries carry one media type', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-dominant-media-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({
    category: '默认分类',
    title: 'Podcast with one malformed legacy episode',
    xmlUrl: 'https://example.com/dominant-media'
  });
  const entries = Array.from({ length: 10 }, (_, index) => index < 8 ? {
    id: `audio-${index}`,
    title: `Episode ${index}`,
    type: 'audio',
    audioUrl: `https://cdn.example.com/${index}.mp3`,
    publishedAt: `2026-08-${String(30 - index).padStart(2, '0')}T00:00:00.000Z`,
    body: []
  } : {
    id: `text-${index}`,
    title: `Legacy note ${index}`,
    type: 'articles',
    publishedAt: `2026-08-${String(30 - index).padStart(2, '0')}T00:00:00.000Z`,
    body: []
  });

  store.upsertEntries(feed.id, entries);

  assert.equal(store.getData().feeds.find((item) => item.id === feed.id).type, 'audio');
});

test('keeps a feed in articles below the 80 percent media threshold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-below-media-threshold-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ title: 'Mostly articles', xmlUrl: 'https://example.com/mostly-articles' });
  const entries = Array.from({ length: 10 }, (_, index) => index < 7 ? {
    id: `audio-${index}`,
    title: `Audio episode ${index}`,
    type: 'audio',
    audioUrl: `https://cdn.example.com/${index}.mp3`,
    body: []
  } : {
    id: `article-${index}`,
    title: `Article ${index}`,
    type: 'articles',
    body: []
  });

  store.upsertEntries(feed.id, entries);

  assert.equal(store.getData().feeds.find((item) => item.id === feed.id).type, 'articles');
});

test('limits automatic media classification to the 25 most recent entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-recent-media-window-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ title: 'Changed format', xmlUrl: 'https://example.com/changed-format' });
  const recentAudio = Array.from({ length: 25 }, (_, index) => ({
    id: `recent-audio-${index}`,
    title: `Recent episode ${index}`,
    type: 'audio',
    audioUrl: `https://cdn.example.com/recent-${index}.mp3`,
    publishedAt: new Date(Date.UTC(2026, 7, 30, 0, 0, -index)).toISOString(),
    body: []
  }));
  const oldArticles = Array.from({ length: 25 }, (_, index) => ({
    id: `old-article-${index}`,
    title: `Old article ${index}`,
    type: 'articles',
    publishedAt: new Date(Date.UTC(2025, 7, 30, 0, 0, -index)).toISOString(),
    body: []
  }));

  store.upsertEntries(feed.id, [...recentAudio, ...oldArticles]);

  assert.equal(store.getData().feeds.find((item) => item.id === feed.id).type, 'audio');
});

test('does not auto-classify a feed with mixed audio and video evidence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-mixed-media-types-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ title: 'Mixed media', xmlUrl: 'https://example.com/mixed-media' });
  store.upsertEntries(feed.id, [
    { id: 'audio-1', title: 'Audio episode', type: 'audio', audioUrl: 'https://cdn.example.com/one.mp3', body: [] },
    { id: 'video-1', title: 'Video episode', type: 'videos', videoUrl: 'https://cdn.example.com/one.mp4', body: [] }
  ]);

  assert.equal(store.getData().feeds.find((item) => item.id === feed.id).type, 'articles');
});

test('honors an explicit feed-declared media type with fewer than two entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-declared-media-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({
    title: 'Declared audiobook',
    xmlUrl: 'https://example.com/audiobook',
    declaredType: 'audio'
  });
  store.upsertEntries(feed.id, [{ id: 'chapter-1', type: 'articles', body: [] }]);

  assert.equal(store.getData().feeds.find((item) => item.id === feed.id).type, 'audio');
});

test('keeps an explicitly declared newsletter in articles despite audio attachments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-declared-newsletter-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({
    title: 'Spoken newsletter',
    xmlUrl: 'https://example.com/newsletter',
    declaredType: 'articles'
  });
  store.upsertEntries(feed.id, [1, 2].map((index) => ({
    id: `newsletter-${index}`,
    title: `Newsletter ${index}`,
    type: 'audio',
    audioUrl: `https://cdn.example.com/newsletter-${index}.mp3`,
    body: []
  })));

  assert.equal(store.getData().feeds.find((item) => item.id === feed.id).type, 'articles');
});

test('does not promote mixed article feeds to video sources automatically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-mixed-video-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({
    category: '技术博客',
    title: 'AWS Architecture Blog',
    xmlUrl: 'https://aws.amazon.com/blogs/architecture/feed/'
  });
  store.upsertEntries(feed.id, [{
    id: 'real-video',
    title: 'Actual YouTube video',
    type: 'videos',
    link: 'https://www.youtube.com/watch?v=a2i9h2ip-nY',
    videoUrl: 'https://www.youtube.com/watch?v=a2i9h2ip-nY',
    embedUrl: 'https://www.youtube-nocookie.com/embed/a2i9h2ip-nY?rel=0',
    body: []
  }]);
  store.upsertEntries(feed.id, [{
    id: 'aws-article',
    title: 'Building a serverless A2A gateway for agent discovery, routing, and access control',
    type: 'articles',
    link: 'https://aws.amazon.com/cn/blogs/machine-learning/building-a-serverless-a2a-gateway-for-agent-discovery-routing-and-access-control/',
    imageUrl: 'https://example.com/ml-20635-1.png',
    body: []
  }]);

  const data = store.getData();
  assert.equal(data.feeds.find((item) => item.id === feed.id).type, 'articles');
  assert.equal(data.entries.find((item) => item.id === 'real-video').type, 'videos');
  assert.equal(data.entries.find((item) => item.id === 'aws-article').type, 'articles');
});

test('repairs stale auto-promoted video feeds without playable video targets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-stale-video-'));
  const file = path.join(dir, 'tidings-data.json');
  const categoryId = stableId('cat:技术博客');
  const feedId = stableId('feed:https://aws.amazon.com/blogs/machine-learning/feed/');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-06-30T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z',
    settings: {},
    categories: [{ id: categoryId, name: '技术博客', order: 0 }],
    feeds: [{
      id: feedId,
      categoryId,
      title: 'Artificial Intelligence',
      text: 'Artificial Intelligence',
      xmlUrl: 'https://aws.amazon.com/blogs/machine-learning/feed/',
      htmlUrl: 'https://aws.amazon.com/blogs/machine-learning/',
      status: 'ok',
      error: '',
      type: 'videos',
      manualType: false,
      unreadCount: 1,
      itemCount: 1,
      lastFetchedAt: ''
    }],
    entries: [{
      id: 'aws-article',
      feedId,
      title: 'Building a serverless A2A gateway for agent discovery, routing, and access control',
      type: 'videos',
      link: 'https://aws.amazon.com/cn/blogs/machine-learning/building-a-serverless-a2a-gateway-for-agent-discovery-routing-and-access-control/',
      videoUrl: 'https://aws.amazon.com/cn/blogs/machine-learning/building-a-serverless-a2a-gateway-for-agent-discovery-routing-and-access-control/',
      embedUrl: '',
      media: [{ url: 'https://example.com/ml-20635-1.png', type: 'image', role: 'image' }],
      read: false,
      body: []
    }],
    smokeReports: []
  }, null, 2));

  const data = new JsonStore(dir).load();
  const feed = data.feeds.find((item) => item.id === feedId);
  const entry = data.entries.find((item) => item.id === 'aws-article');
  assert.equal(feed.type, 'articles');
  assert.equal(entry.type, 'articles');
  assert.equal(entry.videoUrl, '');
  assert.equal(entry.embedUrl, '');
});

test('repairs stale QuickTime MOV video cards back to articles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-stale-mov-video-'));
  const file = path.join(dir, 'tidings-data.json');
  const categoryId = stableId('cat:个人博客');
  const feedId = stableId('feed:https://www.joelonsoftware.com/feed/');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-06-30T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z',
    settings: {},
    categories: [{ id: categoryId, name: '个人博客', order: 0 }],
    feeds: [{
      id: feedId,
      categoryId,
      title: 'Joel on Software',
      text: 'Joel on Software',
      xmlUrl: 'https://www.joelonsoftware.com/feed/',
      htmlUrl: 'https://www.joelonsoftware.com',
      status: 'ok',
      error: '',
      type: 'articles',
      manualType: false,
      unreadCount: 1,
      itemCount: 1,
      lastFetchedAt: ''
    }],
    entries: [{
      id: 'joel-mov-entry',
      feedId,
      title: 'Kinda a big announcement',
      type: 'videos',
      link: 'https://www.joelonsoftware.com/2021/06/02/kinda-a-big-announcement/',
      videoUrl: 'https://www.joelonsoftware.com/wp-content/uploads/2021/06/announcement.mov',
      embedUrl: '',
      media: [{ url: 'https://www.joelonsoftware.com/wp-content/uploads/2021/06/announcement.mov', type: 'video/quicktime', role: 'video' }],
      read: false,
      body: []
    }],
    smokeReports: []
  }, null, 2));

  const data = new JsonStore(dir).load();
  const entry = data.entries.find((item) => item.id === 'joel-mov-entry');
  assert.equal(data.feeds.find((item) => item.id === feedId).type, 'articles');
  assert.equal(entry.type, 'articles');
  assert.equal(entry.videoUrl, '');
  assert.equal(entry.embedUrl, '');
});

test('migrates legacy forum feeds and cached entries out of the article view', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-legacy-view-'));
  const file = path.join(dir, 'tidings-data.json');
  const categoryId = stableId('cat:论坛 / 社区');
  const feedId = stableId('feed:https://www.v2ex.com/feed/tab/tech.xml');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-06-30T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z',
    settings: {},
    categories: [{ id: categoryId, name: '论坛 / 社区', order: 0 }],
    feeds: [{
      id: feedId,
      categoryId,
      title: 'Legacy V2EX',
      text: 'Legacy V2EX',
      xmlUrl: 'https://www.v2ex.com/feed/tab/tech.xml',
      htmlUrl: 'https://www.v2ex.com/',
      status: 'ok',
      error: '',
      type: 'articles',
      unreadCount: 1,
      itemCount: 1,
      lastFetchedAt: ''
    }],
    entries: [{
      id: 'legacy-v2ex-entry',
      feedId,
      title: '旧论坛条目',
      type: 'articles',
      read: false,
      body: []
    }],
    smokeReports: []
  }, null, 2));

  const data = new JsonStore(dir).load();
  const feed = data.feeds.find((item) => item.id === feedId);
  const entry = data.entries.find((item) => item.id === 'legacy-v2ex-entry');
  assert.equal(feed.type, 'x');
  assert.equal(entry.type, 'x');
});

test('removes multiple feeds and their cached entries together', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-remove-feeds-'));
  const store = new JsonStore(dir);
  store.load();
  const feedA = store.upsertFeed({ category: '测试', title: 'A', xmlUrl: 'https://example.com/a.xml' });
  const feedB = store.upsertFeed({ category: '测试', title: 'B', xmlUrl: 'https://example.com/b.xml' });
  const feedC = store.upsertFeed({ category: '测试', title: 'C', xmlUrl: 'https://example.com/c.xml' });
  store.upsertEntries(feedA.id, [{ id: 'entry-a', title: 'A', body: [] }]);
  store.upsertEntries(feedB.id, [{ id: 'entry-b', title: 'B', body: [] }]);
  store.upsertEntries(feedC.id, [{ id: 'entry-c', title: 'C', body: [] }]);

  const removed = store.removeFeeds([feedA.id, feedB.id, '']);
  const data = store.getData();

  assert.equal(removed, 2);
  assert.equal(data.feeds.some((feed) => feed.id === feedA.id || feed.id === feedB.id), false);
  assert.equal(data.feeds.some((feed) => feed.id === feedC.id), true);
  assert.equal(data.entries.some((entry) => entry.id === 'entry-a' || entry.id === 'entry-b'), false);
  assert.equal(data.entries.some((entry) => entry.id === 'entry-c'), true);
});

test('clears an obsolete bodyless marker when refreshed feed content becomes readable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-body-expected-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Search Feed', xmlUrl: 'https://example.com/search.xml' });
    store.upsertEntries(feed.id, [{
      id: 'search-entry',
      title: 'Topic',
      fullTextStatus: 'full',
      fullTextVersion: 6,
      text: 'Previously extracted search page chrome.',
      body: [{ t: 'p', zh: 'Previously extracted search page chrome.' }]
    }]);
    store.upsertEntries(feed.id, [{
      id: 'search-entry',
      title: 'Topic',
      bodyExpected: false,
      fullTextStatus: 'feed',
      text: 'Topic',
      body: [{ t: 'p', zh: 'Topic' }]
    }]);
    const bodyless = store.getData().entries.find((entry) => entry.id === 'search-entry');
    assert.equal(bodyless.bodyExpected, false);
    assert.equal(bodyless.fullTextStatus, 'feed');
    assert.equal(bodyless.text, 'Topic');
    store.upsertEntries(feed.id, [{
      id: 'search-entry',
      title: 'Topic',
      fullTextStatus: 'feed',
      text: 'Topic now includes a real body.',
      body: [{ t: 'p', zh: 'Topic now includes a real body.' }]
    }]);
    assert.notEqual(store.getData().entries.find((entry) => entry.id === 'search-entry').bodyExpected, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('increments the data revision once per logical save and once per completed nested batch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-revision-batch-'));
  try {
    const store = new JsonStore(dir);
    store.load();

    let revision = store.dataRevision;
    store.save();
    assert.equal(store.dataRevision, revision + 1);

    revision = store.dataRevision;
    store.writeNow();
    assert.equal(store.dataRevision, revision + 1);

    revision = store.dataRevision;
    await store.withSaveBatch(async () => {
      store.save();
      store.save();
      assert.equal(store.dataRevision, revision);
      await store.withSaveBatch(async () => {
        store.save();
        assert.equal(store.dataRevision, revision);
      });
      assert.equal(store.dataRevision, revision);
    });
    assert.equal(store.dataRevision, revision + 1);

    revision = store.dataRevision;
    store.withSaveBatchSync(() => {
      store.save();
      store.withSaveBatchSync(() => store.save());
      assert.equal(store.dataRevision, revision);
    });
    assert.equal(store.dataRevision, revision + 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persists foreground settings immediately while an entry save batch is open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-settings-during-batch-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Batch', xmlUrl: 'https://example.com/settings-batch.xml' });
    await store.withSaveBatch(async () => {
      store.upsertEntries(feed.id, [{ id: 'settings-batch-entry', title: 'One', body: [] }]);
      store.updateSettings({ general: { categoryDisplayMode: 'expanded' } });
      const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
      assert.equal(persisted.settings.general.categoryDisplayMode, 'expanded');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uses one SQLite transaction for nested store save batches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-sqlite-batch-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Batch', xmlUrl: 'https://example.com/batch.xml' });
    const commands = [];
    const originalExec = store.entryStateDb.db.exec.bind(store.entryStateDb.db);
    store.entryStateDb.db.exec = (sql) => {
      commands.push(String(sql).trim().toUpperCase());
      return originalExec(sql);
    };

    await store.withSaveBatch(async () => {
      store.upsertEntries(feed.id, [{ id: 'batch-entry-1', title: 'One', body: [] }]);
      await store.withSaveBatch(async () => {
        store.upsertEntries(feed.id, [{ id: 'batch-entry-2', title: 'Two', body: [] }]);
      });
      store.upsertEntries(feed.id, [{ id: 'batch-entry-3', title: 'Three', body: [] }]);
    });

    assert.equal(commands.filter((command) => command === 'BEGIN IMMEDIATE').length, 1);
    assert.equal(commands.filter((command) => command === 'COMMIT').length, 1);
    assert.equal(commands.filter((command) => command === 'ROLLBACK').length, 0);
    assert.deepEqual(
      store.entryStateDb.db.prepare('SELECT id FROM entries WHERE id LIKE ? ORDER BY id').all('batch-entry-%').map((row) => row.id),
      ['batch-entry-1', 'batch-entry-2', 'batch-entry-3']
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plain save batching coalesces JSON without holding a SQLite transaction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-json-save-batch-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Batch', xmlUrl: 'https://example.com/json-batch.xml' });
    const commands = [];
    const originalExec = store.entryStateDb.db.exec.bind(store.entryStateDb.db);
    store.entryStateDb.db.exec = (sql) => {
      commands.push(String(sql).trim().toUpperCase());
      return originalExec(sql);
    };
    let writes = 0;
    const originalWriteNow = store.writeNow.bind(store);
    store.writeNow = () => { writes += 1; return originalWriteNow(); };

    store.beginSaveBatch();
    store.upsertEntries(feed.id, [{ id: 'one', title: 'One', body: [] }]);
    store.upsertEntries(feed.id, [{ id: 'two', title: 'Two', body: [] }]);
    store.endSaveBatch();

    assert.equal(commands.filter((command) => command === 'BEGIN IMMEDIATE').length, 2);
    assert.equal(commands.filter((command) => command === 'COMMIT').length, 2);
    assert.equal(writes, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('durable entry deletion persists JSON before the worker transaction and waits for its commit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-durable-delete-order-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Delete', xmlUrl: 'https://example.com/delete.xml' });
    store.upsertEntries(feed.id, [{ id: 'delete-entry', title: 'Delete', body: [] }]);

    const events = [];
    let releaseCommit;
    let markWorkerStarted;
    const commitGate = new Promise((resolve) => { releaseCommit = resolve; });
    const workerStarted = new Promise((resolve) => { markWorkerStarted = resolve; });
    store.attachEntryPersistence(new EntryPersistenceAdapter({
      async applyEntryCommands() {
        events.push('worker-start');
        markWorkerStarted();
        await commitGate;
        events.push('worker-commit');
      },
      async flush() { events.push('worker-flush'); }
    }));
    const originalWriteNow = store.writeNow.bind(store);
    store.writeNow = () => {
      events.push('json');
      return originalWriteNow();
    };

    store.beginSaveBatch();
    let completed = false;
    const deleting = store.withDurableEntryDelete(() => store.removeFeed(feed.id))
      .then((result) => { completed = true; return result; });
    await workerStarted;

    assert.deepEqual(events, ['json', 'worker-start']);
    assert.equal(completed, false);
    assert.equal(store.saveBatchDepth, 1);
    assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).feeds.some((item) => item.id === feed.id), false);

    releaseCommit();
    await deleting;
    store.endSaveBatch();
    assert.deepEqual(events, ['json', 'worker-start', 'worker-commit', 'worker-flush']);
    assert.equal(completed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('durable entry deletion does not submit worker commands when JSON persistence fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-durable-delete-json-failure-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Keep', xmlUrl: 'https://example.com/keep.xml' });
    store.upsertEntries(feed.id, [{ id: 'keep-entry', title: 'Keep', body: [] }]);
    let workerCommits = 0;
    store.attachEntryPersistence(new EntryPersistenceAdapter({
      async applyEntryCommands() { workerCommits += 1; },
      async flush() {}
    }));
    const originalWriteNow = store.writeNow.bind(store);
    store.writeNow = () => {
      const error = new Error('simulated JSON write failure');
      error.code = 'ENOSPC';
      throw error;
    };

    await assert.rejects(
      store.withDurableEntryDelete(() => store.removeFeed(feed.id)),
      (error) => error.code === 'ENOSPC'
    );

    assert.equal(workerCommits, 0);
    assert.equal(store.getData().feeds.some((item) => item.id === feed.id), true);
    assert.equal(store.getData().entries.some((item) => item.id === 'keep-entry'), true);
    store.writeNow = originalWriteNow;
    const reloaded = new JsonStore(dir);
    const reloadedData = reloaded.load();
    assert.equal(reloadedData.feeds.some((item) => item.id === feed.id), true);
    assert.equal(reloadedData.entries.some((item) => item.id === 'keep-entry'), true);
    reloaded.entryStateDb.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('durable entry deletion accepts a scoped rollback without cloning the full entry library', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-durable-delete-scoped-'));
  const nativeStructuredClone = globalThis.structuredClone;
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Scoped', xmlUrl: 'https://example.com/scoped.xml' });
    store.getData().entries = Array.from({ length: 20_000 }, (_, index) => ({
      id: `large-${index}`, feedId: feed.id, title: `Large ${index}`, body: [{ t: 'p', en: 'payload' }]
    }));
    const entries = store.getData().entries;
    let fullLibraryClones = 0;
    globalThis.structuredClone = (value, ...args) => {
      if (value === store.getData() || value === entries) fullLibraryClones += 1;
      return nativeStructuredClone(value, ...args);
    };
    const originalWriteNow = store.writeNow.bind(store);
    store.writeNow = () => {
      const error = new Error('simulated JSON write failure');
      error.code = 'ENOSPC';
      throw error;
    };
    let rollbacks = 0;

    await assert.rejects(
      store.withDurableEntryDelete(() => store.removeFeed(feed.id), {
        rollback: () => {
          rollbacks += 1;
          store.getData().feeds.push(feed);
          store.getData().entries = entries;
        }
      }),
      (error) => error.code === 'ENOSPC'
    );

    assert.equal(rollbacks, 1);
    assert.equal(fullLibraryClones, 0);
    assert.equal(store.getData().entries, entries);
    store.writeNow = originalWriteNow;
  } finally {
    globalThis.structuredClone = nativeStructuredClone;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('durable entry deletion accepts a repaired worker commit failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-durable-delete-repair-'));
  try {
    const backgroundErrors = [];
    const store = new JsonStore(dir, {
      onBackgroundError: (error, context) => backgroundErrors.push({ error, context })
    });
    store.load();
    const feed = store.upsertFeed({ title: 'Repair', xmlUrl: 'https://example.com/repair.xml' });
    store.upsertEntries(feed.id, [{ id: 'repair-entry', title: 'Repair', body: [] }]);
    const batches = [];
    store.attachEntryPersistence(new EntryPersistenceAdapter({
      async applyEntryCommands(commands) {
        batches.push(commands);
        if (batches.length === 1) {
          throw Object.assign(new Error('simulated worker commit failure'), { code: 'SQLITE_IOERR' });
        }
      },
      async flush() {}
    }));

    await store.withDurableEntryDelete(() => store.removeFeed(feed.id));

    assert.equal(store.pendingEntryPersistenceRepair, false);
    assert.equal(store.getData().feeds.some((item) => item.id === feed.id), false);
    assert.equal(store.getData().entries.some((item) => item.id === 'repair-entry'), false);
    assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).feeds.some((item) => item.id === feed.id), false);
    assert.equal(batches.length, 2);
    assert.equal(batches[1][0].method, 'replaceEntries');
    assert.deepEqual(batches[1][0].args, [[]]);
    assert.equal(backgroundErrors.length, 1);
    assert.equal(backgroundErrors[0].error.code, 'SQLITE_IOERR');
    assert.deepEqual(backgroundErrors[0].context, { phase: 'durable-entry-delete-repaired' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('durable entry deletion rejects when the worker repair also fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-durable-delete-repair-failure-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Repair failure', xmlUrl: 'https://example.com/repair-failure.xml' });
    store.upsertEntries(feed.id, [{ id: 'repair-failure-entry', title: 'Repair failure', body: [] }]);
    let attempts = 0;
    store.attachEntryPersistence(new EntryPersistenceAdapter({
      async applyEntryCommands() {
        attempts += 1;
        throw Object.assign(new Error(`worker failure ${attempts}`), { code: 'SQLITE_IOERR' });
      },
      async flush() {}
    }));

    await assert.rejects(
      store.withDurableEntryDelete(() => store.removeFeed(feed.id)),
      (error) => error.code === 'SQLITE_IOERR' && error.recoveryError?.code === 'SQLITE_IOERR'
    );

    assert.equal(attempts, 2);
    assert.equal(store.pendingEntryPersistenceRepair, true);
    assert.equal(store.getData().feeds.some((item) => item.id === feed.id), false);
    assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).feeds.some((item) => item.id === feed.id), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rebuilds entry persistence from the current mirror after a worker restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-shutdown-repair-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Shutdown repair', xmlUrl: 'https://example.com/shutdown.xml' });
    store.upsertEntries(feed.id, [{ id: 'shutdown-entry', title: 'Current mirror', body: [] }]);
    const failure = Object.assign(new Error('worker was restarted'), { code: 'ENTRY_QUERY_WORKER_FAILED' });
    const batches = [];
    let failNext = true;
    const adapter = new EntryPersistenceAdapter({
      async applyEntryCommands(commands) {
        batches.push(commands);
        if (failNext) {
          failNext = false;
          throw failure;
        }
      },
      async flush() {}
    });
    store.attachEntryPersistence(adapter);
    store.updateEntry('shutdown-entry', { title: 'Latest mirror' });

    await assert.rejects(
      store.flushEntryPersistenceWithoutRepair(),
      (error) => error === failure
    );
    assert.equal(adapter.failure, failure);

    await store.repairEntryPersistenceAfterRestart();

    assert.equal(adapter.failure, null);
    assert.equal(adapter.pending.size, 0);
    assert.equal(store.pendingEntryPersistenceRepair, false);
    assert.equal(batches.length, 2);
    assert.equal(batches[1][0].method, 'replaceEntries');
    assert.equal(batches[1][0].args[0][0].title, 'Latest mirror');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rolls back the whole nested SQLite batch and does not advance the revision on failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-sqlite-batch-rollback-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Rollback', xmlUrl: 'https://example.com/rollback.xml' });
    const revision = store.dataRevision;
    const commands = [];
    const originalExec = store.entryStateDb.db.exec.bind(store.entryStateDb.db);
    store.entryStateDb.db.exec = (sql) => {
      commands.push(String(sql).trim().toUpperCase());
      return originalExec(sql);
    };

    await assert.rejects(store.withSaveBatch(async () => {
      store.upsertEntries(feed.id, [{ id: 'rolled-back-1', title: 'One', body: [] }]);
      try {
        await store.withSaveBatch(async () => {
          store.upsertEntries(feed.id, [{ id: 'rolled-back-2', title: 'Two', body: [] }]);
          throw new Error('nested batch failed');
        });
      } catch (error) {
        assert.match(error.message, /nested batch failed/);
      }
      store.upsertEntries(feed.id, [{ id: 'rolled-back-3', title: 'Three', body: [] }]);
    }), (error) => error.code === 'ENTRY_STATE_BATCH_ROLLED_BACK');

    assert.equal(store.dataRevision, revision);
    assert.equal(store.pendingSave, false);
    assert.equal(commands.filter((command) => command === 'BEGIN IMMEDIATE').length, 1);
    assert.equal(commands.filter((command) => command === 'COMMIT').length, 0);
    assert.equal(commands.filter((command) => command === 'ROLLBACK').length, 1);
    assert.equal(
      store.entryStateDb.db.prepare('SELECT COUNT(*) AS count FROM entries WHERE id LIKE ?').get('rolled-back-%').count,
      0
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizes and persists custom view order while keeping one view visible', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-store-view-layout-'));
  try {
    const store = new JsonStore(dir);
    const data = store.load();
    store.updateSettings({
      appearance: {
        viewOrder: ['audio', 'all', 'audio', 'unknown'],
        hiddenViews: ['x', 'unknown']
      }
    });
    assert.deepEqual(data.settings.appearance.viewOrder, ['audio', 'all', 'articles', 'x', 'pictures', 'videos']);
    assert.deepEqual(data.settings.appearance.hiddenViews, ['x']);

    store.updateSettings({
      appearance: {
        hiddenViews: ['all', 'articles', 'x', 'pictures', 'videos', 'audio']
      }
    });
    assert.deepEqual(data.settings.appearance.hiddenViews, ['all', 'articles', 'x', 'pictures', 'videos']);
    const reloaded = new JsonStore(dir).load();
    assert.deepEqual(reloaded.settings.appearance.viewOrder, ['audio', 'all', 'articles', 'x', 'pictures', 'videos']);
    assert.deepEqual(reloaded.settings.appearance.hiddenViews, ['all', 'articles', 'x', 'pictures', 'videos']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persists bounded custom radar instructions and clears them back to defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-custom-radar-'));
  try {
    const store = new JsonStore(dir);
    store.load();
    store.updateSettings({ brief: { style: 'custom', customPrompt: '  Overview first.\nKeep citations.  ' } });
    const reopened = new JsonStore(dir);
    reopened.load();
    assert.equal(reopened.getData().settings.brief.customPrompt, 'Overview first.\nKeep citations.');
    reopened.updateSettings({ brief: { style: 'minimal' } });
    assert.equal(reopened.getData().settings.brief.customPrompt, 'Overview first.\nKeep citations.');
    assert.equal(reopened.getData().settings.brief.style, 'minimal');
    reopened.updateSettings({ brief: { customPrompt: 'x'.repeat(4001) } });
    assert.equal(reopened.getData().settings.brief.customPrompt.length, 4000);
    reopened.updateSettings({ brief: { customPrompt: '' } });
    assert.equal(reopened.getData().settings.brief.customPrompt, '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cache scans below budget never sort and sparse eviction respects timestamp ties', () => {
  const entries = [{ id: 'empty' }, { id: 'old', contentHtml: 'a', get publishedAt() { throw Error('unnecessary sort'); } }];
  const data = { settings: { data: { cacheLimitMb: 50 } }, entries };
  assert.equal(enforceCacheLimit(data).bytesAfter, 1);
  const payload = 'x'.repeat(20 * 1024 * 1024);
  data.entries = [
    { id: 'recent', publishedAt: 100, contentHtml: payload },
    { id: 'empty' },
    { id: 'older-first', publishedAt: 1, contentHtml: payload },
    { id: 'older-second', publishedAt: 1, contentHtml: payload }
  ];
  assert.deepEqual(enforceCacheLimit(data).clearedEntries.map((entry) => entry.id), ['older-first']);
});

test('background cache scans yield on payload bytes as well as record count', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-cache-byte-slice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  store.loadMetadata();
  const entries = Array.from({ length: 32 }, (_, i) => ({
    id: 'text-' + i, contentHtml: '字'.repeat(i === 0 ? 200_000 : 50_000)
  }));
  store.getData().entries = entries;
  const task = store.startCacheEnforcementTask();
  assert.equal(store.cacheEnforcementState.index, 1);
  const result = await task;
  assert.equal(result.entries, 0);
  assert.equal(result.bytesBefore, (200_000 + 31 * 50_000) * 3);
  assert.equal(result.bytesAfter, result.bytesBefore);
  assert.equal(store.hasPendingCacheEnforcement(), false);
});

test('adjacent duplicate bodies reuse only their UTF-8 size across articles', (t) => {
  const contents = ['open', '中文读者', '📰🔖', 'a\ud800bc'].map((text) => text.repeat(1024));
  const entries = contents.flatMap((contentHtml) => ['a', '你好', '👋'].map((aiSummary) => ({
    contentHtml, aiSummary, translations: { en: aiSummary }
  })));
  const expected = () => entries.reduce((total, item) => total + Buffer.byteLength(item.contentHtml)
    + Buffer.byteLength(item.aiSummary) + Buffer.byteLength(JSON.stringify(item.translations)), 0);
  const bytes = expected();
  const original = Buffer.byteLength;
  let scans = 0;
  t.mock.method(Buffer, 'byteLength', (value, encoding) => {
    if (contents.includes(value)) scans++;
    return original(value, encoding);
  });
  assert.equal(estimateCacheBytes({ entries }), bytes);
  assert.equal(scans, contents.length);
  assert.equal(enforceCacheLimit({ entries }).bytesBefore, bytes);
  assert.equal(scans, contents.length * 2);
  entries[0].contentHtml = '重新抓取';
  entries[1].translations.en = 'new translation';
  assert.equal(estimateCacheBytes({ entries }), expected());
});

test('sharing repeated cache text leaves read-only values and accessors untouched', () => {
  const html = '图文📰'.repeat(1500);
  const entry = { contentHtml: html };
  const frozen = Object.freeze({ ...entry });
  const dynamic = {
    get contentHtml() { return html; },
    set contentHtml(value) { assert.fail('the scan must not invoke a property setter'); }
  };
  const entries = [entry, frozen, dynamic, { contentHtml: html }];
  const result = enforceCacheLimit({ entries });
  assert.equal(result.bytesAfter, Buffer.byteLength(html) * entries.length);
  assert.equal(result.entries, 0);
  assert.ok(entries.every((item) => item.contentHtml === html));
});
